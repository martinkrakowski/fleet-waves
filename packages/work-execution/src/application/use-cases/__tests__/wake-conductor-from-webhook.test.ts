/**
 * FC7G use-case tests for WakeConductorFromWebhookUseCase: every refusal
 * row of the brief, cross-organisation deduplication isolation, and the
 * never-throwing wake-failed paths. Fixtures are canned ports; no network,
 * no clock, no randomness — ids are runtime-built inputs.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { ChangeSignal, ChangeSignalPort } from '../../ports/out/ChangeSignalPort.out-port.js';
import type { WakeDeliveryLedgerPort } from '../../ports/out/WakeDeliveryLedgerPort.out-port.js';
import type { WakeOrganizationPort } from '../../ports/out/WakeOrganizationPort.out-port.js';
import { WakeConductorFromWebhookUseCase } from '../WakeConductorFromWebhookUseCase.use-case.js';
import type { WakeConductorFromWebhookDependencies } from '../../ports/in/WakeConductorFromWebhookPort.in-port.js';

const IS_PROXY = types.isProxy;

const RECEIVED_AT = '2026-11-26T08:30:00Z';

/** A valid wake record built at runtime from its inputs. */
function wakeRecord(organizationId: string, deliveryId: string): Record<string, unknown> {
  return { organizationId, eventType: 'work-order.delivered', deliveryId, receivedAtIso: RECEIVED_AT };
}

/** An in-memory ledger fixture recording every call for assertions. */
class LedgerFixture implements WakeDeliveryLedgerPort {
  readonly known = new Set<string>();
  readonly claims: string[] = [];
  readonly releases: string[] = [];
  throwOnClaim = false;
  throwOnRelease = false;

  async claimDelivery(organizationId: string, deliveryId: string): Promise<boolean> {
    const key = `${organizationId}\u0000${deliveryId}`;
    this.claims.push(key);
    if (this.throwOnClaim) {
      throw new Error('ledger claim must be reported, never a guess');
    }
    // Atomic check-and-record: no await between the read and the write, so
    // concurrent claims of the same pair yield exactly one true.
    if (this.known.has(key)) {
      return false;
    }
    this.known.add(key);
    return true;
  }

  async releaseDelivery(organizationId: string, deliveryId: string): Promise<void> {
    this.releases.push(`${organizationId}\u0000${deliveryId}`);
    if (this.throwOnRelease) {
      throw new Error('ledger release must be reported, never a guess');
    }
    this.known.delete(`${organizationId}\u0000${deliveryId}`);
  }
}

/** An organisation-lookup fixture with optional configured answers and throwing. */
function organizationLookup(
  known: Record<string, boolean> = {},
  throwFor?: string,
): WakeOrganizationPort & { calls: string[] } {
  return {
    calls: [],
    async isKnownOrganization(organizationId: string): Promise<boolean> {
      this.calls.push(organizationId);
      if (throwFor !== undefined && organizationId === throwFor) {
        throw new Error('lookup must be reported, never a guess');
      }
      return known[organizationId] ?? false;
    },
  };
}

/** An emit fixture recording the exact signals posted and optionally throwing. */
class SignalFixture implements ChangeSignalPort {
  readonly emitted: ChangeSignal[] = [];
  throwOnEmit = false;

  emit(signal: ChangeSignal): void {
    if (this.throwOnEmit) {
      throw new Error('emit must be reported, never a throw into the caller');
    }
    this.emitted.push(signal);
  }
}

