/**
 * FC10B hostile-input and behaviour tests for `acceptUsageRow`: the
 * host-minted-only doorway for `LaneUsageLogRow`. Every refusal is the typed
 * reason — never a throw, never an echo of the rejected value — and an
 * unknown state is never an implicit pass.
 */

import { describe, expect, it } from 'vitest';

import { LANE_USAGE_LOG_ROW_KEYS, acceptUsageRow } from '../lane-usage-log.js';

/** A revoked Proxy throws on every trap, including [[GetPrototypeOf]]. */
function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/** A deterministic, fully valid row as a plain mutable object. */
function validRow(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    attemptId: 'att-1',
    workOrderId: 'wo-1',
    runId: null,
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
    tokensReasoning: 0,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: 0.25,
    costBasis: 'metered',
    recordedAtIso: '2026-12-01T00:00:00.000Z',
    reason: null,
  };
}

/** The only accepted wrapper shape: exactly `{ row, source: 'host' }`. */
function hostWrapper(): Record<string, unknown> {
  return { row: validRow(), source: 'host' };
}

describe('acceptUsageRow', () => {
  it('accepts wrapper source host with a valid usage row and returns ok true', () => {
    const result = acceptUsageRow(hostWrapper());
    expect(result).toEqual({ ok: true, row: validRow() });
    if (result.ok) {
      expect(Object.keys(result.row).sort()).toEqual([...LANE_USAGE_LOG_ROW_KEYS].sort());
      expect(result.row.source).toBe('opencode-db');
    }
  });

  it('re-mints a new row object distinct from the caller row', () => {
    const row = validRow();
    const wrapper = { row, source: 'host' };
    const result = acceptUsageRow(wrapper);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.row).not.toBe(row);
      expect(result.row).not.toBe(wrapper.row);
      // Mutating the caller's row afterwards cannot reach the minted row.
      (row as Record<string, unknown>).attemptId = 'att-mutated';
      expect(result.row.attemptId).toBe('att-1');
      // A second call mints another fresh object.
      const second = acceptUsageRow(wrapper);
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.row).not.toBe(result.row);
      }
    }
  });

  it('refuses null, undefined, primitives, arrays, array-likes, and non-plain input objects with invalid-input', () => {
    for (const bad of [
      null,
      undefined,
      7,
      'x',
      true,
      [],
      [hostWrapper()],
      { length: 1, 0: 'a' },
      new (class {})(),
      () => 1,
    ]) {
      expect(acceptUsageRow(bad)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('refuses enormous-length, sparse, and holey array inputs with invalid-input', () => {
    // An enormous array length is refused by the O(1) length pre-gate,
    // before any key enumeration or allocation of its elements.
    expect(acceptUsageRow(new Array(2 ** 24))).toEqual({ ok: false, reason: 'invalid-input' });
    // An enormous-length array-like object survives the snapshot (it is a
    // plain record) and is refused by the exact-key read, still O(keys).
    expect(acceptUsageRow({ length: Number.MAX_SAFE_INTEGER, 0: 'a' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A sparse array is refused for its length bound here (maxArrayLength 0),
    // without walking its holes.
    const sparse = new Array(4);
    sparse[0] = 1;
    sparse[3] = 1;
    expect(acceptUsageRow(sparse)).toEqual({ ok: false, reason: 'invalid-input' });
    // A sparse array in the row half is refused as the row.
    const sparseRow = new Array(4);
    sparseRow[0] = 1;
    expect(acceptUsageRow({ row: sparseRow, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
  });

  it('refuses non-enumerable keys on the wrapper and inside the row with typed refusals', () => {
    // A non-enumerable `source` key is wrapper malformation, not a posted value.
    const hiddenSource = { row: validRow() };
    Object.defineProperty(hiddenSource, 'source', {
      value: 'host',
      enumerable: false,
      configurable: true,
    });
    expect(acceptUsageRow(hiddenSource)).toEqual({ ok: false, reason: 'invalid-input' });
    // A non-enumerable `row` key is refused as the row half.
    const hiddenRow = { source: 'host' } as Record<string, unknown>;
    Object.defineProperty(hiddenRow, 'row', {
      value: validRow(),
      enumerable: false,
      configurable: true,
    });
    expect(acceptUsageRow(hiddenRow)).toEqual({ ok: false, reason: 'invalid-row' });
    // A non-enumerable extra key on the wrapper is an unexpected key.
    const hiddenExtra = hostWrapper();
    Object.defineProperty(hiddenExtra, 'extra', {
      value: 1,
      enumerable: false,
      configurable: true,
    });
    expect(acceptUsageRow(hiddenExtra)).toEqual({ ok: false, reason: 'invalid-input' });
    // A non-enumerable field inside the row is refused as the row half, and
    // its getter-bearing sibling case is covered by the descriptor reads.
    const hiddenField = validRow();
    Object.defineProperty(hiddenField, 'attemptId', {
      value: 'att-1',
      enumerable: false,
      configurable: true,
    });
    expect(acceptUsageRow({ row: hiddenField, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
  });

  it('refuses getter-bearing, Proxy-detected, and revoked-Proxy input without invoking getters', () => {
    let getterRuns = 0;
    const getterWrapper = Object.defineProperty(hostWrapper(), 'source', {
      get() {
        getterRuns += 1;
        return 'host';
      },
      enumerable: true,
      configurable: true,
    });
    expect(acceptUsageRow(getterWrapper)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterRuns).toBe(0);

    // A detector that flags the root refuses before any reflection read.
    expect(acceptUsageRow(hostWrapper(), () => true)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    // A detector that throws is a typed refusal, never an escape.
    expect(
      acceptUsageRow(hostWrapper(), () => {
        throw new Error('the detector must be contained');
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // A revoked Proxy that slips past the detector throws internally and is
    // mapped to the typed refusal, never a throw out of the function.
    expect(acceptUsageRow(revokedProxy(), () => false)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses missing keys, extra keys, symbol keys, and prototype-polluting keys on input with invalid-input', () => {
    // Missing `source`.
    expect(acceptUsageRow({ row: validRow() })).toEqual({ ok: false, reason: 'invalid-input' });
    // Missing `row`.
    expect(acceptUsageRow({ source: 'host' })).toEqual({ ok: false, reason: 'invalid-input' });
    // Extra key alongside the exact two.
    expect(acceptUsageRow({ ...hostWrapper(), extra: 1 })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A symbol key on the wrapper.
    const symbolKeyed = hostWrapper();
    (symbolKeyed as Record<string | symbol, unknown>)[Symbol.for('extra')] = 1;
    expect(acceptUsageRow(symbolKeyed)).toEqual({ ok: false, reason: 'invalid-input' });
    // An own enumerable `__proto__` key is data to the snapshot and still refused.
    const protoKeyed = hostWrapper();
    Object.defineProperty(protoKeyed, '__proto__', {
      value: { injected: 1 },
      enumerable: true,
      configurable: true,
    });
    expect(acceptUsageRow(protoKeyed)).toEqual({ ok: false, reason: 'invalid-input' });
    // A polluting `constructor` key is not one of the exact two keys.
    const constructorKeyed = hostWrapper();
    Object.defineProperty(constructorKeyed, 'constructor', {
      value: 1,
      enumerable: true,
      configurable: true,
    });
    expect(acceptUsageRow(constructorKeyed)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses wrapper source attempt with sandbox-posted', () => {
    expect(acceptUsageRow({ row: validRow(), source: 'attempt' })).toEqual({
      ok: false,
      reason: 'sandbox-posted',
    });
  });

  it('refuses unknown, row-level, or non-string wrapper source values with sandbox-posted', () => {
    for (const bad of ['opencode-db', 'opencode-api', 'unavailable', 'sandbox', '', null, undefined, 123, {}]) {
      expect(acceptUsageRow({ row: validRow(), source: bad })).toEqual({
        ok: false,
        reason: 'sandbox-posted',
      });
    }
  });

  it('refuses null, non-plain, getter-bearing, Proxy-detected, and revoked-Proxy row values with invalid-row', () => {
    for (const bad of [null, undefined, 7, 'x', true, [], new (class {})()]) {
      expect(acceptUsageRow({ row: bad, source: 'host' })).toEqual({
        ok: false,
        reason: 'invalid-row',
      });
    }
    // A getter inside the row is detected by descriptor and never run.
    let getterRuns = 0;
    const getterRow = Object.defineProperty(validRow(), 'attemptId', {
      get() {
        getterRuns += 1;
        return 'att-1';
      },
      enumerable: true,
      configurable: true,
    });
    expect(acceptUsageRow({ row: getterRow, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    expect(getterRuns).toBe(0);
    // A detector that flags the row value refuses the row half only.
    const row = validRow();
    expect(acceptUsageRow({ row, source: 'host' }, (value) => value === row)).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // A revoked Proxy as the row is a typed refusal, never a throw.
    expect(acceptUsageRow({ row: revokedProxy(), source: 'host' }, () => false)).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
  });

  it('refuses row with extra keys, missing keys, prototype-polluting keys, or invalid field values with invalid-row', () => {
    // Extra key: 28 own enumerable string keys exceed maxKeys and the exact schema.
    const extraKeyed = validRow();
    (extraKeyed as Record<string, unknown>).extra = 1;
    expect(acceptUsageRow({ row: extraKeyed, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // Missing key.
    const missingKeyed = validRow();
    delete missingKeyed.attemptId;
    expect(acceptUsageRow({ row: missingKeyed, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // Own enumerable `__proto__` key on the row.
    const protoKeyed = validRow();
    Object.defineProperty(protoKeyed, '__proto__', {
      value: { injected: 1 },
      enumerable: true,
      configurable: true,
    });
    expect(acceptUsageRow({ row: protoKeyed, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // `row.source: 'host'` is a wrapper-level value, never a row-level one.
    const rowSourceHost = validRow();
    rowSourceHost.source = 'host';
    expect(acceptUsageRow({ row: rowSourceHost, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // Invalid field values: a wrong schemaVersion and an over-long string.
    const wrongSchema = validRow();
    wrongSchema.schemaVersion = 2;
    expect(acceptUsageRow({ row: wrongSchema, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    const overLong = validRow();
    overLong.attemptId = 'a'.repeat(513);
    expect(acceptUsageRow({ row: overLong, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
    // A nested object inside the row exceeds maxDepth and is refused.
    const nested = validRow();
    nested.runId = { deep: 1 };
    expect(acceptUsageRow({ row: nested, source: 'host' })).toEqual({
      ok: false,
      reason: 'invalid-row',
    });
  });
});
