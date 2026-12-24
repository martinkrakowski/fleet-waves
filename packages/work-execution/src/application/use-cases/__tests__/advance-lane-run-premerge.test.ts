/**
 * Unit tests for KS7a-2: the conductor's `act premerge` and its reconcile
 * (speed plan §3.3.1, §3.6.2; D20). One run-journal key per head
 * `<runId>/r<round>/premerge@<head12>`; the `premerge` commit status is the
 * merge hold, posted on the exact head by the conductor's forge identity. A
 * pending hold posts once under one intent and one conductor grant with no
 * result; a released or fail hold posts the terminal status and one final
 * result; a moved head, a halted run, an over-999 finding count or a receipt
 * that disagrees with the hold posts nothing. Every store is in-memory; no
 * forge, no subprocess, no network (the harness calls no forge binary).
 */

import { describe, expect, it, vi } from 'vitest';

import {
  AttentionItemRepositoryAdapter,
  ClearAttentionItemUseCase,
  RecordAttentionItemUseCase,
} from '@fleet/operator-coordination';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey, laneRunPremergeKey, laneRunStopForceKey, laneRunStopKey } from '../../../domain/lane-run-keys.js';
import { decideConductorReviewOutcome } from '../../../domain/lane-run-decider.js';
import { preMergeOutcomeOf } from '../../../domain/pre-merge-outcome.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { AcceptanceReceiptsResult } from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type {
  ConductorForgeGrantRequest,
  ConductorForgeGrantResult,
} from '../../ports/out/ConductorForgeGrantPort.out-port.js';
import type {
  ExecuteAuthorizedForgeActionRequest,
  ExecuteAuthorizedForgeActionResult,
} from '../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { FindLatestReceiptOfKindResult, ReviewRequestFinding } from '../../ports/out/ReviewRequestPort.out-port.js';
import type {
  LaneRunParkNoticePort,
  LaneRunParkNoticeResult,
  LaneRunPremergeWaitClearRequest,
  LaneRunPremergeWaitRequest,
} from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import { LaneRunParkNoticeAdapter } from '../../../infrastructure/adapters/LaneRunParkNoticeAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { PremergeMode } from '../../../domain/lane-run-transitions.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { ReviewRequest, ReviewRequestResult } from '../../ports/out/ReviewRequestPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const OTHER_HEAD12 = 'b'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROJECT_ID = 'project-example';
const WORK_ORDER_ID = 'wo-example-1';
const DECISION_REVISION = 'policy:conductor@0123456789ab';
const RECEIPT_ID = 'rcp-example-1';
const BRANCH = 'fleet/run-01JB0000000000000000000000';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  branchName: BRANCH,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-example-1',
    laneId: 'lane-example',
    repository: 'repo-example',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'ready-to-merge',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
    ...overrides,
  };
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: COLLECTED_ARTIFACTS,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

function premergeKey(head12: string = HEAD12): string {
  const built = laneRunPremergeKey(RUN_ID, 0, head12);
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a premerge key');
  }
  return built.key;
}

function acceptKey(): string {
  return `${RUN_ID}/r0/accept/0@${HEAD12}`;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly grantRequests: readonly ConductorForgeGrantRequest[];
  readonly forgeRequests: readonly ExecuteAuthorizedForgeActionRequest[];
  readonly receiptRequests: readonly { attemptId: string; candidateHeadSha: string; kind: string }[];
  readonly enqueueCalls: { readonly count: number };
  readonly deps: AdvanceLaneRunDependencies;
  setReceiptAnswer(answer: FindLatestReceiptOfKindResult | 'throw'): void;
  setForgeAnswer(answer: ExecuteAuthorizedForgeActionResult | 'throw'): void;
  setGrantAnswer(answer: ConductorForgeGrantResult | 'throw'): void;
  setReceiptsAnswer(answer: AcceptanceReceiptsResult | 'throw'): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: { readonly premergeMode?: unknown } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const grantRequests: ConductorForgeGrantRequest[] = [];
  const forgeRequests: ExecuteAuthorizedForgeActionRequest[] = [];
  const receiptRequests: { attemptId: string; candidateHeadSha: string; kind: string }[] = [];
  const enqueueCalls = { count: 0 };
  let receiptAnswer: FindLatestReceiptOfKindResult | 'throw' = {
    outcome: 'not-found',
  };
  let forgeAnswer: ExecuteAuthorizedForgeActionResult | 'throw' = {
    outcome: 'executed',
    headSha: COMMIT,
  };
  let grantAnswer: ConductorForgeGrantResult | 'throw' = {
    outcome: 'issued',
    grantId: 'grant-conductor-example-1',
    decisionRevision: DECISION_REVISION,
  };
  let receiptsAnswer: AcceptanceReceiptsResult | 'throw' = {
    outcome: 'passed',
    receiptsId: RECEIPT_ID,
    assessedHeadSha: COMMIT,
  };

  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => JSON.stringify({}),
      readBriefFile: async () => '# brief\n',
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: attempts[attempts.length - 1] ?? attemptFixture(),
        status: {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        },
      }),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    newUlid: makeUlidMinter(),
    acceptanceAssessment: {
      assessHeadAcceptance: async () => ({ outcome: 'accepted', receiptId: RECEIPT_ID, assessedHeadSha: COMMIT }),
      assessHeadReceipts: async (_request) => {
        if (
          receiptAnswer !== 'throw' &&
          receiptAnswer.outcome === 'found' &&
          receiptAnswer.receipt.kind === 'pre-merge' &&
          // RV3: only a receipt with a blocking finding blocks the receipts
          // assessment; a minor-only failed receipt passes (like the evidence
          // decider does).
          decideConductorReviewOutcome(receiptAnswer.receipt).outcome === 'failed'
        ) {
          return { outcome: 'rejected', reason: 'review-blocker' };
        }
        if (receiptsAnswer === 'throw') {
          throw new Error('receipts assessment unavailable');
        }
        return receiptsAnswer;
      },
    },
    conductorForgeGrant: {
      issueConductorForgeGrant: async (request) => {
        grantRequests.push(request);
        if (grantAnswer === 'throw') {
          throw new Error('grant unavailable');
        }
        return grantAnswer;
      },
    },
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request) => {
        forgeRequests.push(request);
        if (forgeAnswer === 'throw') {
          throw new Error('forge unavailable');
        }
        return forgeAnswer;
      },
    },
    workOrderRepo: {
      findWorkOrderById: async (workOrderId) => makeWorkOrder({ id: workOrderId }),
    },
    reviewRequest: {
      requestReview: async () => ({ outcome: 'unknown', reason: 'delegate-failed' }),
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async (request) => {
        receiptRequests.push({
          attemptId: request.attemptId,
          candidateHeadSha: request.candidateHeadSha,
          kind: request.kind,
        });
        if (receiptAnswer === 'throw') {
          throw new Error('receipt unavailable');
        }
        return receiptAnswer;
      },
    },
    forgeRead: {
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: {
          number: 7,
          state: 'open',
          mergeState: 'clean',
          headSha: COMMIT,
          headRef: BRANCH,
          isCrossRepository: false,
          headRepositoryOwner: 'owner-example',          baseRef: 'main',
          mergedAtIso: null,
          closedAtIso: null,
          mergeCommitSha: null,
        },
      }),
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: "unavailable" as const, reason: "not-used" }),
    },
    ciState: {
      readHeadCiState: async (request) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }),
    },
    // KS7b: the merge hand-off is the queue's; a counted enqueue refuses, so a
    // test that reaches it sees the call and nothing else.
    enqueueMerge: {
      enqueue: async () => {
        enqueueCalls.count += 1;
        return { outcome: 'refused', reason: 'invalid-head' };
      },
    },
    mergeQueue: { listMergeEntries: async () => [] },
    forgeRepository: { owner: 'owner-example', repo: 'repo-example' },
    ...(options.premergeMode !== undefined
      ? { premergeMode: options.premergeMode as PremergeMode }
      : {}),
  };

  return {
    runRepo,
    runJournal,
    attemptRepo,
    grantRequests,
    forgeRequests,
    receiptRequests,
    enqueueCalls,
    deps,
    setReceiptAnswer: (answer) => {
      receiptAnswer = answer;
    },
    setForgeAnswer: (answer) => {
      forgeAnswer = answer;
    },
    setGrantAnswer: (answer) => {
      grantAnswer = answer;
    },
    setReceiptsAnswer: (answer) => {
      receiptsAnswer = answer;
    },
  };
}

