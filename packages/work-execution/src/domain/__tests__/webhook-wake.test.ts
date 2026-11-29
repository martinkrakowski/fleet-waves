/**
 * FC7G hostile-input and behaviour tests for the pure webhook wake reader:
 * every input is untrusted, the parser never throws, and every refusal is
 * the typed, field-naming reason that never echoes a rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  parseWebhookWakeRecord,
  toConductorWakeSignal,
  WEBHOOK_WAKE_LIMITS,
  type ConductorWakeSignal,
} from '../webhook-wake.js';

const IS_PROXY = types.isProxy;

/** A valid zoned ISO instant, both in UTC and with a numeric offset. */
const RECEIVED_AT_Z = '2026-11-26T08:30:00Z';
const RECEIVED_AT_OFFSET = '2026-11-26T08:30:00+05:30';

/** A valid record built at runtime from its inputs, never a shared literal. */
function wakeRecord(organizationId: string, eventType: string, deliveryId: string, receivedAtIso: string): Record<string, unknown> {
  return { organizationId, eventType, deliveryId, receivedAtIso };
}

function validRecord(deliveryId = 'delivery-1'): Record<string, unknown> {
  return wakeRecord('org-1', 'work-order.delivered', deliveryId, RECEIVED_AT_Z);
}

/** A `deliveryId` of exactly `length` characters, built at runtime. */
function deliveryIdOf(length: number): string {
  return 'd' + '0123456789abcdef'.repeat(Math.ceil(length / 16)).slice(0, length - 1);
}

