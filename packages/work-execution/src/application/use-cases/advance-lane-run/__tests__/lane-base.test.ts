/**
 * The base each changed-path reader passes when it reads the change of an
 * attempt's head: the base recorded on that attempt, not the first attempt's.
 * Every store is in-memory; no runner, no subprocess, no network.
 */
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import { sha256HexDigest } from '../../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-11-25T10:00:00.000Z';
const LATER = '2026-11-25T10:00:01.000Z';
const HOLDER = 'driver';
const BRANCH = `fleet/${RUN_ID}`;
const BASE_ONE = '1'.repeat(40);
const BASE_TWO = '2'.repeat(40);
const COMMIT_ONE = 'a'.repeat(40);
const COMMIT_TWO = 'b'.repeat(40);
const NEW_HEAD = 'c'.repeat(40);
const TREE = 'f'.repeat(40);
const WORKTREE_ONE = '/tmp/opencode/wo-example-1/wt-one';
const WORKTREE_TWO = '/tmp/opencode/wo-example-1/wt-two';
const RECEIPT_ID = 'rcp-example-1';
const PROSE = '# brief\n';
const MANIFEST_JSON = JSON.stringify({ acceptanceChecks: ['check-1'] });
const BRIEF_DIGEST = sha256HexDigest(`${PROSE}\n${MANIFEST_JSON}`);

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
};
const SEAT_SELECTION = {
  role: 'first-pass' as const, seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null,
};
const RUNNER = {
  kind: 'opencode' as const, remotePort: 4166, host: 'lane-alias-example', hostName: 'lane-host-example',
  agent: null, model: null, variant: null,
};
const OUT_FINDINGS = [
  { findingId: 'rcpt-1:f-1', severity: 'blocker' as const, summary: 'blocks another file', filePath: 'src/other.ts', line: 4 },
  { findingId: 'rcpt-1:f-2', severity: 'major' as const, summary: 'blocks another file too', filePath: 'src/other.ts', line: 6 },
];

type ChangedPathsCall = { readonly worktreePath: string; readonly baseCommit: string; readonly headCommit: string };

function runRecord(attemptIds: readonly string[]): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [...attemptIds],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
    runPolicyRevision: 'policy-example-1', branchName: BRANCH,
  });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-2', workOrderId: 'wo-example-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
    worktreePath: WORKTREE_TWO, baseCommit: BASE_TWO, state: 'collected', outcome: null,
    briefDigest: BRIEF_DIGEST, briefPackagePath: '.lane/brief-package', sessionId: null, completionReceipt: null,
    artifacts: { headCommit: COMMIT_TWO, commitsSinceBase: [COMMIT_TWO], collectedArtifactPaths: [], notes: 'present' },
    runner: RUNNER, seatPlan: SEAT_PLAN, seatSelection: SEAT_SELECTION, stopReason: 'none',
    createdAtIso: NOW, updatedAtIso: NOW, ...overrides,
  };
}

