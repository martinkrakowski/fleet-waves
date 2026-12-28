/** The converging rule: pure and strict by default. Each refusal starts from a finding that would be kept for later. */
import { describe, expect, it } from 'vitest';

import {
  BRIEF_CHECK_GUARD_WORDS,
  EARLIER_TAGS,
  GUARD_WORDS,
  isConvergingReviewEligible,
  partitionConvergingReview,
} from '../converging-review.js';
import type { ConvergingReviewEligibility, ConvergingReviewFinding } from '../converging-review.js';
import { reopenedPriorIdsOf } from '../re-review-scope.js';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const review = (over: Record<string, unknown> = {}) => ({
  headSha: HEAD,
  verdict: 'failed',
  superseded: false,
  findingCount: 2,
  ...over,
});
const ELIGIBLE: ConvergingReviewEligibility = {
  preMergeOwed: true,
  roundZero: { 'brief-check': [review({ verdict: 'passed', findingCount: 0 })], 'code-review': [review()] },
  baseReviewerModels: ['model-a', 'model-b'],
  reviewerModel: 'model-b',
};
const eligible = (over: Record<string, unknown> = {}) =>
  isConvergingReviewEligible({ ...ELIGIBLE, ...over } as ConvergingReviewEligibility);

describe('isConvergingReviewEligible', () => {
  it('is eligible when one head of the first round has both complete reviews and the reviewer judged the earlier head', () => {
    expect(eligible()).toBe(true);
    const besideOthers = {
      'brief-check': [review({ headSha: OTHER_HEAD }), review({ findingCount: 999 })],
      'code-review': [review({ superseded: true }), review()],
    };
    expect(eligible({ roundZero: besideOthers })).toBe(true);
  });

  it('is not eligible without a complete brief check and code review of one head', () => {
    const incomplete = [
      [],
      [review({ headSha: OTHER_HEAD })],
      [review({ verdict: 'unknown' })],
      [review({ superseded: true })],
      [review({ superseded: undefined })],
      [review({ findingCount: 1000 })],
      [review({ findingCount: -1 })],
      [review({ findingCount: Number.NaN })],
      [null],
      null,
      undefined,
    ];
    for (const list of incomplete) {
      expect(eligible({ roundZero: { ...ELIGIBLE.roundZero, 'brief-check': list } })).toBe(false);
      expect(eligible({ roundZero: { ...ELIGIBLE.roundZero, 'code-review': list } })).toBe(false);
    }
    expect(eligible({ roundZero: undefined })).toBe(false);
    expect(isConvergingReviewEligible(null as unknown as ConvergingReviewEligibility)).toBe(false);
  });

  it('is not eligible when a review of the first round names no full commit id', () => {
    const heads = ['', ' ', 'main', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), ` ${HEAD}`, `${HEAD}\n`, null, undefined, 7];
    for (const headSha of heads) {
      const both = [review({ headSha })];
      expect(eligible({ roundZero: { 'brief-check': both, 'code-review': both } })).toBe(false);
      // Beside a good review it leaves a doubt about the round, so it still refuses.
      expect(eligible({ roundZero: { ...ELIGIBLE.roundZero, 'code-review': [review(), ...both] } })).toBe(false);
    }
    const long = [review({ headSha: 'a'.repeat(64) })];
    expect(eligible({ roundZero: { 'brief-check': long, 'code-review': long } })).toBe(true);
  });

  it('is not eligible for a reviewer that did not judge the earlier head', () => {
    expect(eligible({ reviewerModel: 'model-c' })).toBe(false);
    expect(eligible({ baseReviewerModels: [] })).toBe(false);
    expect(eligible({ baseReviewerModels: null })).toBe(false);
    expect(eligible({ baseReviewerModels: 'model-b' })).toBe(false);
    expect(eligible({ reviewerModel: '', baseReviewerModels: [''] })).toBe(false);
    expect(eligible({ reviewerModel: undefined, baseReviewerModels: [undefined] })).toBe(false);
  });

  it('is not eligible when no pre-merge review is owed', () => {
    for (const preMergeOwed of [false, undefined, null, 'true', 1]) {
      expect(eligible({ preMergeOwed })).toBe(false);
    }
  });
});

const PRIOR = [{ findingId: 'p-1', filePath: 'src/fix.ts' }];
const RESOLVED: ConvergingReviewFinding = { severity: 'nit', summary: '[resolved] p-1 done', filePath: 'src/fix.ts', line: 1 };
const major = (over: Record<string, unknown> = {}): ConvergingReviewFinding =>
  ({ severity: 'major', summary: '[earlier:test] the helper is untested', filePath: 'src/old.ts', line: 50, ...over }) as ConvergingReviewFinding;
