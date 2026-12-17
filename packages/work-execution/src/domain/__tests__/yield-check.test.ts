import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { DOCTOR_ACTION_MENU } from '../invariant-doctor.js';
import { INVARIANT_EVIDENCE_MAX_CHARS, INVARIANT_EVIDENCE_MAX_ITEMS } from '../invariant-checks.js';
import {
  DEFAULT_YIELD_CHECK_THRESHOLDS,
  evaluateYieldCheck,
  type YieldCheckRefusalReason,
  type YieldCheckResult,
} from '../yield-check.js';

type Head = { outcome: string; stage: string; reason?: string };

const fail = (stage: string, reason: string): Head => ({ outcome: 'fail', stage, reason });
const pass = (stage: string): Head => ({ outcome: 'pass', stage });
const repeat = (count: number, make: () => Head): Head[] => Array.from({ length: count }, make);

const window = (laneHours: unknown, conductedMerges: unknown, heads: unknown): Record<string, unknown> => ({
  laneHours,
  conductedMerges,
  heads,
});

const evaluate = (input: unknown, thresholds?: unknown): YieldCheckResult =>
  evaluateYieldCheck(input, types.isProxy, thresholds as Record<string, number> | undefined);

const refused = (reason: YieldCheckRefusalReason): YieldCheckResult => ({
  verdict: 'unknown',
  refusalReason: reason,
  evidence: [`refusal:${reason}`],
  stageHistogram: null,
  suggestedAction: 'none',
});

// 10 heads: 7 fail (5 at build for one reason, 2 at lint for another) and 3 pass at review.
const failingHeads = (): Head[] => [
  ...repeat(5, () => fail('build', 'type-error')),
  ...repeat(2, () => fail('lint', 'style-drift')),
  ...repeat(3, () => pass('review')),
];

const FAILING_HISTOGRAM = { build: 5, lint: 2, review: 3 };

