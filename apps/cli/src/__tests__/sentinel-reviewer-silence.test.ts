import { describe, expect, it } from 'vitest';
import { InvariantSnapshotAdapter, type CommandExecutorPort, type CommandRunResult } from '@fleet/work-execution';

import { reviewerSilenceReader, type ReviewerSilenceDeps } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const UNAVAILABLE = { unavailable: true };
/** The key carries a short commit; the attempt's head is the full one it is cut from. */
const HEAD_NEW = 'abc123def4567890abc123def4567890abc123de';
const HEAD_OLD = 'fff000111222333444555666777888999aaa000';
const HEAD_SHORT_NEW = HEAD_NEW.slice(0, 12);

/** A stub executor that answers no probe: only the injected reader decides this snapshot. */
const executor: CommandExecutorPort = {
  run: async (): Promise<CommandRunResult> => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'stub', errorCode: 'spawn-error' }),
};

function minutesAgo(minutes: number): string {
  return new Date(NOW_MS - minutes * 60_000).toISOString();
}

function plan(reviewSeatIds: readonly string[]): Record<string, unknown> {
  return {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'provider/implementer', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'provider/fixer', tool: 'opencode' }],
    review: reviewSeatIds.map((id) => ({ id, model: 'provider/reviewer' })),
  };
}

function attemptRow(id: string, head: string | null, reviewSeatIds: readonly string[] | 'unreadable'): Record<string, unknown> {
  return {
    id,
    artifacts: head === null ? null : { headCommit: head },
    seatPlan: reviewSeatIds === 'unreadable' ? { version: 1, review: [{ model: 'provider/reviewer' }] } : plan(reviewSeatIds),
  };
}

function reviewResult(
  runId: string,
  step: string,
  seatIndex: number,
  head: string,
  atIso: string,
  reasonCode: string | null,
  detail: string | null = null,
  suffix = '',
): Record<string, unknown> {
  return {
    kind: 'result',
    key: `${runId}/r0/${step}/${seatIndex}@${head}${suffix}`,
    runId,
    recordedAtIso: atIso,
    reasonCode,
    detail,
  };
}

interface RunRow {
  readonly runId: string;
  readonly attemptIds: readonly string[] | null;
}

function deps(over: {
  readonly runs?: readonly RunRow[];
  readonly journals?: ReadonlyMap<string, readonly unknown[]>;
  readonly attempts?: readonly unknown[];
  readonly listAllAttempts?: () => Promise<unknown>;
}): ReviewerSilenceDeps {
  return {
    loadRuns: async () => ({ listing: { runInfo: over.runs ?? [] }, journals: over.journals ?? new Map() }),
    listAllAttempts: over.listAllAttempts ?? (async () => over.attempts ?? []),
    nowMs: () => NOW_MS,
  };
}

async function reviewerSilenceOf(input: ReviewerSilenceDeps): Promise<unknown> {
  const adapter = new InvariantSnapshotAdapter({
    executor,
    driverUnitName: 'fleet-v2-driver.service',
    worktreeClonePath: '/clone',
    worktreeLimit: 10,
    worktreeFilesystemPath: '/pool',
    readers: { reviewerSilence: reviewerSilenceReader(input) },
  });
  const read = await adapter.read(5000);
  expect(read.ok).toBe(true);
  return (read as unknown as { snapshot: Record<string, unknown> }).snapshot.reviewerSilence;
}