type Input = Parameters<typeof partitionConvergingReview<ConvergingReviewFinding>>[0];
const BASE: Omit<Input, 'findings'> = {
  kind: 'code-review',
  prior: PRIOR,
  fixFiles: ['src/fix.ts', 'src/bare.ts'],
  changedLines: [{ path: 'src/fix.ts', ranges: [{ first: 20, last: 22 }, { first: 80, last: 80 }] }],
  worktreePath: '/wt',
  trackedPaths: ['src/fix.ts', 'src/bare.ts', 'src/old.ts'],
};
const partition = (findings: readonly unknown[], over: Record<string, unknown> = {}) =>
  partitionConvergingReview({ ...BASE, ...over, findings: [...findings, RESOLVED] } as unknown as Input);
/** The finding blocks alone, and nothing is set aside. */
const expectBlocks = (finding: unknown, over: Record<string, unknown> = {}) => {
  const result = partition([finding], over);
  expect(result.blocking).toEqual([finding]);
  expect(result.followUps).toEqual([]);
};
const expectWaits = (finding: unknown, over: Record<string, unknown> = {}) => {
  const result = partition([finding], over);
  expect(result.blocking).toEqual([]);
  expect(result.followUps).toEqual([finding]);
};

describe('partitionConvergingReview', () => {
  it('keeps a tagged major on an unchanged line for later', () => {
    for (const tag of EARLIER_TAGS) {
      expectWaits(major({ summary: `${tag}the helper is untested` }));
    }
    expectWaits(major({ filePath: '/wt/src/fix.ts', line: 50 }));
    const kept = major();
    const result = partition([kept]);
    expect(result.followUps[0]).toBe(kept);
    expect(result.unresolvedPriorIds).toEqual([]);
  });

  it('a blocker blocks whatever its tag and line', () => {
    expectBlocks(major({ severity: 'blocker' }));
  });

  it('a major without exactly one known tag blocks', () => {
    const summaries = [
      'the helper is untested',
      '[earlier:style] the helper is untested',
      '[Earlier:test] the helper is untested',
      '[earlier:test]the helper is untested',
      ' [earlier:test] the helper is untested',
      'see [earlier:test] the helper is untested',
      '[earlier:test] [earlier:clarity] the helper is untested',
      '[earlier:test] the helper is untested [EARLIER:other]',
      '[earlier:test] ',
      undefined,
      7,
    ];
    for (const summary of summaries) {
      expectBlocks(major({ summary }));
    }
  });

  it('a tagged major on or within three lines of a changed line blocks', () => {
    for (const line of [17, 20, 21, 25, 77, 83]) {
      expectBlocks(major({ filePath: 'src/fix.ts', line }));
    }
    for (const line of [16, 26, 76, 84]) {
      expectWaits(major({ filePath: 'src/fix.ts', line }));
    }
    const twoEntries = [...BASE.changedLines!, { path: './src/fix.ts', ranges: [{ first: 50, last: 50 }] }];
    expectBlocks(major({ filePath: 'src/fix.ts', line: 50 }), { changedLines: twoEntries });
  });

  it('a tagged major in a changed file without known lines blocks', () => {
    expectBlocks(major({ filePath: 'src/bare.ts' }));
    // An entry without ranges says that the file changed, not where.
    const badRanges = [[], null, [null], [{ first: 0, last: 2 }], [{ first: 9, last: 2 }], [{ first: 1.5, last: 2 }], [{ first: 1 }]];
    for (const ranges of badRanges) {
      expectBlocks(major({ filePath: 'src/fix.ts' }), { changedLines: [{ path: 'src/fix.ts', ranges }] });
    }
    expectBlocks(major({ filePath: 'src/old.ts' }), { changedLines: [{ path: 'src/old.ts', ranges: [] }] });
  });

  it('a tagged major without a usable line or a tracked path blocks', () => {
    for (const line of [undefined, null, 0, -4, 2.5, Number.NaN, '50']) {
      expectBlocks(major({ line }));
    }
    for (const filePath of [undefined, null, '', 'src/gone.ts', 'src/old.ts:50', '/elsewhere/src/old.ts', '../src/old.ts', 7]) {
      expectBlocks(major({ filePath }));
    }
  });

  it('a tagged major that holds a guard word blocks', () => {
    const listed = 'lost lose loss drop corrupt overwrit delet silent wrong incorrect secur secret credential inject travers escap bypass unauthor contract broke break crash land merg accept approv continu skip success';
    expect(GUARD_WORDS).toEqual(listed.split(' '));
    for (const guard of GUARD_WORDS) {
      expectBlocks(major({ summary: `[earlier:robustness] this may "${guard.toUpperCase()}ed" a value` }));
    }
    for (const text of ['`dataLoss` has no test', 'isSecure has no test', 'an insecure default', 'overWrite is untested', 'data_loss is untested']) {
      expectBlocks(major({ summary: `[earlier:robustness] ${text}` }));
    }
    // A coarse match blocks some harmless words as well.
    expectBlocks(major({ summary: '[earlier:clarity] an island of helpers' }));
  });

  it('the guard word "lose" counts only at the start of a word', () => {
    for (const text of ['the handle is closed late', 'Close, CLOSED and disclose']) {
      expectWaits(major({ summary: `[earlier:robustness] ${text}` }));
    }
    for (const text of ['a retry loses data', 'LOSES data', 'may_lose data', 'mayLoseData is untested', 'closed twice, data loss']) {
      expectBlocks(major({ summary: `[earlier:robustness] ${text}` }));
    }
  });

  it('a tagged major about the goal, a step or a required test blocks a brief check only', () => {
    expect(BRIEF_CHECK_GUARD_WORDS).toEqual([...GUARD_WORDS, 'goal', 'step', 'refusal', 'required', 'missing']);
    for (const word of ['goal', 'steps', 'refusals', 'required', 'missing']) {
      const finding = major({ summary: `[earlier:test] the ${word} of the brief` });
      expectBlocks(finding, { kind: 'brief-check' });
      expectWaits(finding);
    }
    expectBlocks(major({ summary: '[earlier:test] a silent answer' }), { kind: 'brief-check' });
    expectWaits(major(), { kind: 'brief-check' });
  });

  it('a review of an unknown kind sets nothing aside', () => {
    for (const kind of [undefined, null, '', 'pre-merge', 'Code-Review', 7]) {
      expectBlocks(major(), { kind });
    }
  });

  it('unreadable lines or tracked paths make every major block', () => {
    const unreadable = [
      { changedLines: null },
      { changedLines: undefined },
      { changedLines: [null] },
      { changedLines: [{ path: 7, ranges: [] }] },
      { trackedPaths: null },
      { trackedPaths: 'src/old.ts' },
      { trackedPaths: ['src/old.ts', null] },
      { fixFiles: null },
      { fixFiles: [undefined] },
    ];
    for (const over of unreadable) {
      expectBlocks(major(), over);
    }
  });

  it('more than three follow-ups make every major block', () => {
    const three = [51, 52, 53].map((line) => major({ line }));
    expect(partition(three)).toMatchObject({ blocking: [], followUps: three });
    const four = [...three, major({ line: 54 })];
    expect(partition(four)).toMatchObject({ blocking: four, followUps: [] });
  });

  it('a prior finding without an answer keeps every major blocking', () => {
    const prior = [...PRIOR, { findingId: 'p-2', filePath: 'src/old.ts' }];
    const silent = partition([major()], { prior });
    expect(silent).toEqual({ blocking: [major()], followUps: [], unresolvedPriorIds: ['p-2'] });
    // Named as unresolved is an answer: that finding blocks, the unrelated one can still wait.
    const open = major({ summary: '[unresolved] p-2 still there' });
    const answered = partition([open, major()], { prior });
    expect(answered).toEqual({ blocking: [open], followUps: [major()], unresolvedPriorIds: ['p-2'] });
    for (const unreadable of [null, [null], [{ filePath: 'src/old.ts' }]]) {
      const result = partition([major()], { prior: unreadable });
      expect(result.blocking).toEqual([major()]);
      expect(result.unresolvedPriorIds).toHaveLength(1);
    }
  });

  it('a finding that repeats a prior finding blocks', () => {
    expectBlocks(major({ summary: '[earlier:test] p-1 unresolved' }));
  });

  it('a finding or a list that cannot be read is never taken for a clean review', () => {
    const throwing = Object.defineProperty({}, 'severity', { get: () => { throw new Error('unreadable'); } });
    for (const finding of [null, undefined, 'text', {}, major({ severity: 'huge' }), throwing]) {
      const result = partition([finding]);
      expect(result.blocking).toHaveLength(1);
      expect(result.blocking[0]).toBe(finding);
      expect(result.followUps).toEqual([]);
    }
    const input = { ...BASE, prior: [], findings: null } as unknown as Input;
    expect(partitionConvergingReview(input)).toEqual({ blocking: [], followUps: [], unresolvedPriorIds: [''] });
  });

  it('leaves minor findings out and its input unchanged', () => {
    const freeze = <V>(value: V): V => {
      if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
      return value;
    };
    const input = freeze({ ...structuredClone(BASE), findings: [major({ severity: 'minor' }), major(), { ...RESOLVED }] });
    expect(partitionConvergingReview(input)).toEqual({ blocking: [], followUps: [major()], unresolvedPriorIds: [] });
  });
});

describe('reopenedPriorIdsOf', () => {
  it('names each prior id that a finding of any severity calls unresolved', () => {
    const prior = ['p-1', 'p-2', 'p-3'].map((findingId) => ({ findingId, filePath: null }));
    const findings = [major({ summary: '[unresolved] p-1' }), major({ severity: 'nit', summary: 'p-3: unresolved' }), major({ summary: '[resolved] p-2' })];
    expect([...reopenedPriorIdsOf(findings, prior)]).toEqual(['p-1', 'p-3']);
  });
});
