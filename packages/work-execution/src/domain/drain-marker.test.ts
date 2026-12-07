import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  DRAIN_MARKER_RECORD_VERSION,
  isDrainActive,
  readDrainMarkerRecord,
  type DrainMarkerRecord,
  type DrainMarkerState,
} from './drain-marker.js';

const isProxy = types.isProxy;
const OPERATION_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AT = '2026-11-01T10:00:00.5+02:00';
const SECRET = 'SECRET-VALUE-3f9a';

function validMarker(): Record<string, unknown> {
  return {
    version: 1,
    scope: 'container:fleet-conductor',
    operationId: OPERATION_ID,
    writtenAtIso: AT,
    reason: 'planned maintenance',
  };
}

function readOk(input: unknown): DrainMarkerRecord {
  const read = readDrainMarkerRecord(input, isProxy);
  if (!read.ok) {
    throw new Error(`expected an accepted marker, got ${read.error}`);
  }
  return read.record;
}

function countingForwardingProxy<T extends object>(target: T): { proxy: T; counter: { trapCalls: number } } {
  const counter = { trapCalls: 0 };
  const handler: ProxyHandler<T> = {
    get(t, key, receiver) {
      counter.trapCalls += 1;
      return Reflect.get(t, key, receiver);
    },
    has(t, key) {
      counter.trapCalls += 1;
      return Reflect.has(t, key);
    },
    getPrototypeOf(t) {
      counter.trapCalls += 1;
      return Reflect.getPrototypeOf(t);
    },
    getOwnPropertyDescriptor(t, key) {
      counter.trapCalls += 1;
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
    ownKeys(t) {
      counter.trapCalls += 1;
      return Reflect.ownKeys(t);
    },
  };
  return { proxy: new Proxy(target, handler), counter };
}

describe('readDrainMarkerRecord', () => {
  it('reads a valid marker into a frozen copy with exactly the five fields', () => {
    const input = validMarker();
    const record = readOk(input);
    expect(record).toEqual({
      version: DRAIN_MARKER_RECORD_VERSION,
      scope: 'container:fleet-conductor',
      operationId: OPERATION_ID,
      writtenAtIso: AT,
      reason: 'planned maintenance',
    });
    expect(record).not.toBe(input);
    expect(Object.isFrozen(record)).toBe(true);
    input.reason = 'changed';
    expect(record.reason).toBe('planned maintenance');
  });

  it('refuses malformed drain markers', () => {
    const cases: Array<[string, (record: Record<string, unknown>) => void]> = [
      ['wrong version', (r) => (r.version = 2)],
      ['invalid scope', (r) => (r.scope = `host:${SECRET} x`)],
      ['unknown scope word', (r) => (r.scope = SECRET)],
      ['invalid operation id', (r) => (r.operationId = OPERATION_ID.toLowerCase() + SECRET)],
      ['non-zoned writtenAtIso', (r) => (r.writtenAtIso = '2026-11-01T10:00:00')],
      ['calendar-impossible writtenAtIso', (r) => (r.writtenAtIso = '2026-02-31T10:00:00Z')],
      ['non-string writtenAtIso', (r) => (r.writtenAtIso = 5)],
      ['padded reason', (r) => (r.reason = ` ${SECRET} `)],
      ['" reason " padded', (r) => (r.reason = ' reason ')],
      ['blank reason', (r) => (r.reason = '  ')],
      ['control-character reason', (r) => (r.reason = `${SECRET}\u0007`)],
      ['over-long reason', (r) => (r.reason = 'r'.repeat(257))],
      ['extra key', (r) => (r[SECRET] = 1)],
      ['missing reason', (r) => delete r.reason],
      ['missing scope', (r) => delete r.scope],
    ];
    for (const [title, mutate] of cases) {
      const marker = validMarker();
      mutate(marker);
      const read = readDrainMarkerRecord(marker, isProxy);
      expect(read, title).toEqual({ ok: false, error: 'invalid-record' });
      expect(JSON.stringify(read), title).not.toContain(SECRET);
    }
    expect(readOk({ ...validMarker(), reason: 'reason' }).reason).toBe('reason');
  });

  it('refuses null, undefined, a number, a string, a boolean and an array without throwing', () => {
    for (const value of [null, undefined, 42, 'str', true, [], [validMarker()], 1n, Symbol('s')]) {
      expect(readDrainMarkerRecord(value, isProxy).ok).toBe(false);
    }
    expect(readDrainMarkerRecord(null, isProxy)).toEqual({ ok: false, error: 'invalid-record' });
    expect(readDrainMarkerRecord(undefined, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
  });

  it('never invokes a throwing getter on a marker field', () => {
    let getterCalls = 0;
    for (const key of Object.keys(validMarker())) {
      const marker = validMarker();
      Object.defineProperty(marker, key, {
        get() {
          getterCalls += 1;
          throw new Error(SECRET);
        },
        enumerable: true,
        configurable: true,
      });
      const read = readDrainMarkerRecord(marker, isProxy);
      expect(read, key).toEqual({ ok: false, error: 'untrusted-input' });
      expect(JSON.stringify(read), key).not.toContain(SECRET);
    }
    expect(getterCalls).toBe(0);
  });

  it('refuses a Proxy whose traps throw and a throwing detector without throwing', () => {
    const throwing = new Proxy(validMarker(), {
      get() {
        throw new Error(SECRET);
      },
      ownKeys() {
        throw new Error(SECRET);
      },
      getPrototypeOf() {
        throw new Error(SECRET);
      },
      getOwnPropertyDescriptor() {
        throw new Error(SECRET);
      },
    });
    expect(readDrainMarkerRecord(throwing, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
    expect(
      readDrainMarkerRecord(validMarker(), () => {
        throw new Error(SECRET);
      }),
    ).toEqual({ ok: false, error: 'untrusted-input' });
  });

  it('refuses a transparent forwarding Proxy record without running any trap', () => {
    const { proxy, counter } = countingForwardingProxy(validMarker());
    expect(readDrainMarkerRecord(proxy, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
    expect(counter.trapCalls).toBe(0);
    expect(readOk(validMarker()).operationId).toBe(OPERATION_ID);
  });

  it('refuses a valid drain marker that carries an own __proto__ key', () => {
    expect(readDrainMarkerRecord(validMarker(), isProxy).ok).toBe(true);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const hostile = validMarker();
      Object.defineProperty(hostile, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      expect(Object.keys(hostile)).toContain(key);
      expect(readDrainMarkerRecord(hostile, isProxy), key).toEqual({ ok: false, error: 'invalid-record' });
    }

    const parsed = JSON.parse(`{"__proto__":"x",${JSON.stringify(validMarker()).slice(1)}`) as unknown;
    expect(readDrainMarkerRecord(parsed, isProxy)).toEqual({ ok: false, error: 'invalid-record' });
  });
});

describe('isDrainActive', () => {
  it('unknown is never treated as clear: true for draining and unknown, false only for clear', () => {
    const record = readOk(validMarker());
    const draining: DrainMarkerState = { state: 'draining', record };
    const unknown: DrainMarkerState = { state: 'unknown' };
    const clear: DrainMarkerState = { state: 'clear', record: null };
    expect(isDrainActive(draining)).toBe(true);
    expect(isDrainActive(unknown)).toBe(true);
    expect(isDrainActive(clear)).toBe(false);
  });
});