describe('parseWebhookWakeRecord', () => {
  it('accepts a valid record with a Z timestamp and one with a +HH:MM offset', () => {
    const zoned = parseWebhookWakeRecord(validRecord(), IS_PROXY);
    expect(zoned).toEqual({
      ok: true,
      record: {
        organizationId: 'org-1',
        eventType: 'work-order.delivered',
        deliveryId: 'delivery-1',
        receivedAtIso: RECEIVED_AT_Z,
      },
    });
    const offset = parseWebhookWakeRecord(
      wakeRecord('org-1', 'work-order.delivered', 'delivery-1', RECEIVED_AT_OFFSET),
      IS_PROXY,
    );
    expect(offset).toEqual({
      ok: true,
      record: {
        organizationId: 'org-1',
        eventType: 'work-order.delivered',
        deliveryId: 'delivery-1',
        receivedAtIso: RECEIVED_AT_OFFSET,
      },
    });
  });

  it('accepts a deliveryId of exactly 256 characters and a fractional-seconds timestamp', () => {
    const long = parseWebhookWakeRecord(
      wakeRecord('org-1', 'tick', deliveryIdOf(256), '2026-11-26T08:30:00.123456789Z'),
      IS_PROXY,
    );
    expect(long).toEqual({
      ok: true,
      record: {
        organizationId: 'org-1',
        eventType: 'tick',
        deliveryId: deliveryIdOf(256),
        receivedAtIso: '2026-11-26T08:30:00.123456789Z',
      },
    });
  });

  it('refuses null, undefined, primitives, non-iterables, arrays, array-likes, holes, and non-plain prototypes', () => {
    // Intentional array hole, the hostile input this case refuses.
    // eslint-disable-next-line no-sparse-arrays
    const sparse: unknown[] = [,];
    const classInstance = new (class Held {})();
    for (const input of [
      null,
      undefined,
      7,
      'x',
      true,
      () => 1,
      [],
      [{ organizationId: 'org-1' }],
      { length: 1, 0: 1 },
      sparse,
      classInstance,
      Symbol.iterator,
    ]) {
      const parsed = parseWebhookWakeRecord(input, IS_PROXY);
      expect(parsed).toEqual({ ok: false, reason: 'invalid-wake-record' });
    }
  });

  it('refuses getters without invoking them (organizationId, payload)', () => {
    let getterRuns = 0;
    const withGetter = Object.defineProperty(validRecord(), 'organizationId', {
      get() {
        getterRuns += 1;
        return 'org-2';
      },
      enumerable: true,
    });
    expect(parseWebhookWakeRecord(withGetter, IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    const payloadGetter = Object.defineProperty(validRecord(), 'payload', {
      get() {
        getterRuns += 1;
        return { kind: 'x' };
      },
      enumerable: true,
    });
    expect(parseWebhookWakeRecord(payloadGetter, IS_PROXY)).toEqual({
      ok: false,
      reason: 'unexpected-payload-field',
    });
    expect(getterRuns).toBe(0);
  });

  it('refuses Proxy, revoked Proxy, and throwing-trap Proxy without throwing', () => {
    const live = new Proxy(validRecord(), {});
    expect(parseWebhookWakeRecord(live, IS_PROXY)).toEqual({ ok: false, reason: 'invalid-wake-record' });
    const { proxy: revoked, revoke } = Proxy.revocable(validRecord(), {});
    revoke();
    expect(parseWebhookWakeRecord(revoked, IS_PROXY)).toEqual({ ok: false, reason: 'invalid-wake-record' });
    const throwing = new Proxy(validRecord(), {
      ownKeys() {
        throw new Error('ownKeys must never escape the parser');
      },
    });
    expect(parseWebhookWakeRecord(throwing, IS_PROXY)).toEqual({ ok: false, reason: 'invalid-wake-record' });
  });

  it('refuses a missing or non-function isProxy detector before any snapshot runs', () => {
    // The detector is required: an absent or non-function detector must be
    // refused, never defaulted to an always-false detector that would let a
    // Proxy reach the snapshot's reflection.
    expect(
      parseWebhookWakeRecord(validRecord(), undefined as unknown as typeof IS_PROXY),
    ).toEqual({ ok: false, reason: 'invalid-wake-record' });
    expect(
      parseWebhookWakeRecord(validRecord(), 'not-a-function' as unknown as typeof IS_PROXY),
    ).toEqual({ ok: false, reason: 'invalid-wake-record' });
  });

  it('refuses prototype-polluting keys (__proto__, constructor, prototype)', () => {
    const protoKey: Record<string, unknown> = {};
    Object.defineProperty(protoKey, '__proto__', {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    protoKey['organizationId'] = 'org-1';
    protoKey['eventType'] = 'tick';
    protoKey['deliveryId'] = 'delivery-1';
    protoKey['receivedAtIso'] = RECEIVED_AT_Z;
    expect(parseWebhookWakeRecord(protoKey, IS_PROXY)).toEqual({ ok: false, reason: 'invalid-wake-record' });
    for (const polluting of ['constructor', 'prototype']) {
      expect(
        parseWebhookWakeRecord({ ...validRecord(), [polluting]: 'x' }, IS_PROXY),
      ).toEqual({ ok: false, reason: 'invalid-wake-record' });
    }
  });

  it('refuses missing keys, extra keys, oversized strings, invalid timestamps, and excessive own-key counts in O(1)', () => {
    // Missing each required key.
    for (const key of ['organizationId', 'eventType', 'deliveryId', 'receivedAtIso']) {
      const partial = validRecord() as Record<string, unknown>;
      delete partial[key];
      expect(parseWebhookWakeRecord(partial, IS_PROXY)).toEqual({ ok: false, reason: 'invalid-wake-record' });
    }
    // Extra key `kind`.
    expect(parseWebhookWakeRecord({ ...validRecord(), kind: 'work-order' }, IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-wake-record',
    });
    // Oversized strings.
    expect(parseWebhookWakeRecord(wakeRecord('O'.repeat(64), 'tick', 'd', RECEIVED_AT_Z), IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(parseWebhookWakeRecord(wakeRecord('org-1', 't'.repeat(129), 'd', RECEIVED_AT_Z), IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-event-type',
    });
    expect(parseWebhookWakeRecord(wakeRecord('org-1', 'tick', deliveryIdOf(257), RECEIVED_AT_Z), IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-delivery-id',
    });
    expect(
      parseWebhookWakeRecord(wakeRecord('org-1', 'tick', 'd', RECEIVED_AT_Z + 'x'.repeat(45)), IS_PROXY),
    ).toEqual({ ok: false, reason: 'invalid-received-at' });
    // Invalid formats.
    expect(parseWebhookWakeRecord(wakeRecord('-org', 'tick', 'd', RECEIVED_AT_Z), IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(parseWebhookWakeRecord(wakeRecord('org-1', 'tick space', 'd', RECEIVED_AT_Z), IS_PROXY)).toEqual({
      ok: false,
      reason: 'invalid-event-type',
    });
    // Invalid timestamps: naive (no zone), impossible date, out-of-range offsets.
    for (const receivedAtIso of [
      '2026-11-26T08:30:00',
      '2026-02-30T08:30:00Z',
      '2026-11-26T24:30:00Z',
      '2026-11-26T08:30:00+24:00',
      '2026-11-26T08:30:00+05:60',
      '2026-11-26T08:30:00.0000000000Z',
    ]) {
      expect(parseWebhookWakeRecord(wakeRecord('org-1', 'tick', 'd', receivedAtIso), IS_PROXY)).toEqual({
        ok: false,
        reason: 'invalid-received-at',
      });
    }
    // Excessive own-key count (6 keys exceeds the 5-key snapshot bound).
    expect(
      parseWebhookWakeRecord({ ...validRecord(), kind: 'work-order', extra: 'e' }, IS_PROXY),
    ).toEqual({ ok: false, reason: 'invalid-wake-record' });
  });

  it('refuses a payload field as unexpected-payload-field, both flat and nested', () => {
    expect(parseWebhookWakeRecord({ ...validRecord(), payload: 1 }, IS_PROXY)).toEqual({
      ok: false,
      reason: 'unexpected-payload-field',
    });
    expect(
      parseWebhookWakeRecord({ ...validRecord(), payload: { kind: 'work-order' } }, IS_PROXY),
    ).toEqual({ ok: false, reason: 'unexpected-payload-field' });
  });

  it('bounds the snapshot with WEBHOOK_WAKE_LIMITS (frozen, domain-sized)', () => {
    expect(WEBHOOK_WAKE_LIMITS).toEqual({
      maxDepth: 2,
      maxKeys: 5,
      maxArrayLength: 0,
      maxNodes: 8,
      maxStringLength: 256,
    });
    expect(() => {
      (WEBHOOK_WAKE_LIMITS as { maxKeys: number }).maxKeys = 999;
    }).toThrow();
  });
});

describe('toConductorWakeSignal', () => {
  it('maps the record to a fixed work-order signal with no payload passthrough', () => {
    const record = {
      organizationId: 'org-1',
      eventType: 'work-order.delivered',
      deliveryId: 'delivery-9',
      receivedAtIso: RECEIVED_AT_Z,
    };
    const signal: ConductorWakeSignal = toConductorWakeSignal(record);
    expect(signal).toEqual({
      kind: 'work-order',
      id: 'delivery-9',
      stateFile: null,
      before: null,
      written: null,
    });
    expect(Object.hasOwn(signal, 'payload')).toBe(false);
  });
});
