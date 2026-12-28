/** The facts for the converging rule, over a hand-made journal and fake readers. */

import { describe, expect, it } from 'vitest';

import type { ConvergingReviewKind } from '../../../../domain/converging-review.js';
import type { AttemptRecord } from '../../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import { convergingScopeOf } from '../converging-reviews.js';
import type { ConvergingReceipt, ConvergingScopeInput } from '../converging-reviews.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const BASE_HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'c'.repeat(40);
const HEAD = 'b'.repeat(40);
const MODEL = 'review-model-1';
const OTHER_MODEL = 'review-model-2';
const LINES = [{ path: 'src/a.ts', ranges: [{ first: 10, last: 12 }] }];
const HOST = { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null };
const LATEST = { id: 'attempt-2', worktreePath: '/tmp/opencode/wo-1/wt-1', runner: HOST } as unknown as AttemptRecord;

interface Review {
  readonly kind: ConvergingReviewKind;
  readonly round?: number;
  readonly retry?: number;
  readonly keyHead?: string;
  /** The final reason; null leaves the intent open, `ambiguous` closes it without a final result. */
  readonly reason?: string | null;
  readonly requestId?: string | null;
  /** Changes to the receipt under the request id; null: not established. */
  readonly receipt?: Partial<ConvergingReceipt> | null;
}

const receipt = (over: Partial<ConvergingReceipt> = {}): ConvergingReceipt => ({
  kind: 'code-review',
  reviewerModel: MODEL,
  candidateHeadSha: BASE_HEAD,
  verdict: 'failed',
  findings: { length: 2 },
  ...over,
});

const FIRST_ROUND: readonly Review[] = [
  { kind: 'brief-check', reason: 'review-passed', receipt: { verdict: 'passed' } },
  { kind: 'code-review' },
];

let minted = 0;
const ulid = (): string => `01JB00000000000000000000${String(minted++ % 100).padStart(2, '0')}`;

function journalOf(reviews: readonly Review[]) {
  const entries: LaneRunJournalEntryRecord[] = [];
  const stored = new Map<string, ConvergingReceipt | null>();
  reviews.forEach((review, index) => {
    const built = buildLaneRunStepKey({
      runId: RUN_ID,
      round: review.round ?? 0,
      step: review.kind,
      seatIndex: 0,
      attemptOrdinal: null,
      head12: (review.keyHead ?? BASE_HEAD).slice(0, 12),
      retry: review.retry ?? null,
    });
    if (!built.ok) {
      throw new Error('fixture must build a key');
    }
    const requestId = review.requestId === undefined ? `review-${index}` : review.requestId;
    entries.push(laneRunIntentEntry(ulid(), RUN_ID, built.key, requestId, NOW));
    const reason = review.reason === undefined ? 'review-failed' : review.reason;
    if (reason === 'ambiguous') {
      entries.push(laneRunResultEntry(ulid(), RUN_ID, built.key, 'ambiguous', 'review-failed', NOW));
    } else if (reason !== null) {
      entries.push(laneRunResultEntry(ulid(), RUN_ID, built.key, 'completed', reason as 'review-failed', NOW));
    }
    if (requestId !== null) {
      stored.set(requestId, review.receipt === null ? null : receipt({ kind: review.kind, ...review.receipt }));
    }
  });
  return { entries, stored };
}

interface Setup {
  readonly reviews?: readonly Review[];
  readonly atBase?: readonly ConvergingReceipt[] | null;
  readonly over?: Partial<ConvergingScopeInput>;
}

