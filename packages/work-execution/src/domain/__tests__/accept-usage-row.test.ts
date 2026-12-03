/**
 * FC10B tests for `acceptUsageRow`: only the wrapper `source === 'host'` is
 * accepted, anything else refuses with `sandbox-posted`, and an accepted row
 * is re-minted as a new host-owned object. Every refusal is the typed reason,
 * no getter ever runs, and no rejected value is echoed. Hostile-input rule:
 * each test states what it asserts and its body proves it.
 */

import { describe, expect, it } from 'vitest';

import { acceptUsageRow } from '../lane-usage-log.js';

/** A revoked Proxy throws on every trap, including [[GetPrototypeOf]]. */
function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function validRow(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    attemptId: 'att-1',
    workOrderId: 'wo-1',
    runId: 'run-1',
    worktreeName: 'wt-1',
    kind: 'initial',
    fixNumber: 0,
    outcome: null,
    stopReason: null,
    runnerKind: 'opencode',
    billing: 'metered',
    seatRole: null,
    model: null,
    agent: 'agent-1',
    source: 'opencode-db',
    steps: 3,
    wallSeconds: 12.5,
    runnerMinutes: 1,
    tokensInput: 100,
    tokensOutput: 50,
    tokensReasoning: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: 0.01,
    costBasis: 'metered',
    recordedAtIso: '2026-11-26T00:00:00.000Z',
    reason: null,
  };
}

function hostInput(row: unknown): { readonly row: unknown; readonly source: 'host' } {
  return { row, source: 'host' };
}

