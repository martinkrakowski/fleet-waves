/**
 * A resume of a run parked on its review closes the open review requests only
 * when the resume is accepted: a refused resume leaves the run's journal as it
 * was, apart from the refusal itself.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { formatWorktreeReleasedDetail } from '../../../domain/park-release.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import type { ResumeRecreateDependencies } from '../resume-recreate-worktree.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver-example-1';
const LEASE = { holderId: HOLDER, fence: 1 };
const RESUME_KEY = `${RUN_ID}/park/1/resume@cli`;

const PARK: LaneRunParkRecord = {
  reason: 'ambiguous',
  qualifier: 'brief-check',
  parkedFrom: 'brief-check',
  questionId: null,
};

function reviewKey(step: 'brief-check' | 'code-review'): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: null,
    head12: '0123456789ab',
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

const BRIEF_CHECK_KEY = reviewKey('brief-check');
const CODE_REVIEW_KEY = reviewKey('code-review');

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
    ...overrides,
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

/** A worktree of the run that was released, with no workspace wired to make it again. */
function releasedWorktreeWithoutWorkspace(): ResumeRecreateDependencies {
  const released: ActionJournalEntryRecord = {
    id: `${ATTEMPT}:collect:worktree-released:1`,
    attemptId: ATTEMPT,
    workOrderId: 'wo-example-1',
    action: 'collect',
    baseCommit: 'a'.repeat(40),
    recordedAtIso: NOW,
    status: 'completed',
    sessionId: null,
    detail: formatWorktreeReleasedDetail({
      runId: RUN_ID,
      attemptId: ATTEMPT,
      worktreePath: '/srv/worktrees/wt-example-1',
      branchName: `fleet/${RUN_ID}`,
      headSha: 'b'.repeat(40),
      patchPath: null,
      releasedAtIso: NOW,
    }),
  };
  return {
    executionJournal: {
      listJournalEntriesForAttempt: async () => [released],
      appendJournalEntry: async () => {},
    },
    attemptRepo: { findAttemptById: async () => null },
    isProxy: types.isProxy,
  };
}

/** A run parked on its brief check, with two review requests open and a recorded resume. */
async function seeded(worktreeRecreate?: ResumeRecreateDependencies) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  let next = 0;
  const newUlid = (): string => '01JB00000000000000000000' + String((next += 1) + 10);
  expect(await repo.create(runRecord())).toMatchObject({ outcome: 'saved' });
  await repo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: '2026-10-27T10:10:00.000Z',
    nowIso: NOW,
  });
  const parked = runRecord({
    parked: PARK,
    parkCount: 1,
    revision: 2,
    lease: { ...LEASE, leaseUntilIso: '2026-10-27T10:10:00.000Z' },
  });
  expect(await repo.save(parked, { ...LEASE, nowIso: NOW })).toMatchObject({ outcome: 'saved' });
  for (const entry of [
    laneRunConductEntry(newUlid(), RUN_ID, 'parked', NOW),
    laneRunIntentEntry(newUlid(), RUN_ID, CODE_REVIEW_KEY, 'review-order-pending', NOW),
    laneRunIntentEntry(newUlid(), RUN_ID, BRIEF_CHECK_KEY, 'review-order-pending', NOW),
    laneRunResultEntry(newUlid(), RUN_ID, BRIEF_CHECK_KEY, 'ambiguous', 'review-seat-unavailable', NOW),
  ]) {
    expect(await journal.append(entry)).toMatchObject({ outcome: 'appended' });
  }
  const resume = new ResumeLaneRunUseCase({
    runRepo: repo,
    runJournal: journal,
    newUlid,
    ...(worktreeRecreate === undefined ? {} : { worktreeRecreate }),
  });
  expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: newUlid(), nowIso: NOW })).toMatchObject({
    outcome: 'resume-recorded',
  });
  const apply = () => resume.applyPendingResume({ runId: RUN_ID, lease: LEASE, nowIso: LATER });
  /** The shape a crash leaves: the conduct landed, the record is still parked. */
  const interrupt = async (): Promise<void> => {
    expect(await journal.append(laneRunConductEntry(newUlid(), RUN_ID, 'brief-check', NOW))).toMatchObject({
      outcome: 'appended',
    });
  };
  return { repo, journal, newUlid, apply, interrupt };
}

