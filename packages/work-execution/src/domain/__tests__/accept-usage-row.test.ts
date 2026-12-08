import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import {
  LANE_USAGE_LOG_ROW_KEYS,
  acceptUsageRow,
  parseLaneUsageLogRow,
  type LaneUsageLogRow,
} from '../lane-usage-log.js';

const isProxy: IsProxy = types.isProxy;

// Synthetic, deliberately non-credential fixture: it matches one legacy secret
// *shape* only. It is not a real token and is assembled from parts to say so.
const SECRET_SHAPED = ['ghp', '_0123456789abcdefghijklmn'].join('');

function validRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    runId: 'run-1',
    worktreeName: 'attempt-1',
    kind: 'initial',
    fixNumber: 0,
    outcome: 'done',
    stopReason: 'none',
    runnerKind: 'opencode',
    billing: 'metered',
    seatRole: null,
    model: 'openai/gpt-6-luna',
    agent: 'implementer',
    source: 'opencode-db',
    steps: 42,
    wallSeconds: 305,
    runnerMinutes: 6,
    tokensInput: 1000,
    tokensOutput: 200,
    tokensReasoning: 50,
    tokensCacheRead: 300,
    tokensCacheWrite: 400,
    costUsd: 0.1234,
    costBasis: 'metered',
    recordedAtIso: '2026-11-16T09:05:00.000Z',
    reason: null,
    ...overrides,
  };
}

function unknownRow(): Record<string, unknown> {
  return validRow({
    runId: null,
    worktreeName: null,
    outcome: null,
    stopReason: null,
    runnerKind: null,
    billing: 'unknown',
    model: null,
    agent: null,
    source: 'unavailable',
    steps: null,
    wallSeconds: null,
    runnerMinutes: null,
    tokensInput: null,
    tokensOutput: null,
    tokensReasoning: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: null,
    costBasis: 'unknown',
  });
}

const MALFORMED_ROW = { attemptId: 'attempt-1' };

function hostWrapper(row: unknown = validRow()): Record<string, unknown> {
  return { source: 'host', row };
}

const INVALID_INPUT = { ok: false, reason: 'invalid-input' } as const;
const INVALID_ROW = { ok: false, reason: 'invalid-row' } as const;
const SANDBOX_POSTED = { ok: false, reason: 'sandbox-posted' } as const;

/** A Proxy whose every trap records itself and throws, so any touch is visible. */
function recordingProxy(target: object): { proxy: object; calls: string[] } {
  const calls: string[] = [];
  const trap = (name: string) => () => {
    calls.push(name);
    throw new Error(`trap ${name} must not run`);
  };
  const proxy = new Proxy(target, {
    ownKeys: trap('ownKeys'),
    getOwnPropertyDescriptor: trap('getOwnPropertyDescriptor'),
    get: trap('get'),
    getPrototypeOf: trap('getPrototypeOf'),
    has: trap('has'),
    set: trap('set'),
    defineProperty: trap('defineProperty'),
    deleteProperty: trap('deleteProperty'),
    isExtensible: trap('isExtensible'),
  });
  return { proxy, calls };
}

/** An accessor property that records when it is read. */
function throwingGetterObject(): { value: Record<string, unknown>; reads: string[] } {
  const reads: string[] = [];
  const value: Record<string, unknown> = {};
  Object.defineProperty(value, 'source', {
    enumerable: true,
    get() {
      reads.push('source');
      throw new Error('getter must not run');
    },
  });
  Object.defineProperty(value, 'row', {
    enumerable: true,
    get() {
      reads.push('row');
      throw new Error('getter must not run');
    },
  });
  return { value, reads };
}

describe('acceptUsageRow: the fixtures', () => {
  it('uses fixture rows that parseLaneUsageLogRow itself accepts', () => {
    expect(parseLaneUsageLogRow(validRow())).not.toBeNull();
    expect(parseLaneUsageLogRow(unknownRow())).not.toBeNull();
    expect(parseLaneUsageLogRow(MALFORMED_ROW)).toBeNull();
    expect(Object.keys(validRow())).toEqual([...LANE_USAGE_LOG_ROW_KEYS]);
  });
});

