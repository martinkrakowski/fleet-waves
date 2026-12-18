/**
 * ADV10 tests for the reviewer-health invariant: the three failure triggers at their boundaries,
 * the quiet cases, and every hostile-input refusal. Each refusal is a typed result that never
 * throws and never echoes the rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  evaluateReviewerHealth,
  REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION,
  REVIEWER_HEALTH_INPUT_LIMITS,
  REVIEWER_HEALTH_INVARIANT_ID,
  REVIEWER_HEALTH_PROVIDER_ERROR_THRESHOLD,
  REVIEWER_HEALTH_UNKNOWN_VERDICT_THRESHOLD,
} from '../reviewer-health.js';
import * as domain from '../index.js';

const isProxy = types.isProxy;

interface Overrides {
  reviewRan?: unknown;
  seatChain?: unknown;
  seatReceipts?: unknown;
  unknownVerdicts?: unknown;
  providerErrors?: unknown;
}

function healthy(overrides: Overrides = {}): Record<string, unknown> {
  return {
    reviewRan: true,
    seatChain: ['seat-a', 'seat-b'],
    seatReceipts: [
      { seatId: 'seat-a', receipts: 4 },
      { seatId: 'seat-b', receipts: 2 },
    ],
    unknownVerdicts: 0,
    providerErrors: 0,
    ...overrides,
  };
}

function refusal(reason: string) {
  return {
    ok: false,
    verdict: 'unknown',
    reason,
    evidence: [`refusal:${reason}`],
    suggestedAction: 'none',
  };
}

function sparse(length: number, index: number, value: unknown): unknown[] {
  const holes = new Array<unknown>(length);
  holes[index] = value;
  return holes;
}

function throwingGetter(): unknown {
  const obj: Record<string, unknown> = healthy();
  Object.defineProperty(obj, 'unknownVerdicts', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKey(key: string, nested = false): unknown {
  const target: Record<string, unknown> = nested ? { seatId: 'seat-b', receipts: 1 } : healthy();
  Object.defineProperty(target, key, { enumerable: true, value: 'x', configurable: true, writable: true });
  if (!nested) {
    return target;
  }
  return healthy({ seatReceipts: [target] });
}

describe('reviewer-health constants', () => {
  it('pins the id, thresholds and the fixed doctor action', () => {
    expect(REVIEWER_HEALTH_INVARIANT_ID).toBe('ADV10');
    expect(REVIEWER_HEALTH_UNKNOWN_VERDICT_THRESHOLD).toBe(3);
    expect(REVIEWER_HEALTH_PROVIDER_ERROR_THRESHOLD).toBe(5);
    expect(REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION).toBe('none');
    expect(REVIEWER_HEALTH_INPUT_LIMITS).toEqual({
      maxDepth: 5,
      maxKeys: 16,
      maxArrayLength: 256,
      maxNodes: 2048,
      maxStringLength: 256,
    });
    expect(Object.isFrozen(REVIEWER_HEALTH_INPUT_LIMITS)).toBe(true);
  });

  it('is exported from the domain barrel', () => {
    expect(domain.evaluateReviewerHealth).toBe(evaluateReviewerHealth);
  });
});

describe('evaluateReviewerHealth', () => {
  it('stays ok when review did not run', () => {
    const result = evaluateReviewerHealth(
      healthy({ reviewRan: false, seatReceipts: [], unknownVerdicts: 9, providerErrors: 9 }),
      isProxy,
    );
    expect(result).toEqual({
      ok: true,
      verdict: 'ok',
      reasons: [],
      evidence: ['review-ran=false'],
      suggestedAction: 'none',
    });
  });

  it('stays ok when review did not run even with an empty seat chain', () => {
    const result = evaluateReviewerHealth(healthy({ reviewRan: false, seatChain: [], seatReceipts: [] }), isProxy);
    expect(result).toMatchObject({ ok: true, verdict: 'ok', reasons: [] });
  });

  it('single-reviewer chain stays ok even with zero receipts or high error counts', () => {
    const result = evaluateReviewerHealth(
      healthy({ seatChain: ['seat-a'], seatReceipts: [], unknownVerdicts: 50, providerErrors: 50 }),
      isProxy,
    );
    expect(result).toEqual({
      ok: true,
      verdict: 'ok',
      reasons: [],
      evidence: ['chain-seats=1', 'single-reviewer-quiet'],
      suggestedAction: 'none',
    });
    // The same counts on a two-seat chain are a failure, so the quiet result is the chain length's doing.
    const twoSeats = evaluateReviewerHealth(
      healthy({ seatReceipts: [], unknownVerdicts: 50, providerErrors: 50 }),
      isProxy,
    );
    expect(twoSeats).toMatchObject({ ok: true, verdict: 'fail' });
  });

  it('fails with second-seat-zero-receipts when review ran and second seat has zero receipts', () => {
    const zeroEntry = evaluateReviewerHealth(
      healthy({
        seatReceipts: [
          { seatId: 'seat-a', receipts: 4 },
          { seatId: 'seat-b', receipts: 0 },
        ],
      }),
      isProxy,
    );
    expect(zeroEntry).toMatchObject({ ok: true, verdict: 'fail', reasons: ['second-seat-zero-receipts'] });
    const absentEntry = evaluateReviewerHealth(
      healthy({ seatReceipts: [{ seatId: 'seat-a', receipts: 4 }] }),
      isProxy,
    );
    expect(absentEntry).toMatchObject({ ok: true, verdict: 'fail', reasons: ['second-seat-zero-receipts'] });
    // Receipts of the first seat or of an unrelated seat never count for the second one.
    const otherSeat = evaluateReviewerHealth(
      healthy({ seatReceipts: [{ seatId: 'seat-c', receipts: 7 }] }),
      isProxy,
    );
    expect(otherSeat).toMatchObject({ ok: true, verdict: 'fail', reasons: ['second-seat-zero-receipts'] });
    // One receipt is enough to clear it.
    const one = evaluateReviewerHealth(healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: 1 }] }), isProxy);
    expect(one).toMatchObject({ ok: true, verdict: 'ok', reasons: [] });
  });

  it('sums repeated entries of the second seat', () => {
    const result = evaluateReviewerHealth(
      healthy({
        seatReceipts: [
          { seatId: 'seat-b', receipts: 0 },
          { seatId: 'seat-b', receipts: 3 },
        ],
      }),
      isProxy,
    );
    expect(result).toMatchObject({ verdict: 'ok', evidence: expect.arrayContaining(['second-seat-receipts=3']) });
  });

  it('fails with unknown-verdicts-threshold when unknown verdicts >= 3 and stays ok at 2', () => {
    const atTwo = evaluateReviewerHealth(healthy({ unknownVerdicts: 2 }), isProxy);
    const atThree = evaluateReviewerHealth(healthy({ unknownVerdicts: 3 }), isProxy);
    const atFour = evaluateReviewerHealth(healthy({ unknownVerdicts: 4 }), isProxy);
    expect(atTwo).toMatchObject({ ok: true, verdict: 'ok', reasons: [] });
    expect(atThree).toMatchObject({ ok: true, verdict: 'fail', reasons: ['unknown-verdicts-threshold'] });
    expect(atFour).toMatchObject({ ok: true, verdict: 'fail', reasons: ['unknown-verdicts-threshold'] });
    expect(atThree.evidence).toContain('unknown-verdicts=3');
    expect(atThree.evidence).toContain('reason:unknown-verdicts-threshold');
  });

  it('fails with provider-errors-threshold when provider errors >= 5 and stays ok at 4', () => {
    const atFour = evaluateReviewerHealth(healthy({ providerErrors: 4 }), isProxy);
    const atFive = evaluateReviewerHealth(healthy({ providerErrors: 5 }), isProxy);
    const atSix = evaluateReviewerHealth(healthy({ providerErrors: 6 }), isProxy);
    expect(atFour).toMatchObject({ ok: true, verdict: 'ok', reasons: [] });
    expect(atFive).toMatchObject({ ok: true, verdict: 'fail', reasons: ['provider-errors-threshold'] });
    expect(atSix).toMatchObject({ ok: true, verdict: 'fail', reasons: ['provider-errors-threshold'] });
    expect(atFive.evidence).toContain('provider-errors=5');
    expect(atFive.evidence).toContain('reason:provider-errors-threshold');
  });

  it('reports every triggered reason in a fixed order within the evidence bounds', () => {
    const result = evaluateReviewerHealth(
      healthy({ seatReceipts: [], unknownVerdicts: 3, providerErrors: 5 }),
      isProxy,
    );
    expect(result).toEqual({
      ok: true,
      verdict: 'fail',
      reasons: ['second-seat-zero-receipts', 'unknown-verdicts-threshold', 'provider-errors-threshold'],
      evidence: [
        'review-ran=true',
        'chain-seats=2',
        'second-seat-receipts=0',
        'unknown-verdicts=3',
        'provider-errors=5',
        'reason:second-seat-zero-receipts',
        'reason:unknown-verdicts-threshold',
        'reason:provider-errors-threshold',
      ],
      suggestedAction: 'none',
    });
    expect(result.evidence.length).toBeLessThanOrEqual(8);
    expect(result.evidence.every((item) => item.length <= 200)).toBe(true);
  });

  it('returns ok when second seat has receipts and counts are below thresholds, with suggestedAction none', () => {
    const result = evaluateReviewerHealth(healthy({ unknownVerdicts: 2, providerErrors: 4 }), isProxy);
    expect(result).toEqual({
      ok: true,
      verdict: 'ok',
      reasons: [],
      evidence: [
        'review-ran=true',
        'chain-seats=2',
        'second-seat-receipts=2',
        'unknown-verdicts=2',
        'provider-errors=4',
      ],
      suggestedAction: 'none',
    });
  });

  it('never echoes a seat id in the evidence', () => {
    const secret = 'seat-name-that-must-not-leak';
    const result = evaluateReviewerHealth(
      healthy({ seatChain: ['seat-a', secret], seatReceipts: [{ seatId: secret, receipts: 0 }] }),
      isProxy,
    );
    expect(result).toMatchObject({ verdict: 'fail' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('returns unknown probe-unavailable when probe is marked unavailable', () => {
    expect(evaluateReviewerHealth({ unavailable: true }, isProxy)).toEqual(refusal('probe-unavailable'));
    expect(evaluateReviewerHealth({ unavailable: true, reason: 'timeout' }, isProxy)).toEqual(
      refusal('probe-unavailable'),
    );
    // Only a literal true marks the probe unavailable; anything else is a malformed record.
    expect(evaluateReviewerHealth({ unavailable: false }, isProxy)).toEqual(refusal('malformed-record'));
    expect(evaluateReviewerHealth({ unavailable: 'true' }, isProxy)).toEqual(refusal('malformed-record'));
  });

  it('refuses missing or throwing isProxy detector with hostile-input', () => {
    expect(evaluateReviewerHealth(healthy(), undefined as unknown as typeof isProxy)).toEqual(
      refusal('hostile-input'),
    );
    expect(evaluateReviewerHealth(healthy(), 'nope' as unknown as typeof isProxy)).toEqual(refusal('hostile-input'));
    const throwing = (): boolean => {
      throw new Error('detector boom');
    };
    expect(evaluateReviewerHealth(healthy(), throwing)).toEqual(refusal('hostile-input'));
    // A detector that flags everything is as untrustworthy as one that throws.
    expect(evaluateReviewerHealth(healthy(), () => true)).toEqual(refusal('hostile-input'));
  });

  it('refuses null and undefined input with invalid-input', () => {
    expect(evaluateReviewerHealth(null, isProxy)).toEqual(refusal('invalid-input'));
    expect(evaluateReviewerHealth(undefined, isProxy)).toEqual(refusal('invalid-input'));
  });

  it('refuses Proxy, throwing getter, and prototype-polluting keys with hostile-input', () => {
    const hostile = refusal('hostile-input');
    expect(evaluateReviewerHealth(new Proxy(healthy(), {}), isProxy)).toEqual(hostile);
    const nestedProxy = healthy({ seatChain: new Proxy(['seat-a', 'seat-b'], {}) });
    expect(evaluateReviewerHealth(nestedProxy, isProxy)).toEqual(hostile);

    let getterRan = false;
    const getterInput = healthy();
    Object.defineProperty(getterInput, 'providerErrors', {
      enumerable: true,
      get() {
        getterRan = true;
        return 0;
      },
    });
    expect(evaluateReviewerHealth(getterInput, isProxy)).toEqual(hostile);
    expect(getterRan).toBe(false);
    expect(evaluateReviewerHealth(throwingGetter(), isProxy)).toEqual(hostile);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(evaluateReviewerHealth(pollutedKey(key), isProxy)).toEqual(hostile);
      expect(evaluateReviewerHealth(pollutedKey(key, true), isProxy)).toEqual(hostile);
    }
    expect(evaluateReviewerHealth(JSON.parse('{"__proto__":{"polluted":true}}'), isProxy)).toEqual(hostile);

    const symbolKeyed = healthy();
    Object.defineProperty(symbolKeyed, Symbol('hidden'), { enumerable: true, value: 1 });
    expect(evaluateReviewerHealth(symbolKeyed, isProxy)).toEqual(hostile);
    const hiddenKey = healthy();
    Object.defineProperty(hiddenKey, 'extra', { enumerable: false, value: 1 });
    expect(evaluateReviewerHealth(hiddenKey, isProxy)).toEqual(hostile);
    const cyclic = healthy();
    cyclic.seatReceipts = [cyclic];
    expect(evaluateReviewerHealth(cyclic, isProxy)).toEqual(hostile);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses malformed records, non-arrays, sparse arrays, and wrong primitive types with malformed-record', () => {
    const malformed = refusal('malformed-record');
    const refused: readonly [string, unknown][] = [
      ['root number', 7],
      ['root string', 'seat-a'],
      ['root boolean', true],
      ['root array', [healthy()]],
      ['root function', () => healthy()],
      ['missing key', (() => { const r = healthy(); delete r.providerErrors; return r; })()],
      ['extra key', { ...healthy(), extra: 1 }],
      ['empty record', {}],
      ['seatChain number', healthy({ seatChain: 7 })],
      ['seatChain string', healthy({ seatChain: 'seat-a' })],
      ['seatChain boolean', healthy({ seatChain: true })],
      ['seatChain plain object', healthy({ seatChain: { 0: 'seat-a', 1: 'seat-b' } })],
      ['seatChain array-like with lying length', healthy({ seatChain: { length: 1_000_000, 0: 'a' } })],
      ['seatChain over max length', healthy({ seatChain: Array.from({ length: 257 }, (_, i) => `s${i}`) })],
      ['seatChain sparse', healthy({ seatChain: sparse(3, 0, 'seat-a') })],
      ['seatChain number member', healthy({ seatChain: ['seat-a', 2] })],
      ['seatChain empty string member', healthy({ seatChain: ['seat-a', ''] })],
      ['seatChain blank member', healthy({ seatChain: ['seat-a', '   '] })],
      ['seatChain untrimmed member', healthy({ seatChain: ['seat-a', ' seat-b'] })],
      ['seatChain over-long member', healthy({ seatChain: ['seat-a', 'x'.repeat(257)] })],
      ['seatChain empty while review ran', healthy({ seatChain: [], seatReceipts: [] })],
      ['seatReceipts number', healthy({ seatReceipts: 7 })],
      ['seatReceipts string', healthy({ seatReceipts: 'seat-b' })],
      ['seatReceipts plain object', healthy({ seatReceipts: { seatId: 'seat-b', receipts: 1 } })],
      ['seatReceipts array-like with lying length', healthy({ seatReceipts: { length: 1_000_000, 0: {} } })],
      ['seatReceipts sparse', healthy({ seatReceipts: sparse(2, 0, { seatId: 'seat-b', receipts: 1 }) })],
      ['seatReceipts string member', healthy({ seatReceipts: ['seat-b'] })],
      ['seatReceipts null member', healthy({ seatReceipts: [null] })],
      ['seatReceipts member missing receipts', healthy({ seatReceipts: [{ seatId: 'seat-b' }] })],
      ['seatReceipts member extra key', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: 1, note: 'x' }] })],
      ['seatId number', healthy({ seatReceipts: [{ seatId: 2, receipts: 1 }] })],
      ['seatId blank', healthy({ seatReceipts: [{ seatId: ' ', receipts: 1 }] })],
      ['receipts string', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: '1' }] })],
      ['receipts negative', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: -1 }] })],
      ['receipts fractional', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: 1.5 }] })],
      ['receipts NaN', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: Number.NaN }] })],
      ['receipts unsafe integer', healthy({ seatReceipts: [{ seatId: 'seat-b', receipts: 2 ** 53 }] })],
      ['reviewRan string', healthy({ reviewRan: 'true' })],
      ['reviewRan number', healthy({ reviewRan: 1 })],
      ['unknownVerdicts string', healthy({ unknownVerdicts: '3' })],
      ['unknownVerdicts negative', healthy({ unknownVerdicts: -1 })],
      ['unknownVerdicts fractional', healthy({ unknownVerdicts: 2.5 })],
      ['unknownVerdicts null', healthy({ unknownVerdicts: null })],
      ['unknownVerdicts undefined', healthy({ unknownVerdicts: undefined })],
      ['providerErrors string', healthy({ providerErrors: '5' })],
      ['providerErrors negative', healthy({ providerErrors: -5 })],
      ['providerErrors Infinity', healthy({ providerErrors: Number.POSITIVE_INFINITY })],
    ];
    for (const [label, value] of refused) {
      expect({ label, result: evaluateReviewerHealth(value, isProxy) }).toEqual({ label, result: malformed });
    }
  });

  it('refuses a seat chain that repeats a seat id instead of counting one reviewer as two', () => {
    const malformed = refusal('malformed-record');
    const duplicated = healthy({
      seatChain: ['seat-a', 'seat-a'],
      seatReceipts: [{ seatId: 'seat-a', receipts: 1 }],
    });
    expect(evaluateReviewerHealth(duplicated, isProxy)).toEqual(malformed);
    expect(
      evaluateReviewerHealth(
        healthy({ seatChain: ['seat-a', 'seat-b', 'seat-a'], seatReceipts: [{ seatId: 'seat-b', receipts: 1 }] }),
        isProxy,
      ),
    ).toEqual(malformed);
    const distinct = evaluateReviewerHealth(
      healthy({ seatChain: ['seat-a', 'seat-b'], seatReceipts: [{ seatId: 'seat-b', receipts: 1 }] }),
      isProxy,
    );
    expect(distinct).toMatchObject({ ok: true, verdict: 'ok', reasons: [] });
  });

  it('refuses too deeply nested input without throwing', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 8; i += 1) {
      deep = { next: deep };
    }
    expect(evaluateReviewerHealth(healthy({ seatReceipts: [deep] }), isProxy)).toEqual(refusal('malformed-record'));
  });

  it('never throws on an input whose reads all fail', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(evaluateReviewerHealth(revoked.proxy, isProxy)).toEqual(refusal('hostile-input'));
    expect(evaluateReviewerHealth(revoked.proxy, () => false)).toEqual(refusal('hostile-input'));
  });

  it('does not mutate or retain its input', () => {
    const input = healthy({ unknownVerdicts: 3 });
    const before = JSON.stringify(input);
    const result = evaluateReviewerHealth(input, isProxy);
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.isFrozen(input)).toBe(false);
    expect(result).toMatchObject({ verdict: 'fail' });
    (input as { unknownVerdicts: number }).unknownVerdicts = 0;
    expect(evaluateReviewerHealth(input, isProxy)).toMatchObject({ verdict: 'ok' });
  });
});