async function scopeOf({ reviews = FIRST_ROUND, atBase = [receipt()], over = {} }: Setup = {}) {
  const { entries, stored } = journalOf(reviews);
  const reads: string[] = [];
  const lineReads: unknown[][] = [];
  const scope = await convergingScopeOf({
    receipts: {
      receiptOf: async (requestId, head12) => {
        reads.push(`${requestId}@${head12}`);
        return stored.get(requestId) ?? null;
      },
      receiptsAt: async (kind, headSha) => {
        reads.push(`${kind}@${headSha}`);
        return atBase;
      },
    },
    entries,
    artifacts: {
      readChangedLineRanges: async (...args) => {
        lineReads.push(args);
        return LINES;
      },
    },
    latest: LATEST,
    head: HEAD,
    baseHead: BASE_HEAD,
    fixFiles: ['src/a.ts'],
    tier: 2,
    kind: 'code-review',
    ...over,
  });
  return { scope, reads, lineReads };
}

const expectNoScope = async (setup: Setup): Promise<void> => {
  const { scope, lineReads } = await scopeOf(setup);
  expect(scope).toBeNull();
  expect(lineReads).toEqual([]);
};

describe('convergingScopeOf', () => {
  it('answers the changed lines and the models after a complete first round', async () => {
    const { scope, reads, lineReads } = await scopeOf();
    expect(scope?.changedLines).toEqual(LINES);
    expect(scope?.baseReviewerModels).toEqual([MODEL]);
    expect(scope?.eligibleFor(MODEL)).toBe(true);
    const base12 = BASE_HEAD.slice(0, 12);
    expect(reads).toEqual([`review-0@${base12}`, `review-1@${base12}`, `code-review@${BASE_HEAD}`]);
    expect(lineReads).toEqual([[LATEST.worktreePath, BASE_HEAD, HEAD, HOST]]);
  });

  it('is eligible only for a model that reviewed the head the fix started from', async () => {
    const { scope } = await scopeOf();
    for (const model of [OTHER_MODEL, '', `${MODEL} `]) {
      expect(scope?.eligibleFor(model)).toBe(false);
    }
    const both = await scopeOf({ atBase: [receipt(), receipt({ reviewerModel: OTHER_MODEL, verdict: 'passed' }), receipt()] });
    expect(both.scope?.baseReviewerModels).toEqual([MODEL, OTHER_MODEL]);
    expect(both.scope?.eligibleFor(OTHER_MODEL)).toBe(true);
  });

  it('counts no superseded and no unknown receipt as a review of the earlier head', async () => {
    const other = { reviewerModel: OTHER_MODEL } as const;
    const { scope } = await scopeOf({
      atBase: [receipt(), receipt({ ...other, superseded: true }), receipt({ ...other, verdict: 'unknown' })],
    });
    expect(scope?.baseReviewerModels).toEqual([MODEL]);
    expect(scope?.eligibleFor(OTHER_MODEL)).toBe(false);
    await expectNoScope({ atBase: [receipt({ superseded: true })] });
    await expectNoScope({ atBase: [] });
  });

  it('answers null for a run without a pre-merge review and reads nothing', async () => {
    const { scope, reads, lineReads } = await scopeOf({ over: { tier: 1 } });
    expect(scope).toBeNull();
    expect([...reads, ...lineReads]).toEqual([]);
  });

  it('answers null without both reviews of round 0 at one head', async () => {
    const [briefCheck, codeReview] = FIRST_ROUND as [Review, Review];
    const elsewhere = { keyHead: OTHER_HEAD, receipt: { candidateHeadSha: OTHER_HEAD } };
    for (const reviews of [
      [],
      [briefCheck],
      [codeReview],
      [{ ...briefCheck, round: 1 }, codeReview],
      [briefCheck, { ...codeReview, round: 1 }],
      [{ ...briefCheck, ...elsewhere }, codeReview],
    ]) {
      await expectNoScope({ reviews });
    }
  });

  it('counts only a review of round 0 that the journal closed with a verdict', async () => {
    const [briefCheck, codeReview] = FIRST_ROUND as [Review, Review];
    for (const reason of [null, 'ambiguous', 'review-unknown', 'review-no-receipt', 'seat-busy']) {
      await expectNoScope({ reviews: [briefCheck, { ...codeReview, reason }] });
      // Its receipt is not asked for, so an earlier try without a verdict does not hide the later one.
      const { scope, reads } = await scopeOf({ reviews: [briefCheck, { ...codeReview, reason, receipt: null }, { ...codeReview, retry: 1 }] });
      expect(scope?.eligibleFor(MODEL)).toBe(true);
      expect(reads.some((read) => read.startsWith('review-1@'))).toBe(false);
    }
  });

  it('counts no first review that is superseded, unknown or past the read bound', async () => {
    const [briefCheck, codeReview] = FIRST_ROUND as [Review, Review];
    for (const over of [{ superseded: true }, { verdict: 'unknown' }, { findings: { length: 1000 } }] as const) {
      await expectNoScope({ reviews: [briefCheck, { ...codeReview, receipt: over }] });
      await expectNoScope({ reviews: [{ ...briefCheck, receipt: over }, codeReview] });
    }
    const atBound = await scopeOf({ reviews: [briefCheck, { ...codeReview, receipt: { findings: { length: 999 } } }] });
    expect(atBound.scope?.eligibleFor(MODEL)).toBe(true);
  });

  it('answers null when one first review is not established, also beside a complete one', async () => {
    const [briefCheck, codeReview] = FIRST_ROUND as [Review, Review];
    for (const broken of [
      { receipt: null },
      { requestId: null },
      { receipt: { kind: 'brief-check' } },
      { receipt: { candidateHeadSha: OTHER_HEAD } },
    ] as const) {
      await expectNoScope({ reviews: [briefCheck, codeReview, { ...codeReview, retry: 1, ...broken }] });
    }
  });

  it('answers null when the receipts of the earlier head are unreadable or about something else', async () => {
    for (const atBase of [
      null,
      [receipt(), receipt({ kind: 'brief-check' })],
      [receipt(), receipt({ candidateHeadSha: OTHER_HEAD })],
    ]) {
      await expectNoScope({ atBase });
    }
  });

  it('answers null when the changed lines cannot be read', async () => {
    const throwing = async (): Promise<never> => {
      throw new Error('unreadable');
    };
    for (const artifacts of [{}, { readChangedLineRanges: async () => null }, { readChangedLineRanges: throwing }]) {
      expect((await scopeOf({ over: { artifacts } })).scope).toBeNull();
    }
    await expectNoScope({ over: { latest: { ...LATEST, runner: null } } });
  });

  it('answers null when the changed lines and the fix files name different files', async () => {
    for (const fixFiles of [[], ['src/b.ts'], ['src/a.ts', 'src/b.ts']]) {
      expect((await scopeOf({ over: { fixFiles } })).scope).toBeNull();
    }
  });

  it('answers null when the fix changed no line', async () => {
    for (const [fixFiles, lines] of [
      [[], []],
      [['src/a.ts'], [{ path: 'src/a.ts', ranges: [] }]],
    ] as const) {
      const artifacts = { readChangedLineRanges: async () => lines };
      expect((await scopeOf({ over: { fixFiles, artifacts } })).scope).toBeNull();
    }
  });

  it('answers null when a receipt read throws', async () => {
    let thrown = 0;
    const throwing = async (): Promise<never> => {
      thrown += 1;
      throw new Error('unreadable');
    };
    const receipts = {
      // The ids of `FIRST_ROUND` in journal order.
      receiptOf: async (requestId: string) => receipt({ kind: requestId === 'review-0' ? 'brief-check' : 'code-review' }),
      receiptsAt: async () => [receipt()],
    };
    expect((await scopeOf({ over: { receipts } })).scope).not.toBeNull();
    await expectNoScope({ over: { receipts: { ...receipts, receiptOf: throwing } } });
    expect(thrown).toBe(1);
    await expectNoScope({ over: { receipts: { ...receipts, receiptsAt: throwing } } });
    expect(thrown).toBe(2);
  });
});
