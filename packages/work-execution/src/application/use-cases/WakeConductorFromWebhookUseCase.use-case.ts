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
    const isProxy: IsProxy = this.deps.isProxy ?? (() => false);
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
    // different organisation is a separate pair and wakes separately. A
    // throwing ledger read is a typed refusal, never an already-woken guess.
    let alreadyWoken: boolean;
    try {
      alreadyWoken = await this.deps.deliveryLedger.hasDelivery(organizationId, deliveryId);
    } catch {
      return { outcome: 'refused', reason: 'ledger-failed' };
    }
    if (alreadyWoken) {
      return { outcome: 'already-woken', deliveryId };
    }

    // Probe the wake port: absent or not a function is `wake-port-missing`.
    let emit: ((signal: ChangeSignal) => void) | undefined;
    try {
      const candidate = this.deps.changeSignal?.emit;
      emit = typeof candidate === 'function' ? candidate : undefined;
    } catch {
      emit = undefined;
    }
    if (emit === undefined) {
      return { outcome: 'wake-failed', deliveryId, reason: 'wake-port-missing' };
    }

    // One wake signal, no payload passthrough. A throwing emit is
    // `wake-emit-failed` and is not recorded in the ledger, so polling or a
    // retry can still succeed.
    try {
      emit.call(this.deps.changeSignal, toConductorWakeSignal(parsed.record));
    } catch {
      return { outcome: 'wake-failed', deliveryId, reason: 'wake-emit-failed' };
    }

    // Record only after a successful emission; a failing ledger write is a
    // typed refusal (the wake was posted but not deduplicated yet, so a
    // retry is still safe).
    try {
      await this.deps.deliveryLedger.recordDelivery(organizationId, deliveryId);
    } catch {
      return { outcome: 'refused', reason: 'ledger-failed' };
    }
    return { outcome: 'woken', deliveryId };
  }
}
