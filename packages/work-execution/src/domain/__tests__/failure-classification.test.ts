import { describe, expect, it } from 'vitest';
import { types } from 'node:util';
import {
  classifyFailure,
  classifyGateCauses,
  classifyReviewNoReceipt,
  FAILURE_CLASSIFICATION_ERRORS,
  INFRASTRUCTURE_FAILURE_KINDS,
  isInfrastructureFailureKind,
} from '../failure-classification.js';

const isProxy: (value: unknown) => boolean = types.isProxy;

// The ten per-label codes of REVIEW_DETAIL_CODES (lane-run-decider.ts),
// written out literally so deleting one from the set fails this list.
const UNPARSEABLE_VERDICT_LABEL_CODES: readonly string[] = [
  'unparseable-verdict-empty',
  'unparseable-verdict-no-json',
  'unparseable-verdict-no-fence',
  'unparseable-verdict-multiple-fences',
  'unparseable-verdict-duplicate-keys',
  'unparseable-verdict-extra-keys',
  'unparseable-verdict-bad-verdict-word',
  'unparseable-verdict-bad-findings',
  'unparseable-verdict-truncated',
  'unparseable-verdict-other',
];

describe('classifyFailure (AB-TP5A22)', () => {
  describe('typed infrastructure kinds', () => {
    it('classifies typed lint-arch-timeout on a top-level failing gate record as infrastructure', () => {
      expect(
        classifyFailure({ source: 'gate', verdict: 'fail', cause: 'lint-arch-timeout' }, isProxy),
      ).toEqual({ kind: 'infrastructure', infraKind: 'lint-arch-timeout' });
    });

    it('classifies typed sandbox-start-failed on fail and unknown gate records as infrastructure', () => {
      const expected = { kind: 'infrastructure', infraKind: 'sandbox-start-failed' };
      for (const verdict of ['fail', 'unknown'] as const) {
        const element = { verdict, cause: 'sandbox-start-failed' };
        expect(classifyFailure({ source: 'gate', ...element }, isProxy)).toEqual(expected);
        expect(classifyFailure({ source: 'gate', results: [element] }, isProxy)).toEqual(expected);
      }
      // A cause outside the list still fails closed on both verdicts.
      expect(classifyFailure({ source: 'gate', verdict: 'fail', cause: 'sandbox-start' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'defect',
      });
      expect(classifyFailure({ source: 'gate', verdict: 'unknown', cause: 'sandbox-start' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('classifies typed missing-generated-types on a top-level failing gate record as infrastructure', () => {
      expect(
        classifyFailure(
          { source: 'gate', verdict: 'fail', cause: 'missing-generated-types' },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'missing-generated-types' });
    });

    it('maps lint:arch exit 137 with host resource-exhausted shape to infrastructure resource-exhausted', () => {
      expect(
        classifyFailure(
          { source: 'gate', results: [{ verdict: 'unknown', exitCode: 137, cause: 'resource-exhausted' }] },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'resource-exhausted' });
    });

    it('maps lint:arch exit 143 with host resource-exhausted shape to infrastructure resource-exhausted', () => {
      expect(
        classifyFailure(
          { source: 'gate', results: [{ verdict: 'unknown', exitCode: 143, cause: 'resource-exhausted' }] },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'resource-exhausted' });
    });

    it('honours resource-exhausted on a verdict fail results element', () => {
      expect(
        classifyFailure(
          { source: 'gate', results: [{ verdict: 'fail', cause: 'resource-exhausted' }] },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'resource-exhausted' });
    });

    it('honours resource-exhausted in the top-level unknown-verdict form', () => {
      expect(
        classifyFailure({ source: 'gate', verdict: 'unknown', cause: 'resource-exhausted' }, isProxy),
      ).toEqual({ kind: 'infrastructure', infraKind: 'resource-exhausted' });
    });

    it('classifies an invalid-receipt no-receipt as infrastructure unparseable-verdict', () => {
      expect(
        classifyFailure({ source: 'review', outcome: 'no-receipt', reason: 'invalid-receipt' }, isProxy),
      ).toEqual({ kind: 'infrastructure', infraKind: 'unparseable-verdict' });
    });

    it('maps every unparseable-verdict detail code to infrastructure unparseable-verdict', () => {
      const codes: readonly string[] = [
        'unparseable-verdict',
        'empty',
        ...UNPARSEABLE_VERDICT_LABEL_CODES,
      ];
      for (const code of codes) {
        expect(
          classifyFailure(
            { source: 'review', verdict: 'unknown', reasonCode: 'review-unknown', detail: code },
            isProxy,
          ),
          `detail code ${code}`,
        ).toEqual({ kind: 'infrastructure', infraKind: 'unparseable-verdict' });
        expect(
          classifyFailure(
            { source: 'review', verdict: 'unknown', unknownReason: code },
            isProxy,
          ),
          `unknownReason ${code}`,
        ).toEqual({ kind: 'infrastructure', infraKind: 'unparseable-verdict' });
      }
    });

    it('classifies a failed verdict with review-unknown reasonCode and unparseable detail as infrastructure', () => {
      expect(
        classifyFailure(
          { source: 'review', verdict: 'failed', reasonCode: 'review-unknown', detail: 'unparseable-verdict' },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'unparseable-verdict' });
    });

    it('classifies a nested receipt with an unparseable unknownReason as infrastructure', () => {
      expect(
        classifyFailure(
          { source: 'review', outcome: 'receipt', receipt: { verdict: 'unknown', unknownReason: 'unparseable-verdict' } },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'unparseable-verdict' });
    });
  });

  describe('defect and unknown-failure-kind', () => {
    it('returns defect error for failed gate command with exitCode 1 and no infra cause', () => {
      expect(classifyFailure({ source: 'gate', verdict: 'failed', exitCode: 1 }, isProxy)).toEqual({
        kind: 'defect',
        error: 'defect',
      });
    });

    it('returns defect error for review passed, failed, and no-findings-on-fail', () => {
      const inputs: readonly unknown[] = [
        { source: 'review', verdict: 'passed' },
        { source: 'review', verdict: 'failed' },
        { source: 'review', outcome: 'failed', reasonCode: 'review-failed' },
        { source: 'review', outcome: 'passed', reasonCode: 'review-passed' },
        { source: 'review', outcome: 'receipt', receipt: { verdict: 'failed' } },
        { source: 'review', verdict: 'unknown', unknownReason: 'no-findings-on-fail' },
        { source: 'review', reasonCode: 'review-unknown', detail: 'no-findings-on-fail' },
      ];
      for (const input of inputs) {
        expect(classifyFailure(input, isProxy), JSON.stringify(input)).toEqual({
          kind: 'defect',
          error: 'defect',
        });
      }
    });

    it('classifies a nested receipt with no-findings-on-fail as defect', () => {
      expect(
        classifyFailure(
          { source: 'review', outcome: 'receipt', receipt: { verdict: 'unknown', unknownReason: 'no-findings-on-fail' } },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'defect' });
    });

    it('returns unknown-failure-kind for empty gate, untagged exitCode, and review-unavailable', () => {
      expect(classifyFailure({ source: 'gate' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyFailure({ source: 'gate', exitCode: 1 }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyFailure({ source: 'gate', results: [] }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyFailure({ source: 'review', verdict: 'unknown', unknownReason: 'unrecognized-code' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyGateCauses([], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyReviewNoReceipt('review-unavailable', isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('returns malformed-input for a review receipt outcome without a receipt record', () => {
      expect(classifyFailure({ source: 'review', outcome: 'receipt' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
    });
  });

  describe('gate results precedence (first non-pass in declared order)', () => {
    it('classifies infrastructure from a pass followed by a lint-arch-timeout fail', () => {
      expect(
        classifyFailure(
          {
            source: 'gate',
            results: [
              { verdict: 'pass' },
              { verdict: 'fail', cause: 'lint-arch-timeout' },
            ],
          },
          isProxy,
        ),
      ).toEqual({ kind: 'infrastructure', infraKind: 'lint-arch-timeout' });
    });

    it('classifies defect when a later resource-exhausted follows an earlier causeless failure', () => {
      expect(
        classifyFailure(
          {
            source: 'gate',
            results: [
              { verdict: 'pass' },
              { verdict: 'fail' },
              { verdict: 'fail', cause: 'resource-exhausted' },
            ],
          },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'defect' });
    });

    it('classifies unknown-failure-kind when congestion precedes resource-exhausted', () => {
      expect(
        classifyFailure(
          {
            source: 'gate',
            results: [
              { verdict: 'pass' },
              { verdict: 'unknown', cause: 'gate-slot-wait-limit' },
              { verdict: 'unknown', cause: 'resource-exhausted' },
            ],
          },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'unknown-failure-kind' });
    });

    it('classifies unknown-failure-kind when environment-not-installed precedes a resource-exhausted fail', () => {
      expect(
        classifyFailure(
          {
            source: 'gate',
            results: [
              { verdict: 'pass' },
              { verdict: 'unknown', cause: 'environment-not-installed' },
              { verdict: 'fail', cause: 'resource-exhausted' },
            ],
          },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'unknown-failure-kind' });
    });
  });

  describe('pass-with-cause refusals', () => {
    it('never classifies a passing or verdict-less result carrying an infra cause as infrastructure', () => {
      const inputs: readonly unknown[] = [
        { source: 'gate', verdict: 'pass', cause: 'resource-exhausted' },
        { source: 'gate', cause: 'lint-arch-timeout' },
        { source: 'gate', results: [{ verdict: 'pass', cause: 'resource-exhausted' }] },
      ];
      for (const input of inputs) {
        expect(classifyFailure(input, isProxy), JSON.stringify(input)).toEqual({
          kind: 'defect',
          error: 'unknown-failure-kind',
        });
      }
    });
  });

  describe('typed-field-only classification', () => {
    it('returns unknown-failure-kind when only lane-controlled text is present without typed cause or failing verdict', () => {
      expect(classifyFailure({ source: 'gate', outputTail: 'TS6053 .next/types' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyFailure({ source: 'gate', detail: 'lint:arch timed out' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(
        classifyFailure(
          { source: 'gate', results: [{ verdict: 'unknown', outputTail: 'lint:arch timed out' }] },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'unknown-failure-kind' });
    });

    it('returns defect, never infrastructure, for a failing command whose tail mentions .next/types', () => {
      expect(
        classifyFailure(
          { source: 'gate', results: [{ verdict: 'fail', outputTail: 'TS6053 .next/types' }] },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'defect' });
    });

    it('classifies typed lint-arch-timeout and resource-exhausted as infrastructure and untagged timeout as unknown-failure-kind', () => {
      expect(
        classifyFailure({ source: 'gate', results: [{ verdict: 'fail', cause: 'lint-arch-timeout' }] }, isProxy),
      ).toEqual({ kind: 'infrastructure', infraKind: 'lint-arch-timeout' });
      expect(
        classifyFailure({ source: 'gate', results: [{ verdict: 'fail', cause: 'resource-exhausted' }] }, isProxy),
      ).toEqual({ kind: 'infrastructure', infraKind: 'resource-exhausted' });
      expect(classifyFailure({ source: 'gate', detail: 'lint:arch timed out' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });
  });

  describe('typed refusals', () => {
    it('returns hostile-input for undefined input', () => {
      expect(classifyFailure(undefined, isProxy)).toEqual({ kind: 'defect', error: 'hostile-input' });
      // A property whose value is `undefined` is refused by the kernel
      // (`unsupported-type`), so the whole record is hostile input.
      expect(classifyFailure({ source: undefined }, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
    });

    it('returns malformed-input for non-object primitives and top-level arrays', () => {
      for (const input of [42, 'gate', true, []]) {
        expect(classifyFailure(input, isProxy), JSON.stringify(input)).toEqual({
          kind: 'defect',
          error: 'malformed-input',
        });
      }
    });

    it('returns unknown-source for records without a gate or review source', () => {
      // A property whose value is `undefined` is refused by the kernel as
      // hostile input before the source check, so it is covered below
      // instead of here.
      for (const source of ['ci', '', 7]) {
        expect(classifyFailure({ source }, isProxy), JSON.stringify(source)).toEqual({
          kind: 'defect',
          error: 'unknown-source',
        });
      }
    });

    it('returns malformed-input when input is null', () => {
      expect(classifyFailure(null, isProxy)).toEqual({ kind: 'defect', error: 'malformed-input' });
      expect(classifyGateCauses(null as unknown as readonly unknown[], isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
      expect(classifyReviewNoReceipt(null, isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
    });

    it('returns unknown-failure-kind when unknownReason is null', () => {
      expect(
        classifyFailure({ source: 'review', verdict: 'unknown', unknownReason: null }, isProxy),
      ).toEqual({ kind: 'defect', error: 'unknown-failure-kind' });
    });

    it('returns malformed-input for non-array and array-like results', () => {
      expect(classifyFailure({ source: 'gate', results: {} }, isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
      expect(classifyFailure({ source: 'gate', results: 'bad' }, isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
      expect(
        classifyFailure(
          { source: 'gate', results: { length: 1, 0: { verdict: 'fail', cause: 'resource-exhausted' } } },
          isProxy,
        ),
      ).toEqual({ kind: 'defect', error: 'malformed-input' });
      expect(classifyGateCauses({} as unknown as readonly unknown[], isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
    });

    it('returns hostile-input for sparse array-hole results', () => {
      // eslint-disable-next-line no-sparse-arrays
      const withHole: unknown[] = [, ];
      expect(classifyFailure({ source: 'gate', results: withHole }, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
      expect(classifyGateCauses(withHole, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
    });

    it('returns hostile-input without invoking throwing getter or Proxy traps', () => {
      let getterCalls = 0;
      const hostile: Record<string, unknown> = {};
      Object.defineProperty(hostile, 'source', {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error('getter must never run');
        },
      });
      expect(classifyFailure(hostile, isProxy)).toEqual({ kind: 'defect', error: 'hostile-input' });
      expect(getterCalls).toBe(0);

      let trapCalls = 0;
      const proxied = new Proxy(
        { source: 'gate', verdict: 'fail', cause: 'resource-exhausted' },
        {
          get() {
            trapCalls += 1;
            return undefined;
          },
        },
      );
      expect(classifyFailure(proxied, isProxy)).toEqual({ kind: 'defect', error: 'hostile-input' });
      expect(trapCalls).toBe(0);
    });

    it('returns unknown-failure-kind for special __proto__ key without reading prototype', () => {
      const hostile = JSON.parse(
        '{"source":"gate","verdict":"unknown","__proto__":{"cause":"resource-exhausted"}}',
      ) as Record<string, unknown>;
      expect(Object.getOwnPropertyDescriptor(hostile, 'cause')).toBeUndefined();
      expect(classifyFailure(hostile, isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('returns hostile-input when oversized array or PlainDataLimits budget is exceeded', () => {
      const oversized = Array.from({ length: 1025 }, () => 'resource-exhausted');
      expect(classifyGateCauses(oversized, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
      expect(
        classifyFailure({ source: 'gate', results: oversized }, isProxy),
      ).toEqual({ kind: 'defect', error: 'hostile-input' });
    });

    it('returns hostile-input when isProxy detector is missing', () => {
      expect(
        classifyFailure({ source: 'gate', verdict: 'fail', cause: 'resource-exhausted' }, undefined as unknown as (value: unknown) => boolean),
      ).toEqual({ kind: 'defect', error: 'hostile-input' });
      expect(classifyGateCauses(['resource-exhausted'], undefined as unknown as (value: unknown) => boolean)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
    });

    it('refuses a gate record whose outputTail exceeds the kernel string limit as hostile-input, so wiring must project', () => {
      const projected = {
        source: 'gate',
        results: [{ verdict: 'unknown', exitCode: 137, cause: 'resource-exhausted', outputTail: 'x'.repeat(20_000) }],
      };
      expect(classifyFailure(projected, isProxy)).toEqual({ kind: 'defect', error: 'hostile-input' });
    });
  });

  describe('classifyGateCauses', () => {
    it('classifies each typed infrastructure cause in the list as infrastructure', () => {
      expect(classifyGateCauses(['resource-exhausted'], isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'resource-exhausted',
      });
      expect(classifyGateCauses(['missing-generated-types'], isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'missing-generated-types',
      });
      expect(classifyGateCauses(['lint-arch-timeout'], isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'lint-arch-timeout',
      });
    });

    it('returns unknown-failure-kind for congestion causes and unrecognized entries', () => {
      expect(classifyGateCauses(['environment-not-installed', 'resource-exhausted'], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyGateCauses(['gate-slot-wait-limit'], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyGateCauses([42], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('skips leading null entries and decides from the first non-null cause', () => {
      expect(classifyGateCauses([null, null, 'lint-arch-timeout'], isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'lint-arch-timeout',
      });
      expect(classifyGateCauses([null, 'resource-exhausted', 'lint-arch-timeout'], isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'resource-exhausted',
      });
      expect(classifyGateCauses([null, 'environment-not-installed', 'resource-exhausted'], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyGateCauses([null, null], isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('classifyGateCauses refuses a Proxy reporting length 1 with hostile-input and zero trap calls', () => {
      let trapCalls = 0;
      const proxied = new Proxy(['resource-exhausted'], {
        get(target, key) {
          trapCalls += 1;
          return Reflect.get(target, key);
        },
      });
      expect(classifyGateCauses(proxied, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
      expect(trapCalls).toBe(0);
    });
  });

  describe('classifyReviewNoReceipt', () => {
    it('classifies invalid-receipt as infrastructure and other reasons as unknown-failure-kind', () => {
      expect(classifyReviewNoReceipt('invalid-receipt', isProxy)).toEqual({
        kind: 'infrastructure',
        infraKind: 'unparseable-verdict',
      });
      expect(classifyReviewNoReceipt('review-unavailable', isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
      expect(classifyReviewNoReceipt('not-read-only', isProxy)).toEqual({
        kind: 'defect',
        error: 'unknown-failure-kind',
      });
    });

    it('classifyReviewNoReceipt returns malformed-input for non-string reason', () => {
      expect(classifyReviewNoReceipt(123, isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
      expect(classifyReviewNoReceipt(['invalid-receipt'], isProxy)).toEqual({
        kind: 'defect',
        error: 'malformed-input',
      });
    });

    it('returns hostile-input for an over-long reason in both classifyFailure and classifyReviewNoReceipt', () => {
      const tooLong = 'r'.repeat(16_385);
      expect(classifyReviewNoReceipt(tooLong, isProxy)).toEqual({
        kind: 'defect',
        error: 'hostile-input',
      });
      expect(
        classifyFailure({ source: 'review', outcome: 'no-receipt', reason: tooLong }, isProxy),
      ).toEqual({ kind: 'defect', error: 'hostile-input' });
    });
  });

  describe('helpers', () => {
    it('isInfrastructureFailureKind accepts exactly the five kinds', () => {
      expect(INFRASTRUCTURE_FAILURE_KINDS).toHaveLength(5);
      expect(INFRASTRUCTURE_FAILURE_KINDS).toContain('sandbox-start-failed');
      for (const kind of INFRASTRUCTURE_FAILURE_KINDS) {
        expect(isInfrastructureFailureKind(kind)).toBe(true);
      }
      expect(isInfrastructureFailureKind('gate-slot-wait-limit')).toBe(false);
      expect(isInfrastructureFailureKind('no-findings-on-fail')).toBe(false);
      expect(isInfrastructureFailureKind(42)).toBe(false);
      expect(isInfrastructureFailureKind(null)).toBe(false);
      expect(FAILURE_CLASSIFICATION_ERRORS).toContain('defect');
    });
  });
});
