/**
 * ADV11 tests: the advisory gate-reason-codes and flake-detection invariant.
 * Threshold boundaries, redaction of secret-shaped codes and matched text,
 * same-sha flake detection, cost lines, and every typed refusal under hostile
 * input. Each refusal is a typed reason and never echoes the rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  ADV11_FLAKE_MIN_PASS_FAIL_PAIRS,
  ADV11_MIN_DOMINANT_SHARE,
  ADV11_MIN_GATE_FAILURES,
  evaluateAdvisoryGateReason,
  TEST_GATE_REASON_CODES,
} from '../advisory-gate-reason.js';
import { DOCTOR_ACTION_MENU } from '../invariant-doctor.js';

const isProxy = types.isProxy;
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

function failure(code: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { code, ...extra };
}

function input(
  gateFailures: unknown,
  shaOutcomes: unknown = [],
  gateAfterReviewMs: unknown = 0,
): unknown {
  return { gateFailures, shaOutcomes, gateAfterReviewMs };
}

function evaluate(value: unknown): ReturnType<typeof evaluateAdvisoryGateReason> {
  return evaluateAdvisoryGateReason(value, isProxy);
}

function repeatedFailures(specs: readonly [string, number][]): unknown[] {
  const out: unknown[] = [];
  for (const [code, count] of specs) {
    for (let i = 0; i < count; i += 1) out.push(failure(code));
  }
  return out;
}

function shaOutcomes(specs: readonly [string, 'pass' | 'fail', number][]): unknown[] {
  const out: unknown[] = [];
  for (const [sha, verdict, count] of specs) {
    for (let i = 0; i < count; i += 1) out.push({ sha, verdict });
  }
  return out;
}

function throwingGetter(): unknown {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, 'gateFailures', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKey(key: string): unknown {
  const obj: Record<string, unknown> = input([], [], 0) as Record<string, unknown>;
  Object.defineProperty(obj, key, { enumerable: true, value: 'x', configurable: true, writable: true });
  return obj;
}

describe('evaluateAdvisoryGateReason', () => {
  describe('threshold boundaries', () => {
    it(`treats ${ADV11_MIN_GATE_FAILURES - 1} failures as ok with no dominant reason`, () => {
      const result = evaluate(input(repeatedFailures([['outside-owned-paths', 3]])));
      expect(result).toMatchObject({ ok: true, verdict: 'ok', dominantReason: null, flakyShas: [], requestedReGate: false, action: 'none' });
    });

    it(`fails at exactly ${ADV11_MIN_GATE_FAILURES} failures when one non-test code holds ${ADV11_MIN_DOMINANT_SHARE} of the total, and records its code and count`, () => {
      const result = evaluate(input(repeatedFailures([['secret-pattern', 2], ['test-failure', 2]])));
      expect(result).toMatchObject({
        ok: true,
        verdict: 'fail',
        requestedReGate: false,
        action: 'DA-inspect-host',
        dominantReason: { code: 'secret-pattern', count: 2 },
      });
      expect(result.ok && result.evidence).toContain('code:secret-pattern count:2');
    });

    it('stays ok when no single non-test code reaches the dominant share', () => {
      const result = evaluate(
        input(repeatedFailures([['secret-pattern', 1], ['outside-owned-paths', 1], ['test-failure', 2]])),
      );
      expect(result).toMatchObject({ ok: true, verdict: 'ok', dominantReason: null, action: 'none' });
    });

    it('stays ok when the only near-majority code is a test-only code', () => {
      const result = evaluate(input(repeatedFailures([['secret-pattern', 2], ['test-failure', 3]])));
      expect(result).toMatchObject({ ok: true, verdict: 'ok', dominantReason: null });
    });

    it('fails when a non-test code is dominant among five failures', () => {
      const result = evaluate(input(repeatedFailures([['outside-owned-paths', 3], ['test-failure', 2]])));
      expect(result).toMatchObject({
        ok: true,
        verdict: 'fail',
        dominantReason: { code: 'outside-owned-paths', count: 3 },
      });
      expect(result.ok && result.evidence).toContain('code:outside-owned-paths count:3');
    });

    it('covers every declared test-only reason code as non-dominant', () => {
      for (const code of TEST_GATE_REASON_CODES) {
        const result = evaluate(input(repeatedFailures([['secret-pattern', 2], [code, 3]])));
        expect(result).toMatchObject({ ok: true, verdict: 'ok', dominantReason: null });
      }
    });
  });

  describe('redaction', () => {
    it('fails on a secret-shaped code but never echoes the code or matched text anywhere in the result', () => {
      const result = evaluate(
        input([
          failure(FAKE_KEY),
          failure(FAKE_KEY),
          failure('test-failure'),
          failure('test-failure'),
        ], [], 0),
      );
      expect(result).toMatchObject({ ok: true, verdict: 'fail' });
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
      expect(result.ok && result.dominantReason?.code).not.toBe(FAKE_KEY);
      expect(result.ok && result.evidence.join(' ')).not.toContain(FAKE_KEY);
    });

    it('never copies detail or matchedText into the result', () => {
      const detail = `stack trace mentioning ${FAKE_KEY}`;
      const matchedText = `token=ghp_${'a1B2c3D4e5'.repeat(3)}`;
      const result = evaluate(
        input(repeatedFailures([['secret-pattern', 3], ['test-failure', 2]]).map((_, i) =>
          i === 0 ? failure('secret-pattern', { detail, matchedText }) : failure('secret-pattern'),
        ), [], 0),
      );
      expect(result).toMatchObject({ ok: true, verdict: 'fail' });
      expect(JSON.stringify(result)).not.toContain(detail);
      expect(JSON.stringify(result)).not.toContain(matchedText);
    });
  });

  describe('same-sha flake detection', () => {
    it(`fails when one sha has ${ADV11_FLAKE_MIN_PASS_FAIL_PAIRS} passes and ${ADV11_FLAKE_MIN_PASS_FAIL_PAIRS} fails, records it, and never requests a re-gate`, () => {
      const sha = 'abc123def456';
      const result = evaluate(
        input([], shaOutcomes([[sha, 'pass', 3], [sha, 'fail', 3]]), 0),
      );
      expect(result).toMatchObject({ ok: true, verdict: 'fail', requestedReGate: false });
      expect(result.ok && result.flakyShas).toEqual([{ sha, passCount: 3, failCount: 3 }]);
      expect(result.ok && DOCTOR_ACTION_MENU.includes(result.action)).toBe(true);
      expect(result.ok && result.action).toBe('DA-inspect-host');
    });

    it('stays ok with only 2 passes and 2 fails on the same sha', () => {
      const result = evaluate(input([], shaOutcomes([['abc123', 'pass', 2], ['abc123', 'fail', 2]]), 0));
      expect(result).toMatchObject({ ok: true, verdict: 'ok', flakyShas: [] });
    });

    it('stays ok when a sha passes often but never fails', () => {
      const result = evaluate(input([], shaOutcomes([['abc123', 'pass', 6]]), 0));
      expect(result).toMatchObject({ ok: true, verdict: 'ok', flakyShas: [] });
    });

    it('never echoes a secret-shaped sha in flakyShas or evidence', () => {
      const token = `sk-${'Zq9xW8vR7tY6uI5oP4aS3dF2'}`;
      const result = evaluate(input([], shaOutcomes([[token, 'pass', 3], [token, 'fail', 3]]), 0));
      expect(result).toMatchObject({ ok: true, verdict: 'fail', requestedReGate: false });
      expect(result.ok && result.flakyShas).toHaveLength(1);
      expect(result.ok && result.flakyShas[0]).toMatchObject({ passCount: 3, failCount: 3 });
      expect(JSON.stringify(result)).not.toContain(token);
    });

    it('reports two distinct flaky shas and names both in the evidence', () => {
      const result = evaluate(
        input([], shaOutcomes([['sha-one', 'pass', 3], ['sha-one', 'fail', 3], ['sha-two', 'pass', 4], ['sha-two', 'fail', 4]]), 0),
      );
      expect(result).toMatchObject({ ok: true, verdict: 'fail' });
      expect(result.ok && result.flakyShas.map((f) => f.sha).sort()).toEqual(['sha-one', 'sha-two']);
      expect(result.ok && result.evidence.some((line) => line.includes('flaky:sha-one'))).toBe(true);
      expect(result.ok && result.evidence.some((line) => line.includes('flaky:sha-two'))).toBe(true);
    });
  });

  describe('cost line', () => {
    it('carries a measured gateAfterReviewMs into the cost line', () => {
      const result = evaluate(input([], [], 1250));
      expect(result.ok && result.costLines).toEqual([{ kind: 'gate-after-review', durationMs: 1250 }]);
    });

    it('preserves null gateAfterReviewMs as unmeasured instead of zero', () => {
      const result = evaluate(input([], [], null));
      expect(result.ok && result.costLines).toEqual([{ kind: 'gate-after-review', durationMs: null }]);
    });
  });

  describe('refusals and hostile input', () => {
    it('refuses null, undefined, and missing required fields with invalid-input', () => {
      expect(evaluate(null)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(undefined)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({})).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({ gateFailures: [], shaOutcomes: [] })).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({ gateFailures: [], gateAfterReviewMs: 0 })).toEqual({ ok: false, reason: 'invalid-input' });
    });

    it('refuses non-array and array-like inputs without treating them as empty', () => {
      expect(evaluate(input({}))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input({ items: [] }))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input(5))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input('nope'))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], 'nope'))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], null))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input({ unavailable: false }))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], { unavailable: true, extra: 1 }))).toEqual({ ok: false, reason: 'invalid-input' });
    });

    it('refuses array-like objects, including a lying or enormous length, as hostile-input in either array field', () => {
      const arrayLikes: unknown[] = [
        { length: 2, 0: 'a', 1: 'b' },
        { length: 9 },
        { length: 0 },
        { length: Number.MAX_SAFE_INTEGER },
        { length: 4_294_967_295 },
        { length: -1 },
        { length: 'many' },
        { 0: failure('secret-pattern') },
        { length: 1, 0: failure('secret-pattern') },
      ];
      for (const arrayLike of arrayLikes) {
        expect(evaluate(input(arrayLike))).toEqual({ ok: false, reason: 'hostile-input' });
        expect(evaluate(input([], arrayLike))).toEqual({ ok: false, reason: 'hostile-input' });
      }
    });

    it('refuses malformed failure records, unknown keys, and invalid duration values', () => {
      expect(evaluate(input([{ code: 'ok', extra: 1 }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([{ code: 7 }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([{ code: null }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([{}]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [{ sha: 'abc', verdict: 'maybe' }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [{ sha: 9, verdict: 'pass' }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [{ sha: 'abc' }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [{ sha: 'abc', verdict: 'pass', extra: true }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [], -1))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [], Number.NaN))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [], Number.POSITIVE_INFINITY))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input([], [], '1250'))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({ gateFailures: [], shaOutcomes: [], gateAfterReviewMs: 0, extra: true })).toEqual({ ok: false, reason: 'invalid-input' });
    });

    it('refuses throwing getters, proxies, sparse arrays, polluting keys, and oversized inputs', () => {
      expect(evaluate(throwingGetter())).toEqual({ ok: false, reason: 'hostile-input' });

      const proxied = new Proxy(input([], [], 0) as object, {});
      expect(evaluate(proxied)).toEqual({ ok: false, reason: 'hostile-input' });

      const sparse: unknown[] = new Array(3);
      sparse[1] = failure('secret-pattern');
      expect(evaluate(input(sparse))).toEqual({ ok: false, reason: 'hostile-input' });

      for (const key of ['__proto__', 'constructor', 'prototype']) {
        expect(evaluate(pollutedKey(key))).toEqual({ ok: false, reason: 'hostile-input' });
      }

      const oversized = Array.from({ length: 513 }, () => failure('secret-pattern'));
      expect(evaluate(input(oversized))).toEqual({ ok: false, reason: 'hostile-input' });

      const hugeArrayLike = Array.from({ length: 2049 }, () => failure('secret-pattern'));
      expect(evaluate(input([], hugeArrayLike))).toEqual({ ok: false, reason: 'hostile-input' });
    });

    it('refuses hostile item records (polluting key or accessor on an item) as hostile-input', () => {
      const badItem: Record<string, unknown> = failure('secret-pattern');
      Object.defineProperty(badItem, 'constructor', { enumerable: true, value: 'x', configurable: true, writable: true });
      expect(evaluate(input([badItem]))).toEqual({ ok: false, reason: 'hostile-input' });

      const accessorItem: Record<string, unknown> = {};
      Object.defineProperty(accessorItem, 'code', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      expect(evaluate(input([accessorItem]))).toEqual({ ok: false, reason: 'hostile-input' });

      const badOutcome: Record<string, unknown> = { sha: 'abc', verdict: 'pass' };
      Object.defineProperty(badOutcome, 'prototype', { enumerable: true, value: 'x', configurable: true, writable: true });
      expect(evaluate(input([], [badOutcome]))).toEqual({ ok: false, reason: 'hostile-input' });
    });

    it('never invokes getters or traps while refusing hostile input', () => {
      let reads = 0;
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, 'gateFailures', {
        enumerable: true,
        get() {
          reads += 1;
          return [];
        },
      });
      expect(evaluate(obj)).toEqual({ ok: false, reason: 'hostile-input' });
      expect(reads).toBe(0);
    });
  });

  describe('unavailable upstream probe', () => {
    it('returns verdict unknown when upstream probe is unavailable and never treats it as ok', () => {
      for (const marker of [{ unavailable: true }, { unavailable: true, reason: 'timeout' }]) {
        const result = evaluate(marker);
        expect(result).toEqual({
          ok: true,
          verdict: 'unknown',
          evidence: ['refusal:probe-unavailable'],
          dominantReason: null,
          flakyShas: [],
          requestedReGate: false,
          action: 'none',
          costLines: [{ kind: 'gate-after-review', durationMs: null }],
        });
      }
    });

    it('returns verdict unknown when an unavailable marker stands in for a probe field', () => {
      const unknown = {
        ok: true,
        verdict: 'unknown',
        evidence: ['refusal:probe-unavailable'],
        dominantReason: null,
        flakyShas: [],
        requestedReGate: false,
        action: 'none',
        costLines: [{ kind: 'gate-after-review', durationMs: null }],
      };
      const marker = { unavailable: true };
      const fails = repeatedFailures([['secret-pattern', 4]]);
      expect(evaluate(input(marker))).toEqual(unknown);
      expect(evaluate(input([], marker))).toEqual(unknown);
      expect(evaluate(input([], [], marker))).toEqual(unknown);
      expect(evaluate(input(marker, [], 1250))).toEqual(unknown);
      expect(evaluate(input({ unavailable: true, reason: 'timeout' }, []))).toEqual(unknown);
      expect(evaluate(input(fails, marker))).toEqual(unknown);
      expect(evaluate(input(marker, shaOutcomes([['abc', 'pass', 3], ['abc', 'fail', 3]])))).toEqual(unknown);
    });

    it('lets a refusal in another field win over an unavailable marker', () => {
      const marker = { unavailable: true };
      expect(evaluate(input(marker, [{ sha: 'abc' }]))).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate(input(marker, { length: 9 }))).toEqual({ ok: false, reason: 'hostile-input' });
      expect(evaluate(input([], marker, -1))).toEqual({ ok: false, reason: 'invalid-input' });
    });

    it('refuses a malformed unavailable marker instead of trusting it', () => {
      expect(evaluate({ unavailable: false })).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({ unavailable: true, extra: 1 })).toEqual({ ok: false, reason: 'invalid-input' });
      expect(evaluate({ unavailable: true, reason: 5 })).toEqual({ ok: false, reason: 'invalid-input' });
    });
  });

  describe('input budget, token validation, and deterministic output', () => {
    // A stack trace longer than the old 512-character string budget, still
    // inside the current one.
    const LONG_DETAIL = 'at run (/app/packages/work-execution/src/domain/advisory-gate-reason.ts:120:5)\n'.repeat(30);
    const LONG_MATCHED = 'matched rule lane-diff-secret-pattern at line 12 of 30\n'.repeat(20);

    it('accepts 512 failure items with long detail stack traces without false hostile-input', () => {
      expect(LONG_DETAIL.length).toBeGreaterThan(512);
      expect(LONG_MATCHED.length).toBeGreaterThan(512);
      const failures = Array.from({ length: 512 }, () =>
        failure('secret-pattern', { detail: LONG_DETAIL, matchedText: LONG_MATCHED }),
      );
      const outcomes = Array.from({ length: 512 }, (_, index) => ({
        sha: `sha-${index.toString(16).padStart(4, '0')}`,
        verdict: 'pass',
      }));
      const result = evaluate(input(failures, outcomes, 0));
      expect(result).toMatchObject({
        ok: true,
        verdict: 'fail',
        dominantReason: { code: 'secret-pattern', count: 512 },
        flakyShas: [],
      });
      expect(result.ok && result.evidence).toContain('code:secret-pattern count:512');
    });

    it('rejects empty or control-character failure codes and sha tokens', () => {
      const badCodes = [
        '',
        '   ',
        'code\nwith-newline',
        'code\rwith-carriage-return',
        'code\u0000with-null',
        'code\u000bwith-vertical-tab',
        'code\u007fwith-delete',
        'code with a space',
        'c\u00f6de-with-non-ascii',
        `c${'x'.repeat(200)}`,
      ];
      for (const code of badCodes) {
        expect(evaluate(input([failure(code)]))).toEqual({ ok: false, reason: 'invalid-input' });
      }
      const badShas = [
        '',
        '   ',
        'sha\nwith-newline',
        'sha\rwith-carriage-return',
        'sha\u0000with-null',
        'sha\u007fwith-delete',
        'sha with a space',
        `s${'x'.repeat(200)}`,
      ];
      for (const sha of badShas) {
        expect(evaluate(input([], [{ sha, verdict: 'pass' }]))).toEqual({ ok: false, reason: 'invalid-input' });
      }
      // A valid token is still accepted, and no evidence line can be split.
      const accepted = evaluate(input([failure('outside-owned-paths'), failure('outside-owned-paths')]));
      expect(accepted).toMatchObject({ ok: true });
      expect(accepted.ok && accepted.evidence.every((line) => !line.includes('\n') && !line.includes('\r'))).toBe(true);
    });

    it('produces identical dominantReason and sorted flakyShas across input permutations', () => {
      const failures = repeatedFailures([['zeta-code', 2], ['alpha-code', 2]]);
      const outcomes = shaOutcomes([
        ['sha-b', 'pass', 3],
        ['sha-b', 'fail', 3],
        ['sha-a', 'pass', 3],
        ['sha-a', 'fail', 3],
      ]);
      const first = evaluate(input(failures, outcomes, 0));
      const second = evaluate(input([...failures].reverse(), [...outcomes].reverse(), 0));
      // The equal-count tie breaks on the lexicographically smaller code.
      expect(first).toMatchObject({ ok: true, verdict: 'fail', dominantReason: { code: 'alpha-code', count: 2 } });
      expect(first.ok && first.flakyShas.map((flaky) => flaky.sha)).toEqual(['sha-a', 'sha-b']);
      expect(second).toEqual(first);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    });

    it('rejects trap-counting Proxy without invoking any handler trap', () => {
      let traps = 0;
      const counted = (): never => {
        traps += 1;
        throw new Error('trap invoked');
      };
      const handler: ProxyHandler<Record<string, unknown>> = {
        get: counted,
        set: counted,
        has: counted,
        deleteProperty: counted,
        ownKeys: counted,
        defineProperty: counted,
        getOwnPropertyDescriptor: counted,
        getPrototypeOf: counted,
        setPrototypeOf: counted,
        preventExtensions: counted,
        isExtensible: counted,
        apply: counted,
        construct: counted,
      };
      const proxied = new Proxy(input([], [], 0) as Record<string, unknown>, handler);
      expect(evaluate(proxied)).toEqual({ ok: false, reason: 'hostile-input' });
      expect(traps).toBe(0);
    });
  });

  describe('guards against vacuous tests', () => {
    it('is not an identity function: it distinguishes failing inputs from the input itself', () => {
      const value = input(repeatedFailures([['secret-pattern', 4]]));
      const result = evaluate(value);
      expect(result).not.toEqual(value);
      expect(result).toMatchObject({ ok: true, verdict: 'fail' });
    });

    it('is not a constant: threshold changes flip the verdict', () => {
      const below = evaluate(input(repeatedFailures([['secret-pattern', 3]])));
      const above = evaluate(input(repeatedFailures([['secret-pattern', 4]])));
      expect(below).toMatchObject({ verdict: 'ok' });
      expect(above).toMatchObject({ verdict: 'fail' });
    });
  });
});