async function makeRig(attempts: readonly AttemptRecord[]) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const created = await runRepo.create(runRecord(attempts.map((attempt) => attempt.id)));
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-11-25T10:05:00.000Z', nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  const changedPathsCalls: ChangedPathsCall[] = [];
  const recordOutOfScopeCalls: { attemptId: string; candidateHeadSha: string; findingIds: readonly string[] }[] = [];
  const forgeRequests: Parameters<NonNullable<AdvanceLaneRunDependencies['executeForgeAction']>['executeAuthorizedForgeAction']>[0][] = [];
  let ulidNext = 0;
  const newUlid = (): string => `01JB00000000000000000000${String(ulidNext++).padStart(2, '0')}`;
  let changedPathsAnswer: (call: ChangedPathsCall) => readonly string[] | null | 'throw' = () => ['src/a.ts'];

  const workOrder: WorkOrderRecord = {
    id: 'wo-example-1', projectId: 'project-example', taskId: 'task-example-1', laneId: 'lane-example',
    repository: 'repo-example', baseCommit: BASE_ONE, ownedPaths: ['src/a.ts'], policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [], state: 'ready-to-merge', revision: 1, createdAtIso: NOW, updatedAtIso: NOW,
  };
  const deps: AdvanceLaneRunDependencies = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, computeDigest: sha256HexDigest,
    sameModelFamily: (left, right) => left === right,
    artifactPort: {
      readBriefManifest: async () => MANIFEST_JSON,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      readTrackedPaths: async () => ['src/a.ts', 'src/other.ts'],
      readChangedPaths: async (worktreePath, baseCommit, headCommit) => {
        const call = { worktreePath, baseCommit, headCommit };
        changedPathsCalls.push(call);
        const answer = changedPathsAnswer(call);
        if (answer === 'throw') {
          throw new Error('git unavailable');
        }
        return answer;
      },
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active', attempt: attempts[attempts.length - 1]!,
        status: {
          runnerReachable: 'reachable', workspacePreparation: 'prepared', workerCommand: 'active',
          completionReceipt: null, artifactsCollected: false,
        },
      }),
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => workOrder },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    reviewRequest: {
      requestReview: async () => ({
        outcome: 'receipt',
        receipt: {
          receiptId: 'rcpt-1', requestId: 'req-1', kind: 'brief-check', reviewerModel: 'review-model-1',
          candidateHeadSha: COMMIT_TWO, verdict: 'failed', findings: OUT_FINDINGS,
        },
      }),
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      recordOutOfScope: async (request) => {
        recordOutOfScopeCalls.push(request);
        return { outcome: 'recorded' };
      },
      findLatestReceiptOfKind: async () => ({
        outcome: 'found',
        receipt: {
          receiptId: RECEIPT_ID, requestId: null, kind: 'pre-merge', reviewerModel: 'owner',
          candidateHeadSha: COMMIT_TWO, verdict: 'passed', findings: [],
        } as never,
      }),
    },
    acceptanceAssessment: {
      assessHeadAcceptance: async () => ({ outcome: 'accepted', receiptId: RECEIPT_ID, assessedHeadSha: COMMIT_TWO }),
      assessHeadReceipts: async () => ({ outcome: 'passed', receiptsId: RECEIPT_ID, assessedHeadSha: COMMIT_TWO }),
    },
    receiptCarryEvidence: {
      readCarryEvidence: async () => ({
        ok: true, newHeadParents: [COMMIT_TWO, 'd'.repeat(40)], secondParentOnBase: true,
        mainRangeBaseSha: 'e'.repeat(40), automaticMergeTreeSha: TREE, newHeadTreeSha: TREE,
        prChangedPaths: ['src/a.ts'],
      }),
    },
    repositoryDigest: '0123456789ab',
    premergeMode: 'auto-attest',
    ciState: { readHeadCiState: async (request) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }) },
    conductorForgeGrant: {
      issueConductorForgeGrant: async () => ({
        outcome: 'issued', grantId: 'grant-conductor-example-1', decisionRevision: 'policy:conductor@0123456789ab',
      }),
    },
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request) => {
        forgeRequests.push(request);
        return { outcome: 'executed', headSha: NEW_HEAD };
      },
    },
    forgeRead: {
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: {
          number: 7, state: 'open', mergeState: 'clean', headSha: NEW_HEAD, headRef: BRANCH,
          isCrossRepository: false, headRepositoryOwner: 'owner-example', baseRef: 'main',
          mergedAtIso: null, closedAtIso: null, mergeCommitSha: null,
        },
      }),
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
    },
  };
  async function conduct(state: Parameters<typeof laneRunConductEntry>[2]): Promise<void> {
    const appended = await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
    expect(appended.outcome).toBe('appended');
  }

  return {
    changedPathsCalls,
    recordOutOfScopeCalls,
    forgeRequests,
    setChangedPaths: (answer: (call: ChangedPathsCall) => readonly string[] | null | 'throw') => { changedPathsAnswer = answer; },
    conduct,
    acceptPremerge: async () => {
      const key = `${RUN_ID}/r0/accept/0@${COMMIT_TWO.slice(0, 12)}`;
      await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, null, NOW));
      await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', 'accepted', NOW));
    },
    advance: () => new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER,
    }),
  };
}

