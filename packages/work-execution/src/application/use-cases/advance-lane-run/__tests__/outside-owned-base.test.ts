/**
 * A round that ended with the same failing tests outside the unit: the run parks `gate-unrelated` only when those tests
 * fail on the base as well. Both places that park it are driven through the whole pass: the next fix round, and the
 * park after the last one. Every store is in-memory.
 */
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { ORIGINAL_BRIEF_MARKER } from '../../../../domain/lane-run-handover.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { parkFailingOutsideOwned } from '../outside-owned.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies, FailingTestsOnBaseRequest } from '../../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import { freezingFixPort } from '../../__tests__/frozen-fix-request.js';

const RUN_ID = 'run-01JB0000000000000000000000';
/** The newest result of the run is written at `FAILED`: the wait is counted from there. */
const FAILED = '2026-12-30T10:00:00.000Z';
const SOON = '2026-12-30T10:01:00.000Z';
const LATER = '2026-12-30T10:20:00.000Z';
const LAST_WAIT = '2026-12-30T10:29:59.999Z';
const WAIT_OVER = '2026-12-30T10:30:00.000Z';
const BASE = 'a'.repeat(40);
const headOf = (index: number): string => String(index).repeat(40);
const OUTSIDE = 'packages/other/src/old.test.ts';
const PROSE = '# Task\n';
const HANDOVER =
  `# Fix round\n\n${ORIGINAL_BRIEF_MARKER}\n\n## Original brief (task reference; the numbered items above take priority)\n\n${PROSE}`;
const MANIFEST = JSON.stringify({
  workOrderId: 'wo-1', projectId: 'project-1', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit: BASE,
  policyRevision: 'policy-1', modelAssignment: { model: 'model-1', variant: null }, independentReviewer: 'reviewer-1',
  ownedPaths: ['packages/mine/src'], allowedPathPrefixes: ['packages/mine/src'], permissions: [], acceptanceChecks: ['test'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'test'] }] },
  stepLimit: 40, timeLimitSeconds: 900, resourceBounds: {}, expectedArtifacts: [], ownerDecisionReferences: [],
});
const SEAT = { id: 'seat-1', model: 'model-1', tool: 'opencode' };