describe('yield-check', () => {
  it('zero lane-hours stays ok even when merges=0 and all 10 heads fail with one reason', () => {
    const heads = repeat(10, () => fail('build', 'type-error'));
    expect(evaluate(window(0, 0, heads))).toEqual({
      verdict: 'ok',
      evidence: ['check=yield-check'],
      stageHistogram: null,
      suggestedAction: 'none',
    });
    // Control: the same heads with real lane time fail, so the zero above is the only reason for ok.
    expect(evaluate(window(4, 0, heads))).toMatchObject({ verdict: 'fail', stageHistogram: { build: 10 } });
    // A threshold of zero lane hours must not turn an idle window into a failure.
    expect(evaluate(window(0, 0, heads), { minLaneHours: 0 }).verdict).toBe('ok');
  });

  it('fails a 3h window when laneHours >= 4, conductedMerges = 0, review-fail >= 0.7 on >= 10 heads, and one reason is at least half, recording stageHistogram', () => {
    const input = window(5, 0, failingHeads());
    const result = evaluate(input);
    expect(result).toEqual({
      verdict: 'fail',
      evidence: [
        'check=yield-check',
        'lane-hours=5',
        'heads=10',
        'failed=7',
        'stage:build=5',
        'stage:review=3',
        'stage:lint=2',
      ],
      stageHistogram: FAILING_HISTOGRAM,
      suggestedAction: 'none',
    });
    if (result.verdict !== 'fail') throw new Error('expected fail');
    expect(Object.keys(result.stageHistogram ?? {})).toEqual(['build', 'lint', 'review']);
    expect(Object.isFrozen(result.stageHistogram)).toBe(true);
    expect(Object.isFrozen(result.evidence)).toBe(true);
    expect(DOCTOR_ACTION_MENU).toContain(result.suggestedAction);
    expect(evaluate(window(5, 3, failingHeads())).verdict).toBe('ok');
    expect(DEFAULT_YIELD_CHECK_THRESHOLDS).toEqual({
      windowHours: 3,
      minLaneHours: 4,
      minHeads: 10,
      minReviewFailRate: 0.7,
      minDominantReasonShare: 0.5,
    });
  });

  it('threshold boundaries stay ok just below each gate (laneHours=3.99, conductedMerges=1, heads=9, review-fail=6/10, dominantReason=3/7) and fail at exact boundaries (laneHours=4, conductedMerges=0, heads=10, review-fail=7/10, dominantReason=4/7 and 4/8)', () => {
    const sevenFailed = (): Head[] => [
      ...repeat(4, () => fail('build', 'type-error')),
      ...repeat(3, () => fail('build', 'style-drift')),
      ...repeat(3, () => pass('review')),
    ];
    const exact = evaluate(window(4, 0, sevenFailed()));
    expect(exact).toMatchObject({ verdict: 'fail', stageHistogram: { build: 7, review: 3 } });

    expect(evaluate(window(3.99, 0, sevenFailed())).verdict).toBe('ok');
    expect(evaluate(window(4, 1, sevenFailed())).verdict).toBe('ok');

    const nineHeads = [...repeat(7, () => fail('build', 'type-error')), ...repeat(2, () => pass('review'))];
    expect(evaluate(window(4, 0, nineHeads)).verdict).toBe('ok');
    expect(evaluate(window(4, 0, [...nineHeads, pass('review')]))).toMatchObject({
      verdict: 'fail',
      stageHistogram: { build: 7, review: 3 },
    });

    const sixFailed = [...repeat(6, () => fail('build', 'type-error')), ...repeat(4, () => pass('review'))];
    expect(evaluate(window(4, 0, sixFailed)).verdict).toBe('ok');

    // dominant reason 3 of 7 failed (3/2/2) is below one half; 4 of 7 (4/2/1) is at or above it.
    const spread = [
      ...repeat(3, () => fail('build', 'type-error')),
      ...repeat(2, () => fail('build', 'style-drift')),
      ...repeat(2, () => fail('build', 'flaky-test')),
      ...repeat(3, () => pass('review')),
    ];
    expect(evaluate(window(4, 0, spread)).verdict).toBe('ok');
    const fourOfSeven = [
      ...repeat(4, () => fail('build', 'type-error')),
      ...repeat(2, () => fail('build', 'style-drift')),
      fail('build', 'flaky-test'),
      ...repeat(3, () => pass('review')),
    ];
    expect(evaluate(window(4, 0, fourOfSeven))).toMatchObject({ verdict: 'fail', stageHistogram: { build: 7, review: 3 } });

    // 4 of 8 failed is exactly one half.
    const fourOfEight = [
      ...repeat(4, () => fail('gate', 'type-error')),
      ...repeat(4, () => fail('lint', 'style-drift')),
      ...repeat(2, () => pass('review')),
    ];
    expect(evaluate(window(4, 0, fourOfEight))).toMatchObject({
      verdict: 'fail',
      stageHistogram: { gate: 4, lint: 4, review: 2 },
    });
    const threeOfEight = [
      ...repeat(3, () => fail('gate', 'type-error')),
      ...repeat(3, () => fail('lint', 'style-drift')),
      ...repeat(2, () => fail('lint', 'flaky-test')),
      ...repeat(2, () => pass('review')),
    ];
    expect(evaluate(window(4, 0, threeOfEight)).verdict).toBe('ok');
  });

  it('honours overridden thresholds and keeps a stage token such as constructor as an own histogram key', () => {
    const heads = [...repeat(2, () => fail('constructor', 'type-error')), pass('prototype')];
    expect(evaluate(window(4, 0, heads)).verdict).toBe('ok');
    const result = evaluate(window(2, 0, heads), { minLaneHours: 2, minHeads: 3, minReviewFailRate: 0.6 });
    expect(result.verdict).toBe('fail');
    const histogram = result.stageHistogram;
    expect(Object.keys(histogram ?? {})).toEqual(['constructor', 'prototype']);
    expect(Object.hasOwn(histogram ?? {}, 'constructor') && histogram?.['constructor']).toBe(2);
    expect(histogram?.['prototype']).toBe(1);
    expect(evaluate(window(2, 0, heads), { minLaneHours: 2, minHeads: 3, minReviewFailRate: 0.7 }).verdict).toBe('ok');
  });

  it('bounds the evidence to the shared item and character limits however many stages fail', () => {
    const heads = Array.from({ length: 40 }, (_, i) => fail(`stage-${String.fromCharCode(97 + (i % 20))}`, 'type-error'));
    const result = evaluate(window(9, 0, heads));
    expect(result.verdict).toBe('fail');
    expect(result.evidence).toHaveLength(INVARIANT_EVIDENCE_MAX_ITEMS);
    expect(result.evidence.every((entry) => entry.length <= INVARIANT_EVIDENCE_MAX_CHARS)).toBe(true);
    expect(result.evidence.slice(0, 4)).toEqual(['check=yield-check', 'lane-hours=9', 'heads=40', 'failed=40']);
    expect(Object.keys(result.stageHistogram ?? {})).toHaveLength(20);
    expect(Object.values(result.stageHistogram ?? {}).every((count) => count === 2)).toBe(true);
  });

  it('stageHistogram keys stay in code-unit ascending order when legal stages are inserted in reverse', () => {
    // Insertion order is the reverse of code-unit order: at the second character
    // '-' (U+002D) < '0' (U+0030) < 'a' (U+0061), so compareStrings gives a-, a0, aa.
    const heads = [
      ...repeat(4, () => fail('aa', 'type-error')),
      ...repeat(3, () => fail('a0', 'type-error')),
      ...repeat(3, () => fail('a-', 'type-error')),
    ];
    const result = evaluate(window(4, 0, heads));
    if (result.verdict !== 'fail') throw new Error('expected fail');
    expect(Object.keys(result.stageHistogram ?? {})).toEqual(['a-', 'a0', 'aa']);
    // `toEqual` on the object does not pin key order; compare the key list explicitly.
    expect(Object.keys(result.stageHistogram ?? {})).not.toEqual(['aa', 'a0', 'a-']);
    const histogram = result.stageHistogram as Record<string, number>;
    expect(histogram['a-']).toBe(3);
    expect(histogram['a0']).toBe(3);
    expect(histogram['aa']).toBe(4);
  });

  it('stage evidence sorts by descending count then code-unit name, truncates at the evidence cap by tie-break, and refuses mixed-case stage names', () => {
    // The three-way tie (count 2) is inserted as c-tie, b-tie, a-tie — the reverse
    // of compareStrings order — so the tie-break, not insertion order, picks the winners.
    const heads = [
      ...repeat(2, () => fail('c-tie', 'type-error')),
      ...repeat(2, () => fail('b-tie', 'type-error')),
      ...repeat(2, () => fail('a-tie', 'type-error')),
      ...repeat(4, () => fail('y-next', 'type-error')),
      ...repeat(5, () => fail('z-top', 'type-error')),
    ];
    const result = evaluate(window(4, 0, heads));
    if (result.verdict !== 'fail') throw new Error('expected fail');
    expect(Object.keys(result.stageHistogram ?? {})).toEqual(['a-tie', 'b-tie', 'c-tie', 'y-next', 'z-top']);
    const histogram = result.stageHistogram as Record<string, number>;
    expect(histogram['a-tie']).toBe(2);
    expect(histogram['b-tie']).toBe(2);
    expect(histogram['c-tie']).toBe(2);
    expect(histogram['y-next']).toBe(4);
    expect(histogram['z-top']).toBe(5);
    // Evidence has exactly INVARIANT_EVIDENCE_MAX_ITEMS entries: count wins over
    // name (z-top, y-next first), the tie keeps a-tie and b-tie by code-unit order,
    // and c-tie is dropped by the slice at the evidence cap.
    expect(result.evidence).toEqual([
      'check=yield-check',
      'lane-hours=4',
      'heads=15',
      'failed=15',
      'stage:z-top=5',
      'stage:y-next=4',
      'stage:a-tie=2',
      'stage:b-tie=2',
    ]);
    expect(result.evidence).not.toContain('stage:c-tie=2');

    // Mixed-case refusal: one uppercase token turns the whole window into malformed-record.
    const mixedCase = [
      ...repeat(10, () => fail('a-stage', 'type-error')),
      fail('Z-stage', 'type-error'),
    ];
    expect(evaluate(window(4, 0, mixedCase))).toEqual(refused('malformed-record'));
    // Control: the same 10 a-stage heads without Z-stage fail, so the uppercase head is the only refusal cause.
    expect(evaluate(window(4, 0, repeat(10, () => fail('a-stage', 'type-error')))).verdict).toBe('fail');
  });

  it('refuses null and undefined input as invalid-input', () => {
    expect(evaluate(null)).toEqual(refused('invalid-input'));
    expect(evaluate(undefined)).toEqual(refused('invalid-input'));
    expect(evaluate(window(4, 0, failingHeads())).verdict).toBe('fail');
  });

  it('refuses throwing getter, Proxy, sparse array hole, and oversized input as hostile-input without invoking traps', () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const trap = {
      get: () => {
        trapRuns += 1;
        return undefined;
      },
      ownKeys: () => {
        trapRuns += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        trapRuns += 1;
        return undefined;
      },
      getPrototypeOf: () => {
        trapRuns += 1;
        return null;
      },
    };
    const getterInput = {
      laneHours: 5,
      conductedMerges: 0,
      get heads(): unknown {
        getterRuns += 1;
        throw new Error('boom');
      },
    };
    const holey = new Array(2);
    holey[1] = fail('build', 'type-error');
    const cyclic: Record<string, unknown> = { laneHours: 5, conductedMerges: 0 };
    cyclic['heads'] = [cyclic];
    const symbolKeyed = { ...window(5, 0, failingHeads()), [Symbol('hidden')]: 1 };
    const hidden = window(5, 0, failingHeads());
    Object.defineProperty(hidden, 'extra', { value: 1, enumerable: false });
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 1]));
    const cases: [string, unknown][] = [
      ['throwing getter', getterInput],
      ['proxy record', new Proxy(window(5, 0, failingHeads()), trap)],
      ['proxy heads', window(5, 0, new Proxy(failingHeads(), trap))],
      ['proxy head entry', window(5, 0, [new Proxy(fail('build', 'type-error'), trap)])],
      ['sparse hole', window(5, 0, holey)],
      ['enormous heads array', window(5, 0, new Array(2 ** 31))],
      ['513 heads', window(5, 0, repeat(513, () => pass('review')))],
      ['over-wide record', { ...window(5, 0, failingHeads()), ...wide }],
      ['over-long stage string', window(5, 0, [pass('a'.repeat(300))])],
      ['cycle', cyclic],
      ['symbol key', symbolKeyed],
      ['non-enumerable property', hidden],
    ];
    for (const [name, input] of cases) {
      expect(evaluate(input), name).toEqual(refused('hostile-input'));
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
    expect(evaluate(window(5, 0, failingHeads())).verdict).toBe('fail');
  });

  it('refuses prototype-polluting keys without mutating Object.prototype', () => {
    const polluted = [
      JSON.parse('{"laneHours":5,"conductedMerges":0,"heads":[],"__proto__":{"polluted":true}}'),
      { ...window(5, 0, failingHeads()), constructor: 'x' },
      { ...window(5, 0, failingHeads()), prototype: 'x' },
      window(5, 0, [JSON.parse('{"outcome":"pass","stage":"review","__proto__":{"polluted":true}}')]),
      window(5, 0, [{ ...pass('review'), constructor: 'x' }]),
      window(5, 0, [{ ...fail('build', 'type-error'), prototype: 'x' }]),
    ];
    for (const input of polluted) {
      expect(evaluate(input)).toEqual(refused('hostile-input'));
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(evaluate(window(5, 0, failingHeads())).verdict).toBe('fail');
  });

  it('refuses missing fields, non-array heads, wrong primitive types, and malformed head records as malformed-record', () => {
    const goodHead = fail('build', 'type-error');
    const cases: [string, unknown][] = [
      ['string input', 'laneHours'],
      ['number input', 7],
      ['array input', [window(5, 0, [])]],
      ['empty record', {}],
      ['missing laneHours', { conductedMerges: 0, heads: [] }],
      ['missing conductedMerges', { laneHours: 5, heads: [] }],
      ['missing heads', { laneHours: 5, conductedMerges: 0 }],
      ['extra key', { ...window(5, 0, []), extra: 1 }],
      ['heads is a record', window(5, 0, { 0: goodHead })],
      ['heads is a string', window(5, 0, 'abc')],
      ['heads is array-like with length 10', window(5, 0, { length: 10 })],
      ['heads is array-like with enormous length', window(5, 0, { length: 2 ** 31 })],
      ['heads is null', window(5, 0, null)],
      ['laneHours is a string', window('5', 0, [])],
      ['laneHours negative', window(-1, 0, [])],
      ['laneHours NaN', window(Number.NaN, 0, [])],
      ['laneHours Infinity', window(Number.POSITIVE_INFINITY, 0, [])],
      ['laneHours negative zero', window(-0, 0, [])],
      ['conductedMerges is a string', window(5, '0', [])],
      ['conductedMerges negative', window(5, -1, [])],
      ['conductedMerges fractional', window(5, 0.5, [])],
      ['head is null', window(5, 0, [null])],
      ['head is a string', window(5, 0, ['fail'])],
      ['head is an array', window(5, 0, [[goodHead]])],
      ['head extra key', window(5, 0, [{ ...goodHead, extra: 1 }])],
      ['outcome invalid', window(5, 0, [{ ...goodHead, outcome: 'maybe' }])],
      ['outcome is a number', window(5, 0, [{ ...goodHead, outcome: 1 }])],
      ['outcome missing', window(5, 0, [{ stage: 'build', reason: 'type-error' }])],
      ['stage is a number', window(5, 0, [{ ...goodHead, stage: 7 }])],
      ['stage missing', window(5, 0, [{ outcome: 'pass' }])],
      ['stage uppercase', window(5, 0, [pass('Build')])],
      ['stage empty', window(5, 0, [pass('')])],
      ['stage too long', window(5, 0, [pass(`a${'b'.repeat(32)}`)])],
      ['fail without reason', window(5, 0, [{ outcome: 'fail', stage: 'build' }])],
      ['reason is a number', window(5, 0, [{ ...goodHead, reason: 7 }])],
      ['reason invalid token', window(5, 0, [{ ...goodHead, reason: 'Type Error' }])],
      ['pass with invalid reason', window(5, 0, [{ ...pass('review'), reason: 'Bad Reason' }])],
      ['head field undefined', window(5, 0, [{ ...goodHead, reason: undefined }])],
    ];
    for (const [name, input] of cases) {
      expect(evaluate(input), name).toEqual(refused('malformed-record'));
    }
    expect(evaluate(window(5, 0, failingHeads())).verdict).toBe('fail');
    expect(evaluate(window(5, 0, [])).verdict).toBe('ok');
  });

  it('refuses invalid or hostile thresholds as invalid-thresholds', () => {
    const input = window(5, 0, failingHeads());
    let getterRuns = 0;
    let trapRuns = 0;
    const trap = {
      get: () => {
        trapRuns += 1;
        return 1;
      },
      ownKeys: () => {
        trapRuns += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        trapRuns += 1;
        return undefined;
      },
      getPrototypeOf: () => {
        trapRuns += 1;
        return null;
      },
    };
    const getterThresholds = {
      get minHeads(): number {
        getterRuns += 1;
        throw new Error('boom');
      },
    };
    const bad: [string, unknown][] = [
      ['null', null],
      ['string', 'minHeads'],
      ['number', 3],
      ['array', [1]],
      ['proxy', new Proxy({ minHeads: 5 }, trap)],
      ['throwing getter', getterThresholds],
      ['unknown key', { minHead: 5 }],
      ['polluting key', JSON.parse('{"__proto__":{"minHeads":1}}')],
      ['windowHours zero', { windowHours: 0 }],
      ['windowHours string', { windowHours: '3' }],
      ['minLaneHours negative', { minLaneHours: -1 }],
      ['minLaneHours NaN', { minLaneHours: Number.NaN }],
      ['minLaneHours Infinity', { minLaneHours: Number.POSITIVE_INFINITY }],
      ['minHeads zero', { minHeads: 0 }],
      ['minHeads fractional', { minHeads: 2.5 }],
      ['minHeads above the head bound', { minHeads: 513 }],
      ['minReviewFailRate zero', { minReviewFailRate: 0 }],
      ['minReviewFailRate above one', { minReviewFailRate: 1.5 }],
      ['minReviewFailRate NaN', { minReviewFailRate: Number.NaN }],
      ['minDominantReasonShare zero', { minDominantReasonShare: 0 }],
      ['minDominantReasonShare above one', { minDominantReasonShare: 1.01 }],
      ['value undefined', { minHeads: undefined }],
    ];
    for (const [name, thresholds] of bad) {
      expect(evaluate(input, thresholds), name).toEqual(refused('invalid-thresholds'));
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
    expect(evaluate(input, {}).verdict).toBe('fail');
    expect(evaluate(input, { minHeads: 10, minReviewFailRate: 0.7 }).verdict).toBe('fail');
    // The window is read before the thresholds, so a bad window wins.
    expect(evaluate(null, { minHeads: 0 })).toEqual(refused('invalid-input'));
  });

  it('never throws when detector itself throws', () => {
    const input = window(5, 0, failingHeads());
    const throwing = (): boolean => {
      throw new Error('detector boom');
    };
    expect(evaluateYieldCheck(input, throwing)).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(input, throwing, { minHeads: 5 })).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(input, 'not a function' as never)).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(input, () => true)).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(input, () => false).verdict).toBe('fail');
    expect(evaluate(input).verdict).toBe('fail');
  });

  it('fails closed without running a trap when the detector is missing', () => {
    let trapRuns = 0;
    const trap = (): never => {
      trapRuns += 1;
      throw new Error('trap ran');
    };
    const hostile = new Proxy(window(5, 0, failingHeads()), {
      get: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
      getPrototypeOf: trap,
      has: trap,
    });
    const missing = undefined as never;
    expect(evaluateYieldCheck(hostile, missing)).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(hostile, missing, { minHeads: 5 })).toEqual(refused('hostile-input'));
    expect(evaluateYieldCheck(window(5, 0, failingHeads()), missing)).toEqual(refused('hostile-input'));
    expect(trapRuns).toBe(0);
    expect(evaluate(hostile)).toEqual(refused('hostile-input'));
    expect(evaluate(window(5, 0, failingHeads())).verdict).toBe('fail');
  });
});
