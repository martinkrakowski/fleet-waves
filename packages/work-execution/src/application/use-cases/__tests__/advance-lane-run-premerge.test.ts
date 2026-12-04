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
  AttentionItem,
  AttentionItemRepositoryAdapter,
  attentionItemKey,
  RecordAttentionItemUseCase,
} from '@fleet/operator-coordination';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey, laneRunPremergeKey, laneRunStopForceKey, laneRunStopKey } from '../../../domain/lane-run-keys.js';
import { decideConductorReviewOutcome } from '../../../domain/lane-run-decider.js';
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

    it('a halted run with an unread pending premerge intent parks halted and spends no review', async () => {
      const { harness, requests } = await requestingHarness(() => ({ outcome: 'unknown', reason: 'delegate-failed' }));
      await appendIntent(harness, premergeKey(), 'forge-example-1', NOW);
      const halted = await new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
        runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: true, nowIso: LATER,
      });
      expect(halted).toMatchObject({ outcome: 'parked', reason: 'halted' });
      expect(requests).toHaveLength(0);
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

  it('test 5: a halted run with an unread premerge intent parks halted and calls execute zero times', async () => {
    const harness = await mergingHarness();
    await appendIntent(harness, premergeKey(), 'forge-01JB00000000000000000000', NOW);
    const result = await advance(harness, { halted: true });
    expect(result).toEqual({ outcome: 'parked', reason: 'halted', qualifier: null });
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

    describe('PMW1: one durable conductor-premerge-wait attention item per (run, head)', () => {
      const WAIT_KEY = attentionItemKey(PROJECT_ID, { kind: 'run', ref: RUN_ID }, 'conductor-premerge-wait');

      /** The real adapter over the real record use case and one in-memory store, with a spy on the port. */
      function attentionChain() {
        const store = new AttentionItemRepositoryAdapter();
        let tick = 0;
        let nextId = 0;
        const useCase = new RecordAttentionItemUseCase({
          itemRepo: store,
          clock: { nowIso: () => new Date(Date.parse(NOW) + 20_000 * tick++).toISOString() },
          ids: { newItemId: () => `att-pmw1-${nextId++}` },
        });
        const adapter = new LaneRunParkNoticeAdapter({
          recordAttentionItem: (body, actor) => useCase.recordAttentionItem(body, actor),
        });
        const recordPremergeWaitAttention = vi.fn((request: LaneRunPremergeWaitRequest) =>
          adapter.recordPremergeWaitAttention(request),
        );
        const port = portWith(recordPremergeWaitAttention);
        return { store, port, recordPremergeWaitAttention };
      }

      function portWith(
        recordPremergeWaitAttention: (request: LaneRunPremergeWaitRequest) => Promise<LaneRunParkNoticeResult>,
      ): LaneRunParkNoticePort {
        return {
          recordParkAttention: async () => ({ outcome: 'recorded' }),
          recordPremergeWaitAttention,
          askParkQuestion: async () => ({ outcome: 'recorded' }),
          findParkQuestion: async () => ({ outcome: 'not-found' }),
        };
      }

      function wire(harness: Harness, port: LaneRunParkNoticePort): void {
        (harness.deps as { parkNotice?: LaneRunParkNoticePort }).parkNotice = port;
      }

      /** Report a different PR number from the forge read, as gathered facts see it. */
      function forgePullRequestNumber(harness: Harness, number: number): void {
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
            return { ...result, pullRequest: { ...result.pullRequest, number } };
          },
        };
        (harness.deps as { forgeRead: typeof forgeRead }).forgeRead = forgeRead;
      }

      it('Tier 2 human-gate with a passed review: pending is posted and one notice carries run, PR number and full head; a repeat pass adds no item; a new head raises a new occurrence', async () => {
        const { store, port, recordPremergeWaitAttention } = attentionChain();
        const harness = await mergingHarness(runRecord({ prNumber: 7 }), { premergeMode: 'human-gate' });
        harness.setReceiptAnswer(passedReceipt());
        wire(harness, port);

        expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(harness.forgeRequests.map((request) => request.status?.state)).toEqual(['pending']);
        expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(1);
        expect(recordPremergeWaitAttention).toHaveBeenCalledWith({
          projectId: PROJECT_ID,
          workOrderId: WORK_ORDER_ID,
          runId: RUN_ID,
          prNumber: 7,
          headSha: COMMIT,
        });
        const raised = await store.findByKey(WAIT_KEY);
        expect(raised?.item.summary).toContain(RUN_ID);
        expect(raised?.item.summary).toContain('PR #7');
        expect(raised?.item.summary).toContain(COMMIT);
        expect(raised?.item.summary).toContain(`fleet-v2 conductor premerge attest --run ${RUN_ID} --yes`);

        // The reconcile pass at the same head repeats the call and writes nothing.
        const save = vi.spyOn(store, 'save');
        expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(2);
        expect(save).not.toHaveBeenCalled();
        expect(await store.list()).toHaveLength(1);
        expect((await store.findByKey(WAIT_KEY))?.revision).toBe(1);
        expect(harness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);

        // A new head is a new occurrence of the one run item.
        const headB = await headBHarness({ premergeMode: 'human-gate' });
        headB.setReceiptAnswer({ outcome: 'not-found' });
        wire(headB, port);
        expect(await advance(headB)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(recordPremergeWaitAttention).toHaveBeenLastCalledWith(
          expect.objectContaining({ runId: RUN_ID, headSha: HEAD_B }),
        );
        expect(save).toHaveBeenCalledTimes(1);
        expect(await store.list()).toHaveLength(1);
        const moved = await store.findByKey(WAIT_KEY);
        expect(moved?.item.summary).toContain(HEAD_B);
        expect(moved?.item.raisedCount).toBe(2);
      });

      it('an owner-cleared item is not reopened by a repeat pass, even once gathered facts expose a PR number the record lacks', async () => {
        const { store, port, recordPremergeWaitAttention } = attentionChain();
        const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
        harness.setReceiptAnswer(passedReceipt());
        wire(harness, port);

        expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(recordPremergeWaitAttention).toHaveBeenCalledWith(expect.objectContaining({ prNumber: null }));
        const raised = await store.findByKey(WAIT_KEY);
        expect(raised?.item.summary).toContain('PR unknown');

        const loaded = AttentionItem.create(raised!.item);
        expect(loaded.success).toBe(true);
        if (!loaded.success) {
          return;
        }
        const cleared = loaded.value.clear(
          { reason: 'dismissed', via: 'cli', by: 'example-owner' },
          new Date(Date.parse(NOW) + 600_000).toISOString(),
        );
        expect(cleared.success).toBe(true);
        if (!cleared.success) {
          return;
        }
        await store.save(cleared.value.toRecord(), raised!.revision);

        forgePullRequestNumber(harness, 42);
        const save = vi.spyOn(store, 'save');
        expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(2);
        expect(recordPremergeWaitAttention).toHaveBeenLastCalledWith(expect.objectContaining({ prNumber: null }));
        expect(save).not.toHaveBeenCalled();
        const after = await store.findByKey(WAIT_KEY);
        expect(after?.item.state).toBe('cleared');
        expect(after?.item.summary).toBe(raised?.item.summary);
        expect(after?.item.summary).not.toContain('42');
      });

      it('Tier 1 reaching performPremerge posts success and never calls recordPremergeWaitAttention', async () => {
        const { port, recordPremergeWaitAttention } = attentionChain();
        const harness = await mergingHarness(runRecord({ tier: 1 }));
        wire(harness, port);
        expect(await advance(harness)).toEqual({
          outcome: 'acted',
          step: 'premerge',
          key: premergeKey(),
          result: 'completed',
          reasonCode: 'premerge-success',
        });
        expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(0);
      });

      it('a throwing or refusing parkNotice port still returns waiting premerge-pending without posting success', async () => {
        const answers: ReadonlyArray<(request: LaneRunPremergeWaitRequest) => Promise<LaneRunParkNoticeResult>> = [
          async () => {
            throw new Error('notice unavailable');
          },
          () => {
            throw new Error('notice unavailable synchronously');
          },
          async () => ({ outcome: 'refused', reason: 'unreadable' }),
          async () => null as never,
        ];
        for (const answer of answers) {
          const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
          harness.setReceiptAnswer(passedReceipt());
          const recordPremergeWaitAttention = vi.fn(answer);
          wire(harness, portWith(recordPremergeWaitAttention));
          expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
          expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
          expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(2);
          expect(harness.forgeRequests.map((request) => request.status?.state)).toEqual(['pending']);
        }
      });

      it('missing parkNotice wiring and a missing or throwing work order read still return waiting premerge-pending', async () => {
        const unwired = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
        expect(await advance(unwired)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
        expect(await advance(unwired)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });

        for (const lookup of [
          async () => null,
          async () => {
            throw new Error('work order store down');
          },
        ] as const) {
          const { port, recordPremergeWaitAttention } = attentionChain();
          const harness = await mergingHarness(runRecord(), { premergeMode: 'human-gate' });
          wire(harness, port);
          // The act reads the work order itself; once it has posted pending, the
          // reconcile's notice must tolerate a missing or throwing read.
          expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
          expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(1);
          (harness.deps as { workOrderRepo: unknown }).workOrderRepo = { findWorkOrderById: lookup };
          expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
          expect(recordPremergeWaitAttention).toHaveBeenCalledTimes(1);
          expect(harness.forgeRequests.every((request) => request.status?.state !== 'success')).toBe(true);
        }
      });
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