describe('acceptUsageRow', () => {
  it('accepts wrapper source host with a valid usage row and returns ok true', () => {
    const row = validRow();
    const result = acceptUsageRow(hostInput(row));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.row).toEqual(row);
    expect(result.row.source).toBe('opencode-db');
  });

  it('re-mints a new row object distinct from the caller row', () => {
    const row = validRow();
    const input = hostInput(row);
    const result = acceptUsageRow(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.row).not.toBe(row);
    expect(result.row).not.toBe((input as { row: unknown }).row);
    row.attemptId = 'att-mutated-after';
    row.steps = 999;
    expect(result.row.attemptId).toBe('att-1');
    expect(result.row.steps).toBe(3);
  });

  it('refuses null, undefined, primitives, arrays, array-likes, and non-plain input objects with invalid-input', () => {
    for (const bad of [
      null,
      undefined,
      7,
      'x',
      true,
      [],
      [1, 2],
      { length: 2, 0: 'a', 1: 'b' },
      () => 1,
      new (class {})(),
      Object.setPrototypeOf({}, null),
    ]) {
      expect(acceptUsageRow(bad)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('refuses an enormous-length array, an array-like with a huge length, and a sparse array without enumeration', () => {
    const huge: unknown[] = [];
    Object.defineProperty(huge, 'length', { value: 2 ** 31 });
    let ownKeysReached = false;
    const hugeProxy = new Proxy(huge, {
      ownKeys() {
        ownKeysReached = true;
        throw new Error('ownKeys must never be reached past the O(1) length pre-gate');
      },
    });
    expect(acceptUsageRow(huge)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(acceptUsageRow(hugeProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(ownKeysReached).toBe(false);

    const sparse: unknown[] = [1, 2, 3];
    delete sparse[1];
    expect(acceptUsageRow(sparse)).toEqual({ ok: false, reason: 'invalid-input' });

    // A sparse array nested inside `row` maps the row subtree to invalid-row.
    const rowSparse = validRow();
    rowSparse.reason = sparse;
    expect(acceptUsageRow(hostInput(rowSparse))).toEqual({ ok: false, reason: 'invalid-row' });
  });

  it('refuses getter-bearing, Proxy-detected, and revoked-Proxy input without invoking getters', () => {
    let getterRuns = 0;
    const withGetter = Object.defineProperty({}, 'row', {
      get() {
        getterRuns += 1;
        return validRow();
      },
      enumerable: true,
      configurable: true,
    });
    (withGetter as Record<string, unknown>).source = 'host';
    expect(acceptUsageRow(withGetter)).toEqual({ ok: false, reason: 'invalid-row' });
    expect(getterRuns).toBe(0);

    // A getter on the `source` leaf (not the row subtree) is an input-shape refusal.
    let sourceGetterRuns = 0;
    const withSourceGetter = Object.defineProperty({}, 'source', {
      get() {
        sourceGetterRuns += 1;
        return 'host';
      },
      enumerable: true,
      configurable: true,
    });
    (withSourceGetter as Record<string, unknown>).row = validRow();
    expect(acceptUsageRow(withSourceGetter)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(sourceGetterRuns).toBe(0);

    const proxyInput = hostInput(validRow());
    const detectProxy = (value: unknown): boolean => value === proxyInput;
    expect(acceptUsageRow(proxyInput, detectProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    expect(acceptUsageRow(revokedProxy())).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses missing keys, extra keys, symbol keys, and prototype-polluting keys on input with invalid-input', () => {
    expect(acceptUsageRow({ row: validRow() })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(acceptUsageRow({ source: 'host' })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(acceptUsageRow({ row: validRow(), source: 'host', extra: 1 })).toEqual({ ok: false, reason: 'invalid-input' });

    const symbolKey = Symbol('extra');
    const withSymbol: Record<PropertyKey, unknown> = hostInput(validRow());
    withSymbol[symbolKey] = 1;
    expect(acceptUsageRow(withSymbol)).toEqual({ ok: false, reason: 'invalid-input' });

    const polluting: Record<string, unknown> = { row: validRow(), source: 'host' };
    Object.defineProperty(polluting, '__proto__', { value: {}, enumerable: true, configurable: true });
    expect(acceptUsageRow(polluting)).toEqual({ ok: false, reason: 'invalid-input' });

    // A non-enumerable wrapper key is refused, not silently skipped.
    const hidden: Record<string, unknown> = { row: validRow() };
    Object.defineProperty(hidden, 'source', { value: 'host', enumerable: false, configurable: true });
    expect(acceptUsageRow(hidden)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses wrapper source attempt with sandbox-posted', () => {
    expect(acceptUsageRow({ row: validRow(), source: 'attempt' })).toEqual({
      ok: false,
      reason: 'sandbox-posted',
    });
  });

  it('refuses unknown, row-level, or non-string wrapper source values with sandbox-posted', () => {
    for (const source of ['opencode-db', 'opencode-api', 'unavailable', 'sandbox', '', 'HOST', null, 123, {}, [], true]) {
      expect(acceptUsageRow({ row: validRow(), source })).toEqual({ ok: false, reason: 'sandbox-posted' });
    }
    // `undefined` wrapper source (unsupported-type at the source leaf).
    expect(acceptUsageRow({ row: validRow(), source: undefined })).toEqual({
      ok: false,
      reason: 'sandbox-posted',
    });
    // A hostile value nested under `source` maps to sandbox-posted too.
    expect(acceptUsageRow({ row: validRow(), source: { nested: true } })).toEqual({
      ok: false,
      reason: 'sandbox-posted',
    });
  });

  it('refuses null, non-plain, getter-bearing, Proxy-detected, and revoked-Proxy row values with invalid-row', () => {
    let rowGetterRuns = 0;
    const getterRow = Object.defineProperty({}, 'attemptId', {
      get() {
        rowGetterRuns += 1;
        return 'att-1';
      },
      enumerable: true,
      configurable: true,
    });
    for (const bad of [null, undefined, 7, 'x', [], [validRow()], getterRow, new (class {})()]) {
      expect(acceptUsageRow(hostInput(bad))).toEqual({ ok: false, reason: 'invalid-row' });
    }
    expect(rowGetterRuns).toBe(0);

    const proxyRow = new Proxy(validRow(), {});
    expect(acceptUsageRow(hostInput(proxyRow), (value) => value === proxyRow)).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    expect(acceptUsageRow(hostInput(revokedProxy()))).toEqual({ ok: false, reason: 'invalid-row' });
  });

  it('refuses row with extra keys, missing keys, prototype-polluting keys, or invalid field values with invalid-row', () => {
    const extra = validRow();
    (extra as Record<string, unknown>).extra = 1;
    expect(acceptUsageRow(hostInput(extra))).toEqual({ ok: false, reason: 'invalid-row' });

    const missing = validRow();
    delete missing.attemptId;
    expect(acceptUsageRow(hostInput(missing))).toEqual({ ok: false, reason: 'invalid-row' });

    const polluting = validRow();
    Object.defineProperty(polluting, '__proto__', { value: {}, enumerable: true, configurable: true });
    expect(acceptUsageRow(hostInput(polluting))).toEqual({ ok: false, reason: 'invalid-row' });

    const nonEnum = validRow();
    Object.defineProperty(nonEnum, 'attemptId', { value: 'att-hidden', enumerable: false, configurable: true });
    expect(acceptUsageRow(hostInput(nonEnum))).toEqual({ ok: false, reason: 'invalid-row' });

    // row.source 'host' is not a row-level source (provenance is wrapper-level only).
    const rowHostSource = validRow();
    rowHostSource.source = 'host';
    expect(acceptUsageRow(hostInput(rowHostSource))).toEqual({ ok: false, reason: 'invalid-row' });

    const badFields = [
      { attemptId: 'has space' },
      { schemaVersion: 2 },
      { fixNumber: -1 },
      { costUsd: Number.NaN },
      { recordedAtIso: '2026-11-26' },
      { reason: 'not null' },
      { costBasis: 'made-up' },
    ];
    for (const patch of badFields) {
      const bad = { ...validRow(), ...patch };
      expect(acceptUsageRow(hostInput(bad))).toEqual({ ok: false, reason: 'invalid-row' });
    }
  });
});