function advance(harness: Harness, overrides: Record<string, unknown> = {}) {
  const useCase = new AdvanceLaneRunUseCase(harness.deps);
  return useCase.advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
}

async function conduct(harness: Harness, state: Parameters<typeof laneRunConductEntry>[2], nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendIntent(
  harness: Harness,
  key: string,
  mintedId: string | null,
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, mintedId, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendResult(
  harness: Harness,
  key: string,
  outcome: Parameters<typeof laneRunResultEntry>[3],
  reasonCode: Parameters<typeof laneRunResultEntry>[4],
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** A collected attempt in `merging`, accepted at the collected head, PR open at the head. */
async function mergingHarness(
  record: LaneRunRecord = runRecord(),
  options: { readonly premergeMode?: unknown } = {},
): Promise<Harness> {
  const harness = await makeHarness(record, [attemptFixture()], options);
  await conduct(harness, 'merging', NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}

function finding(summary: string, index: number): ReviewRequestFinding {
  return { findingId: `finding-${index}`, severity: 'major', summary, filePath: null, line: null };
}

function passedReceipt(findings: ReviewRequestFinding[] = []): FindLatestReceiptOfKindResult {
  return {
    outcome: 'found',
    receipt: {
      receiptId: 'pm-example-1',
      requestId: null,
      kind: 'pre-merge',
      reviewerModel: 'reviewer-example-1',
      candidateHeadSha: COMMIT,
      verdict: 'passed',
      findings,
    },
  };
}

function failedReceipt(findings: ReviewRequestFinding[]): FindLatestReceiptOfKindResult {
  return {
    outcome: 'found',
    receipt: {
      receiptId: 'pm-example-2',
      requestId: null,
      kind: 'pre-merge',
      reviewerModel: 'reviewer-example-1',
      candidateHeadSha: COMMIT,
      verdict: 'failed',
      findings,
    },
  };
}

describe('AdvanceLaneRunUseCase premerge act (KS7a-2)', () => {
  it('test 1: a pending hold posts pending once under one intent and one grant with no result; a second advance posts nothing', async () => {
    const harness = await mergingHarness();
    const first = await advance(harness);
    // The pending post returns waiting: the run still waits on the review.
    expect(first).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(harness.forgeRequests).toHaveLength(1);
    const forge = harness.forgeRequests[0]!;
    expect(forge).toMatchObject({
      attemptId: 'attempt-example-1',
      workOrderId: WORK_ORDER_ID,
      kind: 'post-status',
      expectedHeadSha: COMMIT,
      authorizationGrantId: 'grant-conductor-example-1',
      authorizedBy: DECISION_REVISION,
      branchName: BRANCH,
      status: { context: 'premerge', state: 'pending', description: 'waiting for the pre-merge review' },
    });
    expect(harness.grantRequests).toEqual([
      {
        projectId: PROJECT_ID,
        workOrderId: WORK_ORDER_ID,
        attemptId: 'attempt-example-1',
        forgeKind: 'post-status',
        expectedHeadSha: COMMIT,
        policyRevision: 'policy-example-1',
        acceptanceReceiptId: RECEIPT_ID,
      },
    ]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === premergeKey());
    expect(intents).toHaveLength(1);
    expect(intents[0]!.mintedId).toMatch(/^forge-/);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === premergeKey())).toEqual([]);
    // A second advance (the reconcile) while the hold stays pending calls neither
    // grant nor execute.
    const second = await advance(harness);
    expect(second).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.grantRequests).toHaveLength(1);
    expect(harness.enqueueCalls.count).toBe(0);
  });

  it('test 2: once the receipt passes, the reconcile posts success under a NEW action id and appends one premerge-success result', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    await advance(harness);
    const firstActionId = harness.forgeRequests[0]!.actionId;
    harness.setReceiptAnswer(passedReceipt());
    const reconciled = await advance(harness);
    expect(reconciled).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    expect(harness.forgeRequests).toHaveLength(2);
    const terminal = harness.forgeRequests[1]!;
    expect(terminal.status).toEqual({ context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' });
    expect(terminal.actionId).not.toBe(firstActionId);
    expect(harness.grantRequests).toHaveLength(2);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === premergeKey());
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'completed', reasonCode: 'premerge-success' });
    // One intent only; the terminal post never appends a second intent.
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === premergeKey());
    expect(intents).toHaveLength(1);
  });

  it('PMR1: a passed pre-merge review receipt at the head releases the hold; the review intent and the status post are two different keys', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    // The conductor's own pre-merge review request for this head, already journalled.
    const reviewKey = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'pre-merge', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
    });
    expect(reviewKey.ok).toBe(true);
    if (!reviewKey.ok) {
      throw new Error('fixture must build a pre-merge key');
    }
    expect(reviewKey.key).not.toBe(premergeKey());
    await appendIntent(harness, reviewKey.key, 'review-example-1', NOW);
    await appendResult(harness, reviewKey.key, 'completed', 'review-passed', NOW);
    harness.setReceiptAnswer(passedReceipt());
    const posted = await advance(harness);
    expect(posted).toMatchObject({ outcome: 'acted', step: 'premerge', key: premergeKey(), reasonCode: 'premerge-success' });
    expect(harness.forgeRequests.map((request) => request.status)).toEqual([
      { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
    ]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === premergeKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === reviewKey.key)).toHaveLength(1);
  });

  describe('PMR1: the pre-merge request from merging, nothing pre-seeded', () => {
    const PROSE = '# brief\n';
    const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
    const REVIEW_PLAN = {
      ...SEAT_PLAN,
      review: [
        { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
        { id: 'rev-2', model: 'review-model-2', tool: 'opencode' },
      ],
    };

    /** A merging harness whose attempt can run a review: seat plan, frozen brief, review wiring. */
    async function requestingHarness(
      answer: (request: ReviewRequest) => ReviewRequestResult,
      seatPlan: typeof REVIEW_PLAN | typeof SEAT_PLAN = REVIEW_PLAN,
    ) {
      const attempt = attemptFixture({
        seatPlan,
        briefPackagePath: '.lane/brief-package',
        briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
      });
      const harness = await makeHarness(runRecord(), [attempt], { premergeMode: 'auto-attest' });
      await conduct(harness, 'merging', NOW);
      await appendIntent(harness, acceptKey(), null, NOW);
      await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
      const requests: ReviewRequest[] = [];
      const deps: AdvanceLaneRunDependencies = {
        ...harness.deps,
        sameModelFamily: (left, right) => left === right,
        artifactPort: {
          readBriefManifest: async () => MANIFEST,
          readBriefFile: async () => PROSE,
          verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
        },
        reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
        reviewRequest: {
          ...harness.deps.reviewRequest!,
          requestReview: async (request) => {
            requests.push(request);
            return answer(request);
          },
        },
      };
      const run = () =>
        new AdvanceLaneRunUseCase(deps).advanceLaneRun({
          runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER,
        });
      return { harness, requests, run };
    }

    function stepKey(seatIndex: number, retry: number | null): string {
      const built = buildLaneRunStepKey({
        runId: RUN_ID, round: 0, step: 'pre-merge', seatIndex, attemptOrdinal: null, head12: HEAD12, retry,
      });
      if (!built.ok) {
        throw new Error('fixture must build a pre-merge key');
      }
      return built.key;
    }

    it('requests the review first (no status post yet), then posts success once the passed receipt exists at the head', async () => {
      const { harness, requests, run } = await requestingHarness((request) => {
        // The evidence receipt the review writes, as the next receipt read sees it.
        harness.setReceiptAnswer(passedReceipt());
        return {
          outcome: 'receipt',
          receipt: {
            receiptId: 'pm-example-1', requestId: request.requestId, kind: 'pre-merge',
            reviewerModel: request.reviewerModel, candidateHeadSha: request.candidateHeadSha,
            verdict: 'passed', findings: [],
          },
        };
      });
      const requested = await run();
      expect(requested).toEqual({
        outcome: 'acted', step: 'pre-merge', key: stepKey(0, null), result: 'completed', reasonCode: 'review-passed',
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ kind: 'pre-merge', reviewerModel: 'review-model-1', implementerModel: 'model-example-1' });
      expect(requests[0]).not.toHaveProperty('briefText');
      // No pending premerge status was posted ahead of the request.
      expect(harness.forgeRequests).toHaveLength(0);
      const posted = await run();
      expect(posted).toMatchObject({ outcome: 'acted', step: 'premerge', key: premergeKey(), reasonCode: 'premerge-success' });
      expect(harness.forgeRequests.map((request) => request.status)).toEqual([
        { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
      ]);
      expect(requests).toHaveLength(1);
    });

    it('a wired Tier 2 run with no review seat parks review-seat-unavailable instead of posting pending forever', async () => {
      const { harness, requests, run } = await requestingHarness(
        () => ({ outcome: 'unknown', reason: 'delegate-failed' }),
        SEAT_PLAN,
      );
      expect(await run()).toEqual({ outcome: 'parked', qualifier: null, reason: 'review-seat-unavailable' });
      expect(requests).toHaveLength(0);
      expect(harness.forgeRequests).toHaveLength(0);
    });

    it('a run already holding an unread pending premerge intent is requested ahead of its reconcile', async () => {
      const { harness, requests, run } = await requestingHarness(() => ({ outcome: 'unknown', reason: 'delegate-failed' }));
      await appendIntent(harness, premergeKey(), 'forge-example-1', NOW);
      // The review request goes out (an unknown answer leaves it in flight), ahead of any reconcile of the post.
      expect(await run()).toMatchObject({ outcome: 'acted', step: 'pre-merge' });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.kind).toBe('pre-merge');
    });

    it('a halted run with an unread pending premerge intent waits halted and spends no review', async () => {
      const { harness, requests } = await requestingHarness(() => ({ outcome: 'unknown', reason: 'delegate-failed' }));
      await appendIntent(harness, premergeKey(), 'forge-example-1', NOW);
      const halted = await new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
        runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: true, nowIso: LATER,
      });
      expect(halted).toMatchObject({ outcome: 'waiting', reason: 'halted' });
      expect(requests).toHaveLength(0);
    });

    it('a busy base key then an unparseable first retry asks the review again on the next free key and never repeats silently', async () => {
      const { harness, requests, run } = await requestingHarness(() => ({ outcome: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' }));
      await appendIntent(harness, stepKey(0, null), null, NOW);
      await appendResult(harness, stepKey(0, null), 'completed', 'seat-busy', NOW);
      await appendIntent(harness, stepKey(0, 1), null, NOW);
      await appendResult(harness, stepKey(0, 1), 'completed', 'review-unknown', NOW);
      const before = (await harness.runJournal.listForRun(RUN_ID)).length;
      const first = await run();
      // Both used keys are skipped: the review goes out under /retry2.
      expect(first).toMatchObject({ outcome: 'acted', step: 'pre-merge', key: stepKey(0, 2) });
      expect(requests).toHaveLength(1);
      expect((await harness.runJournal.listForRun(RUN_ID)).length).toBeGreaterThan(before);
      // Every later pass makes visible progress: a new review request under a new key (the other seat, then the
      // first seat's next free key), and then the run ends in a typed park. None is a refusal or a silent no-op.
      const journalLength = async () => (await harness.runJournal.listForRun(RUN_ID)).length;
      const steps: ReadonlyArray<{ readonly key: string | null; readonly requests: number }> = [
        { key: stepKey(1, null), requests: 2 },
        { key: stepKey(0, 3), requests: 3 },
        { key: null, requests: 3 },
      ];
      for (const expected of steps) {
        const lengthBefore = await journalLength();
        const next = await run();
        if (expected.key === null) {
          expect(next).toEqual({ outcome: 'parked', qualifier: null, reason: 'review-seat-unavailable' });
        } else {
          expect(next).toMatchObject({ outcome: 'acted', step: 'pre-merge', key: expected.key, reasonCode: 'review-no-receipt' });
        }
        expect(requests).toHaveLength(expected.requests);
        expect(await journalLength()).toBeGreaterThan(lengthBefore);
      }
    });

    it('a dropped request is re-requested, never a silent pending post; a failed receipt is never a pass', async () => {
      let calls = 0;
      const { harness, requests, run } = await requestingHarness(() => {
        calls += 1;
        return { outcome: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' };
      });
      expect(await run()).toMatchObject({ step: 'pre-merge', key: stepKey(0, null), reasonCode: 'review-no-receipt' });
      expect(await run()).toMatchObject({ step: 'pre-merge', key: stepKey(0, 1), reasonCode: 'review-no-receipt' });
      expect(calls).toBe(2);
      expect(requests.every((request) => request.kind === 'pre-merge')).toBe(true);
      expect(harness.forgeRequests).toHaveLength(0);
      harness.setReceiptAnswer(failedReceipt([finding('blocking', 1)]));
      const afterFail = await run();
      expect(afterFail).not.toMatchObject({ reasonCode: 'premerge-success' });
      expect(harness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);
    });
  });

  it('test 3: a failed receipt with two findings posts failure with findings: 2 and never copies summary text', async () => {
    const harness = await mergingHarness();
    harness.setReceiptAnswer(failedReceipt([
      finding('untrusted reviewer prose alpha', 0),
      finding('untrusted reviewer prose beta', 1),
    ]));
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-failure',
    });
    expect(harness.grantRequests).toHaveLength(1);
    expect(harness.grantRequests[0]!.acceptanceReceiptId).toBe('pm-example-2');
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.status).toEqual({
      context: 'premerge',
      state: 'failure',
      description: 'findings: 2',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === premergeKey() && entry.reasonCode === 'premerge-failure')).toBe(true);
    expect(JSON.stringify(entries)).not.toContain('untrusted reviewer prose');
  });

  it('RV3: a minor-only failed pre-merge receipt releases the hold and posts success', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    harness.setReceiptAnswer(
      failedReceipt([
        { findingId: 'finding-1', severity: 'minor', summary: 'a carried minor', filePath: 'src/ex.ts', line: 4 },
        { findingId: 'finding-2', severity: 'nit', summary: 'a carried nit', filePath: null, line: null },
      ]),
    );
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.status).toEqual({
      context: 'premerge',
      state: 'success',
      description: 'pre-merge receipt recorded',
    });
  });

  /** A minor-only `failed` receipt that names a request (`requestId`). */
  function minorFailFor(requestId: string): FindLatestReceiptOfKindResult {
    const answer = failedReceipt([
      { findingId: 'finding-1', severity: 'minor', summary: 'a minor to fix', filePath: 'src/ex.ts', line: 4 },
    ]);
    return answer.outcome === 'found' ? { outcome: 'found', receipt: { ...answer.receipt, requestId } } : answer;
  }

  async function seedConductorPreMerge(harness: Harness, requestId: string): Promise<void> {
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'pre-merge', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
    });
    if (!built.ok) throw new Error('key');
    await appendIntent(harness, built.key, requestId, NOW);
    await appendResult(harness, built.key, 'completed', 'review-passed', NOW);
  }

  it('a minor-only fail from a review the run did not request posts failure and sends the run to fixing', async () => {
    const harness = await mergingHarness();
    await seedConductorPreMerge(harness, 'review-conductor-1');
    harness.setReceiptAnswer(minorFailFor('review-external-1'));
    expect(await advance(harness)).toMatchObject({ step: 'premerge', reasonCode: 'premerge-failure' });
    expect(harness.forgeRequests[0]!.status).toMatchObject({ state: 'failure', description: 'findings: 1' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it("a minor-only fail answering the run's own pre-merge request is no failure: the hold waits for the owner receipt", async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    await seedConductorPreMerge(harness, 'review-conductor-1');
    harness.setReceiptAnswer(minorFailFor('review-conductor-1'));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(harness.forgeRequests.map((request) => request.status?.state)).toEqual(['pending']);
  });

  it('a run already waiting on a pending premerge intent posts failure and enters fixing once an outside fail is recorded', async () => {
    const harness = await mergingHarness();
    await seedConductorPreMerge(harness, 'review-conductor-1');
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    harness.setReceiptAnswer(minorFailFor('review-external-1'));
    expect(await advance(harness)).toMatchObject({ step: 'premerge', reasonCode: 'premerge-failure' });
    expect(harness.forgeRequests.map((request) => request.status?.state)).toEqual(['pending', 'failure']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('a nit-only outside fail reads passed: a fix brief would name nothing', () => {
    const answer = failedReceipt([{ findingId: 'finding-1', severity: 'nit', summary: 'a nit', filePath: null, line: null }]);
    if (answer.outcome !== 'found') throw new Error('fixture');
    const receipt = { ...answer.receipt, requestId: 'review-external-1' };
    expect(preMergeOutcomeOf(receipt, { runId: RUN_ID, tier: 2, round: 0 }, [])).toBe('passed');
  });

  it('an outside minor-only fail reads passed when no fix round is left, and for tier 1', () => {
    const answer = minorFailFor('review-external-1');
    if (answer.outcome !== 'found') throw new Error('fixture');
    const outcome = (tier: 1 | 2, round: number, fixRoundLimit?: 1) =>
      preMergeOutcomeOf(answer.receipt, { runId: RUN_ID, tier, round, fixRoundLimit }, []);
    expect([outcome(2, 0), outcome(2, 1), outcome(2, 2), outcome(1, 0)]).toEqual(['failed', 'failed', 'passed', 'passed']);
    expect([outcome(2, 0, 1), outcome(2, 1, 1)]).toEqual(['failed', 'passed']);
  });

  it('after premerge success was posted, a later outside minor-only fail changes nothing', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    await appendIntent(harness, premergeKey(), 'forge-earlier', NOW);
    await appendResult(harness, premergeKey(), 'completed', 'premerge-success', NOW);
    harness.setReceiptAnswer(minorFailFor('review-external-1'));
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'owner-merge' });
  });

  it('a success posted for another head of the round does not release the fail', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    await appendIntent(harness, premergeKey(OTHER_HEAD12), 'forge-earlier', NOW);
    await appendResult(harness, premergeKey(OTHER_HEAD12), 'completed', 'premerge-success', NOW);
    harness.setReceiptAnswer(minorFailFor('review-external-1'));
    expect(await advance(harness)).toMatchObject({ step: 'premerge', reasonCode: 'premerge-failure' });
    expect(harness.forgeRequests.map((request) => request.status?.state)).toEqual(['failure']);
  });

  it('RV3: a zero-finding failed pre-merge receipt is an unparseable verdict and parks ambiguous pre-merge, posting nothing', async () => {
    const harness = await mergingHarness();
    harness.setReceiptAnswer(failedReceipt([]));
    // The decider reads the severity-derived pre-merge fact (`unknown`) and
    // parks `ambiguous pre-merge` before any grant or forge call.
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'pre-merge' });
    expect(harness.forgeRequests).toEqual([]);
    expect(harness.grantRequests).toEqual([]);
  });

  it('a failed receipt for another head or of another kind authorises no grant and no post', async () => {
    const answers = failedReceipt([finding('other head', 0)]);
    if (answers.outcome !== 'found') {
      throw new Error('fixture');
    }
    for (const receipt of [
      { ...answers.receipt, candidateHeadSha: 'b'.repeat(40) },
      { ...answers.receipt, kind: 'code-review' as const },
    ]) {
      const harness = await mergingHarness();
      harness.setReceiptAnswer({ outcome: 'found', receipt });
      await advance(harness);
      expect(harness.grantRequests).toHaveLength(0);
      expect(harness.forgeRequests).toHaveLength(0);
    }
  });

  it('test 4: a failure count over 999 calls execute zero times and appends ambiguous review-unknown', async () => {
    const harness = await mergingHarness();
    harness.setReceiptAnswer(failedReceipt(
      Array.from({ length: 1000 }, (_, index) => finding(`finding ${index}`, index)),
    ));
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'ambiguous',
      reasonCode: 'review-unknown',
    });
    expect(harness.forgeRequests).toEqual([]);
    expect(harness.grantRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === premergeKey() && entry.outcome === 'ambiguous' && entry.reasonCode === 'review-unknown')).toBe(true);
  });

  it('test 5: a halted run with an unread premerge intent waits halted and calls execute zero times', async () => {
    const harness = await mergingHarness();
    await appendIntent(harness, premergeKey(), 'forge-01JB00000000000000000000', NOW);
    const result = await advance(harness, { halted: true });
    expect(result).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(harness.forgeRequests).toEqual([]);
    expect(harness.grantRequests).toEqual([]);
  });

  it('test 6: an unread key whose head differs from the facts appends overtaken and calls execute zero times', async () => {
    const harness = await mergingHarness();
    // The run's collected head is `a`×40; the pending key names `b`×12.
    await appendIntent(harness, premergeKey(OTHER_HEAD12), 'forge-01JB00000000000000000000', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(OTHER_HEAD12),
      result: 'overtaken',
      reasonCode: 'premerge-overtaken',
    });
    expect(harness.forgeRequests).toEqual([]);
    expect(harness.grantRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === premergeKey(OTHER_HEAD12) && entry.outcome === 'overtaken' && entry.reasonCode === 'premerge-overtaken')).toBe(true);
  });

  it('test 7: after premerge success on a Tier 2 pass with auto-merge off, the next advance parks owner-merge and never enqueues the PR', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    harness.setReceiptAnswer(passedReceipt());
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    expect(harness.enqueueCalls.count).toBe(0);
    const second = await advance(harness);
    expect(second).toEqual({ outcome: 'parked', reason: 'owner-merge', qualifier: null });
    expect(harness.enqueueCalls.count).toBe(0);
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('test 8: Tier 1 posts success with "not required for tier 1" on the first merging advance', async () => {
    const harness = await mergingHarness(runRecord({ tier: 1 }));
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.status).toEqual({
      context: 'premerge',
      state: 'success',
      description: 'not required for tier 1',
    });
  });

  it('test 9: a released hold with a rejected receipts assessment still refuses with grant-refused', async () => {
    const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
    harness.setReceiptAnswer(passedReceipt());
    harness.setReceiptsAnswer({ outcome: 'rejected', reason: 'review-blocker' });
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'refused',
      reasonCode: 'grant-refused',
    });
    expect(harness.forgeRequests).toHaveLength(0);
    expect(harness.grantRequests).toHaveLength(0);
  });

  describe('AdvanceLaneRunUseCase — act premerge (DV4 / AP1: the premergeMode policy gate)', () => {
    it('AP1 default: an absent premergeMode holds a Tier 2 passed receipt at pending, on act and on reconcile', async () => {
      const harness = await mergingHarness();
      harness.setReceiptAnswer(passedReceipt());
      const first = await advance(harness);
      expect(first).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(harness.forgeRequests).toHaveLength(1);
      expect(harness.forgeRequests[0]!.status).toEqual({
        context: 'premerge',
        state: 'pending',
        description: 'waiting for the pre-merge review',
      });
      expect(harness.grantRequests).toHaveLength(1);
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === premergeKey())).toHaveLength(1);
      expect(entries.filter((entry) => entry.kind === 'result' && entry.key === premergeKey())).toEqual([]);
      // The reconcile while the passed receipt stays on disk: still waiting,
      // with no second grant, no second forge call and no result entry.
      const second = await advance(harness);
      expect(second).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(harness.forgeRequests).toHaveLength(1);
      expect(harness.grantRequests).toHaveLength(1);
      const after = await harness.runJournal.listForRun(RUN_ID);
      expect(after.filter((entry) => entry.kind === 'result' && entry.key === premergeKey())).toEqual([]);
    });

    it('AP1 explicit human-gate: a passed receipt landing after a pending post never settles the intent', async () => {
      const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
      harness.setReceiptAnswer({ outcome: 'not-found' });
      const first = await advance(harness);
      expect(first).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(harness.forgeRequests[0]!.status).toEqual({
        context: 'premerge',
        state: 'pending',
        description: 'waiting for the pre-merge review',
      });
      harness.setReceiptAnswer(passedReceipt());
      const second = await advance(harness);
      expect(second).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(harness.grantRequests).toHaveLength(1);
      expect(harness.forgeRequests).toHaveLength(1);
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries.filter((entry) => entry.kind === 'result' && entry.key === premergeKey())).toEqual([]);
    });

    it('AP1 unknown premergeMode fails closed to human-gate and never echoes the supplied value', async () => {
      const harness = await mergingHarness(runRecord(), { premergeMode: 'bogus-secret-mode-id' });
      harness.setReceiptAnswer(passedReceipt());
      const result = await advance(harness);
      expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(harness.forgeRequests).toHaveLength(1);
      expect(harness.forgeRequests[0]!.status).toEqual({
        context: 'premerge',
        state: 'pending',
        description: 'waiting for the pre-merge review',
      });
      const journal = await harness.runJournal.listForRun(RUN_ID);
      const echoed = JSON.stringify({ r: result, forgeCalls: harness.forgeRequests, journal });
      expect(echoed).not.toContain('bogus-secret-mode-id');
    });

    it('AP1 human-gate: a blocking failed receipt still posts failure on the initial act', async () => {
      const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
      harness.setReceiptAnswer(failedReceipt([finding('a blocking finding', 1)]));
      const result = await advance(harness);
      expect(result).toEqual({
        outcome: 'acted',
        step: 'premerge',
        key: premergeKey(),
        result: 'completed',
        reasonCode: 'premerge-failure',
      });
      expect(harness.forgeRequests[0]!.status).toEqual({
        context: 'premerge',
        state: 'failure',
        description: 'findings: 1',
      });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries.some((entry) => entry.kind === 'result' && entry.key === premergeKey() && entry.reasonCode === 'premerge-failure')).toBe(true);
    });

    it('AP1 human-gate: a failed receipt landing after a pending post still settles to failure on reconcile', async () => {
      const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
      harness.setReceiptAnswer({ outcome: 'not-found' });
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      harness.setReceiptAnswer(failedReceipt([finding('first blocker', 1), finding('second blocker', 2)]));
      const second = await advance(harness);
      expect(second).toEqual({
        outcome: 'acted',
        step: 'premerge',
        key: premergeKey(),
        result: 'completed',
        reasonCode: 'premerge-failure',
      });
      expect(harness.forgeRequests).toHaveLength(2);
      expect(harness.forgeRequests[1]!.status).toEqual({
        context: 'premerge',
        state: 'failure',
        description: 'findings: 2',
      });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      const results = entries.filter((entry) => entry.kind === 'result' && entry.key === premergeKey());
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ outcome: 'completed', reasonCode: 'premerge-failure' });
    });
  });
  describe('G2: premerge pending and head-match pinning', () => {
    const HEAD_B = 'b'.repeat(40);
    const HEAD_B12 = 'b'.repeat(12);

    function acceptKeyFor(head12: string, round: number): string {
      return `${RUN_ID}/r${round}/accept/0@${head12}`;
    }

    function premergeKeyFor(head12: string, round: number): string {
      const built = laneRunPremergeKey(RUN_ID, round, head12);
      expect(built.ok).toBe(true);
      if (!built.ok) {
        throw new Error('fixture must build a premerge key');
      }
      return built.key;
    }

    /** Point the forge PR read at another head (makeHarness hardcodes `COMMIT`). */
    function forgeHead(harness: Harness, headSha: string): void {
      const original = harness.deps.forgeRead!;
      const forgeRead = {
        ...original,
        readPullRequest: async (
          ...args: Parameters<typeof original.readPullRequest>
        ): Promise<Awaited<ReturnType<typeof original.readPullRequest>>> => {
          const result = await original.readPullRequest(...args);
          if (result.outcome !== 'found') {
            return result;
          }
          return { ...result, pullRequest: { ...result.pullRequest, headSha } };
        },
      };
      (harness.deps as { forgeRead: typeof forgeRead }).forgeRead = forgeRead;
    }

    /** A round-1 fix run whose collected head is HEAD_B, with both attempts seeded. */
    async function fixRoundHarness(
      options: { readonly premergeMode?: unknown } = {},
    ): Promise<Harness> {
      const fixAttempt = attemptFixture({
        id: 'attempt-fix-1',
        kind: 'fix',
        fixNumber: 1,
        priorAttemptId: 'attempt-example-1',
        artifacts: { ...COLLECTED_ARTIFACTS, headCommit: HEAD_B },
      });
      const record = runRecord({
        round: 1,
        attemptIds: ['attempt-example-1', 'attempt-fix-1'],
        cursors: { 'first-pass': 0, fix: 0, review: null },
      });
      const harness = await makeHarness(record, [attemptFixture(), fixAttempt], options);
      forgeHead(harness, HEAD_B);
      // The fix attempt's dispatch intent is what places it at round 1; without
      // it the decider reads the attempt's round as 0 and waits facts-inconsistent.
      const placed = buildLaneRunStepKey({
        runId: RUN_ID, round: 1, step: 'dispatch', seatIndex: 0, attemptOrdinal: 2, head12: null, retry: null,
      });
      expect(placed.ok).toBe(true);
      if (!placed.ok) {
        throw new Error('fixture must build a dispatch key');
      }
      await appendIntent(harness, placed.key, 'attempt-fix-1', NOW);
      await appendResult(harness, placed.key, 'completed', 'dispatch-started', NOW);
      await conduct(harness, 'merging', NOW);
      await appendIntent(harness, acceptKeyFor(HEAD_B12, 1), null, NOW);
      await appendResult(harness, acceptKeyFor(HEAD_B12, 1), 'completed', 'accepted', NOW);
      harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: RECEIPT_ID, assessedHeadSha: HEAD_B });
      harness.setForgeAnswer({ outcome: 'executed', headSha: HEAD_B });
      return harness;
    }

    /** A round-0 run whose collected attempt head is HEAD_B (no fix round needed). */
    async function headBHarness(
      options: { readonly premergeMode?: unknown } = {},
    ): Promise<Harness> {
      const attempt = attemptFixture({
        artifacts: { ...COLLECTED_ARTIFACTS, headCommit: HEAD_B },
      });
      const harness = await makeHarness(runRecord(), [attempt], options);
      forgeHead(harness, HEAD_B);
      await conduct(harness, 'merging', NOW);
      // The accept is journalled at the run's actual head (B); a key at another
      // head would read as a head change after acceptance (G7) and re-enter gating.
      await appendIntent(harness, acceptKeyFor(HEAD_B12, 0), null, NOW);
      await appendResult(harness, acceptKeyFor(HEAD_B12, 0), 'completed', 'accepted', NOW);
      // makeHarness defaults the receipts assessment to head A (COMMIT); a run
      // collected at head B must have its assessment name that exact head, or
      // premergeReceiptIdOf rejects it and the hold refuses the grant instead
      // of posting pending.
      harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: RECEIPT_ID, assessedHeadSha: HEAD_B });
      harness.setForgeAnswer({ outcome: 'executed', headSha: HEAD_B });
      return harness;
    }

    it('G2 (1): a fix round after a failed review posts premerge pending for head B and never success', async () => {
      // Phase 1: the latest receipt is still the failed one for head A. It names
      // another head, so it neither grants nor posts anything for head B.
      const failedHarness = await fixRoundHarness();
      failedHarness.setReceiptAnswer(failedReceipt([finding('a failed finding at head A', 1)]));
      const failed = await advance(failedHarness);
      expect(failed).toMatchObject({ outcome: 'acted', step: 'premerge', result: 'ambiguous', reasonCode: 'review-unknown' });
      expect(failedHarness.grantRequests).toHaveLength(0);
      expect(failedHarness.forgeRequests).toHaveLength(0);

      // Phase 2 (a fresh fix-round run): no receipt exists for head B yet, so
      // the hold posts pending at B under the round-1 key and never success.
      const pendingHarness = await fixRoundHarness();
      pendingHarness.setReceiptAnswer({ outcome: 'not-found' });
      const result = await advance(pendingHarness);
      expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(pendingHarness.forgeRequests).toHaveLength(1);
      expect(pendingHarness.forgeRequests[0]).toMatchObject({
        kind: 'post-status',
        expectedHeadSha: HEAD_B,
        status: { context: 'premerge', state: 'pending', description: 'waiting for the pre-merge review' },
      });
      expect(pendingHarness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);
      const entries = await pendingHarness.runJournal.listForRun(RUN_ID);
      expect(
        entries.filter((entry) => entry.kind === 'intent' && entry.key === premergeKeyFor(HEAD_B12, 1)),
      ).toHaveLength(1);
    });

    it('G2 (2): a passed receipt naming another head authorises no grant and no post under auto-attest', async () => {
      const harness = await mergingHarness(runRecord(), { premergeMode: 'auto-attest' });
      const passed = passedReceipt();
      if (passed.outcome !== 'found') {
        throw new Error('fixture');
      }
      harness.setReceiptAnswer({
        outcome: 'found',
        receipt: { ...passed.receipt, candidateHeadSha: HEAD_B },
      });
      const result = await advance(harness);
      // The unreadable verdict appends `ambiguous` / `review-unknown` under the
      // hold's key and parks on the next tick; either way it never posts.
      expect(result).toMatchObject({ outcome: 'acted', step: 'premerge', result: 'ambiguous', reasonCode: 'review-unknown' });
      expect(harness.grantRequests).toHaveLength(0);
      expect(harness.forgeRequests).toHaveLength(0);
    });

    it('G2 (3): with premergeMode absent (human-gate), a prior passed receipt at another head never settles the hold', async () => {
      // (a) head A's passed receipt returned for head B: zero grants, zero posts.
      const carriedHarness = await headBHarness();
      carriedHarness.setReceiptAnswer(passedReceipt());
      await advance(carriedHarness);
      expect(carriedHarness.grantRequests).toHaveLength(0);
      expect(carriedHarness.forgeRequests).toHaveLength(0);

      // (b) no receipt for head B: the pending hold posts at head B and never success.
      const pendingHarness = await headBHarness();
      pendingHarness.setReceiptAnswer({ outcome: 'not-found' });
      const pending = await advance(pendingHarness);
      expect(pending).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(pendingHarness.forgeRequests).toHaveLength(1);
      expect(pendingHarness.forgeRequests[0]).toMatchObject({
        kind: 'post-status',
        expectedHeadSha: HEAD_B,
        status: { context: 'premerge', state: 'pending', description: 'waiting for the pre-merge review' },
      });

      // (c) even once head B itself has a passed receipt, human-gate still holds pending.
      const heldHarness = await headBHarness();
      heldHarness.setReceiptAnswer({ outcome: 'not-found' });
      expect(await advance(heldHarness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      heldHarness.setReceiptAnswer({
        outcome: 'found',
        receipt: {
          receiptId: 'pm-example-3',
          requestId: null,
          kind: 'pre-merge',
          reviewerModel: 'reviewer-example-1',
          candidateHeadSha: HEAD_B,
          verdict: 'passed',
          findings: [],
        },
      });
      const held = await advance(heldHarness);
      expect(held).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(heldHarness.forgeRequests).toHaveLength(1);
      expect(heldHarness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);
      expect(heldHarness.grantRequests).toHaveLength(1);
    });
  });
});

