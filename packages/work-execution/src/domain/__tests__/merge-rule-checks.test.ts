import { describe, expect, it } from 'vitest';

import type { MergeCheckConclusion, MergeCheckFact, MergeChecksInput } from '../merge-rule-checks.js';
import { evaluateMergeChecks } from '../merge-rule-checks.js';

function fact(name: string, conclusion: MergeCheckConclusion): MergeCheckFact {
  return { name, conclusion };
}

function input(
  checks: readonly MergeCheckFact[] | null,
  required: readonly string[] = ['gate', 'premerge'],
  everyFailureBlocks = false,
): MergeChecksInput {
  return { checks, required, everyFailureBlocks };
}

describe('evaluateMergeChecks', () => {
  it('is clean when every check succeeded, was skipped or is neutral and every required one succeeded', () => {
    expect(
      evaluateMergeChecks(
        input([
          fact('gate', 'success'),
          fact('premerge', 'success'),
          fact('a', 'skipped'),
          fact('b', 'neutral'),
          fact('gate', 'skipped'),
        ]),
      ),
    ).toEqual({ outcome: 'clean' });
  });

  it('proceeds past a failed check that is not required and names it', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed-out', 'action-required', 'stale', 'other'] as const) {
      expect(
        evaluateMergeChecks(
          input([
            fact('gate', 'success'),
            fact('premerge', 'success'),
            fact('z', conclusion),
            fact('lint', conclusion),
            fact('z', conclusion),
          ]),
        ),
      ).toEqual({ outcome: 'proceed', otherFailed: ['lint', 'z'] });
    }
  });

  it('is blocked by every failed check when every failure blocks', () => {
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'success'), fact('premerge', 'success'), fact('z', 'failure'), fact('lint', 'cancelled')], [
          'gate',
          'premerge',
        ], true),
      ),
    ).toEqual({ outcome: 'blocked', failed: ['lint', 'z'], restartable: [] });
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'success'), fact('premerge', 'success'), fact('z', 'cancelled')], ['gate', 'premerge'], true),
      ),
    ).toEqual({ outcome: 'blocked', failed: ['z'], restartable: [] });
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'success'), fact('premerge', 'success'), fact('z', 'other')], ['gate', 'premerge'], true),
      ),
    ).toEqual({ outcome: 'undecided', reason: 'unclear-conclusion' });
  });

  it('waits while any check runs, also beside a failed one', () => {
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'failure'), fact('z', 'pending'), fact('a', 'pending')]),
      ),
    ).toEqual({ outcome: 'wait', pending: ['a', 'z'], missing: ['premerge'] });
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'success'), fact('premerge', 'success'), fact('gate', 'pending')]),
      ),
    ).toEqual({ outcome: 'wait', pending: ['gate'], missing: [] });
  });

  it('waits for a required name without a check and names it', () => {
    expect(evaluateMergeChecks(input([fact('z', 'failure')]))).toEqual({
      outcome: 'wait',
      pending: [],
      missing: ['gate', 'premerge'],
    });
  });

  it('is blocked by a failed required check', () => {
    expect(evaluateMergeChecks(input([fact('gate', 'failure')]))).toEqual({
      outcome: 'blocked',
      failed: ['gate'],
      restartable: [],
    });
    expect(
      evaluateMergeChecks(input([fact('gate', 'success'), fact('premerge', 'success'), fact('gate', 'failure')])),
    ).toEqual({ outcome: 'blocked', failed: ['gate'], restartable: [] });
    expect(
      evaluateMergeChecks(input([fact('gate', 'failure'), fact('gate', 'success'), fact('premerge', 'success')])),
    ).toEqual({ outcome: 'blocked', failed: ['gate'], restartable: [] });
  });

  it('offers a required check for a restart only when nothing but a stop failed', () => {
    expect(
      evaluateMergeChecks(
        input([
          fact('gate', 'cancelled'),
          fact('gate', 'timed-out'),
          fact('gate', 'success'),
          fact('premerge', 'success'),
          fact('z', 'failure'),
        ]),
      ),
    ).toEqual({ outcome: 'blocked', failed: ['gate'], restartable: ['gate'] });
    expect(
      evaluateMergeChecks(input([fact('gate', 'cancelled'), fact('gate', 'failure'), fact('premerge', 'success')])),
    ).toEqual({ outcome: 'blocked', failed: ['gate'], restartable: [] });
    expect(
      evaluateMergeChecks(input([fact('gate', 'cancelled'), fact('premerge', 'failure')])),
    ).toEqual({ outcome: 'blocked', failed: ['gate', 'premerge'], restartable: [] });
  });

  it('counts a required check that was only skipped or neutral as failed', () => {
    expect(evaluateMergeChecks(input([fact('gate', 'skipped'), fact('premerge', 'neutral')]))).toEqual({
      outcome: 'blocked',
      failed: ['gate', 'premerge'],
      restartable: [],
    });
  });

  it('is undecided for a stale or unknown conclusion of a required check', () => {
    expect(evaluateMergeChecks(input([fact('gate', 'stale'), fact('premerge', 'success')]))).toEqual({
      outcome: 'undecided',
      reason: 'unclear-conclusion',
    });
    expect(evaluateMergeChecks(input([fact('gate', 'other'), fact('premerge', 'success')]))).toEqual({
      outcome: 'undecided',
      reason: 'unclear-conclusion',
    });
    expect(
      evaluateMergeChecks(input([fact('gate', 'stale'), fact('gate', 'success'), fact('premerge', 'success')])),
    ).toEqual({ outcome: 'clean' });
  });

  it('names an unknown conclusion of a check that is not required instead of treating it as clean', () => {
    expect(
      evaluateMergeChecks(
        input([
          fact('gate', 'success'),
          fact('premerge', 'success'),
          fact('z', 'unknown' as MergeCheckConclusion),
        ]),
      ),
    ).toEqual({ outcome: 'proceed', otherFailed: ['z'] });
    expect(
      evaluateMergeChecks(
        input([fact('gate', 'unknown' as MergeCheckConclusion), fact('premerge', 'success')]),
      ),
    ).toEqual({ outcome: 'undecided', reason: 'unclear-conclusion' });
    expect(
      evaluateMergeChecks(
        input([
          fact('gate', 'success'),
          fact('premerge', 'success'),
          fact('z', 'unknown' as MergeCheckConclusion),
        ], ['gate', 'premerge'], true),
      ),
    ).toEqual({ outcome: 'undecided', reason: 'unclear-conclusion' });
    expect(
      evaluateMergeChecks(
        input([
          fact('gate', 'success'),
          fact('premerge', 'success'),
          fact('gate', 'unknown' as MergeCheckConclusion),
        ]),
      ),
    ).toEqual({ outcome: 'clean' });
  });

  it('is undecided without readable checks or without required names', () => {
    expect(evaluateMergeChecks(input(null, []))).toEqual({ outcome: 'undecided', reason: 'checks-unreadable' });
    expect(evaluateMergeChecks(input([fact('gate', 'success'), fact('premerge', 'success')], []))).toEqual({
      outcome: 'undecided',
      reason: 'no-required-names',
    });
  });
});