function useCase(
  overrides: Partial<WakeConductorFromWebhookDependencies> & {
    ledger?: LedgerFixture;
    signal?: SignalFixture;
    known?: Record<string, boolean>;
    throwLookupFor?: string;
  } = {},
): {
  case: WakeConductorFromWebhookUseCase;
  ledger: LedgerFixture;
  signal: SignalFixture;
  lookup: WakeOrganizationPort & { calls: string[] };
} {
  const ledger = overrides.ledger ?? new LedgerFixture();
  const signal = overrides.signal ?? new SignalFixture();
  const lookup = organizationLookup(overrides.known ?? { 'org-1': true, 'org-2': true }, overrides.throwLookupFor);
  const instance = new WakeConductorFromWebhookUseCase({
    organizationLookup: lookup,
    deliveryLedger: ledger,
    isProxy: IS_PROXY,
    ...overrides,
    // `changeSignal` may be deliberately removed by an override; the explicit
    // re-check keeps an absent port absent instead of reinstating the fixture.
    changeSignal: 'changeSignal' in overrides ? overrides.changeSignal : signal,
  });
  return { case: instance, ledger, signal, lookup };
}

describe('WakeConductorFromWebhookUseCase', () => {
  it('posts exactly one work-order wake signal per record and returns woken with the deliveryId', async () => {
    const { case: instance, signal, ledger } = useCase();
    const result = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    expect(result).toEqual({ outcome: 'woken', deliveryId: 'delivery-1' });
    expect(signal.emitted).toEqual([
      { kind: 'work-order', id: 'delivery-1', stateFile: null, before: null, written: null },
    ]);
    expect(Object.hasOwn(signal.emitted[0] ?? {}, 'payload')).toBe(false);
    expect(ledger.claims).toEqual(['org-1\u0000delivery-1']);
    expect(ledger.releases).toEqual([]);
  });

  it('posts one wake per (organizationId, deliveryId) and returns already-woken on second call', async () => {
    const { case: instance, signal, ledger } = useCase();
    const first = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    expect(first).toEqual({ outcome: 'woken', deliveryId: 'delivery-1' });
    const second = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    expect(second).toEqual({ outcome: 'already-woken', deliveryId: 'delivery-1' });
    expect(signal.emitted).toHaveLength(1);
    expect(ledger.claims).toEqual(['org-1\u0000delivery-1', 'org-1\u0000delivery-1']);
  });

  it('emits exactly one wake for two concurrent calls for the same pair', async () => {
    // The atomicity regression: the claim is a single check-and-record, so
    // two concurrent calls cannot both observe an absent pair and both emit.
    const { case: instance, signal, ledger } = useCase();
    const [first, second] = await Promise.all([
      instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1')),
      instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1')),
    ]);
    const outcomes = [first, second].map((result) => result.outcome).sort();
    expect(outcomes).toEqual(['already-woken', 'woken']);
    expect(signal.emitted).toHaveLength(1);
    expect(signal.emitted[0]).toEqual({
      kind: 'work-order',
      id: 'delivery-1',
      stateFile: null,
      before: null,
      written: null,
    });
    expect(ledger.claims).toEqual(['org-1\u0000delivery-1', 'org-1\u0000delivery-1']);
  });

  it('allows the same deliveryId for two different organisations without suppressing either wake', async () => {
    const { case: instance, signal, ledger } = useCase();
    const first = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    const second = await instance.wakeFromWebhook(wakeRecord('org-2', 'delivery-1'));
    expect(first).toEqual({ outcome: 'woken', deliveryId: 'delivery-1' });
    expect(second).toEqual({ outcome: 'woken', deliveryId: 'delivery-1' });
    expect(signal.emitted).toHaveLength(2);
    expect(ledger.claims).toEqual(['org-1\u0000delivery-1', 'org-2\u0000delivery-1']);
  });

  it('refuses null, undefined, primitives, non-iterables, arrays, array-likes, holes, and non-plain prototypes', async () => {
    const { case: instance, signal, ledger } = useCase();
    // Intentional array hole, the hostile input this case refuses.
    // eslint-disable-next-line no-sparse-arrays
    const sparse: unknown[] = [,];
    const classInstance = new (class Held {})();
    for (const input of [null, undefined, 7, 'x', true, () => 1, [], [{}, {}], { length: 1, 0: 1 }, sparse, classInstance]) {
      expect(await instance.wakeFromWebhook(input)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    }
    expect(signal.emitted).toHaveLength(0);
    expect(ledger.claims).toHaveLength(0);
  });

  it('refuses getters without invoking them', async () => {
    const { case: instance, signal } = useCase();
    let getterRuns = 0;
    const input = Object.defineProperty(wakeRecord('org-1', 'delivery-1') as Record<string, unknown>, 'deliveryId', {
      get() {
        getterRuns += 1;
        return 'delivery-2';
      },
      enumerable: true,
    });
    expect(await instance.wakeFromWebhook(input)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(getterRuns).toBe(0);
    expect(signal.emitted).toHaveLength(0);
  });

  it('refuses Proxy, revoked Proxy, and throwing-trap Proxy without throwing', async () => {
    const { case: instance, signal } = useCase();
    expect(await instance.wakeFromWebhook(new Proxy(wakeRecord('org-1', 'delivery-1'), {}))).toEqual({
      outcome: 'refused',
      reason: 'invalid-wake-record',
    });
    const { proxy: revoked, revoke } = Proxy.revocable(wakeRecord('org-1', 'delivery-1'), {});
    revoke();
    expect(await instance.wakeFromWebhook(revoked)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    const throwing = new Proxy(wakeRecord('org-1', 'delivery-1'), {
      ownKeys() {
        throw new Error('ownKeys must never escape the use case');
      },
    });
    expect(await instance.wakeFromWebhook(throwing)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(signal.emitted).toHaveLength(0);
  });

  it('refuses prototype-polluting keys', async () => {
    const { case: instance, signal } = useCase();
    const protoKey: Record<string, unknown> = {};
    Object.defineProperty(protoKey, '__proto__', {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    protoKey['organizationId'] = 'org-1';
    protoKey['eventType'] = 'work-order.delivered';
    protoKey['deliveryId'] = 'delivery-1';
    protoKey['receivedAtIso'] = RECEIVED_AT;
    expect(await instance.wakeFromWebhook(protoKey)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(await instance.wakeFromWebhook({ ...wakeRecord('org-1', 'delivery-1'), constructor: 'x' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-wake-record',
    });
    expect(signal.emitted).toHaveLength(0);
  });

  it('refuses missing keys, extra keys, oversized strings, invalid timestamps, and excessive own-key counts', async () => {
    const { case: instance, signal } = useCase();
    for (const key of ['organizationId', 'eventType', 'deliveryId', 'receivedAtIso']) {
      const partial = wakeRecord('org-1', 'delivery-1') as Record<string, unknown>;
      delete partial[key];
      expect(await instance.wakeFromWebhook(partial)).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    }
    expect(await instance.wakeFromWebhook({ ...wakeRecord('org-1', 'delivery-1'), kind: 'work-order' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-wake-record',
    });
    expect(
      await instance.wakeFromWebhook({
        organizationId: 'o'.repeat(64),
        eventType: 'tick',
        deliveryId: 'd',
        receivedAtIso: RECEIVED_AT,
      }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(
      await instance.wakeFromWebhook({ ...wakeRecord('org-1', 'delivery-1'), receivedAtIso: '2026-02-30T08:30:00Z' }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(
      await instance.wakeFromWebhook({ ...wakeRecord('org-1', 'delivery-1'), kind: 'k', extra: 'e' }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(signal.emitted).toHaveLength(0);
  });

  it('refuses input carrying a payload field and never passes payload to ChangeSignal', async () => {
    const { case: instance, signal } = useCase();
    expect(
      await instance.wakeFromWebhook({ ...wakeRecord('org-1', 'delivery-1'), payload: { secret: 'never echoed' } }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-wake-record' });
    expect(signal.emitted).toHaveLength(0);
  });

  it('refuses unknown organisation in the record without posting a wake', async () => {
    const { case: instance, signal, ledger } = useCase({ known: { 'org-1': false } });
    const result = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    expect(result).toEqual({ outcome: 'refused', reason: 'unknown-organization' });
    expect(signal.emitted).toHaveLength(0);
    expect(ledger.claims).toHaveLength(0);
  });

  it('refuses when the Proxy detector is missing instead of passing a Proxy unguarded', async () => {
    // The detector is required, never defaulted: without it a Proxy over
    // otherwise-valid input could reach the snapshot's reflection traps.
    const unguarded = useCase({
      isProxy: undefined as unknown as (value: unknown) => boolean,
    });
    expect(await unguarded.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'refused',
      reason: 'invalid-wake-record',
    });
    expect(unguarded.signal.emitted).toHaveLength(0);
    expect(unguarded.ledger.claims).toHaveLength(0);
  });

  it('surfaces organization-check-failed when organisation lookup throws or is missing', async () => {
    const throwing = useCase({ throwLookupFor: 'org-1' });
    expect(await throwing.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'refused',
      reason: 'organization-check-failed',
    });
    expect(throwing.signal.emitted).toHaveLength(0);

    const missing = new WakeConductorFromWebhookUseCase({
      changeSignal: new SignalFixture(),
      organizationLookup: undefined as unknown as WakeOrganizationPort,
      deliveryLedger: new LedgerFixture(),
      isProxy: IS_PROXY,
    });
    expect(await missing.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'refused',
      reason: 'organization-check-failed',
    });
  });

  it('returns wake-failed with wake-port-missing when ChangeSignalPort or emit is absent', async () => {
    const withoutPort = useCase({ changeSignal: undefined });
    expect(await withoutPort.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'wake-failed',
      deliveryId: 'delivery-1',
      reason: 'wake-port-missing',
    });
    // The claim is released, so polling or a retry can still succeed.
    expect(withoutPort.ledger.claims).toHaveLength(1);
    expect(withoutPort.ledger.releases).toHaveLength(1);

    const withoutEmit = useCase({ changeSignal: {} as ChangeSignalPort });
    expect(await withoutEmit.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'wake-failed',
      deliveryId: 'delivery-1',
      reason: 'wake-port-missing',
    });
  });

  it('returns wake-failed with wake-emit-failed when ChangeSignalPort.emit throws without throwing or blocking', async () => {
    const { case: instance, signal, ledger } = useCase({ signal: new SignalFixture() });
    (signal as SignalFixture).throwOnEmit = true;
    const result = await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'));
    expect(result).toEqual({
      outcome: 'wake-failed',
      deliveryId: 'delivery-1',
      reason: 'wake-emit-failed',
    });
    // The failed emission releases its claim, so the retry can still wake.
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.releases).toEqual(['org-1\u0000delivery-1']);
    signal.throwOnEmit = false;
    expect(await instance.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'woken',
      deliveryId: 'delivery-1',
    });
    expect(signal.emitted).toHaveLength(1);
  });

  it('returns ledger-failed when the delivery ledger throws on claim or on release', async () => {
    const onClaim = useCase({ ledger: new LedgerFixture() });
    onClaim.ledger.throwOnClaim = true;
    expect(await onClaim.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'refused',
      reason: 'ledger-failed',
    });
    // No wake is posted when the claim itself fails.
    expect(onClaim.signal.emitted).toHaveLength(0);

    const onRelease = useCase({ signal: new SignalFixture() });
    onRelease.signal.throwOnEmit = true;
    onRelease.ledger.throwOnRelease = true;
    expect(await onRelease.case.wakeFromWebhook(wakeRecord('org-1', 'delivery-1'))).toEqual({
      outcome: 'refused',
      reason: 'ledger-failed',
    });
    // The wake failed and the claim could not be released.
    expect(onRelease.signal.emitted).toHaveLength(0);
  });
});