describe('acceptUsageRow: acceptance and re-minting', () => {
  it('accepts a host wrapper and returns exactly the row it carried', () => {
    const result = acceptUsageRow(hostWrapper(), isProxy);
    expect(result).toEqual({ ok: true, row: validRow() });
  });

  it('accepts a host wrapper whose row is the all-null unavailable shape', () => {
    const result = acceptUsageRow(hostWrapper(unknownRow()), isProxy);
    expect(result).toEqual({ ok: true, row: unknownRow() });
  });

  it('accepts a host wrapper whichever order its two keys were inserted in', () => {
    const rowFirst = acceptUsageRow({ row: validRow(), source: 'host' }, isProxy);
    const sourceFirst = acceptUsageRow({ source: 'host', row: validRow() }, isProxy);
    expect(rowFirst).toEqual({ ok: true, row: validRow() });
    expect(sourceFirst).toEqual(rowFirst);
  });

  it('carries the submitted values, not a fixed row', () => {
    const result = acceptUsageRow(
      hostWrapper(validRow({ attemptId: 'attempt-77', fixNumber: 3, kind: 'fix', costUsd: 2.5 })),
      isProxy,
    );
    expect(result).toEqual({
      ok: true,
      row: validRow({ attemptId: 'attempt-77', fixNumber: 3, kind: 'fix', costUsd: 2.5 }),
    });
  });

  it('re-mints the row as a new object without returning the input row by reference', () => {
    const row = validRow();
    const result = acceptUsageRow(hostWrapper(row), isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.row).not.toBe(row);
    expect(Object.getPrototypeOf(result.row)).toBe(Object.prototype);
    expect(Object.keys(result.row)).toEqual([...LANE_USAGE_LOG_ROW_KEYS]);
  });

  it('does not mutate the input, and later mutation of the result or input does not leak across', () => {
    const row = validRow();
    const input = hostWrapper(row);
    const before = JSON.stringify(input);
    const result = acceptUsageRow(input, isProxy);
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(row)).toBe(false);
    if (!result.ok) {
      throw new Error('expected the host wrapper to be accepted');
    }
    (result.row as { attemptId: string }).attemptId = 'changed-after';
    expect(row.attemptId).toBe('attempt-1');
    row.workOrderId = 'changed-input';
    expect(result.row.workOrderId).toBe('wo-1');
  });

  it('accepts a deeply frozen input', () => {
    const row = Object.freeze(validRow());
    const input = Object.freeze({ row, source: 'host' });
    expect(acceptUsageRow(input, isProxy)).toEqual({ ok: true, row: validRow() });
  });

  it('accepts a null-prototype wrapper and row', () => {
    const row = Object.assign(Object.create(null) as Record<string, unknown>, validRow());
    const input = Object.assign(Object.create(null) as Record<string, unknown>, { row, source: 'host' });
    expect(acceptUsageRow(input, isProxy)).toEqual({ ok: true, row: validRow() });
  });

  it('returns a row typed as LaneUsageLogRow that serializes the same keys it was given', () => {
    const result = acceptUsageRow(hostWrapper(), isProxy);
    if (!result.ok) {
      throw new Error('expected the host wrapper to be accepted');
    }
    const row: LaneUsageLogRow = result.row;
    expect(parseLaneUsageLogRow(row)).toEqual(row);
  });
});

