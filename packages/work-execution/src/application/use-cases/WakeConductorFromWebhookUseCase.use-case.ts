// Implemented for lane FC7G — wake the conductor from an accepted webhook.
/**
 * WakeConductorFromWebhookUseCase accepts FC7C's accepted wake record
 * `{ organizationId, eventType, deliveryId, receivedAtIso }` by value,
 * validates it through the domain's hostile-input parser, verifies the
 * organisation is known, deduplicates one wake per
 * `(organizationId, deliveryId)` so one organisation cannot suppress
 * another's wake, and posts exactly one wake signal through the existing
 * K9 conductor wake path (`ChangeSignalPort.emit`). Polling remains the
 * fallback: every emission failure is a typed `wake-failed` outcome, the
 * use case never throws and never blocks, and no rejected value is ever
 * echoed.
 */

import type { IsProxy } from '@fleet/shared';

import {
  parseWebhookWakeRecord,
  toConductorWakeSignal,
} from '../../domain/webhook-wake.js';
import type { ChangeSignal } from '../ports/out/ChangeSignalPort.out-port.js';
import type {
  WakeConductorFromWebhookDependencies,
  WakeConductorFromWebhookPort,
  WakeConductorFromWebhookResult,
} from '../ports/in/WakeConductorFromWebhookPort.in-port.js';

export class WakeConductorFromWebhookUseCase implements WakeConductorFromWebhookPort {
  constructor(private readonly deps: WakeConductorFromWebhookDependencies) {}

  async wakeFromWebhook(record: unknown): Promise<WakeConductorFromWebhookResult> {
    // The Proxy detector is required, never defaulted: an absent or
    // non-function detector must refuse, never silently pass a Proxy into
    // the snapshot's reflection.
    const isProxy: IsProxy = this.deps.isProxy;
    const parsed = parseWebhookWakeRecord(record, isProxy);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'invalid-wake-record' };
    }
    const { organizationId, deliveryId } = parsed.record;

    // The organisation check is guarded: a missing or throwing lookup is a
    // typed refusal, never a pass and never a thrown error.
    let known: boolean;
    try {
      known = await this.deps.organizationLookup.isKnownOrganization(organizationId);
    } catch {
      return { outcome: 'refused', reason: 'organization-check-failed' };
    }
    if (!known) {
      return { outcome: 'refused', reason: 'unknown-organization' };
    }

    // Deduplicate per (organizationId, deliveryId): the same delivery for a
    // different organisation is a separate pair and wakes separately. The
    // claim is the ledger's atomic check-and-record, so two concurrent
    // calls for the same pair cannot both observe "absent" and both emit;
    // exactly one caller wins the claim. A throwing ledger is a typed
    // refusal, never an already-woken guess.
    let claimed: boolean;
    try {
      claimed = await this.deps.deliveryLedger.claimDelivery(organizationId, deliveryId);
    } catch {
      return { outcome: 'refused', reason: 'ledger-failed' };
    }
    if (!claimed) {
      return { outcome: 'already-woken', deliveryId };
    }

    // The claim must not outlive a wake that never posted: release it on
    // every path below that returns without emitting, so polling or a
    // retry can still claim and wake the pair. A throwing release is a
    // typed refusal, never a silent suppression.
    const releaseClaim = async (): Promise<'released' | 'ledger-failed'> => {
      try {
        await this.deps.deliveryLedger.releaseDelivery(organizationId, deliveryId);
        return 'released';
      } catch {
        return 'ledger-failed';
      }
    };

    // Probe the wake port: absent or not a function is `wake-port-missing`.
    let emit: ((signal: ChangeSignal) => void) | undefined;
    try {
      const candidate = this.deps.changeSignal?.emit;
      emit = typeof candidate === 'function' ? candidate : undefined;
    } catch {
      emit = undefined;
    }
    if (emit === undefined) {
      return (await releaseClaim()) === 'released'
        ? { outcome: 'wake-failed', deliveryId, reason: 'wake-port-missing' }
        : { outcome: 'refused', reason: 'ledger-failed' };
    }

    // One wake signal, no payload passthrough. A throwing emit is
    // `wake-emit-failed`; the claim is released so the retry can still
    // succeed. A throwing release dominates as `ledger-failed`.
    try {
      emit.call(this.deps.changeSignal, toConductorWakeSignal(parsed.record));
    } catch {
      return (await releaseClaim()) === 'released'
        ? { outcome: 'wake-failed', deliveryId, reason: 'wake-emit-failed' }
        : { outcome: 'refused', reason: 'ledger-failed' };
    }
    // The wake posted: commit the claim so it can be evicted later and a
    // stale release can never undo it. A failing commit leaves the claim
    // pending, which still suppresses a duplicate; the wake is not undone.
    try {
      await this.deps.deliveryLedger.commitDelivery(organizationId, deliveryId);
    } catch {
      // The wake was posted; the outcome stays woken.
    }
    return { outcome: 'woken', deliveryId };
  }
}