/** The attempt of round `index - 1`; each failed at a head of its own. */
function attemptOf(index: number): AttemptRecord {
  const isFix = index > 1;
  return {
    id: `attempt-${index}`, workOrderId: 'wo-1', kind: isFix ? 'fix' : 'initial', fixNumber: index - 1,
    priorAttemptId: isFix ? `attempt-${index - 1}` : null, worktreePath: '/work/lane-1', baseCommit: BASE, state: 'collected', outcome: 'done',
    stopReason: 'none', briefDigest: simpleDeterministicHexDigest(`${isFix ? HANDOVER : PROSE}\n${MANIFEST}`),
    briefPackagePath: '.lane/brief-package', sessionId: 'session-1',
    completionReceipt: { attemptId: `attempt-${index}`, sessionId: 'session-1', endedAtIso: FAILED, authoritative: true, exitStatus: 0, stoppedByRequest: false },
    artifacts: { headCommit: headOf(index), commitsSinceBase: [headOf(index)], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null },
    seatPlan: { version: 1, 'first-pass': [SEAT], fix: [SEAT], review: [] },
    seatSelection: { role: isFix ? 'fix' : 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    createdAtIso: FAILED, updatedAtIso: FAILED,
  };
}

const failedRow = (index: number, failingFiles: readonly string[] = [OUTSIDE]): ActionJournalEntryRecord => ({
  id: `attempt-${index}:accept:${headOf(index)}:0`, attemptId: `attempt-${index}`, workOrderId: 'wo-1', action: 'accept', baseCommit: BASE,
  recordedAtIso: FAILED, status: 'refused', sessionId: null,
  detail: JSON.stringify({
    predicate: 'command 0', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1', failingFiles,
  }),
});

type Place = 'the next fix round' | 'the park after the last round';
const PLACES: readonly Place[] = ['the next fix round', 'the park after the last round'];

/** A run whose latest round failed on the same outside test as the one before. `answers` is null for a run that cannot ask. */
async function spentRun(
  place: Place,
  answers: unknown[] | null,
  failingFiles: readonly string[] = [OUTSIDE],
  roundOverride?: number,
) {
  const round = roundOverride ?? (place === 'the next fix round' ? 1 : 2);
  const attempts = Array.from({ length: round + 1 }, (_, index) => attemptOf(index + 1));
  const created = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64), cursors: { 'first-pass': 0, fix: 0, review: null },
    round, attemptIds: attempts.map(({ id }) => id), prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  });
  if (!created.success) {
    throw new Error('the fixture must be a valid run');
  }
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  let minted = 0;
  const newUlid = () => '01JB00000000000000000000' + String(minted++).padStart(2, '0');
  await runRepo.create(created.value.toRecord());
  for (const [index, attempt] of attempts.entries()) {
    await attemptRepo.saveAttempt(attempt);
    await executionJournal.appendJournalEntry(failedRow(index + 1, failingFiles));
  }
  const key = `${RUN_ID}/r${round}/gate/0@${headOf(round + 1).slice(0, 12)}`;
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, null, FAILED));
  await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', 'gate-failed', FAILED));
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, 'fixing', FAILED));

  const asked: FailingTestsOnBaseRequest[] = [];
  const briefs: string[] = [];
  const deps = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, isProxy: types.isProxy,
    sameModelFamily: (left: string, right: string) => left === right,
    artifactPort: {
      readChangedPaths: async () => null, readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => (round === 0 ? PROSE : HANDOVER),
    },
    workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'project-1', ownedPaths: ['packages/mine/src'] }) },
    worktreeInspect: { inspectWorktree: async () => ({ uncommittedPaths: [], untrackedPaths: [] }) },
    reviewRequest: {
      findReviewReceipt: async () => ({ outcome: 'not-found' }), findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    prepareBrief: {
      prepareBriefPackage: async ({ proseMarkdown }: { readonly proseMarkdown: string }) => {
        briefs.push(proseMarkdown);
        return { outcome: 'prepared', prepared: { briefDigest: 'c'.repeat(64), prosePath: '.lane/brief.md' } };
      },
    },
    prepareFixAttempt: freezingFixPort(async ({ fixAttemptId }) => {
      const attempt: AttemptRecord = { ...attemptOf(round + 2), id: fixAttemptId, state: 'intent-recorded', completionReceipt: null, artifacts: null };
      await attemptRepo.saveAttempt(attempt);
      return { outcome: 'prepared', attempt };
    }),
    ...(answers === null ? {} : {
      failingTestsOnBase: {
        failingTestsOnBase: async (request: FailingTestsOnBaseRequest) => {
          asked.push(request);
          const answer = answers.length > 1 ? answers.shift() : answers[0];
          if (answer instanceof Error) {
            throw answer;
          }
          return answer;
        },
      },
    }),
  } as unknown as AdvanceLaneRunDependencies;

  let fence = 0;
  return {
    asked, briefs, deps, newest: headOf(round + 1),
    entries: () => runJournal.listForRun(RUN_ID),
    parked: async () => (await runRepo.get(RUN_ID))?.parked?.reason ?? null,
    /** One pass under a lease of its own. */
    advance: async (nowIso: string) => {
      await runRepo.acquireLease(RUN_ID, {
        holderId: 'driver', observedFence: fence, leaseUntilIso: new Date(Date.parse(nowIso) + 1_000).toISOString(), nowIso,
      });
      fence += 1;
      return new AdvanceLaneRunUseCase(deps).advanceLaneRun({ runId: RUN_ID, lease: { holderId: 'driver', fence }, halted: false, nowIso });
    },
  };
}
type Run = Awaited<ReturnType<typeof spentRun>>;

const WAITING = { outcome: 'waiting', reason: 'gate-pending' };
const UNRELATED = { outcome: 'parked', reason: 'gate-unrelated' };
const PENDING = { state: 'pending' };
const judged = (onBase: unknown, onHead: unknown) => ({ state: 'judged', files: [{ file: OUTSIDE, onBase, onHead }] });
const SAME = judged(['old > stays'], ['old > stays']);
const BROKEN_BY_THE_UNIT = judged([], ['old > stays']);

/** The run went on as for any other failure: one more round that still may not edit the test, or the park's own reason. */
async function expectOwnPath(place: Place, run: Run, nowIso: string): Promise<void> {
  const result = await run.advance(nowIso);
  if (place === 'the next fix round') {
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(run.briefs).toHaveLength(1);
    expect(run.briefs[0]).toContain('If your source broke them, fix the source.');
    expect(await run.parked()).toBeNull();
  } else {
    expect(result).toMatchObject({ outcome: 'parked', reason: 'blocker-after-round-2' });
  }
}