/** The only change to the journal is the refusal of the resume. */
function expectOnlyRefusal(
  before: readonly LaneRunJournalEntryRecord[],
  after: readonly LaneRunJournalEntryRecord[],
  reasonCode: string,
): void {
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length)).toEqual([
    expect.objectContaining({ kind: 'result', key: RESUME_KEY, outcome: 'refused', reasonCode }),
  ]);
}

describe('ResumeLaneRunUseCase open review requests', () => {
  it('keeps the open review requests when a stop refuses the resume', async () => {
    const fx = await seeded();
    await fx.interrupt();
    expect(
      await fx.journal.append({
        ...laneRunIntentEntry(fx.newUlid(), RUN_ID, `${RUN_ID}/stop@cli`, null, LATER),
        mode: 'graceful',
        expectedRevision: 2,
      }),
    ).toMatchObject({ outcome: 'appended' });
    const before = await fx.journal.listForRun(RUN_ID);

    expect(await fx.apply()).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stop-pending' });

    expectOnlyRefusal(before, await fx.journal.listForRun(RUN_ID), 'stop-pending');
    expect((await fx.repo.get(RUN_ID))?.parked).toEqual(PARK);
  });

  it('keeps the open review requests when a stale revision refuses the resume', async () => {
    const fx = await seeded();
    const current = (await fx.repo.get(RUN_ID)) as LaneRunRecord;
    expect(await fx.repo.save({ ...current, revision: current.revision + 1 }, { ...LEASE, nowIso: NOW })).toMatchObject({
      outcome: 'saved',
    });
    const before = await fx.journal.listForRun(RUN_ID);

    expect(await fx.apply()).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stale-revision' });

    expectOnlyRefusal(before, await fx.journal.listForRun(RUN_ID), 'stale-revision');
    expect((await fx.repo.get(RUN_ID))?.parked).toEqual(PARK);
  });

  it('keeps the open review requests when the worktree cannot be made again', async () => {
    const fx = await seeded(releasedWorktreeWithoutWorkspace());
    const before = await fx.journal.listForRun(RUN_ID);

    expect(await fx.apply()).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'not-configured' });

    // The recreate refusal is answered to the caller and adds nothing to the run journal.
    expect(await fx.journal.listForRun(RUN_ID)).toEqual(before);
    expect((await fx.repo.get(RUN_ID))?.parked).toEqual(PARK);
  });

  it.each([
    { path: 'normal', crashed: false, resumeOutcome: 'completed' },
    { path: 'after a crash', crashed: true, resumeOutcome: 'reconciled' },
  ])(
    'closes the open review requests once an accepted resume is applied, also after a crash ($path)',
    async ({ crashed, resumeOutcome }) => {
      const fx = await seeded();
      if (crashed) {
        await fx.interrupt();
      }
      const before = await fx.journal.listForRun(RUN_ID);

      expect(await fx.apply()).toEqual({ outcome: 'resumed', to: 'brief-check', key: RESUME_KEY });

      const after = await fx.journal.listForRun(RUN_ID);
      expect(after.slice(0, before.length)).toEqual(before);
      const added = after.slice(before.length).map(({ kind, key, outcome, reasonCode, detail }) => ({
        kind,
        key,
        outcome,
        reasonCode,
        detail,
      }));
      const closed = { kind: 'result', outcome: 'reconciled', reasonCode: 'review-superseded', detail: null };
      expect(added).toEqual([
        { ...closed, key: CODE_REVIEW_KEY },
        { ...closed, key: BRIEF_CHECK_KEY },
        ...(crashed ? [] : [expect.objectContaining({ kind: 'conduct' })]),
        { kind: 'result', key: RESUME_KEY, outcome: resumeOutcome, reasonCode: 'resumed', detail: 'review-retry' },
      ]);
    },
  );
});