describe('force stop over an unread premerge wait intent (FS, BL08p)', () => {
  async function appendStopIntent(harness: Harness, mode: 'graceful' | 'force', nowIso: string): Promise<void> {
    const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, 'web') : laneRunStopKey(RUN_ID, 'web');
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a stop key');
    }
    const entry = {
      ...laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, built.key, null, nowIso),
      mode,
      expectedRevision: 1,
    };
    const appended = await harness.runJournal.append(entry);
    expect(appended.outcome).toBe('appended');
  }

  function finalResultsOn(entries: readonly LaneRunJournalEntryRecord[], key: string): readonly LaneRunJournalEntryRecord[] {
    return entries.filter((entry) => entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous');
  }

  it('force stop transitions merging to stopped in one pass, closes the intent overtaken/intent-abandoned-by-operator, and is idempotent on replay', async () => {
    const harness = await mergingHarness();
    // The pending hold posts and leaves an unread premerge intent (no result).
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    await appendStopIntent(harness, 'force', LATER);

    expect(await advance(harness, { nowIso: LATER })).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const finals = finalResultsOn(entries, premergeKey());
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(finals[0] !== undefined && entries.indexOf(finals[0]) < entries.length - 1).toBe(true);
    // Replay: a stopped run is done and never writes a second result.
    const replay = await advance(harness, { nowIso: LATER });
    expect(replay).toMatchObject({ outcome: 'done' });
    const afterReplay = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(afterReplay, premergeKey())).toHaveLength(1);
  });

  it('graceful stop over an unread premerge wait intent keeps waiting on premerge-pending and leaves the intent open', async () => {
    const harness = await mergingHarness();
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    await appendStopIntent(harness, 'graceful', LATER);

    expect(await advance(harness, { nowIso: LATER })).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(entries, premergeKey())).toHaveLength(0);
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toEqual({
      key: premergeKey(),
      step: 'premerge',
      reconciliation: 'unread',
    });
    expect(laneRunJournalState(entries, RUN_ID)).toBe('merging');
  });

  it('graceful stop on a parked run over an unread premerge intent reaches stopped in one pass and records the intent abandoned', async () => {
    const harness = await mergingHarness(
      runRecord({ parkCount: 1, parked: { reason: 'step-refused', qualifier: 'merge', parkedFrom: 'merging', questionId: null } }),
    );
    await conduct(harness, 'parked', NOW);
    await appendIntent(harness, premergeKey(), null, NOW);
    await appendStopIntent(harness, 'graceful', LATER);

    expect(await advance(harness, { nowIso: LATER })).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const finals = finalResultsOn(entries, premergeKey());
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
  });

  it('graceful stop on a halted-reason park closes the intent, leaves the halt park, and stops on the next pass', async () => {
    const harness = await mergingHarness(
      runRecord({ parkCount: 1, parked: { reason: 'halted', qualifier: null, parkedFrom: 'merging', questionId: null } }),
    );
    await conduct(harness, 'parked', NOW);
    await appendIntent(harness, premergeKey(), null, NOW);
    await appendStopIntent(harness, 'graceful', LATER);

    expect(await advance(harness, { nowIso: LATER })).toEqual({ outcome: 'entered', state: 'merging' });
    expect(await advance(harness, { nowIso: LATER })).toEqual({ outcome: 'entered', state: 'stopped' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(entries, premergeKey())[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
  });

  it('force stop over an unread premerge wait intent returns journal-refused when closing the intent fails', async () => {
    const harness = await mergingHarness();
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    await appendStopIntent(harness, 'force', LATER);

    const refusing: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: async (entry) => {
          if (entry.kind === 'result' && entry.key === premergeKey()) {
            return { outcome: 'refused', reason: 'invalid-entry', detail: null };
          }
          return harness.runJournal.append(entry);
        },
        listForRun: (runId) => harness.runJournal.listForRun(runId),
        listForKey: (key) => harness.runJournal.listForKey(key),
      },
    };
    const result = await new AdvanceLaneRunUseCase(refusing).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    // The run never entered stopped and the intent stays open.
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('merging');
    expect(finalResultsOn(entries, premergeKey())).toHaveLength(0);
  });
});

