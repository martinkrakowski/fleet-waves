/**
 * PARK-POLICY-1: the parked-run age attention policy. Every refusal is a typed
 * `{ ok: false, reason }` (never a throw); each expected action is hardcoded here,
 * never read back from the module under test.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { LANE_RUN_PARK_REASONS } from '../lane-run-records.js';
import { PARK_AGE_DEFAULT_MAX_HOURS, evaluateParkAgePolicy } from '../park-age-policy.js';

const isProxy = types.isProxy;
const NOW = '2026-12-17T12:00:00.000Z';
const ID_A = 'run-01JB000000000000000000000A';
const ID_B = 'run-01JB000000000000000000000B';
const ID_C = 'run-01JB000000000000000000000C';
const ID_D = 'run-01JB000000000000000000000D';
const EIGHT = '2026-12-17T08:00:00.000Z';

function run(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId: ID_A, parkedAtIso: EIGHT, reason: 'blocker-after-round-2', label: 'unlabelled', blockerCount: 0, ...over };
}

function call(runs: unknown, extra: Record<string, unknown> = {}, nowIso: unknown = NOW): unknown {
  return evaluateParkAgePolicy({ nowIso, runs, ...extra }, isProxy);
}

function actionOf(over: Record<string, unknown>): unknown {
  const result = evaluateParkAgePolicy({ nowIso: NOW, runs: [run(over)] }, isProxy);
  if (!result.ok) {
    return `refused:${result.reason}`;
  }
  expect(result.recommendations).toHaveLength(1);
  return result.recommendations[0]?.suggestedAction;
}

function ids(result: unknown): string[] {
  const value = result as { ok: boolean; recommendations?: { runId: string }[] };
  expect(value.ok).toBe(true);
  return (value.recommendations ?? []).map((entry) => entry.runId);
}

const REFUSED = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

describe('evaluateParkAgePolicy', () => {
  it('a run parked for less than maxParkedHours is omitted and one parked for exactly that many hours is recommended', () => {
    expect(ids(call([run({ runId: ID_A, parkedAtIso: '2026-12-17T08:00:00.001Z' })]))).toEqual([]);
    const exact = call([run({ runId: ID_B, parkedAtIso: '2026-12-17T08:00:00.000Z' })]);
    expect(exact).toMatchObject({ ok: true, recommendations: [{ runId: ID_B, ageMinutes: 240 }] });
    expect(ids(call([run({ parkedAtIso: '2026-12-17T03:00:00-05:00' })]))).toEqual([ID_A]);
    expect(ids(call([run({ parkedAtIso: '2026-12-17T03:01:00-05:00' })]))).toEqual([]);
    expect(ids(call([run({ runId: ID_C, parkedAtIso: '2026-12-17T11:00:00.000Z' })], { maxParkedHours: 1 }))).toEqual([ID_C]);
    expect(ids(call([run({ runId: ID_C, parkedAtIso: '2026-12-17T11:01:00.000Z' })], { maxParkedHours: 1 }))).toEqual([]);
    expect(call([run({ parkedAtIso: '2026-12-17T08:00:00.001Z' })])).toEqual({ ok: true, recommendations: [] });
  });

  it('the default maxParkedHours is 4 and an omitted key matches an explicit 4', () => {
    expect(PARK_AGE_DEFAULT_MAX_HOURS).toBe(4);
    const omitted = call([run()]);
    const explicit = call([run()], { maxParkedHours: 4 });
    expect(ids(omitted)).toEqual([ID_A]);
    expect(explicit).toEqual(omitted);
    const justUnder = [run({ parkedAtIso: '2026-12-17T08:00:00.001Z' })];
    expect(ids(call(justUnder))).toEqual([]);
    expect(ids(call(justUnder, { maxParkedHours: 4 }))).toEqual([]);
    expect(ids(call(justUnder, { maxParkedHours: 3 }))).toEqual([ID_A]);
  });

  it('label false-positive recommends resume, no-op recommends close, and true-blocker, valid-unfixed and stale-base recommend inspect-owner', () => {
    expect(actionOf({ label: 'false-positive' })).toBe('resume');
    expect(actionOf({ label: 'no-op' })).toBe('close');
    expect(actionOf({ label: 'true-blocker' })).toBe('inspect-owner');
    expect(actionOf({ label: 'valid-unfixed' })).toBe('inspect-owner');
    expect(actionOf({ label: 'stale-base' })).toBe('inspect-owner');
  });

  it('an unlabelled overdue run recommends resume, close or inspect-owner from its park reason', () => {
    const expected: Record<string, string> = {
      'gate-infrastructure': 'resume',
      'base-refresh-needed': 'resume',
      'review-seat-unavailable': 'resume',
      'branch-behind': 'resume',
      'fix-no-progress': 'close',
      'intent-key-spent': 'close',
      'seat-plan-exhausted': 'close',
    };
    for (const reason of [
      'one-way-door', 'blocker-after-round-2', 'ambiguous', 'artifacts-unsealed', 'cost-ceiling', 'ci-failed-no-rounds',
      'halted', 'stop-unconfirmed', 'stop-refused', 'acceptance-rejected', 'step-refused', 'owner-merge', 'no-worktree',
      'gate-unrelated', 'base-refresh-conflict', 'second-review-unavailable', 'stale-base', 'ci-unreadable', 'fix-seats-exhausted', 'escalation-seat-unavailable',
      // The owner splits the lane or changes the review configuration first; a resume alone meets the same refusal.
      'diff-too-large', 'receive-refused',
    ]) {
      expected[reason] = 'inspect-owner';
    }
    expect(Object.keys(expected).sort()).toEqual([...LANE_RUN_PARK_REASONS].sort());
    for (const reason of LANE_RUN_PARK_REASONS) {
      expect(actionOf({ reason, label: 'unlabelled' }), reason).toBe(expected[reason]);
    }
  });

  it('a decisive label overrides the reason table', () => {
    expect(actionOf({ reason: 'gate-infrastructure', label: 'true-blocker' })).toBe('inspect-owner');
    expect(actionOf({ reason: 'intent-key-spent', label: 'false-positive' })).toBe('resume');
    expect(actionOf({ reason: 'base-refresh-needed', label: 'no-op' })).toBe('close');
    expect(actionOf({ reason: 'stale-base', label: 'false-positive' })).toBe('resume');
  });

  it('recommendations are oldest first then runId ascending and carry reason, label, age minutes and blocker count', () => {
    const runs = [
      run({ runId: ID_B, parkedAtIso: '2026-12-17T06:00:00.000Z', reason: 'halted', label: 'no-op', blockerCount: 2 }),
      run({ runId: ID_A, parkedAtIso: '2026-12-17T06:00:00.000Z', reason: 'branch-behind', label: 'unlabelled', blockerCount: 1 }),
      run({ runId: ID_C, parkedAtIso: '2026-12-17T07:00:00.000Z', reason: 'ambiguous', label: 'true-blocker', blockerCount: 5 }),
      run({ runId: ID_D, parkedAtIso: '2026-12-17T11:00:00.000Z' }),
    ];
    const result = call(runs) as { ok: true; recommendations: Record<string, unknown>[] };
    expect(result.ok).toBe(true);
    expect(result.recommendations).toEqual([
      { runId: ID_A, suggestedAction: 'resume', reason: 'branch-behind', label: 'unlabelled', ageMinutes: 360, blockerCount: 1 },
      { runId: ID_B, suggestedAction: 'close', reason: 'halted', label: 'no-op', ageMinutes: 360, blockerCount: 2 },
      { runId: ID_C, suggestedAction: 'inspect-owner', reason: 'ambiguous', label: 'true-blocker', ageMinutes: 300, blockerCount: 5 },
    ]);
    for (const entry of result.recommendations) {
      expect(Object.keys(entry).sort()).toEqual(['ageMinutes', 'blockerCount', 'label', 'reason', 'runId', 'suggestedAction']);
      expect(['resume', 'close', 'inspect-owner']).toContain(entry['suggestedAction']);
      expect(runs).not.toContain(entry);
    }
    expect(result.recommendations).not.toBe(runs);
  });

  it('blocker count does not change the action and is refused outside the integers 0 through 5', () => {
    const resume = call([run({ label: 'false-positive', blockerCount: 5 })]);
    expect(resume).toMatchObject({ ok: true, recommendations: [{ suggestedAction: 'resume', blockerCount: 5 }] });
    const inspect = call([run({ label: 'true-blocker', blockerCount: 0 })]);
    expect(inspect).toMatchObject({ ok: true, recommendations: [{ suggestedAction: 'inspect-owner', blockerCount: 0 }] });
    for (const blockerCount of [6, -1, 1.5, true, null, '1']) {
      expect(call([run({ blockerCount })])).toEqual(REFUSED('malformed-run'));
    }
  });

  it('null, undefined, a wrong primitive, an array and an empty object are refused', () => {
    for (const input of [null, undefined, 'x', 7, true, [], {}]) {
      expect(() => evaluateParkAgePolicy(input, isProxy)).not.toThrow();
      expect(evaluateParkAgePolicy(input, isProxy)).toEqual(REFUSED('invalid-input'));
    }
    expect(call('not-an-array')).toEqual(REFUSED('invalid-input'));
    expect(call({ 0: run() })).toEqual(REFUSED('invalid-input'));
    expect(call([run()], { extra: 1 })).toEqual(REFUSED('invalid-input'));
    expect(evaluateParkAgePolicy({ nowIso: NOW, runs: [], maxParkedHours: 4, extra: 1 }, isProxy)).toEqual(REFUSED('invalid-input'));
    expect(call([run()], { maxParkedHours: Number.NaN })).toEqual(REFUSED('invalid-input'));
    expect(call([run()], { maxParkedHours: Number.POSITIVE_INFINITY })).toEqual(REFUSED('invalid-input'));
    expect(call([run()], { maxParkedHours: -0 })).toEqual(REFUSED('invalid-input'));
  });

  it('a Proxy, an accessor, a sparse array, a lying length and polluted keys are refused', () => {
    expect(evaluateParkAgePolicy(new Proxy({ nowIso: NOW, runs: [] }, {}), isProxy)).toEqual(REFUSED('hostile-input'));
    expect(evaluateParkAgePolicy({ nowIso: NOW, runs: [run()], runsProxy: new Proxy({}, {}) }, isProxy)).toEqual(REFUSED('hostile-input'));

    const throwing = {
      nowIso: NOW,
      runs: [],
      get maxParkedHours(): number {
        throw new Error('boom');
      },
    };
    expect(() => evaluateParkAgePolicy(throwing, isProxy)).not.toThrow();
    expect(evaluateParkAgePolicy(throwing, isProxy)).toEqual(REFUSED('hostile-input'));

    // eslint-disable-next-line no-sparse-arrays
    expect(call([,])).toEqual(REFUSED('hostile-input'));

    const getterLength = new Proxy([], {
      getOwnPropertyDescriptor: (target, key) =>
        key === 'length'
          ? { get: () => 1, enumerable: false, configurable: true }
          : Reflect.getOwnPropertyDescriptor(target, key),
    });
    const fractionalLength = new Proxy([], {
      getOwnPropertyDescriptor: (target, key) =>
        key === 'length'
          ? { value: 1.5, writable: true, enumerable: false, configurable: false }
          : Reflect.getOwnPropertyDescriptor(target, key),
    });
    for (const lying of [getterLength, fractionalLength]) {
      expect(evaluateParkAgePolicy({ nowIso: NOW, runs: lying }, isProxy)).toEqual(REFUSED('hostile-input'));
      expect(evaluateParkAgePolicy({ nowIso: NOW, runs: lying }, () => false)).toEqual(REFUSED('hostile-input'));
    }

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = JSON.parse(`{"nowIso":"${NOW}","runs":[],"${key}":{"maxParkedHours":1}}`) as unknown;
      expect(evaluateParkAgePolicy(polluted, isProxy)).toEqual(REFUSED('invalid-input'));
    }
    const onRun = JSON.parse(`{"runId":"${ID_A}","parkedAtIso":"${EIGHT}","reason":"halted","label":"unlabelled","blockerCount":0,"constructor":1}`) as unknown;
    expect(call([onRun])).toEqual(REFUSED('malformed-run'));
    const protoOnRun = JSON.parse(`{"runId":"${ID_A}","parkedAtIso":"${EIGHT}","reason":"halted","label":"unlabelled","blockerCount":0,"__proto__":{"reason":"one-way-door"}}`) as unknown;
    expect(call([protoOnRun])).toEqual(REFUSED('malformed-run'));

    Object.defineProperty(Object.prototype, 'suggestedAction', { value: 'close', enumerable: true, configurable: true, writable: true });
    let polluting: unknown;
    try {
      polluting = call([run({ reason: 'gate-infrastructure', label: 'unlabelled' }), run({ runId: ID_B, reason: 'one-way-door', label: 'unlabelled' })]);
    } finally {
      delete (Object.prototype as Record<string, unknown>)['suggestedAction'];
    }
    expect(polluting).toMatchObject({
      ok: true,
      recommendations: [
        { runId: ID_A, suggestedAction: 'resume' },
        { runId: ID_B, suggestedAction: 'inspect-owner' },
      ],
    });
  });

  it('a list of 257 runs is refused as invalid-input before an element accessor runs', () => {
    const many = Array.from({ length: 257 }, (_, index) => run({ runId: `run-01JB${String(index).padStart(21, '0')}A` }));
    expect(many).toHaveLength(257);
    expect(call(many)).toEqual(REFUSED('invalid-input'));
    const edge = Array.from({ length: 256 }, (_, index) => run({ runId: `run-01JB${String(index).padStart(21, '0')}A` }));
    expect(ids(call(edge))).toHaveLength(256);

    const accessorList: unknown[] = new Array<unknown>(257);
    Object.defineProperty(accessorList, 0, {
      enumerable: true,
      configurable: true,
      get(): never {
        throw new Error('element accessor ran');
      },
    });
    expect(accessorList).toHaveLength(257);
    expect(() => call(accessorList)).not.toThrow();
    expect(call(accessorList)).toEqual(REFUSED('invalid-input'));

    const long = 'x'.repeat(65);
    const result = call([run({ runId: long })]);
    expect(result).toEqual(REFUSED('invalid-input'));
    expect(JSON.stringify(result)).not.toContain(long);
  });

  it('a duplicate runId, a future parkedAtIso, a non-canonical id and a secret-shaped runId are refused without echoing the text', () => {
    expect(call([run({ runId: ID_A }), run({ runId: ID_A, parkedAtIso: '2026-12-17T11:59:00.000Z' })])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ parkedAtIso: '2026-12-17T12:00:01.000Z' })])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ parkedAtIso: NOW })])).toEqual({ ok: true, recommendations: [] });
    expect(call([run({ runId: 'run-nope' })])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ runId: `${ID_A}X` })])).toEqual(REFUSED('malformed-run'));

    const probe = 'ghp_' + 'a'.repeat(20);
    const secret = call([run({ runId: probe })]);
    expect(secret).toEqual(REFUSED('malformed-run'));
    expect(JSON.stringify(secret)).not.toContain('ghp_');

    expect(call([run({ reason: 'other' })])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ label: 'maybe' })])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ label: 7 })])).toEqual(REFUSED('malformed-run'));
    const missing = run();
    delete missing['label'];
    expect(call([missing])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ extra: 1 })])).toEqual(REFUSED('malformed-run'));
    expect(call([null])).toEqual(REFUSED('malformed-run'));
    expect(call(['x'])).toEqual(REFUSED('malformed-run'));
    expect(call([[]])).toEqual(REFUSED('malformed-run'));
    expect(call([run(), 'x'])).toEqual(REFUSED('malformed-run'));

    for (const bad of ['2026-02-31T12:00:00.000Z', '2026-12-17T12:00:00']) {
      expect(call([], {}, bad)).toEqual(REFUSED('invalid-clock'));
      expect(call([run({ parkedAtIso: bad })])).toEqual(REFUSED('malformed-run'));
    }
  });

  it('a non-function isProxy is invalid-input and a throwing detector is hostile-input', () => {
    const input = { nowIso: NOW, runs: [run()] };
    for (const detector of [undefined, null, 'no']) {
      expect(() => evaluateParkAgePolicy(input, detector as never)).not.toThrow();
      expect(evaluateParkAgePolicy(input, detector as never)).toEqual(REFUSED('invalid-input'));
    }
    const throwingDetector = (): boolean => {
      throw new Error('boom');
    };
    expect(() => evaluateParkAgePolicy(input, throwingDetector)).not.toThrow();
    expect(evaluateParkAgePolicy(input, throwingDetector)).toEqual(REFUSED('hostile-input'));
    expect(evaluateParkAgePolicy(input, isProxy)).toMatchObject({ ok: true });
  });

  it('an invalid nowIso is invalid-clock and an out-of-range maxParkedHours is invalid-limit', () => {
    expect(evaluateParkAgePolicy({ runs: [run()] }, isProxy)).toEqual(REFUSED('invalid-clock'));
    expect(evaluateParkAgePolicy({ runs: [] }, isProxy)).toEqual(REFUSED('invalid-clock'));
    expect(call([run()], {}, 12)).toEqual(REFUSED('invalid-clock'));
    expect(call([run()], {}, null)).toEqual(REFUSED('invalid-clock'));
    for (const maxParkedHours of [0, -1, 169, 1.5, '4', null, true]) {
      expect(call([run()], { maxParkedHours })).toEqual(REFUSED('invalid-limit'));
    }
    expect(call([run()], { maxParkedHours: 0 }, 'yesterday')).toEqual(REFUSED('invalid-clock'));
    expect(call([{ bad: true }], { maxParkedHours: 0 })).toEqual(REFUSED('invalid-limit'));
    expect(call([{ bad: true }])).toEqual(REFUSED('malformed-run'));
    expect(call([run({ parkedAtIso: '2026-12-10T12:00:00.000Z' })], { maxParkedHours: 168 })).toMatchObject({ ok: true, recommendations: [{ ageMinutes: 10_080 }] });
    expect(ids(call([run({ parkedAtIso: '2026-12-10T12:00:00.001Z' })], { maxParkedHours: 168 }))).toEqual([]);
    expect(ids(call([run({ parkedAtIso: '2026-12-17T11:00:00.000Z' })], { maxParkedHours: 1 }))).toEqual([ID_A]);
  });
});

it('asks for a look, never a resume, at a park whose .git folder changed', () => {
  expect(actionOf({ reason: 'gate-infrastructure', label: 'git-folder-changed' })).toBe('inspect-owner');
  expect(actionOf({ reason: 'gate-infrastructure' })).toBe('resume');
});