describe('acceptUsageRow: wrapper source decides before the row is looked at', () => {
  it('returns sandbox-posted for source=attempt regardless of key order or malformed row', () => {
    expect(acceptUsageRow({ source: 'attempt', row: MALFORMED_ROW }, isProxy)).toEqual(SANDBOX_POSTED);
    expect(acceptUsageRow({ row: MALFORMED_ROW, source: 'attempt' }, isProxy)).toEqual(SANDBOX_POSTED);
    expect(acceptUsageRow({ source: 'attempt', row: validRow() }, isProxy)).toEqual(SANDBOX_POSTED);
    expect(acceptUsageRow({ row: validRow(), source: 'attempt' }, isProxy)).toEqual(SANDBOX_POSTED);
    expect(acceptUsageRow({ source: 'attempt', row: null }, isProxy)).toEqual(SANDBOX_POSTED);
    expect(acceptUsageRow({ source: 'attempt', row: 42 }, isProxy)).toEqual(SANDBOX_POSTED);
  });

  it('returns invalid-input for unrecognized wrapper source such as opencode-db', () => {
    for (const source of ['opencode-db', 'opencode-api', 'unavailable', 'Host', 'HOST', ' host', '', null, 123, true, {}, []]) {
      expect(acceptUsageRow({ row: validRow(), source }, isProxy)).toEqual(INVALID_INPUT);
      expect(acceptUsageRow({ source, row: MALFORMED_ROW }, isProxy)).toEqual(INVALID_INPUT);
    }
  });

  it('returns invalid-input for missing or extra wrapper keys regardless of key order', () => {
    expect(acceptUsageRow({ row: MALFORMED_ROW, extra: 1, source: 'host' }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ extra: 1, source: 'host', row: MALFORMED_ROW }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow(), extra: 1 }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ row: validRow(), source: 'attempt', extra: 1 }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host' }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ row: validRow() }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'attempt' }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ row: validRow(), other: 'host' }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({}, isProxy)).toEqual(INVALID_INPUT);
  });

  it('returns invalid-row when wrapper is host-minted but row fails parseLaneUsageLogRow', () => {
    const missingKey = validRow();
    delete missingKey.attemptId;
    const cases: unknown[] = [
      MALFORMED_ROW,
      missingKey,
      { ...validRow(), extra: 1 },
      null,
      'row',
      42,
      [],
      [validRow()],
      validRow({ attemptId: 7 }),
      validRow({ fixNumber: '0' }),
      validRow({ costUsd: '0.1234' }),
      validRow({ schemaVersion: 2 }),
      validRow({ source: 'host' }),
      validRow({ source: 'attempt' }),
      validRow({ attemptId: SECRET_SHAPED }),
      validRow({ costBasis: 'plan-estimate' }),
      validRow({ costUsd: null, costBasis: 'metered' }),
      validRow({ reason: 'free text' }),
      validRow({ recordedAtIso: '2026-02-31T00:00:00.000Z' }),
      validRow({ recordedAtIso: 'yesterday' }),
      validRow({ attemptId: ['attempt-1'] }),
    ];
    for (const row of cases) {
      expect(acceptUsageRow({ source: 'host', row }, isProxy)).toEqual(INVALID_ROW);
      expect(acceptUsageRow({ row, source: 'host' }, isProxy)).toEqual(INVALID_ROW);
    }
  });

  it('returns invalid-input, not invalid-row, for an undefined row because the snapshot refuses undefined first', () => {
    expect(acceptUsageRow({ source: 'host', row: undefined }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'attempt', row: undefined }, isProxy)).toEqual(INVALID_INPUT);
  });
});

