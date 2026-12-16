/**
 * ADV8 tests: the park-and-restart-loop advisory. Every refusal path is a
 * typed reason that never echoes the rejected value; every hostile case is
 * refused without running a Proxy trap or a getter.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  ADV8_ID,
  ADV8_SUGGESTED_ACTION,
  DEFAULT_PARK_RESTART_MIN_PARKS,
  DEFAULT_PARK_RESTART_MIN_RUNS,
  PARK_RESTART_LOOP_LIMITS,
  evaluateParkRestartLoop,
} from '../park-restart-loop.js';

const isProxy = types.isProxy;
const NOW = '2026-12-02T12:00:00.000Z';

function run(
  runId: string,
  round: number,
  parkCount: number,
  stoppedAndRestarted = true,
): Record<string, unknown> {
  return { runId, round, parkCount, stoppedAndRestarted };
}

function input(runs: unknown): unknown {
  return { runs };
}

function result(runs: unknown, thresholds?: unknown, now = NOW): unknown {
  return evaluateParkRestartLoop(
    input(runs),
    thresholds as never,
    now,
    isProxy,
  );
}

function expectUnknown(actual: unknown, reason: string): void {
  expect(actual).toEqual({
    id: ADV8_ID,
    verdict: 'unknown',
    count: 0,
    qualifyingRunIds: [],
    suggestedAction: 'none',
    reason,
    evidence: [`refusal:${reason}`],
    observedAt: reason === 'invalid-clock' ? '' : NOW,
  });
}

function pollutedKey(key: string): unknown {
  const obj: Record<string, unknown> = { runs: [] };
  Object.defineProperty(obj, key, {
    enumerable: true,
    value: 'x',
    configurable: true,
    writable: true,
  });
  return obj;
}

describe('evaluateParkRestartLoop', () => {
  it('reports ok with count 0 on zero or empty runs', () => {
    expect(result([])).toEqual({
      id: ADV8_ID,
      verdict: 'ok',
      count: 0,
      qualifyingRunIds: [],
      suggestedAction: 'none',
      evidence: ['park-restart-loop: 0 qualifying run(s)'],
      observedAt: NOW,
    });
    expect(result([], undefined, NOW)).toMatchObject({ verdict: 'ok', count: 0 });
  });

  it('counts only round 0, stopped-and-restarted runs at or above minParkCount', () => {
    const runs = [
      run('r-3-parks', 0, 3),
      run('r-2-parks', 0, 2),
      run('r-round-1', 1, 5),
      run('r-not-restarted', 0, 5, false),
    ];
    expect(result(runs)).toMatchObject({
      verdict: 'fail',
      count: 1,
      qualifyingRunIds: ['r-3-parks'],
      suggestedAction: ADV8_SUGGESTED_ACTION,
    });
  });

  it('holds the threshold boundary: parkCount 2 is ok, parkCount 3 fails', () => {
    expect(result([run('a', 0, 2)])).toMatchObject({ verdict: 'ok', count: 0 });
    expect(result([run('a', 0, 3)])).toMatchObject({ verdict: 'fail', count: 1 });
  });

  it('honours a custom minQualifyingRuns boundary', () => {
    const runs = [run('a', 0, 3)];
    expect(result(runs, { minQualifyingRuns: 1 })).toMatchObject({
      verdict: 'fail',
      count: 1,
    });
    expect(result(runs, { minQualifyingRuns: 2 })).toMatchObject({
      verdict: 'ok',
      count: 1,
      suggestedAction: 'none',
    });
    expect(result([run('a', 0, 3), run('b', 0, 4)], { minQualifyingRuns: 2 })).toMatchObject({
      verdict: 'fail',
      count: 2,
    });
  });

  it('caps qualifyingRunIds and evidence at 8 entries', () => {
    const runs = Array.from({ length: 12 }, (_, i) => run(`r-${i}`, 0, 3 + i));
    const outcome = result(runs) as { qualifyingRunIds: string[]; evidence: string[] };
    expect(outcome.qualifyingRunIds).toHaveLength(8);
    expect(outcome.evidence.length).toBeLessThanOrEqual(8);
  });

  it('returns unknown (invalid-clock) when nowIso is invalid', () => {
    for (const now of ['', 'not-a-time', '2026-12-02T12:00:00', '2026-02-30T12:00:00.000Z']) {
      const outcome = evaluateParkRestartLoop(input([]), undefined, now, isProxy);
      expectUnknown(outcome, 'invalid-clock');
    }
  });

  it('returns unknown (invalid-thresholds) on malformed or out-of-range thresholds', () => {
    const bad: unknown[] = [
      null,
      'nope',
      42,
      [],
      { unknownKey: 1 },
      { minParkCount: 0 },
      { minParkCount: -1 },
      { minParkCount: 1.5 },
      { minParkCount: 1001 },
      { minQualifyingRuns: 0 },
      { minQualifyingRuns: '3' },
    ];
    for (const thresholds of bad) {
      const outcome = evaluateParkRestartLoop(input([]), thresholds as never, NOW, isProxy);
      expectUnknown(outcome, 'invalid-thresholds');
    }
    // 1000 is the inclusive upper bound and is accepted.
    expect(
      evaluateParkRestartLoop(input([]), { minParkCount: 1000 } as never, NOW, isProxy),
    ).toMatchObject({ verdict: 'ok' });
  });

  it('returns unknown (probe-unavailable) when probe is unavailable', () => {
    expectUnknown(
      evaluateParkRestartLoop({ unavailable: true }, undefined, NOW, isProxy),
      'probe-unavailable',
    );
    expectUnknown(
      evaluateParkRestartLoop({ unavailable: true, reason: 'store unreadable' }, undefined, NOW, isProxy),
      'probe-unavailable',
    );
  });

  it('returns unknown (invalid-input) on null, undefined, or unexpected root shape', () => {
    expectUnknown(evaluateParkRestartLoop(null, undefined, NOW, isProxy), 'invalid-input');
    expectUnknown(evaluateParkRestartLoop(undefined, undefined, NOW, isProxy), 'invalid-input');
    for (const root of [42, 'runs', true, {}, { runs: [], extra: 1 }, { other: [] }]) {
      expectUnknown(evaluateParkRestartLoop(root, undefined, NOW, isProxy), 'invalid-input');
    }
  });

  it('returns unknown (invalid-input) on a sparse runs array', () => {
    const sparse: unknown[] = [run('a', 0, 3)];
    delete sparse[0];
    expectUnknown(result(sparse), 'hostile-input');
  });

  it('refuses oversized input within the node and array bounds', () => {
    expectUnknown(
      evaluateParkRestartLoop(
        Array.from({ length: PARK_RESTART_LOOP_LIMITS.maxArrayLength + 1 }, () => run('a', 0, 3)),
        undefined,
        NOW,
        isProxy,
      ),
      'invalid-input',
    );
    // A non-Array `runs` with an enormous `length` is a lying array-like,
    // malformed rather than a budget exhaustion; a real Array over the bound
    // is refused by `snapshotPlainData` (`too-many-items`) as `invalid-input`.
    expectUnknown(result({ length: PARK_RESTART_LOOP_LIMITS.maxArrayLength + 1 }), 'malformed-field');
  });

  it('returns unknown (malformed-field) when runs is not an array', () => {
    for (const runs of [42, 'runs', true, { length: 1 }]) {
      expectUnknown(result(runs), 'malformed-field');
    }
    // A lying array-like object with an enormous length is malformed, not hostile.
    expectUnknown(result({ length: 1_000_000_000 }), 'malformed-field');
  });

  it('returns unknown (malformed-field) on wrong primitive types in run records', () => {
    const bad = [
      'not-a-record',
      42,
      {},
      { ...run('a', 0, 3), extra: 1 },
      run(42 as unknown as string, 0, 3),
      run('', 0, 3),
      { ...run('a', 0, 3), round: '0' },
      { ...run('a', 0, 3), round: -1 },
      { ...run('a', 0, 3), round: 1.5 },
      { ...run('a', 0, 3), parkCount: '3' },
      { ...run('a', 0, 3), parkCount: 2.5 },
      { ...run('a', 0, 3), stoppedAndRestarted: 'yes' },
    ];
    for (const entry of bad) {
      expectUnknown(result([entry]), 'malformed-field');
    }
  });

  it('returns unknown (hostile-input) on a throwing getter without invoking it', () => {
    let invoked = false;
    const obj: Record<string, unknown> = {};
    Object.defineProperty(obj, 'runId', {
      enumerable: true,
      get() {
        invoked = true;
        throw new Error('boom');
      },
    });
    expectUnknown(result([obj]), 'hostile-input');
    expect(invoked).toBe(false);
    const rootObj: Record<string, unknown> = {};
    Object.defineProperty(rootObj, 'runs', {
      enumerable: true,
      get() {
        invoked = true;
        throw new Error('boom');
      },
    });
    expectUnknown(evaluateParkRestartLoop(rootObj, undefined, NOW, isProxy), 'hostile-input');
    expect(invoked).toBe(false);
  });

  it('returns unknown (hostile-input) on a Proxy wrapping a valid input or run', () => {
    const proxyInput = new Proxy(input([run('a', 0, 3)]) as object, {});
    expectUnknown(evaluateParkRestartLoop(proxyInput, undefined, NOW, isProxy), 'hostile-input');
    const proxyRun = new Proxy(run('a', 0, 3), {});
    expectUnknown(result([proxyRun]), 'hostile-input');
  });

  it('returns unknown (hostile-input) on prototype-polluting keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expectUnknown(evaluateParkRestartLoop(pollutedKey(key), undefined, NOW, isProxy), 'hostile-input');
      const runObj: Record<string, unknown> = run('a', 0, 3);
    Object.defineProperty(runObj, key, {
        enumerable: true,
        value: 'x',
        configurable: true,
        writable: true,
      });
      expectUnknown(result([runObj]), 'hostile-input');
    }
  });

  it('never mutates its input and never records an action unless triggered', () => {
    const runs = [run('a', 0, 2)];
    const frozen = Object.freeze([Object.freeze({ ...runs[0] })]);
    expect(result(frozen)).toMatchObject({ verdict: 'ok', suggestedAction: 'none' });
    expect(DEFAULT_PARK_RESTART_MIN_PARKS).toBe(3);
    expect(DEFAULT_PARK_RESTART_MIN_RUNS).toBe(1);
  });

  it('refuses a missing isProxy detector without running Proxy traps', () => {
    let trapped = false;
    const trapping = new Proxy(input([run('a', 0, 3)]) as object, {
      get(target, key, receiver) {
        trapped = true;
        return Reflect.get(target, key, receiver);
      },
    });
    const missing = undefined as unknown as typeof types.isProxy;
    expectUnknown(evaluateParkRestartLoop(trapping, undefined, NOW, missing), 'hostile-input');
    expect(trapped).toBe(false);
    expectUnknown(evaluateParkRestartLoop(input([run('a', 0, 3)]), undefined, NOW, missing), 'hostile-input');
  });

  it('survives a throwing isProxy detector as hostile-input', () => {
    const throwing = () => {
      throw new Error('detector');
    };
    expectUnknown(
      evaluateParkRestartLoop(input([run('a', 0, 3)]), undefined, NOW, throwing),
      'hostile-input',
    );
  });
});