describe('PMW1: the Tier 2 premerge wait notice (conductor-premerge-wait)', () => {
  const HEAD_B = 'b'.repeat(40);
  const HEAD_B12 = 'b'.repeat(12);
  const PENDING = { outcome: 'waiting', reason: 'premerge-pending' } as const;

  /** A recording port; each answer can be overridden to refuse, reject or throw. */
  function recordingPort(
    answers: {
      readonly record?: () => Promise<LaneRunParkNoticeResult>;
      readonly clear?: () => Promise<LaneRunParkNoticeResult>;
    } = {},
  ) {
    const recorded: LaneRunPremergeWaitRequest[] = [];
    const cleared: LaneRunPremergeWaitClearRequest[] = [];
    const port: LaneRunParkNoticePort = {
      recordParkAttention: async () => ({ outcome: 'recorded' }),
      askParkQuestion: async () => ({ outcome: 'recorded' }),
      findParkQuestion: async () => ({ outcome: 'not-found' }),
      recordPremergeWaitAttention: async (request) => {
        recorded.push(request);
        return answers.record === undefined ? { outcome: 'recorded' } : answers.record();
      },
      clearPremergeWaitAttention: async (request) => {
        cleared.push(request);
        return answers.clear === undefined ? { outcome: 'recorded' } : answers.clear();
      },
    };
    return { port, recorded, cleared };
  }

  /** The real adapter over the real attention use cases and one shared in-memory store. */
  function realNotice() {
    const itemRepo = new AttentionItemRepositoryAdapter();
    let tick = 0;
    const clock = { nowIso: () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString() };
    let ids = 0;
    const record = new RecordAttentionItemUseCase({ itemRepo, clock, ids: { newItemId: () => `att-${++ids}` } });
    const clear = new ClearAttentionItemUseCase({ itemRepo, clock });
    const save = vi.spyOn(itemRepo, 'save');
    const port = new LaneRunParkNoticeAdapter({
      recordAttentionItem: (body, actor) => record.recordAttentionItem(body, actor),
      clearAttentionItem: (request, via, actor) =>
        clear.clearAttentionItem(
          request as Parameters<typeof clear.clearAttentionItem>[0],
          via as Parameters<typeof clear.clearAttentionItem>[1],
          actor,
        ),
    });
    return { port, save, items: () => itemRepo.list() };
  }

  function useNotice(harness: Harness, port: LaneRunParkNoticePort | undefined): void {
    (harness.deps as { parkNotice?: LaneRunParkNoticePort }).parkNotice = port;
  }

  /** A Tier 2 run (or `record`) merging at the exact `headSha`, the forge PR at that head. */
  async function headHarness(
    headSha: string,
    port: LaneRunParkNoticePort | undefined,
    record: LaneRunRecord = runRecord(),
  ): Promise<Harness> {
    const attempt = attemptFixture({ artifacts: { ...COLLECTED_ARTIFACTS, headCommit: headSha, commitsSinceBase: [headSha] } });
    const harness = await makeHarness(record, [attempt]);
    const original = harness.deps.forgeRead!;
    (harness.deps as { forgeRead: typeof original }).forgeRead = {
      ...original,
      readPullRequest: async (...args: Parameters<typeof original.readPullRequest>) => {
        const result = await original.readPullRequest(...args);
        return result.outcome === 'found' ? { ...result, pullRequest: { ...result.pullRequest, headSha } } : result;
      },
    };
    await conduct(harness, 'merging', NOW);
    const accept = `${RUN_ID}/r0/accept/0@${headSha.slice(0, 12)}`;
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: RECEIPT_ID, assessedHeadSha: headSha });
    harness.setForgeAnswer({ outcome: 'executed', headSha });
    useNotice(harness, port);
    return harness;
  }

  function passedAt(headSha: string): FindLatestReceiptOfKindResult {
    const passed = passedReceipt();
    if (passed.outcome !== 'found') {
      throw new Error('fixture');
    }
    return { outcome: 'found', receipt: { ...passed.receipt, candidateHeadSha: headSha } };
  }

  it('human-gate with a passed pre-merge review: posts pending, raises one notice carrying run, PR and full head, and a reconcile at the same head adds no item', async () => {
    const notice = realNotice();
    const spy = vi.spyOn(notice.port, 'recordPremergeWaitAttention');
    const harness = await headHarness(COMMIT, notice.port, runRecord({ prNumber: 7 }));
    harness.setReceiptAnswer(passedReceipt());

    expect(await advance(harness)).toEqual(PENDING);
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.status).toMatchObject({ context: 'premerge', state: 'pending' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ projectId: PROJECT_ID, workOrderId: WORK_ORDER_ID, runId: RUN_ID, prNumber: 7, headSha: COMMIT });
    const first = await notice.items();
    expect(first).toHaveLength(1);
    expect(first[0]!.item).toMatchObject({
      kind: 'conductor-premerge-wait',
      subject: { kind: 'run', ref: RUN_ID },
      workOrderId: WORK_ORDER_ID,
      state: 'open',
    });
    expect(first[0]!.item.summary).toContain(RUN_ID);
    expect(first[0]!.item.summary).toContain('#7');
    expect(first[0]!.item.summary).toContain(COMMIT);
    expect(first[0]!.item.summary).toContain(`fleet-v2 conductor premerge attest --run ${RUN_ID} --yes`);
    notice.save.mockClear();

    // The reconcile pass keeps waiting, posts nothing more and writes nothing.
    expect(await advance(harness)).toEqual(PENDING);
    expect(await advance(harness)).toEqual(PENDING);
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(notice.save).not.toHaveBeenCalled();
    expect(await notice.items()).toHaveLength(1);
  });

  it('a new head raises the next occurrence of the run notice', async () => {
    const notice = realNotice();
    const first = await headHarness(COMMIT, notice.port);
    expect(await advance(first)).toEqual(PENDING);
    notice.save.mockClear();

    const second = await headHarness(HEAD_B, notice.port);
    second.setReceiptAnswer(passedAt(HEAD_B));
    expect(await advance(second)).toEqual(PENDING);
    expect(second.forgeRequests[0]).toMatchObject({ expectedHeadSha: HEAD_B });
    expect(notice.save).toHaveBeenCalledTimes(1);
    const items = await notice.items();
    expect(items).toHaveLength(1);
    expect(items[0]!.item.state).toBe('open');
    expect(items[0]!.item.summary).toContain(HEAD_B);
    expect(items[0]!.item.summary).not.toContain(`at head ${COMMIT}`);
    expect(items[0]!.item.summary).toContain(`(earlier heads: ${COMMIT})`);
    expect(items[0]!.item.summary).toMatch(/\(wait 2\)\.$/);
  });

  it('an unknown PR number stays unknown for the (run, head) occurrence even once the gathered facts expose one: a cleared item is not reopened or written again', async () => {
    const notice = realNotice();
    const harness = await headHarness(COMMIT, notice.port);
    harness.setReceiptAnswer(passedReceipt());
    expect(await advance(harness)).toEqual(PENDING);
    const raised = await notice.items();
    expect(raised[0]!.item.summary).toContain('(PR unknown)');

    // The owner clears it; the forge read already reports PR 7 in the gathered facts.
    const itemId = raised[0]!.item.itemId;
    expect(await notice.port.clearPremergeWaitAttention({ projectId: PROJECT_ID, runId: RUN_ID })).toEqual({ outcome: 'recorded' });
    notice.save.mockClear();

    const spy = vi.spyOn(notice.port, 'recordPremergeWaitAttention');
    expect(await advance(harness)).toEqual(PENDING);
    expect(await advance(harness)).toEqual(PENDING);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const call of spy.mock.calls) {
      expect(call[0]).toMatchObject({ prNumber: null, headSha: COMMIT });
    }
    expect(notice.save).not.toHaveBeenCalled();
    const after = await notice.items();
    expect(after).toHaveLength(1);
    expect(after[0]!.item).toMatchObject({ itemId, state: 'cleared' });
    expect(after[0]!.item.summary).toContain('(PR unknown)');
    expect(after[0]!.item.summary).not.toContain('#7');
  });

  it('Tier 1 posts success and never raises or clears a wait notice', async () => {
    const { port, recorded, cleared } = recordingPort();
    const recordSpy = vi.spyOn(port, 'recordPremergeWaitAttention');
    const clearSpy = vi.spyOn(port, 'clearPremergeWaitAttention');
    const harness = await headHarness(COMMIT, port, runRecord({ tier: 1 }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: premergeKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    expect(recordSpy).toHaveBeenCalledTimes(0);
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(recorded).toHaveLength(0);
    expect(cleared).toHaveLength(0);
  });

  it('a throwing or refusing parkNotice port still returns waiting premerge-pending without posting success', async () => {
    const variants: readonly { readonly name: string; readonly port: LaneRunParkNoticePort | undefined }[] = [
      { name: 'unwired', port: undefined },
      { name: 'rejecting', port: recordingPort({ record: async () => { throw new Error('port down'); } }).port },
      {
        name: 'throwing synchronously',
        port: {
          ...recordingPort().port,
          recordPremergeWaitAttention: () => {
            throw new Error('sync');
          },
          clearPremergeWaitAttention: () => {
            throw new Error('sync');
          },
        },
      },
      { name: 'refusing', port: recordingPort({ record: async () => ({ outcome: 'refused', reason: 'unreadable' }) }).port },
      {
        name: 'without the new methods',
        port: {
          recordParkAttention: async () => ({ outcome: 'recorded' }),
          askParkQuestion: async () => ({ outcome: 'recorded' }),
          findParkQuestion: async () => ({ outcome: 'not-found' }),
        },
      },
    ];
    for (const variant of variants) {
      const harness = await headHarness(COMMIT, variant.port);
      harness.setReceiptAnswer(passedReceipt());
      expect(await advance(harness), variant.name).toEqual(PENDING);
      expect(await advance(harness), variant.name).toEqual(PENDING);
      expect(harness.forgeRequests, variant.name).toHaveLength(1);
      expect(harness.forgeRequests.every((request) => request.status?.state !== 'success'), variant.name).toBe(true);
    }

    // A work order that cannot be read after the pending post: the reconcile still waits.
    const { port, recorded } = recordingPort();
    const harness = await headHarness(COMMIT, port);
    expect(await advance(harness)).toEqual(PENDING);
    expect(recorded).toHaveLength(1);
    for (const read of [async () => null, async (): Promise<WorkOrderRecord | null> => { throw new Error('repo down'); }]) {
      (harness.deps as { workOrderRepo: AdvanceLaneRunDependencies['workOrderRepo'] }).workOrderRepo = { findWorkOrderById: read };
      expect(await advance(harness)).toEqual(PENDING);
    }
    expect(recorded).toHaveLength(1);
    (harness.deps as { workOrderRepo: AdvanceLaneRunDependencies['workOrderRepo'] }).workOrderRepo = undefined;
    expect(await advance(harness)).toEqual(PENDING);
    expect(recorded).toHaveLength(1);
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('premerge-success clears the wait notice, and the cleared notice is not reopened by a later pass at the same head', async () => {
    const notice = realNotice();
    const harness = await headHarness(COMMIT, notice.port);
    (harness.deps as { premergeMode?: 'auto-attest' }).premergeMode = 'auto-attest';
    expect(await advance(harness)).toEqual(PENDING);
    expect((await notice.items())[0]!.item.state).toBe('open');

    harness.setReceiptAnswer(passedReceipt());
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'premerge', reasonCode: 'premerge-success' });
    expect((await notice.items())[0]!.item).toMatchObject({ state: 'cleared', clearance: { reason: 'resolved', via: 'machine' } });
  });

  it('premerge-failure and review-unknown clear the wait notice', async () => {
    const failing = recordingPort();
    const failed = await headHarness(COMMIT, failing.port);
    expect(await advance(failed)).toEqual(PENDING);
    expect(failing.cleared).toHaveLength(0);
    failed.setReceiptAnswer(failedReceipt([finding('blocking', 0)]));
    expect(await advance(failed)).toMatchObject({ outcome: 'acted', step: 'premerge', reasonCode: 'premerge-failure' });
    expect(failing.cleared).toEqual([{ projectId: PROJECT_ID, runId: RUN_ID }]);

    const unknown = recordingPort();
    const ambiguous = await headHarness(COMMIT, unknown.port);
    expect(await advance(ambiguous)).toEqual(PENDING);
    ambiguous.setReceiptAnswer(
      failedReceipt(Array.from({ length: 1000 }, (_, index) => finding(`finding ${index}`, index))),
    );
    expect(await advance(ambiguous)).toMatchObject({ outcome: 'acted', step: 'premerge', result: 'ambiguous', reasonCode: 'review-unknown' });
    expect(unknown.cleared).toEqual([{ projectId: PROJECT_ID, runId: RUN_ID }]);

    // The real store: the item moves to cleared and keeps its record.
    const notice = realNotice();
    const real = await headHarness(COMMIT, notice.port);
    expect(await advance(real)).toEqual(PENDING);
    real.setReceiptAnswer(failedReceipt([finding('blocking', 0)]));
    expect(await advance(real)).toMatchObject({ reasonCode: 'premerge-failure' });
    expect((await notice.items())[0]!.item).toMatchObject({ state: 'cleared', clearance: { reason: 'resolved' } });
  });

  it('premerge-overtaken clears the wait notice of the head the run left', async () => {
    const { port, recorded, cleared } = recordingPort();
    const harness = await headHarness(COMMIT, port);
    expect(await advance(harness)).toEqual(PENDING);
    expect(recorded).toHaveLength(1);
    // The pending intent names head A while the live facts name another head.
    const moved = await headHarness(HEAD_B, port);
    await appendIntent(moved, premergeKey(), 'forge-01JB00000000000000000000', NOW);
    expect(await advance(moved)).toMatchObject({ outcome: 'acted', step: 'premerge', result: 'overtaken', reasonCode: 'premerge-overtaken' });
    expect(cleared).toEqual([{ projectId: PROJECT_ID, runId: RUN_ID }]);
    expect(HEAD_B12).toHaveLength(12);
  });

  it('a clear that refuses or throws never changes the terminal result', async () => {
    for (const clear of [
      async (): Promise<LaneRunParkNoticeResult> => ({ outcome: 'refused', reason: 'unreadable' }),
      async (): Promise<LaneRunParkNoticeResult> => {
        throw new Error('clear down');
      },
    ]) {
      const { port, cleared } = recordingPort({ clear });
      const harness = await headHarness(COMMIT, port);
      harness.setReceiptAnswer(failedReceipt([finding('blocking', 0)]));
      expect(await advance(harness)).toEqual({
        outcome: 'acted',
        step: 'premerge',
        key: premergeKey(),
        result: 'completed',
        reasonCode: 'premerge-failure',
      });
      expect(cleared).toHaveLength(1);
    }
  });
});