describe('sentinel reviewerSilence reader', () => {
  // The newest attempt (the last listed) is the one whose head the reviewed commit is NOT cut from.
  const runs: readonly RunRow[] = [{ runId: 'run-1', attemptIds: ['att-new', 'att-old'] }];

  it('resolves reviewer seat id through frozen seatPlan and returns unavailable when seatPlan is unreadable', async () => {
    const journals = new Map([['run-1', [reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(30), 'seat-busy')]]]);
    const attempts = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];

    const good = await reviewerSilenceOf(deps({ runs, journals, attempts }));
    expect(good).toEqual([{ seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 }]);

    // A review-base-mismatch is not a silence of the seat: it never counts as a no-answer streak.
    const mismatch = new Map([
      ['run-1', [reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(30), 'seat-busy', 'review-base-mismatch')]],
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals: mismatch, attempts }))).toEqual([
      { seat: 'rev-new', noAnswer: 0, spanMinutes: 0, runs: 0 },
    ]);

    const unreadable = await reviewerSilenceOf(
      deps({ runs, journals, attempts: [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, 'unreadable')] }),
    );
    expect(unreadable).toEqual(UNAVAILABLE);

    const missing = await reviewerSilenceOf(
      deps({ runs, journals, attempts: [attemptRow('att-old', HEAD_OLD, ['rev-old']), { id: 'att-new', artifacts: { headCommit: HEAD_NEW } }] }),
    );
    expect(missing).toEqual(UNAVAILABLE);
  });

  it('takes the seat plan of the attempt that holds the reviewed commit', async () => {
    // The newest attempt's plan names another seat; the reviewed commit, not the listing order, picks the plan.
    const attempts = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];
    const journals = new Map([
      ['run-1', [reviewResult('run-1', 'brief-check', 0, HEAD_SHORT_NEW, minutesAgo(20), 'review-unknown', null, '/retry1')]],
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals, attempts }))).toEqual([
      { seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);

    // No attempt holds the reviewed commit: the shared plan of every attempt of the run decides.
    const shared = [attemptRow('att-old', HEAD_OLD, ['rev-shared']), attemptRow('att-new', HEAD_NEW, ['rev-shared'])];
    const unmatched = new Map([['run-1', [reviewResult('run-1', 'code-review', 0, '999aaa000111', minutesAgo(10), 'seat-busy')]]]);
    expect(await reviewerSilenceOf(deps({ runs, journals: unmatched, attempts: shared }))).toEqual([
      { seat: 'rev-shared', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);

    // No attempt holds the commit and the plans disagree: no seat is guessed.
    const differing = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];
    expect(await reviewerSilenceOf(deps({ runs, journals: unmatched, attempts: differing }))).toEqual(UNAVAILABLE);
  });

  it('is unavailable for a review recorded before the seat plan was replaced and resolves one recorded after it', async () => {
    const replaced = (id: string, head: string, refreshedAtIso: unknown): Record<string, unknown> => ({
      ...attemptRow(id, head, ['rev-new']),
      seatPlanRefresh: { refreshedAtIso, fromRef: 'a'.repeat(64), toRef: 'b'.repeat(64), from: plan(['rev-before']) },
    });
    const read = (head: string, attempts: readonly unknown[]): Promise<unknown> =>
      reviewerSilenceOf(deps({
        runs,
        journals: new Map([['run-1', [reviewResult('run-1', 'code-review', 0, head, minutesAgo(30), 'seat-busy')]]]),
        attempts: [attemptRow('att-old', HEAD_OLD, ['rev-new']), ...attempts],
      }));
    const seat = [{ seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 }];

    for (const at of [minutesAgo(29), minutesAgo(30), 'not a time']) {
      expect(await read(HEAD_SHORT_NEW, [replaced('att-new', HEAD_NEW, at)])).toEqual(UNAVAILABLE);
      // The same holds when no attempt has the reviewed commit and the shared plan would decide.
      expect(await read('999aaa000111', [replaced('att-new', HEAD_NEW, at)])).toEqual(UNAVAILABLE);
    }
    expect(await read(HEAD_SHORT_NEW, [replaced('att-new', HEAD_NEW, minutesAgo(31))])).toEqual(seat);
    expect(await read(HEAD_SHORT_NEW, [{ ...attemptRow('att-new', HEAD_NEW, ['rev-new']), seatPlanRefresh: null }])).toEqual(seat);
  });

  it('is unavailable for an unknown attempt or run, a seat index outside the plan and an unreadable time', async () => {
    const attempts = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];
    const entry = (seatIndex: number, atIso: string): ReadonlyMap<string, readonly unknown[]> =>
      new Map([['run-1', [reviewResult('run-1', 'code-review', seatIndex, HEAD_SHORT_NEW, atIso, 'seat-busy')]]]);
    const good = entry(0, minutesAgo(30));
    expect(await reviewerSilenceOf(deps({ runs, journals: good, attempts }))).toHaveLength(1);

    expect(await reviewerSilenceOf(deps({ runs, journals: good, attempts: attempts.slice(1) }))).toEqual(UNAVAILABLE);
    expect(await reviewerSilenceOf(deps({ runs: [], journals: good, attempts }))).toEqual(UNAVAILABLE);
    expect(await reviewerSilenceOf(deps({ runs, journals: entry(1, minutesAgo(30)), attempts }))).toEqual(UNAVAILABLE);
    expect(await reviewerSilenceOf(deps({ runs, journals: entry(0, '2026-12-02 11:30'), attempts }))).toEqual(UNAVAILABLE);
    // Two attempts hold the same commit under different plans: neither reviewer is named.
    expect(
      await reviewerSilenceOf(deps({ runs, journals: good, attempts: [attemptRow('att-old', HEAD_NEW, ['rev-old']), attempts[1]] })),
    ).toEqual(UNAVAILABLE);
  });

  it('leaves out a pre-merge result because its seat index counts in another chain', async () => {
    const attempts = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];
    const silent = reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(30), 'seat-busy');
    const preMerge = [
      reviewResult('run-1', 'pre-merge', 0, HEAD_SHORT_NEW, minutesAgo(20), 'review-passed'),
      reviewResult('run-1', 'pre-merge', 5, HEAD_SHORT_NEW, minutesAgo(10), 'seat-busy'),
    ];
    // Neither the answer nor the silence of the other chain reaches the plan's reviewer, also not an index the plan lacks.
    expect(await reviewerSilenceOf(deps({ runs, journals: new Map([['run-1', [silent, ...preMerge]]]), attempts }))).toEqual([
      { seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals: new Map([['run-1', preMerge]]), attempts }))).toEqual([]);
  });

  it('reads no review entry in the window as an empty list', async () => {
    const attempts = [attemptRow('att-old', HEAD_OLD, ['rev-old']), attemptRow('att-new', HEAD_NEW, ['rev-new'])];
    const outside = new Map([
      ['run-1', [reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(361), 'seat-busy')]],
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals: outside, attempts }))).toEqual([]);

    // No store content at all is the same ok empty reading, never unavailable.
    expect(await reviewerSilenceOf(deps({}))).toEqual([]);

    // An attempt listing that fails or is oversized cannot change an empty window reading.
    const failedAttemptListing = deps({
      listAllAttempts: async () => {
        throw new Error('unreadable');
      },
    });
    expect(await reviewerSilenceOf(failedAttemptListing)).toEqual([]);
    const oversizedAttemptListing = deps({
      listAllAttempts: async () => Array.from({ length: 20_001 }, () => null),
    });
    expect(await reviewerSilenceOf(oversizedAttemptListing)).toEqual([]);

    // One entry just inside the six-hour window is kept, so the empty case is a window judgement.
    const inside = new Map([
      ['run-1', [reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(359), 'review-no-receipt', 'seat-none')]],
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals: inside, attempts }))).toEqual([
      { seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);

    // A future-dated answer is outside the past six-hour window and cannot clear a silence streak.
    const future = new Map([
      [
        'run-1',
        [
          reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(30), 'seat-busy'),
          reviewResult('run-1', 'code-review', 0, HEAD_SHORT_NEW, minutesAgo(-10), 'review-passed'),
        ],
      ],
    ]);
    expect(await reviewerSilenceOf(deps({ runs, journals: future, attempts }))).toEqual([
      { seat: 'rev-new', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);
  });
});