function twoAttempts(latestBase: string = BASE_TWO): readonly AttemptRecord[] {
  return [
    attemptFixture({
      id: 'attempt-example-1', baseCommit: BASE_ONE, worktreePath: WORKTREE_ONE,
      artifacts: { headCommit: COMMIT_ONE, commitsSinceBase: [COMMIT_ONE], collectedArtifactPaths: [], notes: 'present' },
    }),
    attemptFixture({ baseCommit: latestBase }),
  ];
}

async function reviewRig(attempts: readonly AttemptRecord[]) {
  const rig = await makeRig(attempts);
  await rig.conduct('brief-check');
  return rig;
}

async function carryRig(attempts: readonly AttemptRecord[]) {
  const rig = await makeRig(attempts);
  await rig.conduct('merging');
  await rig.acceptPremerge();
  return rig;
}

const LATEST_CALL = [{ worktreePath: WORKTREE_TWO, baseCommit: BASE_TWO, headCommit: COMMIT_TWO }];
const SHARED_CALL = [{ worktreePath: WORKTREE_TWO, baseCommit: BASE_ONE, headCommit: COMMIT_TWO }];

describe('changed paths of an attempt use the base of that attempt', () => {
  it('asks for the same paths as before when all attempts share one base', async () => {
    const attempts = twoAttempts(BASE_ONE);
    const review = await reviewRig(attempts);
    expect(await review.advance()).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-passed', detail: 'out-of-scope-findings' });
    expect(review.changedPathsCalls).toEqual(SHARED_CALL);
    const carry = await carryRig(attempts);
    expect(await carry.advance()).toMatchObject({ outcome: 'acted', step: 'premerge', reasonCode: 'premerge-success' });
    expect(carry.changedPathsCalls).toEqual(SHARED_CALL);
  });

  it('reads the change of a review from the base of the reviewed attempt', async () => {
    const rig = await reviewRig(twoAttempts());
    rig.setChangedPaths((call) => call.baseCommit === BASE_TWO ? ['src/a.ts'] : ['src/a.ts', 'src/other.ts']);
    expect(await rig.advance()).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-passed', detail: 'out-of-scope-findings' });
    expect(rig.changedPathsCalls).toEqual(LATEST_CALL);
    expect(rig.recordOutOfScopeCalls).toHaveLength(1);
  });

  it('reads the change of a carried receipt from the base of the latest attempt', async () => {
    const rig = await carryRig(twoAttempts());
    rig.setChangedPaths((call) => call.baseCommit === BASE_TWO ? ['src/a.ts'] : ['src/a.ts', 'src/only-on-main.ts']);
    expect(await rig.advance()).toMatchObject({ outcome: 'acted', step: 'premerge', reasonCode: 'premerge-success' });
    expect(rig.changedPathsCalls).toEqual(LATEST_CALL);
    expect(rig.forgeRequests).toHaveLength(1);
  });

  it('keeps the change unknown for a missing or invalid base', async () => {
    for (const base of ['', 'not-a-sha', 'A'.repeat(40)]) {
      const review = await reviewRig(twoAttempts(base));
      expect(await review.advance()).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-failed' });
      expect(review.changedPathsCalls).toHaveLength(0);
      expect(review.recordOutOfScopeCalls).toHaveLength(0);
      const carry = await carryRig(twoAttempts(base));
      expect(await carry.advance()).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(carry.changedPathsCalls).toHaveLength(0);
      expect(carry.forgeRequests).toHaveLength(0);
    }
  });

  it('keeps the change unknown when the paths cannot be read', async () => {
    const review = await reviewRig(twoAttempts());
    review.setChangedPaths(() => 'throw');
    expect(await review.advance()).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-failed' });
    expect(review.changedPathsCalls).toHaveLength(1);
    expect(review.recordOutOfScopeCalls).toHaveLength(0);
    const carry = await carryRig(twoAttempts());
    carry.setChangedPaths(() => 'throw');
    expect(await carry.advance()).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(carry.changedPathsCalls).toHaveLength(1);
    expect(carry.forgeRequests).toHaveLength(0);
  });
});