describe('acceptUsageRow: hostile input is refused with a typed result, never a throw', () => {
  it('refuses null, undefined, and primitive inputs as invalid-input', () => {
    const inputs: unknown[] = [
      null, undefined, 0, 42, NaN, Infinity, -0, '', 'host', true, false, 10n, Symbol('host'),
      () => hostWrapper(), function named() { return hostWrapper(); },
    ];
    for (const input of inputs) {
      expect(() => acceptUsageRow(input, isProxy)).not.toThrow();
      expect(acceptUsageRow(input, isProxy)).toEqual(INVALID_INPUT);
    }
  });

  it('refuses arrays and non-plain prototypes as invalid-input', () => {
    class Wrapper {
      source = 'host';
      row = validRow();
    }
    const inherited = Object.create({ source: 'host', row: validRow() }) as object;
    expect(acceptUsageRow([], isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow([hostWrapper()], isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(['host', validRow()], isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(new Wrapper(), isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(inherited, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(new Map([['source', 'host']]), isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: new Wrapper() }, isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses wrong primitive types at wrapper level and inside row', () => {
    expect(acceptUsageRow({ source: 1, row: validRow() }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: 'not a row' }, isProxy)).toEqual(INVALID_ROW);
    expect(acceptUsageRow({ source: 'host', row: 7 }, isProxy)).toEqual(INVALID_ROW);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: 1 }) }, isProxy)).toEqual(INVALID_ROW);
    expect(acceptUsageRow({ source: 'host', row: validRow({ steps: '42' }) }, isProxy)).toEqual(INVALID_ROW);
    expect(acceptUsageRow({ source: 'host', row: validRow({ steps: NaN }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow({ steps: 10n }) }, isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses throwing getters without invoking any getter', () => {
    const { value, reads } = throwingGetterObject();
    expect(() => acceptUsageRow(value, isProxy)).not.toThrow();
    expect(acceptUsageRow(value, isProxy)).toEqual(INVALID_INPUT);
    expect(reads).toEqual([]);

    const nested = throwingGetterObject();
    const row = validRow();
    Object.defineProperty(row, 'attemptId', {
      enumerable: true,
      get() {
        nested.reads.push('attemptId');
        throw new Error('getter must not run');
      },
    });
    expect(acceptUsageRow({ source: 'host', row }, isProxy)).toEqual(INVALID_INPUT);
    expect(nested.reads).toEqual([]);

    const arrayWithGetter: unknown[] = [];
    Object.defineProperty(arrayWithGetter, 0, {
      enumerable: true,
      get() {
        nested.reads.push('0');
        throw new Error('getter must not run');
      },
    });
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: arrayWithGetter }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(nested.reads).toEqual([]);
  });

  it('refuses throwing getters, non-enumerables, symbol keys, and prototype-polluting keys without invoking getters', () => {
    let reads = 0;
    const withGetter = hostWrapper();
    Object.defineProperty(withGetter, 'extra', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(acceptUsageRow(withGetter, isProxy)).toEqual(INVALID_INPUT);

    const nonEnumerable = hostWrapper();
    Object.defineProperty(nonEnumerable, 'hidden', { enumerable: false, value: 1 });
    expect(acceptUsageRow(nonEnumerable, isProxy)).toEqual(INVALID_INPUT);

    const hiddenSource: Record<string, unknown> = { row: validRow() };
    Object.defineProperty(hiddenSource, 'source', { enumerable: false, value: 'host' });
    expect(acceptUsageRow(hiddenSource, isProxy)).toEqual(INVALID_INPUT);

    const rowWithHidden = validRow();
    Object.defineProperty(rowWithHidden, 'attemptId', { enumerable: false, value: 'attempt-1' });
    expect(acceptUsageRow(hostWrapper(rowWithHidden), isProxy)).toEqual(INVALID_INPUT);

    const withSymbol = { ...hostWrapper(), [Symbol('extra')]: 1 };
    expect(acceptUsageRow(withSymbol, isProxy)).toEqual(INVALID_INPUT);
    const rowWithSymbol = { ...validRow(), [Symbol('extra')]: 1 };
    expect(acceptUsageRow(hostWrapper(rowWithSymbol), isProxy)).toEqual(INVALID_INPUT);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = JSON.parse(`{"source":"host","row":${JSON.stringify(validRow())},"${key}":{"polluted":true}}`) as unknown;
      expect(acceptUsageRow(polluted, isProxy)).toEqual(INVALID_INPUT);

      const pollutedAttempt = JSON.parse(`{"source":"attempt","row":{},"${key}":{"polluted":true}}`) as unknown;
      expect(acceptUsageRow(pollutedAttempt, isProxy)).toEqual(INVALID_INPUT);

      const pollutedRow = JSON.parse(
        `{"source":"host","row":${JSON.stringify({ ...validRow(), [key]: { polluted: true } })}}`,
      ) as unknown;
      expect(acceptUsageRow(pollutedRow, isProxy)).toEqual(INVALID_ROW);

      const swappedRowKey = { ...validRow() } as Record<string, unknown>;
      delete swappedRowKey.reason;
      Object.defineProperty(swappedRowKey, key, { enumerable: true, writable: true, configurable: true, value: null });
      expect(acceptUsageRow(hostWrapper(swappedRowKey), isProxy)).toEqual(INVALID_ROW);
    }
    expect(reads).toBe(0);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('refuses sparse arrays and enormous-length arrays', () => {
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: sparse }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: new Array(3) }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: new Array(2 ** 32 - 1) }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: new Array(100_001) }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'attempt', row: new Array(2 ** 32 - 1) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: new Array(100_001) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(new Array(2 ** 32 - 1), isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow(new Array(100_001), isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses a dense array one past maxArrayLength and an array carrying an extra property', () => {
    const dense = Array.from({ length: 1025 }, (_, index) => index);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: dense }) }, isProxy)).toEqual(INVALID_INPUT);
    const extra = Object.assign(['a'], { note: 'x' });
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: extra }) }, isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses array-like objects with a lying or enormous length without throwing', () => {
    for (const length of [2 ** 32 - 1, 100_001, 1, -1, 1.5]) {
      const arrayLike = { length, 0: 'a' };
      expect(acceptUsageRow(arrayLike, isProxy)).toEqual(INVALID_INPUT);
      expect(acceptUsageRow({ source: 'attempt', row: arrayLike }, isProxy)).toEqual(SANDBOX_POSTED);
      expect(acceptUsageRow({ source: 'host', row: arrayLike }, isProxy)).toEqual(INVALID_ROW);
      expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: arrayLike }) }, isProxy)).toEqual(INVALID_ROW);
    }
    const lying = ['a'];
    Object.defineProperty(lying, 'length', { value: 100_001 });
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: lying }) }, isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses over-wide, over-deep, and over-long input as invalid-input within the bounded walk', () => {
    const wide: Record<string, unknown> = {};
    for (let index = 0; index < 20_000; index += 1) {
      wide[`k${index}`] = index;
    }
    expect(acceptUsageRow(wide, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: wide }, isProxy)).toEqual(INVALID_INPUT);

    const justOver: Record<string, unknown> = {};
    for (let index = 0; index < 129; index += 1) {
      justOver[`k${index}`] = index;
    }
    expect(acceptUsageRow({ source: 'host', row: justOver }, isProxy)).toEqual(INVALID_INPUT);

    let deep: unknown = 'leaf';
    for (let index = 0; index < 40; index += 1) {
      deep = { next: deep };
    }
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: deep }) }, isProxy)).toEqual(INVALID_INPUT);

    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: 'a'.repeat(20_000) }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: 'a'.repeat(129) }) }, isProxy)).toEqual(INVALID_ROW);
  });

  it('refuses a cyclic input as invalid-input', () => {
    const cyclic = hostWrapper(validRow());
    (cyclic.row as Record<string, unknown>).attemptId = cyclic;
    expect(acceptUsageRow(cyclic, isProxy)).toEqual(INVALID_INPUT);
  });

  it('refuses a non-revoked Proxy wrapping a valid host wrapper with zero traps invoked', () => {
    const { proxy, calls } = recordingProxy(hostWrapper());
    expect(() => acceptUsageRow(proxy, isProxy)).not.toThrow();
    expect(acceptUsageRow(proxy, isProxy)).toEqual(INVALID_INPUT);
    expect(calls).toEqual([]);
  });

  it('refuses a Proxy nested in the wrapper or the row with zero traps invoked', () => {
    const nestedRow = recordingProxy(validRow());
    expect(acceptUsageRow({ source: 'host', row: nestedRow.proxy }, isProxy)).toEqual(INVALID_INPUT);
    expect(acceptUsageRow({ source: 'attempt', row: nestedRow.proxy }, isProxy)).toEqual(INVALID_INPUT);
    expect(nestedRow.calls).toEqual([]);

    const nestedValue = recordingProxy({ inner: 1 });
    expect(acceptUsageRow({ source: 'host', row: validRow({ attemptId: nestedValue.proxy }) }, isProxy)).toEqual(INVALID_INPUT);
    expect(nestedValue.calls).toEqual([]);

    const nestedSource = recordingProxy(['host']);
    expect(acceptUsageRow({ source: nestedSource.proxy, row: validRow() }, isProxy)).toEqual(INVALID_INPUT);
    expect(nestedSource.calls).toEqual([]);
  });

  it('refuses a revoked Proxy without throwing', () => {
    const { proxy, revoke } = Proxy.revocable(hostWrapper(), {});
    revoke();
    expect(() => acceptUsageRow(proxy, isProxy)).not.toThrow();
    expect(acceptUsageRow(proxy, isProxy)).toEqual(INVALID_INPUT);

    const nested = Proxy.revocable(validRow(), {});
    nested.revoke();
    expect(() => acceptUsageRow({ source: 'host', row: nested.proxy }, isProxy)).not.toThrow();
    expect(acceptUsageRow({ source: 'host', row: nested.proxy }, isProxy)).toEqual(INVALID_INPUT);
  });

  it('asks the supplied detector about the input, and refuses when it flags a value', () => {
    const seen: unknown[] = [];
    const input = hostWrapper();
    const spy: IsProxy = (value) => {
      seen.push(value);
      return false;
    };
    expect(acceptUsageRow(input, spy)).toEqual({ ok: true, row: validRow() });
    expect(seen[0]).toBe(input);
    expect(seen.length).toBeGreaterThan(1);

    const flagAll: IsProxy = () => true;
    expect(acceptUsageRow(hostWrapper(), flagAll)).toEqual(INVALID_INPUT);

    const flagRow: IsProxy = (value) => typeof value === 'object' && value !== null && 'attemptId' in value;
    expect(acceptUsageRow(hostWrapper(), flagRow)).toEqual(INVALID_INPUT);
  });

  it('refuses when the detector throws', () => {
    const throwing: IsProxy = () => {
      throw new Error('detector failed');
    };
    expect(() => acceptUsageRow(hostWrapper(), throwing)).not.toThrow();
    expect(acceptUsageRow(hostWrapper(), throwing)).toEqual(INVALID_INPUT);
  });

  it('returns invalid-input without touching input when isProxy is omitted or not a function', () => {
    const { proxy, calls } = recordingProxy(hostWrapper());
    const { value, reads } = throwingGetterObject();
    const detectors: unknown[] = [undefined, null, 'isProxy', 1, {}, [], true];
    for (const detector of detectors) {
      const bad = detector as IsProxy;
      expect(() => acceptUsageRow(proxy, bad)).not.toThrow();
      expect(acceptUsageRow(proxy, bad)).toEqual(INVALID_INPUT);
      expect(acceptUsageRow(value, bad)).toEqual(INVALID_INPUT);
      // A perfectly good wrapper is refused too: no detector means no trust.
      expect(acceptUsageRow(hostWrapper(), bad)).toEqual(INVALID_INPUT);
    }
    expect((acceptUsageRow as unknown as (input: unknown) => unknown)(hostWrapper())).toEqual(INVALID_INPUT);
    expect(calls).toEqual([]);
    expect(reads).toEqual([]);
  });
});