describe.each(PLACES)('when the failure is found in %s', (place) => {
  it('parks by the file lists alone when the base cannot be asked', async () => {
    const run = await spentRun(place, null);
    await expect(run.advance(WAIT_OVER)).resolves.toMatchObject(UNRELATED);
    expect(run.asked).toHaveLength(0);
    expect(run.briefs).toHaveLength(0);
  });

  it('does not call the failure unrelated when the gate names no failing file', async () => {
    const run = await spentRun(place, [SAME], []);
    const result = await run.advance(SOON);
    if (place === 'the next fix round') {
      expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
      expect(run.briefs[0]).not.toContain('These failing tests are outside your owned paths');
      expect(await run.parked()).toBeNull();
    } else {
      expect(result).toMatchObject({ outcome: 'parked', reason: 'blocker-after-round-2' });
    }
    expect(run.asked).toHaveLength(0);
  });

  it('parks when the same tests fail on the base, and stays parked', async () => {
    const run = await spentRun(place, [SAME, SAME]);
    await expect(run.advance(SOON)).resolves.toMatchObject(UNRELATED);
    expect(run.asked).toEqual([
      {
        attemptId: place === 'the next fix round' ? 'attempt-2' : 'attempt-3',
        baseCommit: BASE,
        headCommit: run.newest,
        failingFiles: [OUTSIDE],
      },
    ]);
    await run.advance(LATER);
    expect(run.asked).toHaveLength(1);
    expect(await run.parked()).toBe('gate-unrelated');
  });

  it.each([
    ['the unit broke the test', BROKEN_BY_THE_UNIT],
    ['the test passes now', judged(['old > stays'], [])],
    ['unknown', { state: 'unknown' }],
    ['a throw', new Error('boom')],
    ['another shape', { state: 'other' }],
  ])('does not call the failure unrelated without the proof: %s', async (_name, answer) => {
    const run = await spentRun(place, [answer]);
    await expectOwnPath(place, run, SOON);
  });

  it('waits while the run on the base is pending, writes nothing, and takes the answer that comes in time', async () => {
    const run = await spentRun(place, [PENDING, PENDING, SAME]);
    const before = await run.entries();
    await expect(run.advance(SOON)).resolves.toMatchObject(WAITING);
    expect(await run.entries()).toEqual(before);
    await expect(run.advance(LATER)).resolves.toMatchObject(WAITING);
    expect(await run.entries()).toEqual(before);
    await expect(run.advance(LAST_WAIT)).resolves.toMatchObject(UNRELATED);
    const expected = {
      attemptId: place === 'the next fix round' ? 'attempt-2' : 'attempt-3',
      baseCommit: BASE,
      headCommit: run.newest,
      failingFiles: [OUTSIDE],
    };
    expect(run.asked).toEqual([expected, expected, expected]);
  });

  it.each([
    ['pending', PENDING],
    ['the same tests fail', SAME],
    ['a throw', new Error('boom')],
  ])('asks no more once the wait is over, whatever the answer would be then: %s', async (_name, answer) => {
    const run = await spentRun(place, [PENDING, answer]);
    await expect(run.advance(SOON)).resolves.toMatchObject(WAITING);
    await expectOwnPath(place, run, WAIT_OVER);
    expect(run.asked).toHaveLength(1);
  });
});

describe('the first fix round', () => {
  it('never asks the base', async () => {
    const run = await spentRun('the next fix round', [SAME], [OUTSIDE], 0);
    await expect(run.advance(SOON)).resolves.toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(run.asked).toHaveLength(0);
    expect(run.briefs[0]).toContain('If your source broke them, fix the source.');
  });
});

describe('an empty spent list', () => {
  it('parks without a named file instead of throwing', async () => {
    const run = await spentRun('the park after the last round', null);
    const { deps } = run;
    await deps.runRepo.acquireLease(RUN_ID, {
      holderId: 'driver', observedFence: 0, leaseUntilIso: new Date(Date.parse(SOON) + 1_000).toISOString(), nowIso: SOON,
    });
    const record = await deps.runRepo.get(RUN_ID);
    if (record === null) {
      throw new Error('the fixture must have a run');
    }
    const request = {
      runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: SOON,
    } as unknown as Parameters<typeof parkFailingOutsideOwned>[4];
    await expect(parkFailingOutsideOwned({ deps }, record, { onlyOutside: true, spent: [] }, 'gating', request))
      .resolves.toMatchObject(UNRELATED);
  });
});
