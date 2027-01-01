/**
 * Unit tests for K5-5: `act prepare` for fix rounds 1 and 2 prepares a fix
 * attempt through `PrepareFixAttemptPort` with `renderHandoverBrief` rendered
 * from the failure that sent the run to `fixing` — numbered findings from the
 * review receipt, or the gate's reason codes. The decider chooses the act from
 * the journal state; every store is in-memory; no runner, no subprocess, no
 * network.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, AttemptRunnerRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../../../domain/lane-run-journal.js';
import { dispatchRefusalDetail, fixSeatForDispatch } from '../advance-lane-run/prepare-dispatch.js';
import { ciFailedAtIsoOf } from '../advance-lane-run/ci-merged-tree.js';
import { performFixPrepare } from '../advance-lane-run/review-fix.js';
import { keyRecordedSeat } from '../advance-lane-run/fix-seat-key.js';
import { reconcilePrepare } from '../advance-lane-run/reconcile.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { appendRunIntent, appendRunResult } from '../advance-lane-run/step-context.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { CI_SUITE_WAIT_LIMIT_MINUTES } from '../../../domain/lane-run-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey, laneRunPremergeKey, laneRunResumeKey } from "../../../domain/lane-run-keys.js";
import { checkLaneRunResume } from "../../../domain/lane-run-transitions.js";
import {
  laneRunAttemptPlacement,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { SameModelFamily } from '../../../domain/seat-selection.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import { escalationRefusalOf } from '../../../domain/park-label.js';
import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { SessionStartGate } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type {
  FindLatestReceiptOfKindRequest,
  FindLatestReceiptOfKindResult,
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  ReviewRequest,
  ReviewRequestFinding,
  ReviewRequestResult,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import type { HeadCiStateRead, ReadHeadCiStateRequest } from '../../ports/out/CiStatePort.out-port.js';
import type { CiFailureDetailsPort, HeadCiFailureDetails, ReadHeadCiFailureDetailsRequest } from '../../ports/out/CiFailureDetailsPort.out-port.js';
import type {
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../../ports/in/PrepareFixAttemptPort.in-port.js';
import type {
  PrepareBriefPackageResult,
} from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { isRenderableHandoverPath, MAX_HANDOVER_BRIEF_BYTES, ORIGINAL_BRIEF_MARKER, originalBriefOf, renderHandoverBrief, SUITES_LEFT_TO_GATE_NOTE } from '../../../domain/lane-run-handover.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type {
  DispatchAttemptRequest,
  DispatchAttemptResult,
} from '../../ports/in/DispatchAttemptPort.in-port.js';
import type {
  CancelPreparedAttemptRequest,
} from '../../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type {
  EvaluateAttemptGateRequest,
  EvaluateAttemptGateResult,
} from '../../ports/in/EvaluateAttemptGatePort.in-port.js';
import type { GatePredicateResult } from '../../ports/out/GatePredicatePort.out-port.js';
import type {
  OpenReviewAssessmentRequest,
  OpenReviewAssessmentResult,
} from '../../ports/out/ReviewAssessmentPort.out-port.js';
import type {
  RecordGateReceiptsRequest,
  RecordGateReceiptsResult,
} from '../../ports/out/GateReceiptPort.out-port.js';
import type { ReadGateFailingFileResult } from '../../ports/out/GateFailingFilePort.out-port.js';
import type { ReadPullRequestMergeRequest, ReadPullRequestMergeResult } from '../../ports/out/WorkspacePort.out-port.js';
import { MERGED_TREE_SECTION_HEADING } from '../../../domain/merged-tree.js';
import { freezingFixPort } from './frozen-fix-request.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT_A = 'a'.repeat(40);
const HEAD12_A = 'a'.repeat(12);
const SHA = 'c'.repeat(64);
/** The frozen prose the harness reads back for an attempt's `.lane/brief.md`; its digest seals the prior. */
const DEFAULT_PROSE = '# Task\n\nFix the acceptance problem.\n';
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';

/** The frozen manifest a conducted run writes: every field the fix-round brief rebuild needs. */
const FULL_MANIFEST_JSON = JSON.stringify({
  workOrderId: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  policyRevision: 'policy-example-1',
  modelAssignment: { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' },
  independentReviewer: 'review-model-1',
  ownedPaths: ['packages/example/src'],
  allowedPathPrefixes: ['packages/example/src'],
  permissions: ['filesystem:worktree'],
  acceptanceChecks: ['check-1'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
  stepLimit: 100,
  timeLimitSeconds: 2700,
  resourceBounds: { cpu: '2' },
  expectedArtifacts: [],
  ownerDecisionReferences: [],
  prNotes: { hardToUndo: 'undo', assumptions: 'assume', challengeThis: 'challenge' },
});

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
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
};

/** First-pass one seat; fix TWO seats (the pivot test needs a next seat in the same round); review one seat. */
const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
  ],
  fix: [
    { id: 'fx-1', model: 'fix-model-1', tool: 'opencode' },
    { id: 'fx-2', model: 'fix-model-2', tool: 'opencode' },
  ],
  review: [
    { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
  ],
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  ownedPaths: ['src/mine.ts'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

/** The recorded host of a conducted attempt (KF-10/Q2a-2 invariant). */
const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

/** A collected round-0 attempt whose head is `headCommit`; it is the run's latest attempt. */
function collectedAttempt(headCommit: string = COMMIT_A): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT_A,
    state: 'collected',
    outcome: null,
    revision: 0,
    briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + FULL_MANIFEST_JSON),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: 'attempt-example-1',
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: {
      headCommit,
      commitsSinceBase: [headCommit],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'fp-1',
      model: 'model-example-1',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

/** CB53: the frozen plan the prepared fix attempts carry, when a test freezes a different one. */
let fixPlanOverride: typeof SEAT_PLAN | null = null;

/** The fix attempt the prepare port returns: a full attempt bound to the fix seat at `seatIndex`. */
function buildFixAttempt(request: PrepareFixAttemptRequest, seatIndex: number): AttemptRecord {
  const seatId = seatIndex === 0 ? 'fx-1' : 'fx-2';
  return {
    id: request.fixAttemptId,
    workOrderId: request.workOrderId,
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: request.priorAttemptId,
    worktreePath: WORKTREE,
    baseCommit: COMMIT_A,
    state: 'intent-recorded',
    outcome: null,
    revision: 0,
    briefDigest: request.briefDigest ?? SHA,
    briefPackagePath: request.briefPackagePath ?? '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    // Q2a-1: the fix attempt inherits its prior's host block; the conductor
    // only reads and dispatches through it (Q2a-2).
    runner: CONDUCTED_RUNNER,
    seatPlan: fixPlanOverride ?? SEAT_PLAN,
    seatSelection: {
      role: 'fix',
      seatIndex,
      seatId,
      model: seatIndex === 0 ? 'fix-model-1' : 'fix-model-2',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    createdAtIso: request.nowIso ?? NOW,
    updatedAtIso: request.nowIso ?? NOW,
  };
}

/** A run record via the domain entity, like the K4/K5 fixtures. */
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

function reviewKey(step: 'brief-check' | 'code-review', seatIndex: number, head12: string, retry: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex,
    attemptOrdinal: null,
    head12,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

function acceptKeyAt(head12: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'accept',
    seatIndex: 0,
    attemptOrdinal: null,
    head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build an accept key');
  }
  return built.key;
}

/** The key of the CI read at a head: the step the run acts on while it watches the CI. */
function ciKeyAt(head12: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'ci',
    seatIndex: 0,
    attemptOrdinal: null,
    head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a ci key');
  }
  return built.key;
}

function attemptStepKey(step: 'prepare' | 'dispatch' | 'collect', round: number, seatIndex: number, attemptOrdinal: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step,
    seatIndex,
    attemptOrdinal,
    head12: null,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

function prepareKey(round: number, seatIndex: number, attemptOrdinal: number): string {
  return attemptStepKey('prepare', round, seatIndex, attemptOrdinal);
}

function dispatchKey(round: number, seatIndex: number, attemptOrdinal: number): string {
  return attemptStepKey('dispatch', round, seatIndex, attemptOrdinal);
}

function gateKey(): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'gate',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: HEAD12_A,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a gate key');
  }
  return built.key;
}

function ciKey(head12: string = HEAD12_A, retry: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'ci',
    seatIndex: 0,
    attemptOrdinal: null,
    head12,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a ci key');
  }
  return built.key;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly reviewRequests: ReviewRequest[];
  readonly fixRequests: PrepareFixAttemptRequest[];
  readonly briefRequests: PrepareBriefPackageUseCaseRequest[];
  readonly dispatchRequests: DispatchAttemptRequest[];
  readonly cancelRequests: CancelPreparedAttemptRequest[];
  /** Every park notice request sent through the recording parkNotice fake, in order. */
  readonly parkNoticeRequests: LaneRunParkRequest[];
  readonly gateRequests: readonly EvaluateAttemptGateRequest[];
  readonly reviewOpenRequests: readonly OpenReviewAssessmentRequest[];
  readonly gateReceiptRequests: readonly RecordGateReceiptsRequest[];
  /** Every `readHeadCiState` call's arguments, in call order (GB4). */
  readonly ciRequests: readonly ReadHeadCiStateRequest[];
  /** Every `readBriefFile` call's arguments, in call order. */
  readonly briefFileReads: readonly { worktreePath: string; relativePath: string; recordedHost: AttemptRunnerRecord | null | undefined }[];
  /** Every `readBriefManifest` call's arguments, in call order. */
  readonly briefManifestReads: readonly { worktreePath: string; manifestPath: string | undefined; recordedHost: AttemptRunnerRecord | null | undefined }[];
  /** Every `readChangedPaths` call's arguments, in call order. */
  readonly changedPathReads: readonly { worktreePath: string; baseCommit: string; headCommit: string; recordedHost: AttemptRunnerRecord | null | undefined }[];
  readonly deps: AdvanceLaneRunDependencies;
  /** Journal length when the prepare port was called (order assertion). */
  readonly journalLengthWhenPrepared: number;
  setManifest(json: string | null): void;
  setProse(json: string | null): void;
  setBriefFileError(message: string | null): void;
  setChangedPaths(paths: readonly string[] | null): void;
  setChangedPathsError(message: string | null): void;
  setFindReceiptAnswer(answer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult>): void;
  setFindLatestReceiptAnswer(answer: (request: FindLatestReceiptOfKindRequest) => Promise<FindLatestReceiptOfKindResult>): void;
  setFixAnswer(answer: (request: PrepareFixAttemptRequest) => Promise<PrepareFixAttemptResult>): void;
  setBriefAnswer(answer: (request: PrepareBriefPackageUseCaseRequest) => Promise<PrepareBriefPackageResult>): void;
  setDispatchAnswer(answer: (request: DispatchAttemptRequest) => Promise<DispatchAttemptResult>): void;
  setSameFamily(fn: SameModelFamily): void;
  setJournalBaseline(length: number): void;
  setGateAnswer(answer: EvaluateAttemptGateResult): void;
  setCiAnswer(answer: HeadCiStateRead): void;
  setReviewAssessmentAnswer(answer: OpenReviewAssessmentResult): void;
  markAttemptCancelled(attemptId: string, stopReason: AttemptRecord['stopReason']): Promise<void>;
}

interface HarnessOptions {
  readonly wireReviewRequest?: boolean;
  readonly wirePrepareFix?: boolean;
  readonly wireDispatch?: boolean;
  readonly wireGate?: boolean;
  readonly wireReviewAssessment?: boolean;
  readonly wireGateReceipts?: boolean;
  readonly wireParkNotice?: boolean;
  /** PT1a: the answer of the wired gate failing-file read; absent leaves the port unwired. */
  readonly gateFailingFile?: ReadGateFailingFileResult;
  /** PT1a: the work order's owned paths; absent keeps the fixture's. */
  readonly ownedPaths?: readonly string[];
  /** Keep the stores in this folder, so that a second set of them can be opened over the same records. */
  readonly stateDir?: string;
}

/** The four stores: in-memory ones, or the ones kept in `stateDir`. */
function openStores(stateDir?: string) {
  const kept = stateDir === undefined ? {} : { stateDir };
  return {
    runRepo: new LaneRunRepositoryAdapter(kept),
    runJournal: new LaneRunJournalAdapter({ ...kept, verifyFence: async () => null }),
    attemptRepo: new AttemptRepositoryAdapter(kept),
    executionJournal: new ExecutionJournalAdapter(kept),
  };
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const { runRepo, runJournal, attemptRepo, executionJournal } = openStores(options.stateDir);
  const reviewRequests: ReviewRequest[] = [];
  const fixRequests: PrepareFixAttemptRequest[] = [];
  const briefRequests: PrepareBriefPackageUseCaseRequest[] = [];
  const dispatchRequests: DispatchAttemptRequest[] = [];
  const cancelRequests: CancelPreparedAttemptRequest[] = [];
  const parkNoticeRequests: LaneRunParkRequest[] = [];
  const gateRequests: EvaluateAttemptGateRequest[] = [];
  const reviewOpenRequests: OpenReviewAssessmentRequest[] = [];
  const gateReceiptRequests: RecordGateReceiptsRequest[] = [];
  const ciRequests: ReadHeadCiStateRequest[] = [];
  const briefFileReads: { worktreePath: string; relativePath: string; recordedHost: AttemptRunnerRecord | null | undefined }[] = [];
  const briefManifestReads: { worktreePath: string; manifestPath: string | undefined; recordedHost: AttemptRunnerRecord | null | undefined }[] = [];
  const changedPathReads: { worktreePath: string; baseCommit: string; headCommit: string; recordedHost: AttemptRunnerRecord | null | undefined }[] = [];
  let manifestJson: string | null = FULL_MANIFEST_JSON;
  let prose: string | null = DEFAULT_PROSE;
  let briefFileError: string | null = null;
  let changedPathsAnswer: readonly string[] | null = null;
  let changedPathsError: string | null = null;
  let journalLengthWhenPrepared = 0;
  let journalLengthBeforeAdvance = 0;
  let sameFamilyImpl: SameModelFamily = (left, right) => left === right;
  let gateAnswer: EvaluateAttemptGateResult = { verdict: 'passed' };
  let reviewAssessmentAnswer: OpenReviewAssessmentResult = { outcome: 'open' };
  // GB4: the CI read answers the prior's collected head by default; every
  // existing test is in the fixing/ready states and never reads the port.
  let ciAnswer: HeadCiStateRead = { headSha: COMMIT_A, state: 'passed', reason: 'read' };
  const reviewAnswer: (request: ReviewRequest) => Promise<ReviewRequestResult> = async (request) => ({
    outcome: 'receipt',
    receipt: {
      receiptId: 'rcpt-' + request.requestId,
      requestId: request.requestId,
      kind: request.kind,
      reviewerModel: request.reviewerModel,
      candidateHeadSha: request.candidateHeadSha,
      verdict: 'passed',
      findings: [],
    },
  });
  let findReceiptAnswer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult> = async () => ({
    outcome: 'not-found',
  });
  let findLatestReceiptAnswer: (request: FindLatestReceiptOfKindRequest) => Promise<FindLatestReceiptOfKindResult> = async () => ({
    outcome: 'not-found',
  });
  let prepareAnswer: (request: PrepareFixAttemptRequest) => Promise<PrepareFixAttemptResult> = async (request) => ({
    outcome: 'prepared',
    attempt: buildFixAttempt(request, 0),
  });
  let prepareBriefAnswer: (request: PrepareBriefPackageUseCaseRequest) => Promise<PrepareBriefPackageResult> = async (request) => ({
    outcome: 'prepared',
    prepared: {
      attemptId: request.attemptId ?? '',
      briefDigest: simpleDeterministicHexDigest(request.proseMarkdown + '\n' + manifestJson),
      prosePath: '.lane/brief.md',
      manifestPath: '.lane/brief-manifest.json',
      selectedKnowledgeVersions: [],
    },
  });
  let dispatchAnswer: (request: DispatchAttemptRequest) => Promise<DispatchAttemptResult> = async (request) => ({
    outcome: 'started',
    attempt: buildFixAttempt({ fixAttemptId: request.attemptId, workOrderId: record.workOrderId, priorAttemptId: 'attempt-example-1', numberedFixes: [] }, 0),
    sessionId: 'session-example-1',
  });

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
      readTrackedPaths: async () => ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/ex-2.ts', 'src/ex.ts', 'src/fix.ts', 'src/other-1.ts', 'src/other-2.ts', 'src/other.ts', 'src/outside.ts'],
      readChangedPaths: async (worktreePath, baseCommit, headCommit, recordedHost) => {
        changedPathReads.push({ worktreePath, baseCommit, headCommit, recordedHost });
        if (changedPathsError !== null) {
          throw new Error(changedPathsError);
        }
        return changedPathsAnswer;
      },
      readBriefManifest: async (worktreePath, manifestPath, recordedHost) => {
        briefManifestReads.push({ worktreePath, manifestPath, recordedHost });
        return manifestJson;
      },
      readBriefFile: async (worktreePath, relativePath, recordedHost) => {
        briefFileReads.push({ worktreePath, relativePath, recordedHost });
        if (briefFileError !== null) {
          throw new Error(briefFileError);
        }
        return prose;
      },
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: attempts[attempts.length - 1] ?? collectedAttempt(),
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
    // KF-17: the record-only cancel of a never-dispatched attempt, releasing
    // its held reservation, exactly as the real use case does.
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async (request) => {
        cancelRequests.push(request);
        const existing = await attemptRepo.findAttemptById(request.attemptId);
        if (existing === null || existing.state !== 'intent-recorded') {
          return { outcome: 'refused', reason: 'not-prepared' } as const;
        }
        const cancelled: AttemptRecord = {
          ...existing,
          revision: (existing.revision ?? 0) + 1,
          state: 'cancelled',
          outcome: 'stopped',
          updatedAtIso: request.nowIso,
        };
        await attemptRepo.saveAttempt(cancelled);
        const released = await executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
        return { outcome: 'cancelled', attempt: cancelled, capacity: released ? 'released' as const : 'none-held' as const };
      },
    },
    // KF-17: the worktree reconcile of a pending dispatch intent reads an
    // idle worktree, so the never-started dispatch closes as not-started.
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: {
          inspectWorktreeRun: async () => ({ state: 'idle' }),
        } as unknown as ExecutionRunnerPort,
      }),
    },
    newUlid: makeUlidMinter(),
    sameModelFamily: (left, right) => sameFamilyImpl(left, right),
    workOrderRepo: {
      findWorkOrderById: async () =>
        options.ownedPaths === undefined ? WORK_ORDER : { ...WORK_ORDER, ownedPaths: [...options.ownedPaths] },
    },
    ...(options.wireReviewRequest === false
      ? {}
      : {
          reviewRequest: {
            requestReview: async (request) => {
              reviewRequests.push(request);
              return reviewAnswer(request);
            },
            findReviewReceipt: async (request) => findReceiptAnswer(request),
            findLatestReceiptOfKind: async (request) => findLatestReceiptAnswer(request),
          },
        }),
    ...(options.wirePrepareFix === false
      ? {}
      : {
          prepareFixAttempt: freezingFixPort(async (request) => {
            // The intent (with the minted fix attempt id) must already be
            // journalled before any port call: the journal held
            // `journalLengthBeforeAdvance` entries and the act appended
            // exactly one (the intent) before reaching this fake.
            fixRequests.push(request);
            journalLengthWhenPrepared = (await runJournal.listForRun(RUN_ID)).length;
            expect(journalLengthWhenPrepared).toBe(journalLengthBeforeAdvance + 1);
            const prepared = await prepareAnswer(request);
            if (prepared.outcome === 'prepared') {
              // The port saves the attempt itself; the conductor appends its id to the run record.
              await attemptRepo.saveAttempt(prepared.attempt);
            }
            return prepared;
          }),
        }),
    // KF-6: the recording `prepareBrief` fake; a fix round places its brief
    // package before preparing the fix attempt.
    prepareBrief: {
      prepareBriefPackage: async (request) => {
        briefRequests.push(request);
        const answer = await prepareBriefAnswer(request);
        // SEC-5b-2: a prepared package is written to the worktree, so later
        // verified reads of the brief serve the prose that was just frozen.
        if (answer.outcome === 'prepared' && typeof request.proseMarkdown === 'string') {
          prose = request.proseMarkdown;
        }
        return answer;
      },
      previewBriefPackage: async () => ({
        outcome: 'previewed',
        preview: {
          attemptId: '',
          briefDigest: SHA,
          modelAssignment: { model: 'model-example-1', variant: 'default', seatTool: 'opencode' },
          seatPlan: null,
          acceptance: { commitRequired: true, diffCheck: true, commandCount: 1, commandDigests: [] },
          prNotesPresent: false,
          selectedKnowledgeVersions: [],
        },
      }),
    },
    ...(options.wireDispatch === false
      ? {}
      : {
          dispatchAttempt: {
            dispatchAttempt: async (request) => {
              dispatchRequests.push(request);
              return dispatchAnswer(request);
            },
          },
        }),
    ...(options.wireGate === true
      ? {
          evaluateAttemptGate: {
            evaluateAttemptGate: async (request) => {
              gateRequests.push(request);
              return gateAnswer;
            },
          },
        }
      : {}),
    ...(options.wireReviewAssessment === true
      ? {
          reviewAssessment: {
            openReviewAssessment: async (request) => {
              reviewOpenRequests.push(request);
              return reviewAssessmentAnswer;
            },
          },
        }
      : {}),
    ...(options.wireGateReceipts === true
      ? {
          gateReceipts: {
            recordGateReceipts: async (request) => {
              gateReceiptRequests.push(request);
              return { outcome: 'recorded', count: request.receipts.length } as RecordGateReceiptsResult;
            },
          },
        }
      : {}),
    ...(options.gateFailingFile !== undefined
      ? {
          gateFailingFile: {
            readGateFailingFile: async () => options.gateFailingFile as ReadGateFailingFileResult,
          },
        }
      : {}),
    ...(options.wireParkNotice === true
      ? {
          parkNotice: {
            recordParkAttention: async (request) => {
              parkNoticeRequests.push(request);
              return { outcome: 'recorded', item: {}, revision: 1 };
            },
            askParkQuestion: async (request) => {
              parkNoticeRequests.push(request);
              return { outcome: 'recorded', question: { questionId: 'q-park' } };
            },
            findParkQuestion: async () => ({ outcome: 'not-found' }),
          },
        }
      : {}),
    // GB4: the recording CI read; the fact reader answers the exact head.
    ciState: {
      readHeadCiState: async (request) => {
        ciRequests.push(request);
        return ciAnswer;
      },
    },
  };

  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    reviewRequests,
    fixRequests,
    briefRequests,
    dispatchRequests,
    cancelRequests,
    parkNoticeRequests,
    gateRequests,
    reviewOpenRequests,
    gateReceiptRequests,
    ciRequests,
    briefFileReads,
    briefManifestReads,
    changedPathReads,
    deps,
    get journalLengthWhenPrepared() {
      return journalLengthWhenPrepared;
    },
    setManifest: (json) => {
      manifestJson = json;
    },
    setProse: (json) => {
      prose = json;
    },
    setBriefFileError: (message) => {
      briefFileError = message;
    },
    setChangedPaths: (paths) => {
      changedPathsAnswer = paths;
    },
    setChangedPathsError: (message) => {
      changedPathsError = message;
    },
    setFindReceiptAnswer: (answer) => {
      findReceiptAnswer = answer;
    },
    setFindLatestReceiptAnswer: (answer) => {
      findLatestReceiptAnswer = answer;
    },
    setFixAnswer: (answer) => {
      prepareAnswer = answer;
    },
    setBriefAnswer: (answer) => {
      prepareBriefAnswer = answer;
    },
    setDispatchAnswer: (answer) => {
      dispatchAnswer = answer;
    },
    setSameFamily: (fn) => {
      sameFamilyImpl = fn;
    },
    setJournalBaseline: (length) => {
      journalLengthBeforeAdvance = length;
    },
    setGateAnswer: (answer) => {
      gateAnswer = answer;
    },
    setCiAnswer: (answer) => {
      ciAnswer = answer;
    },
    setReviewAssessmentAnswer: (answer) => {
      reviewAssessmentAnswer = answer;
    },
    markAttemptCancelled: async (attemptId, stopReason: AttemptRecord['stopReason']) => {
      const existing = await attemptRepo.findAttemptById(attemptId);
      expect(existing).not.toBeNull();
      await attemptRepo.saveAttempt({
        ...(existing ?? collectedAttempt()),
        revision: (existing?.revision ?? 0) + 1,
        state: 'cancelled',
        stopReason,
        updatedAtIso: LATER,
      });
    },
  };
}

async function advance(harness: Harness, overrides: Record<string, unknown> = {}) {
  harness.setJournalBaseline((await harness.runJournal.listForRun(RUN_ID)).length);
  const useCase = new AdvanceLaneRunUseCase(harness.deps);
  return useCase.advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
}

async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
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
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
  recordedAtIso: string,
  detail: string | null = null,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso, detail);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** Admit a prepared attempt so the decider issues its dispatch (K4-5 reservation shape). */
async function admit(harness: Harness, attemptId: string): Promise<void> {
  await harness.executionJournal.saveCapacityReservation({
    id: harness.deps.newUlid(),
    attemptId,
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
}

function blockerFinding(): ReviewRequestFinding {
  return { findingId: 'finding-1', severity: 'blocker', summary: 'blocks the acceptance check', filePath: 'src/ex.ts', line: 4 };
}

function minorFinding(): ReviewRequestFinding {
  return { findingId: 'finding-2', severity: 'minor', summary: 'a small remark', filePath: 'src/ex.ts', line: 30 };
}

function nitFinding(): ReviewRequestFinding {
  return { findingId: 'finding-3', severity: 'nit', summary: 'a tiny remark', filePath: 'src/ex.ts', line: 40 };
}

/** A `code-review` failure at HEAD12_A with `findings`; the next advance is an `act prepare` for round 1. */
async function seedReviewFailure(
  harness: Harness,
  findings: readonly ReviewRequestFinding[],
  step: 'brief-check' | 'code-review' = 'code-review',
): Promise<void> {
  const key = reviewKey(step, 0, HEAD12_A);
  const requestId = 'review-' + harness.deps.newUlid();
  await appendIntent(harness, key, requestId, NOW);
  await appendResult(harness, key, 'completed', 'review-failed', NOW);
  await conduct(harness, 'fixing', NOW);
  harness.setFindReceiptAnswer(async (request) => ({
    outcome: 'found',
    receipt: {
      receiptId: 'rcpt-' + request.requestId,
      requestId: request.requestId,
      kind: step,
      reviewerModel: 'review-model-1',
      candidateHeadSha: COMMIT_A,
      verdict: 'failed',
      findings,
    },
  }));
}

/** A `gate` failure at HEAD12_A; the next advance is an `act prepare` for round 1. */
async function seedGateFailure(harness: Harness): Promise<void> {
  const key = gateKey();
  await appendIntent(harness, key, null, NOW);
  await appendResult(harness, key, 'completed', 'gate-failed', NOW);
  await conduct(harness, 'fixing', NOW);
}

describe('AdvanceLaneRunUseCase fix-round prepare (K5-5)', () => {
  it('a) prepares a fix round from a review receipt with two findings, names both, and lists the new attempt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      blockerFinding(),
      { findingId: 'finding-2', severity: 'major', summary: 'blocks the acceptance check', filePath: 'src/ex.ts', line: 20 },
    ]);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    expect(harness.fixRequests).toHaveLength(1);
    const fixRequest = harness.fixRequests[0]!;
    expect(fixRequest.workOrderId).toBe('wo-example-1');
    expect(fixRequest.priorAttemptId).toBe('attempt-example-1');
    expect(fixRequest.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — blocks the acceptance check',
      '[major] src/ex.ts:20 — blocks the acceptance check',
    ]);
    expect(fixRequest.fixAttemptId.startsWith('attempt-')).toBe(true);

    // KF-6: the fix round placed its brief package before preparing the fix
    // attempt — the handover text as the prose, the manifest fields, and the
    // prepared digest and path carried into the fix attempt.
    expect(harness.briefRequests).toHaveLength(1);
    const briefRequest = harness.briefRequests[0]!;
    expect(briefRequest.attemptId).toBe(fixRequest.fixAttemptId);
    expect(briefRequest.worktreePath).toBe(WORKTREE);
    expect(briefRequest.contextDecisions).toEqual([]);
    expect(briefRequest.prNotes).toEqual({ hardToUndo: 'undo', assumptions: 'assume', challengeThis: 'challenge' });
    const rendered = renderHandoverBrief({
      runId: RUN_ID,
      round: 1,
      branchName: WORKTREE.split('/').pop() ?? '',
      head12: HEAD12_A,
      source: 'review',
      findings: [
        blockerFinding(),
        { findingId: 'finding-2', severity: 'major', summary: 'blocks the acceptance check', filePath: 'src/ex.ts', line: 20 },
      ],
      gateReasonCodes: [],
      gatePredicates: [],
      proofCommands: [['corepack', 'yarn', 'build']],
      originalBrief: DEFAULT_PROSE,
    });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(briefRequest.proseMarkdown).toBe(rendered.text);
      expect(fixRequest.briefDigest).toBe(simpleDeterministicHexDigest(rendered.text + '\n' + FULL_MANIFEST_JSON));
    }
    expect(fixRequest.briefPackagePath).toBe('.lane/brief.md');

    // The prior's frozen prose and manifest are read through the prior's
    // recorded host, at the prior's worktree and the frozen brief path.
    expect(harness.briefFileReads).toEqual([
      { worktreePath: WORKTREE, relativePath: '.lane/brief.md', recordedHost: CONDUCTED_RUNNER },
    ]);
    expect(harness.briefManifestReads.length).toBeGreaterThan(0);
    expect(
      harness.briefManifestReads.every(
        (read) => read.worktreePath === WORKTREE && read.recordedHost === CONDUCTED_RUNNER,
      ),
    ).toBe(true);

    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1', fixRequest.fixAttemptId]);

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === prepareKey(1, 0, 2));
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === prepareKey(1, 0, 2));
    expect(intents).toHaveLength(1);
    expect(intents[0]?.mintedId).toBe(fixRequest.fixAttemptId);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'completed', reasonCode: 'prepared' });
  });

  it('hands the in-scope minors of a failed review over beside its serious finding', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding(), minorFinding(), nitFinding()]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[blocker] src/ex.ts:4 — blocks the acceptance check']);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('- [minor] src/ex.ts:30 — a small remark');
    expect(prose).not.toContain('a tiny remark');
  });

  it('AR1 MX5a: a review-blocked acceptance rejection enters fixing and the fix prepare carries the finding summary', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    // The failed brief-check receipt at the head, then the code-review pass,
    // then the rejected accept with the review-findings detail (the run MX5a
    // journal). The brief-check receipt carries one blocking finding (RV3).
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
    // The brief-check receipt, read by the brief-check intent's minted request
    // id, is failed with one blocking (major) finding.
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'major', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
        ],
      },
    }));

    harness.setChangedPaths(['src/ex.ts']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — tighten the guard']);

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const acceptIntents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey);
    expect(acceptIntents).toHaveLength(1);
  });

  it('F61: a pre-AR1 null-detail acceptance rejection enters fixing and the fix prepare carries the finding summary', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    // The MX5a journal with a null detail on the accept result (pre-AR1). The
    // brief-check receipt at the head carries one blocking finding (RV3).
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW);
    // F61: the classification wires the receipts-only assessment; the full
    // acceptance read is never used by the accept step.
    Object.assign(harness.deps, {
      acceptanceAssessment: {
        assessHeadAcceptance: async () => {
          throw new Error('assessHeadAcceptance is not used by the accept step');
        },
        assessHeadReceipts: async () =>
          ({
            outcome: 'rejected' as const,
            reason: 'blocked',
            blockerDetails: [{ kind: 'other' as const, text: 'blocked' }],
          }),
      },
    });
    // The review evidence at the head, for both receipt kinds: the brief-check
    // receipt is failed with one blocking (major) finding (RV3); code-review
    // has none.
    harness.setFindLatestReceiptAnswer(async (request) =>
      request.kind === 'brief-check'
        ? {
            outcome: 'found' as const,
            receipt: {
              receiptId: 'rcpt-brief-1',
              requestId: null,
              kind: 'brief-check' as const,
              reviewerModel: 'review-model-1',
              candidateHeadSha: COMMIT_A,
              verdict: 'failed' as const,
              findings: [
                { findingId: 'finding-1', severity: 'major' as const, summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
              ],
            },
          }
        : { outcome: 'not-found' as const },
    );
    // The handover reads the failed brief-check receipt by the intent's minted
    // request id.
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'major', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
        ],
      },
    }));

    harness.setChangedPaths(['src/ex.ts']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — tighten the guard']);

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const acceptIntents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey);
    expect(acceptIntents).toHaveLength(1);
  });

  it('AR1 MX7 (RV3): a minor-only brief-check receipt is never a fix source — the prepare refuses prepare-no-review-findings', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    // The MX7 journal: the GB1 minor-only brief-check pass, the code-review
    // pass, then the accept rejected with the review-findings detail.
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
    // The brief-check receipt is failed with one minor finding — under RV3
    // that receipt is a pass whose minor is carried, so it is never a fix
    // source and no review-failed candidate remains at the head.
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'minor', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
        ],
      },
    }));

    harness.setChangedPaths(['src/ex.ts']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-no-review-findings',
    });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('AR1 MX7: the receipt is found by kind at the head when the request id misses, and the prepare still hands the blocking finding over (RV3)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
    // The discriminating case: the receipt does NOT live under the
    // brief-check intent's minted request id, only under its kind at that head.
    harness.setFindReceiptAnswer(async () => ({ outcome: 'not-found' }));
    harness.setFindLatestReceiptAnswer(async (request) =>
      request.kind === 'brief-check'
        ? {
            outcome: 'found' as const,
            receipt: {
              receiptId: 'rcpt-brief-latest',
              requestId: null,
              kind: 'brief-check' as const,
              reviewerModel: 'review-model-1',
              candidateHeadSha: COMMIT_A,
              verdict: 'failed' as const,
              findings: [
                { findingId: 'finding-1', severity: 'major' as const, summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
              ],
            },
          }
        : { outcome: 'not-found' as const },
    );

    harness.setChangedPaths(['src/ex.ts']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — tighten the guard']);
  });

  it('b) a gate-failed with no recorded failed check refuses prepare-refused rather than a bare reason code (KF-21b)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);

    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'prepare-refused' });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('b1) a journal row with the gate id prefix but another attempt or action is never a gate check (KF-21b)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);
    const forged = (attemptId: string, action: 'accept' | 'dispatch', n: number) => ({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':' + n,
      attemptId,
      workOrderId: 'wo-example-1',
      action,
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed' as const,
      sessionId: null,
      detail: JSON.stringify({ predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'x' }),
    });
    await harness.executionJournal.appendJournalEntry(forged('attempt-example-other', 'accept', 0));
    await harness.executionJournal.appendJournalEntry(forged('attempt-example-1', 'dispatch', 1));

    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'prepare-refused' });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('b2) uses the recorded branch for the handover header; old records fall back (KF-5b)', async () => {
    // The prior worktree path's last segment would be an invalid header value
    // (a backtick), so the prepare can only succeed when the run's recorded
    // branch is used for the handover header.
    const harness = await makeHarness(
      runRecord({ branchName: 'fleet/' + RUN_ID }),
      [{ ...collectedAttempt(), worktreePath: '/tmp/opencode/wo-example-1/wt-`inject' }],
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
  });

  it('c) refuses prepare-refused when the receipt has only nit findings, saving no fix attempt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-1', severity: 'nit', summary: 'nit only', filePath: 'src/ex.ts', line: 4 },
    ]);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-nothing-to-fix',
    });
    expect(harness.fixRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused')).toBe(true);
  });

  it('d) journals refused/prepare-refused and never lists the minted id when the port refuses', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFixAnswer(async () => ({ outcome: 'refused', reason: 'example' }));

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-fix-refused',
    });

    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intent = entries.find((entry) => entry.kind === 'intent' && entry.key === prepareKey(1, 0, 2));
    expect(typeof intent?.mintedId).toBe('string');
    expect(record?.attemptIds).not.toContain(intent?.mintedId);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused')).toBe(true);
  });

  it('e) a fix dispatch that never starts pivots to the next fix seat in the same round', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    const first = await advance(harness);
    expect(first).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });

    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);

    // The runner refuses and cancels the attempt, so the dispatch reads not-started
    // and the decider pivots within the same round (K4-5 test 2 shape).
    harness.setDispatchAnswer(async (request) => {
      await harness.markAttemptCancelled(request.attemptId, 'rate-limited');
      return { outcome: 'refused', reason: '429 rate limited' };
    });

    const dispatched = await advance(harness);
    expect(dispatched).toEqual({
      outcome: 'acted',
      step: 'dispatch',
      key: dispatchKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'runner-refused',
    });
    const seatFailed = await advance(harness);
    expect(seatFailed).toEqual({ outcome: 'entered', state: 'seat-failed' });

    const second = await advance(harness);
    expect(second).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 1, 3),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.round).toBe(1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'intent' && entry.key === prepareKey(1, 1, 3))).toBe(true);
    expect(harness.dispatchRequests).toHaveLength(1);
  });

  it('f) a failure in round 2 parks blocker-after-round-2', async () => {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt()],
    );
    await seedReviewFailure(harness, [blockerFinding()]);

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.reason).toBe('blocker-after-round-2');
    expect(record?.round).toBe(2);
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('f1) PT1a: the round-2 review failure parks with class blocker on the record', async () => {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, { ...collectedAttempt(), id: 'attempt-example-3' }],
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.class).toBe('blocker');
  });

  async function gateFailureInRound2(gateFailingFile?: ReadGateFailingFileResult): Promise<Harness> {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, { ...collectedAttempt(), id: 'attempt-example-3' }],
      gateFailingFile === undefined ? {} : { gateFailingFile, ownedPaths: ['packages/example/src'] },
    );
    const key = gateKey();
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'completed', 'gate-failed', NOW);
    // GD1: the round's single gate-failed run retries once; the retry's own
    // failure is the second gate-failed at (round, head), so the run parks
    // `blocker-after-round-2` and the PT1a classification below still applies.
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12_A, retry: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    await appendIntent(harness, built.key, null, NOW);
    await appendResult(harness, built.key, 'completed', 'gate-failed', NOW);
    await conduct(harness, 'gating', NOW);
    return harness;
  }

  it('f1b) PT1a: a round-2 gate failure whose failing file is outside the owned paths parks gate-outside-owned', async () => {
    const harness = await gateFailureInRound2({ outcome: 'found', failingFile: 'packages/other/src/outside.test.ts' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.parkedFrom).toBe('gating');
    expect(record?.parked?.class).toBe('gate-outside-owned');
  });

  it('f1c) PT1a: a gate failure inside the owned paths, with no file, or with an unreadable receipt parks other, never a guess', async () => {
    for (const answer of [
      { outcome: 'found', failingFile: 'packages/example/src/inside.test.ts' },
      { outcome: 'found', failingFile: null },
      { outcome: 'unavailable' },
      undefined,
    ] as const) {
      const harness = await gateFailureInRound2(answer);
      expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.parked?.class).toBe('other');
    }
  });

  it('f2) a blocker-after-round-2 park carries the bounded findings in the notice request', async () => {
    const latestAttempt = { ...collectedAttempt(), id: 'attempt-example-3' };
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true },
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFindLatestReceiptAnswer(async () => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-latest',
        requestId: null,
        kind: 'code-review',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [blockerFinding(), blockerFinding(), blockerFinding()],
      },
    }));

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const parkRequest = harness.parkNoticeRequests.find((request) => request.reason === 'blocker-after-round-2');
    expect(parkRequest?.findings).toHaveLength(3);
    expect(parkRequest?.findings?.[0]).toEqual({
      findingId: 'finding-1',
      severity: 'blocker',
      summary: 'blocks the acceptance check',
      filePath: 'src/ex.ts',
      line: 4,
    });
  });

  it('f3) a blocker-after-round-2 park falls back to the journal minted request id when the kind lookup misses; an unwired reviewRequest carries none', async () => {
    const latestAttempt = { ...collectedAttempt(), id: 'attempt-example-3' };
    const notFound = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true },
    );
    await seedReviewFailure(notFound, [blockerFinding()]);
    await advance(notFound);
    // RV3: the kind lookup missed, but the review intent's minted request id
    // still finds the failed receipt — the causing findings are carried.
    const notFoundRequest = notFound.parkNoticeRequests.find((request) => request.reason === 'blocker-after-round-2');
    expect(notFoundRequest?.findings).toEqual([
      { findingId: 'finding-1', severity: 'blocker', summary: 'blocks the acceptance check', filePath: 'src/ex.ts', line: 4 },
    ]);

    const unwired = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true, wireReviewRequest: false },
    );
    await seedReviewFailure(unwired, [blockerFinding()]);
    await advance(unwired);
    const unwiredRequest = unwired.parkNoticeRequests.find((request) => request.reason === 'blocker-after-round-2');
    expect(unwiredRequest?.findings).toBeUndefined();
  });

  it('f4) a blocker-after-round-2 park from a zero-finding failed review receipt stores no findings at all, never [] (RV3)', async () => {
    const latestAttempt = { ...collectedAttempt(), id: 'attempt-example-3' };
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true },
    );
    await seedReviewFailure(harness, []);
    harness.setFindLatestReceiptAnswer(async () => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-latest',
        requestId: null,
        kind: 'code-review',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [],
      },
    }));

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.findings).toBeUndefined();
  });

  it('f5) a blocker-after-round-2 park stores null when the receipt read throws', async () => {
    const latestAttempt = { ...collectedAttempt(), id: 'attempt-example-3' };
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true },
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFindLatestReceiptAnswer(async () => {
      throw new Error('store down');
    });

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.findings).toBeNull();
  });

  it('f6) a blocker-after-round-2 park stores null when the receipt lookup is unavailable', async () => {
    const latestAttempt = { ...collectedAttempt(), id: 'attempt-example-3' };
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [collectedAttempt(), { ...collectedAttempt(), id: 'attempt-example-2' }, latestAttempt],
      { wireParkNotice: true },
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFindLatestReceiptAnswer(async () => ({
      outcome: 'unavailable',
      reason: 'unreadable',
    }));

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.findings).toBeNull();
  });

  it('g) journals the prepare intent before the port call', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    const baseline = (await harness.runJournal.listForRun(RUN_ID)).length;
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.journalLengthWhenPrepared).toBe(baseline + 1);
  });

  it('h) still journals prepared when the port selects a different fix seat', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFixAnswer(async (request) => ({
      outcome: 'prepared',
      attempt: buildFixAttempt(request, 1),
    }));

    const result = await advance(harness);
    // PrepareFixAttempt selects the fix seat itself; the decider's seat index is advisory until the port takes one (follow-up).
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toHaveLength(2);
    expect(harness.fixRequests).toHaveLength(1);
    const savedAttempt = await harness.attemptRepo.findAttemptById(harness.fixRequests[0]!.fixAttemptId);
    expect(savedAttempt?.seatSelection?.seatIndex).toBe(1);
    expect(savedAttempt?.seatSelection?.seatId).toBe('fx-2');
  });

  it('i) dispatches the prepared fix attempt: the brief digest and path flow from prepareBrief into the fix attempt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    const first = await advance(harness);
    expect(first).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });

    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    const saved = await harness.attemptRepo.findAttemptById(fixAttemptId as string);
    const handoverProse = harness.briefRequests[0]!.proseMarkdown;
    expect(saved?.briefDigest).toBe(simpleDeterministicHexDigest(handoverProse + '\n' + FULL_MANIFEST_JSON));
    expect(saved?.briefPackagePath).toBe('.lane/brief.md');

    await admit(harness, fixAttemptId as string);
    const dispatched = await advance(harness);
    expect(dispatched).toMatchObject({
      outcome: 'acted',
      step: 'dispatch',
      result: 'completed',
      reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(1);
  });

  it('i2) a fix-round dispatch with a denying start gate waits session-stagger before the intent (KF-34a1)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1] as string;
    await admit(harness, fixAttemptId);
    const denied = await advance(harness, {
      startGate: { tryStart: () => ({ ok: false, retryAfterMs: 12_345 }) } satisfies SessionStartGate,
    });
    expect(denied).toEqual({ outcome: 'waiting', reason: 'session-stagger' });
    expect(harness.dispatchRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'intent' && entry.key !== null && entry.key.includes('/dispatch/'))).toBe(false);
  });

  it('j) refuses prepare-refused when the brief placement is rejected, saving no fix attempt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setBriefAnswer(async () => ({ outcome: 'rejected', reason: 'example' }));

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-rejected',
    });
    expect(harness.fixRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused')).toBe(true);
  });

  it('j2) journals the closed rejection category (too-large, secret-shaped, invalid) as the prepare-refused detail', async () => {
    const cases: readonly (readonly [string, string])[] = [
      ['proseMarkdown must be at most 64 KiB', 'prepare-brief-rejected-too-large'],
      ['proseMarkdown contains a secret-shaped value and was refused', 'prepare-brief-rejected-secret-shaped'],
      ['proseMarkdown must be a non-empty string', 'prepare-brief-rejected-invalid'],
    ];
    for (const [reason, detail] of cases) {
      const harness = await makeHarness(runRecord(), [collectedAttempt()]);
      await seedReviewFailure(harness, [blockerFinding()]);
      harness.setBriefAnswer(async () => ({ outcome: 'rejected', reason }));

      const result = await advance(harness);
      expect(result).toMatchObject({ result: 'refused', reasonCode: 'prepare-refused', detail });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(
        entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused' && entry.detail === detail),
      ).toBe(true);
    }
  });

  it('k) refuses prepare-refused when the prior manifest is unusable or incomplete', async () => {
    // A tampered manifest never matches the prior's recorded digest, so the
    // digest check refuses first; a missing manifest read refuses unreadable.
    for (const [manifest, detail] of [
      [null, 'prepare-brief-unreadable'],
      [JSON.stringify({ stepLimit: 100 }), 'prepare-brief-digest-mismatch'],
    ] as const) {
      const harness = await makeHarness(runRecord(), [collectedAttempt()]);
      await seedReviewFailure(harness, [blockerFinding()]);
      harness.setManifest(manifest);

      const result = await advance(harness);
      expect(result).toEqual({
        outcome: 'acted',
        step: 'prepare',
        key: prepareKey(1, 0, 2),
        result: 'refused',
        reasonCode: 'prepare-refused',
        detail,
      });
      expect(harness.fixRequests).toHaveLength(0);
      expect(harness.briefRequests).toHaveLength(0);
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.attemptIds).toEqual(['attempt-example-1']);
    }
  });

  it('l) parks step-refused when a refused fix prepare would re-run under the same key (KF-9)', async () => {
    // A prepare whose brief rebuild refuses (the prior manifest is
    // incomplete) journals its intent and its refused result; the next
    // advance re-issues the SAME key (the run's round is still the prior
    // round) and must park instead of looping on `duplicate-key`.
    const refused = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(refused, [blockerFinding()]);
    refused.setManifest(JSON.stringify({ stepLimit: 100 }));
    expect(await advance(refused)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-digest-mismatch',
    });

    expect(await advance(refused)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'prepare' });
    const entries = await refused.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === prepareKey(1, 0, 2))).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === prepareKey(1, 0, 2))).toHaveLength(1);
    expect(refused.fixRequests).toHaveLength(0);
    expect(refused.briefRequests).toHaveLength(0);
    const refusedRecord = await refused.runRepo.get(RUN_ID);
    expect(refusedRecord?.parked).toMatchObject({ reason: 'step-refused', qualifier: 'prepare' });

    // A refusal that ran both ports (the fix port refuses) parks the same way
    // with each port called exactly once in total.
    const spent = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(spent, [blockerFinding()]);
    spent.setFixAnswer(async () => ({ outcome: 'refused', reason: 'example' }));
    expect(await advance(spent)).toMatchObject({ result: 'refused', reasonCode: 'prepare-refused' });
    expect(await advance(spent)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'prepare' });
    expect(spent.briefRequests).toHaveLength(1);
    expect(spent.fixRequests).toHaveLength(1);
  });

  it('m) addresses the fix brief to the reserved host of the prior attempt (KF-9)', async () => {
    const runner = {
      kind: 'opencode' as const,
      remotePort: 4321,
      host: 'lane-example',
      hostName: 'lane-example',
      agent: 'agent-example',
      model: 'model-example-1',
      variant: null,
    };
    const withHost = await makeHarness(runRecord(), [{ ...collectedAttempt(), runner }]);
    await seedReviewFailure(withHost, [blockerFinding()]);
    expect(await advance(withHost)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(withHost.briefRequests[0]?.recordedHost).toEqual(runner);

    // A prior attempt without a recorded host is never read through the local
    // executor: the frozen-manifest read is not made and the prepare refuses.
    const withoutHost = await makeHarness(runRecord(), [{ ...collectedAttempt(), runner: null }]);
    await seedReviewFailure(withoutHost, [blockerFinding()]);
    expect(await advance(withoutHost)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-no-recorded-host',
    });
    expect(withoutHost.briefRequests).toHaveLength(0);
    expect(withoutHost.fixRequests).toHaveLength(0);
  });

  it('n) journals a fixed detail when the dispatch refuses on the worktree head (KF-16)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed' });

    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);

    harness.setDispatchAnswer(async () => ({
      outcome: 'refused' as const,
      reason: 'Worktree /example/wt does not match the base commit (checked out abc)',
    }));
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const refusedResult = entries.find((entry) => entry.kind === 'result' && entry.key === dispatchKey(1, 0, 2));
    expect(refusedResult).toMatchObject({
      outcome: 'refused',
      reasonCode: 'dispatch-refused',
      detail: 'worktree-head-mismatch',
    });
  });

  it('o) a refused fix dispatch recovers in the same round after resume (KF-17)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    // Fixing prepares a2 under the round-1 key; the run's round is still 0
    // until dispatch.
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);

    // The dispatch refuses with the attempt untouched: the round is raised to
    // 1 BEFORE the call, the key is spent, and the run parks step-refused
    // dispatch with round 1.
    harness.setDispatchAnswer(async () => ({ outcome: 'refused', reason: 'refused by the example runner' }));
    const key = dispatchKey(1, 0, 2);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    const parked = await harness.runRepo.get(RUN_ID);
    expect(parked?.parked).toMatchObject({ reason: 'step-refused', qualifier: 'dispatch' });
    expect(parked?.round).toBe(1);

    // Resume: clear the park and re-conduct `fixing` (the park's parkedFrom).
    const saved = await harness.deps.runRepo.save(
      { ...parked!, parked: null, revision: parked!.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    await conduct(harness, 'fixing', LATER);

    // The next advance cancels a2, releases its reservation and never re-sends
    // the spent dispatch key.
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'dispatch-pending' });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.cancelRequests).toEqual([{ attemptId: fixAttemptId, nowIso: LATER }]);
    expect((await harness.attemptRepo.findAttemptById(fixAttemptId as string))?.state).toBe('cancelled');
    expect(
      (await harness.executionJournal.listActiveReservations()).some(
        (reservation) => reservation.attemptId === fixAttemptId && reservation.held,
      ),
    ).toBe(false);
    expect((await harness.runJournal.listForKey(key)).filter((entry) => entry.kind === 'intent')).toHaveLength(1);

    // The next advance prepares a3 at round 1 with the collected a1 as prior
    // (the next fix seat, after seat 0's spent dispatch).
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 1, 3), result: 'completed', reasonCode: 'prepared',
    });
    expect(harness.fixRequests[1]?.priorAttemptId).toBe('attempt-example-1');
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.round).toBe(1);

    // The next advance dispatches a3.
    const a3 = record?.attemptIds[2];
    expect(typeof a3).toBe('string');
    await admit(harness, a3 as string);
    harness.setDispatchAnswer(async (request) => ({
      outcome: 'started',
      attempt: buildFixAttempt({ fixAttemptId: request.attemptId, workOrderId: record!.workOrderId, priorAttemptId: 'attempt-example-1', numberedFixes: [] }, 0),
      sessionId: 'session-example-2',
    }));
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', key: dispatchKey(1, 1, 3), result: 'completed', reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(2);
  });

  it('p) a crash between the round raise and the dispatch reconciles not-started and prepares again at round 1 (KF-17)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed' });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);

    // Crash between the raise save and the dispatch: the dispatch intent is
    // pending, the run's round is already 1, and the runner was never called.
    const key = dispatchKey(1, 0, 2);
    await appendIntent(harness, key, fixAttemptId as string, NOW);
    const raised = await harness.runRepo.get(RUN_ID);
    const saved = await harness.deps.runRepo.save(
      { ...raised!, round: 1, cursors: { ...raised!.cursors, fix: 0 }, revision: raised!.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');

    // The reconcile reads the idle worktree, cancels a2 and closes the key
    // not-started; the dispatch is never sent.
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'dispatch', key, result: 'not-started', reasonCode: 'worktree-idle',
    });
    expect(harness.dispatchRequests).toHaveLength(0);
    expect((await harness.attemptRepo.findAttemptById(fixAttemptId as string))?.state).toBe('cancelled');

    // The next prepare is at round 1, from the collected a1 (the next fix seat).
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 1, 3), result: 'completed', reasonCode: 'prepared',
    });
    expect(harness.fixRequests[1]?.priorAttemptId).toBe('attempt-example-1');
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.round).toBe(1);
  });

  it('s) a gate failure fills the handover with failed gate checks, proof commands and the original brief', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);
    // Seed the stored predicate results of the prior's gate: one failed
    // command (exit 1) and one skipped command. Only fail/unknown pass the
    // projection; detail text never reaches the handover.
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 1',
        kind: 'command',
        verdict: 'fail',
        exitCode: 1,
        durationMs: 10,
        detail: 'gate detail text that must never appear',
      }),
    });
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':1',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 2',
        kind: 'command',
        verdict: 'skipped',
        exitCode: null,
        durationMs: 10,
        detail: 'skip detail',
      }),
    });

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[gate] command 1 — fail, exit 1');
    expect(prose).not.toContain('command 2');
    expect(prose).not.toContain('gate detail text that must never appear');
    expect(prose).not.toContain('skip detail');
    // Every proof-command argv from the frozen acceptance spec is present.
    expect(prose).toContain('corepack yarn build');
    // Round 1 carries the original prose after the marker.
    expect(prose.indexOf(ORIGINAL_BRIEF_MARKER)).toBeGreaterThan(-1);
    expect(originalBriefOf(prose)).toBe(DEFAULT_PROSE);
  });

  it('s2) after a slow suite failed, the lane is told the fast commands and the failing test file, and the frozen spec stays whole', async () => {
    const commands = [['yarn', 'build'], ['yarn', 'lint'], ['yarn', 'test'], ['yarn', 'test:e2e']].map((argv) => ({ argv }));
    const manifest = JSON.stringify({
      ...(JSON.parse(FULL_MANIFEST_JSON) as Record<string, unknown>),
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands },
    });
    const harness = await makeHarness(runRecord(), [
      { ...collectedAttempt(), briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + manifest) },
    ]);
    harness.setManifest(manifest);
    harness.setChangedPaths(['packages/example/src/changed.test.ts', 'packages/example/src/deleted.test.ts']);
    (harness.deps.artifactPort as { readTrackedPaths: () => Promise<readonly string[]> }).readTrackedPaths = async () => [
      'packages/example/src/changed.test.ts',
      'packages/other/src/broken.test.ts',
    ];
    const built = buildLaneRunStepKey({ runId: RUN_ID, round: 0, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12_A, retry: null });
    if (!built.ok) {
      throw new Error('fixture accept key must build');
    }
    const key = built.key;
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    await conduct(harness, 'fixing', NOW);
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + '/g10:4',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 3: yarn test',
        kind: 'command',
        verdict: 'fail',
        exitCode: 1,
        durationMs: 10,
        detail: 'exit code 1',
        failingFiles: ['packages/other/src/broken.test.ts'],
      }),
    });

    expect(await advance(harness)).toMatchObject({ step: 'prepare', result: 'completed', reasonCode: 'prepared' });

    const request = harness.briefRequests[0]!;
    const proof = request.proseMarkdown!.split('Proof commands (each must exit 0):\n```\n')[1]!.split('\n```')[0]!.split('\n');
    expect(proof).toEqual([
      'yarn build',
      'yarn lint',
      'yarn --cwd packages/other test src/broken.test.ts',
      'yarn --cwd packages/example test src/changed.test.ts',
    ]);
    expect(request.proseMarkdown).toContain('[gate] command 3: yarn test — fail, exit 1');
    expect(request.proseMarkdown).toContain(SUITES_LEFT_TO_GATE_NOTE);
    // The gate reads the frozen spec: every suite is still in it.
    expect(request.acceptanceSpec).toEqual({ commitRequired: true, diffCheck: true, commands });
  });

  it.each([
    ['opted in', true, ['yarn build', 'sh tests/tool.test.sh']],
    ['not opted in', false, ['yarn build', 'yarn test']],
  ])('s3) a shell test of a project that is %s to the shell test runner', async (_label, shellTestRunner, expected) => {
    const commands = [['yarn', 'build'], ['yarn', 'test']].map((argv) => ({ argv }));
    const manifest = JSON.stringify({
      ...(JSON.parse(FULL_MANIFEST_JSON) as Record<string, unknown>),
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands },
    });
    const harness = await makeHarness(runRecord(), [
      { ...collectedAttempt(), briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + manifest) },
    ]);
    harness.setManifest(manifest);
    harness.setChangedPaths(['src/ex.ts', 'tests/tool.test.sh']);
    (harness.deps.artifactPort as { readTrackedPaths: () => Promise<readonly string[]> }).readTrackedPaths = async () => ['src/ex.ts', 'tests/tool.test.sh'];
    (harness.deps as { profileRead?: unknown }).profileRead = {
      readProjectProfile: async () => ({ status: 'active', shellTestRunner }),
    };
    await seedReviewFailure(harness, [blockerFinding()]);

    expect(await advance(harness)).toMatchObject({ step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose.split('Proof commands (each must exit 0):\n```\n')[1]!.split('\n```')[0]!.split('\n')).toEqual(expected);
    expect(prose.includes(SUITES_LEFT_TO_GATE_NOTE)).toBe(shellTestRunner);
  });

  it('t) a review failure also carries the proof commands and the original brief', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[blocker] src/ex.ts:4 — blocks the acceptance check');
    expect(prose).toContain('corepack yarn build');
    expect(prose).toContain(DEFAULT_PROSE);
    expect(originalBriefOf(prose)).toBe(DEFAULT_PROSE);
  });

  it('u) round 2 carries the same original brief when the prior is a fix attempt', async () => {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-prior'] }),
      [collectedAttempt()],
    );
    // The prior is a collected fix attempt whose prose is a round-1 handover.
    const roundOne = renderHandoverBrief({
      runId: RUN_ID,
      round: 1,
      branchName: WORKTREE.split('/').pop() ?? '',
      head12: HEAD12_A,
      source: 'review',
      findings: [blockerFinding()],
      gateReasonCodes: [],
      gatePredicates: [],
      proofCommands: [['corepack', 'yarn', 'build']],
      originalBrief: DEFAULT_PROSE,
    });
    expect(roundOne.ok).toBe(true);
    if (!roundOne.ok) {
      throw new Error('fixture must render a round-1 handover');
    }
    const fixPrior: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-fix-prior', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'collected',
      briefDigest: simpleDeterministicHexDigest(roundOne.text + '\n' + FULL_MANIFEST_JSON),
      artifacts: { headCommit: COMMIT_A, commitsSinceBase: [COMMIT_A], collectedArtifactPaths: [], notes: 'present' },
    };
    await harness.attemptRepo.saveAttempt(fixPrior);
    harness.setProse(roundOne.text);
    await seedReviewFailure(harness, [blockerFinding()]);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(2, 1, 3),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(originalBriefOf(prose)).toBe(DEFAULT_PROSE);
    expect(prose).toContain('corepack yarn build');
  });

  it('v) refuses prepare-refused when the prior prose does not match its digest, placing nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    // The lane edited .lane/brief.md: the prose no longer matches the prior's
    // recorded digest, so the handover refuses and nothing is placed.
    harness.setProse('# tampered prose\n');

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-digest-mismatch',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
  });

  it('w) refuses prepare-refused when the prior prose read is null, placing nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    // The prior's `.lane/brief.md` is missing: the fix prepare refuses instead
    // of preparing with `originalBrief: null`.
    harness.setProse(null);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-unreadable',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused')).toBe(true);
  });

  it('x) refuses prepare-refused when the prior manifest read is null, placing nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    // The prior's frozen manifest is missing: the fix prepare refuses.
    harness.setManifest(null);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-unreadable',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
  });

  it('y) a throwing readBriefFile refuses the prepare and no exception escapes', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setBriefFileError('boom');

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-brief-read-failed',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'prepare-refused')).toBe(true);
  });

  it('z) round 2 whose prior prose has no original-brief marker refuses prepare-refused', async () => {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-prior'] }),
      [collectedAttempt()],
    );
    // The prior is a collected fix attempt whose prose has NO original-brief
    // marker; its digest still matches, so only the marker extraction refuses.
    const fixPrior: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-fix-prior', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'collected',
      briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + FULL_MANIFEST_JSON),
      artifacts: { headCommit: COMMIT_A, commitsSinceBase: [COMMIT_A], collectedArtifactPaths: [], notes: 'present' },
    };
    await harness.attemptRepo.saveAttempt(fixPrior);
    harness.setProse(DEFAULT_PROSE);
    await seedReviewFailure(harness, [blockerFinding()]);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(2, 1, 3),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-no-original-brief',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1', 'attempt-fix-prior']);
  });

  it('o2) after a cancelled fix attempt, the next prepare trusts the cancelled attempt\'s handover and recovers the original brief (KF-28)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);

    // a2 is prepared: its handover is placed over the shared worktree's brief files.
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const a2Id = (await harness.runRepo.get(RUN_ID))?.attemptIds[1];
    expect(typeof a2Id).toBe('string');
    const a2Handover = harness.briefRequests[0]!.proseMarkdown!;
    // The disk now holds a2's handover, not a1's frozen prose.
    harness.setProse(a2Handover);

    // a2's dispatch is refused and the recovery cancels it (KF-17).
    await admit(harness, a2Id as string);
    harness.setDispatchAnswer(async () => ({ outcome: 'refused', reason: 'refused by the example runner' }));
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    const parked = await harness.runRepo.get(RUN_ID);
    const saved = await harness.deps.runRepo.save(
      { ...parked!, parked: null, revision: parked!.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    await conduct(harness, 'fixing', LATER);
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'dispatch-pending' });
    expect(harness.cancelRequests).toEqual([{ attemptId: a2Id as string, nowIso: LATER }]);
    expect((await harness.attemptRepo.findAttemptById(a2Id as string))?.state).toBe('cancelled');

    // a3 prepares from the collected a1 even though the disk holds a2's
    // handover: its digest matches the cancelled a2's recorded `briefDigest`
    // and a2's `priorAttemptId` names the prior.
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 1, 3), result: 'completed', reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(2);
    expect(harness.fixRequests[1]?.priorAttemptId).toBe('attempt-example-1');
    // The placed prose carries the SAME original brief after the marker and the numbered finding.
    const a3Prose = harness.briefRequests[1]!.proseMarkdown!;
    expect(a3Prose.indexOf(ORIGINAL_BRIEF_MARKER)).toBeGreaterThan(-1);
    expect(originalBriefOf(a3Prose)).toBe(DEFAULT_PROSE);
    expect(a3Prose).toContain('[blocker] src/ex.ts:4 — blocks the acceptance check');
  });

  it('o3) a disk prose matching neither the prior\'s nor a cancelled attempt\'s digest still refuses (KF-28)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const a2Id = (await harness.runRepo.get(RUN_ID))?.attemptIds[1];
    expect(typeof a2Id).toBe('string');
    await admit(harness, a2Id as string);
    harness.setDispatchAnswer(async () => ({ outcome: 'refused', reason: 'refused by the example runner' }));
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    const parked = await harness.runRepo.get(RUN_ID);
    const saved = await harness.deps.runRepo.save(
      { ...parked!, parked: null, revision: parked!.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    await conduct(harness, 'fixing', LATER);
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'dispatch-pending' });
    expect((await harness.attemptRepo.findAttemptById(a2Id as string))?.state).toBe('cancelled');

    // The disk prose matches neither the prior's digest nor any cancelled fix
    // attempt's digest: the prepare refuses and places nothing.
    harness.setProse('# prose matching neither digest\n');
    const briefCount = harness.briefRequests.length;
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 1, 3), result: 'refused', reasonCode: 'prepare-refused',
      detail: 'prepare-brief-digest-mismatch',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.briefRequests).toHaveLength(briefCount);
  });

  it('o4) a cancelled fix attempt whose priorAttemptId is a different attempt is not trusted (KF-28)', async () => {
    // A well-formed handover (it carries the original-brief marker), so only the
    // priorAttemptId check can refuse it.
    const strayProse =
      '# a stray handover\n\n<!-- fleet:original-brief -->\n\n' +
      '## Original brief (task reference; the numbered items above take priority)\n\nexample stray original\n';
    const stray: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-stray', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-not-the-prior', numberedFixes: [] },
        1,
      ),
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(strayProse + '\n' + FULL_MANIFEST_JSON),
    };
    // The stray is one of the run's attempts, so the facts load it and only the
    // priorAttemptId check can refuse it.
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-stray'] }),
      [collectedAttempt(), stray],
    );
    harness.setProse(strayProse);
    await seedReviewFailure(harness, [blockerFinding()]);

    // The disk digest matches the stray cancelled attempt's, but its
    // `priorAttemptId` does not name the prior: the prepare refuses.
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 3), result: 'refused', reasonCode: 'prepare-refused',
      detail: 'prepare-brief-digest-mismatch',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('o5) a fix attempt whose collect was normalized-refused keeps its handover trusted for the next prepare', async () => {
    const harness = await refusedFixHarness('edit-only-diff-findings');

    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(2, 1, 3), result: 'completed', reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]?.priorAttemptId).toBe('attempt-example-1');
    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(originalBriefOf(prose)).toBe(DEFAULT_PROSE);
    expect(prose).toContain('[gate] edit-only-diff-findings');
  });

  it('o6) a fix attempt whose collect was not normalized-refused, or left no collect result, is not prepared over (KF-28)', async () => {
    for (const collectReason of ['collect-refused', null] as const) {
      const harness = await refusedFixHarness(collectReason);

      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'prior-not-ended' });
      expect(harness.fixRequests).toHaveLength(0);
      expect(harness.briefRequests).toHaveLength(0);
    }
  });

  it('o6b) a normalized-refused fix attempt whose on-disk handover is not its own still refuses the digest (KF-28)', async () => {
    const harness = await refusedFixHarness('edit-only-diff-findings');
    harness.setProse('# prose matching neither digest\n');

    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(2, 1, 3), result: 'refused', reasonCode: 'prepare-refused',
      detail: 'prepare-brief-digest-mismatch',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('o7) a cancelled fix attempt naming the prior with a matching digest is still trusted (KF-28)', async () => {
    const cancelled: AttemptRecord = {
      ...buildFixAttempt({ fixAttemptId: 'attempt-fix-cancelled', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] }, 0),
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(NORMALIZED_HANDOVER + '\n' + FULL_MANIFEST_JSON),
    };
    const harness = await makeHarness(runRecord({ attemptIds: ['attempt-example-1', 'attempt-fix-cancelled'] }), [collectedAttempt(), cancelled]);
    harness.setProse(NORMALIZED_HANDOVER);
    await seedReviewFailure(harness, [blockerFinding()]);

    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 1, 3), result: 'completed', reasonCode: 'prepared',
    });
    expect(originalBriefOf(harness.briefRequests[0]!.proseMarkdown!)).toBe(DEFAULT_PROSE);
  });
});

const NORMALIZED_HANDOVER =
  '# a handover over the prior brief\n\n<!-- fleet:original-brief -->\n\n' +
  '## Original brief (task reference; the numbered items above take priority)\n\n' + DEFAULT_PROSE;

/**
 * A round-1 fix attempt that wrote `NORMALIZED_HANDOVER` over the brief, then ended with no artifacts. Its
 * collect journal result is `collectReason` (null: no collect result). The run is `fixing`, so the next
 * advance prepares round 2.
 */
async function refusedFixHarness(collectReason: LaneRunResultReasonCode | null): Promise<Harness> {
  const refused: AttemptRecord = {
    ...buildFixAttempt({ fixAttemptId: 'attempt-fix-refused', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] }, 0),
    state: 'ended',
    briefDigest: simpleDeterministicHexDigest(NORMALIZED_HANDOVER + '\n' + FULL_MANIFEST_JSON),
  };
  const harness = await makeHarness(
    runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-refused'] }),
    [collectedAttempt(), refused],
  );
  harness.setProse(NORMALIZED_HANDOVER);
  await conduct(harness, 'fixing', NOW);
  const dispatch = attemptStepKey('dispatch', 1, 0, 2);
  await appendIntent(harness, dispatch, 'attempt-fix-refused', NOW);
  await appendResult(harness, dispatch, 'completed', 'dispatch-started', NOW);
  if (collectReason !== null) {
    const collect = attemptStepKey('collect', 1, 0, 2);
    await appendIntent(harness, collect, null, NOW);
    await appendResult(harness, collect, 'refused', collectReason, NOW);
  }
  return harness;
}

/** The newer base of the later attempt: neither the first attempt's base nor any collected head. */
const LATER_BASE = '2'.repeat(40);

/** A second, later attempt with its own base and head (the run's prior with artifacts). */
function laterCollectedAttempt(): AttemptRecord {
  const handoverProse = `# Handover\n\n1. fix the thing\n\n${ORIGINAL_BRIEF_MARKER}\n\n## Original brief (task reference; the numbered items above take priority)\n\n${DEFAULT_PROSE}`;
  return {
    ...collectedAttempt('1'.repeat(40)),
    id: 'attempt-example-2',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: 'attempt-example-1',
    baseCommit: LATER_BASE,
    briefDigest: simpleDeterministicHexDigest(handoverProse + '\n' + FULL_MANIFEST_JSON),
  };
}

describe('AdvanceLaneRunUseCase fix-round prepare scopes review findings (KF-33a)', () => {
  it('a) an in-scope blocker is still a numbered handover item (changed set contains its file)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — blocks the acceptance check',
    ]);
    expect(harness.changedPathReads).toEqual([
      { worktreePath: WORKTREE, baseCommit: COMMIT_A, headCommit: COMMIT_A, recordedHost: CONDUCTED_RUNNER },
    ]);
  });

  it('a2) a finding using the absolute worktree spelling of a changed file is handed over', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      {
        findingId: 'finding-9',
        severity: 'major' as const,
        summary: 'blocks the acceptance check',
        filePath: WORKTREE + '/src/ex.ts',
        line: 4,
      },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual([
      // PF1: the absolute worktree spelling is normalised to the
      // repository-relative path before the brief renders.
      '[major] src/ex.ts:4 — blocks the acceptance check',
    ]);
  });

  it('b) an out-of-scope major is not in the handover, the in-scope finding beside it still is', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-9', severity: 'major' as const, summary: 'blocks the acceptance check', filePath: 'src/other.ts', line: 9 },
      blockerFinding(),
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — blocks the acceptance check',
    ]);
  });

  it('b3) a major on an owned file the lane left unchanged is handed over, one on a file it does not own is not', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()], { ownedPaths: ['src/ex.ts', 'src/outside.ts'] });
    await seedReviewFailure(harness, [
      { findingId: 'finding-8', severity: 'major' as const, summary: 'the command is not registered', filePath: 'src/outside.ts', line: 44 },
      { findingId: 'finding-9', severity: 'major' as const, summary: 'blocks the acceptance check', filePath: 'src/other.ts', line: 9 },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual(['[major] src/outside.ts:44 — the command is not registered']);
  });

  it('c) a finding with no filePath stays in the handover', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-9', severity: 'major' as const, summary: 'blocks the acceptance check', filePath: null, line: null },
    ]);
    harness.setChangedPaths([]);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual([
      '[major]  — blocks the acceptance check',
    ]);
  });

  it('d) readChangedPaths returning null, throwing, or absent keeps every finding (today\'s behaviour)', async () => {
    const findings = [blockerFinding(), { findingId: 'finding-9', severity: 'major' as const, summary: 'blocks the acceptance check', filePath: 'src/other.ts', line: 9 }];
    for (const scenario of ['null', 'throwing', 'absent'] as const) {
      const harness = await makeHarness(runRecord(), [collectedAttempt()]);
      await seedReviewFailure(harness, findings);
      if (scenario === 'null') {
        harness.setChangedPaths(null);
      } else if (scenario === 'throwing') {
        harness.setChangedPathsError('unreadable');
      } else {
        delete (harness.deps.artifactPort as Record<string, unknown>).readChangedPaths;
      }

      expect(await advance(harness)).toEqual({
        outcome: 'acted',
        step: 'prepare',
        key: prepareKey(1, 0, 2),
        result: 'completed',
        reasonCode: 'prepared',
      });
      expect(harness.fixRequests[0]?.numberedFixes).toEqual([
        '[blocker] src/ex.ts:4 — blocks the acceptance check',
        '[major] src/other.ts:9 — blocks the acceptance check',
      ]);
    }
  });

  it('e) every finding out of scope refuses no-in-scope-findings and prepares no fix attempt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-9', severity: 'major' as const, summary: 'blocks the acceptance check', filePath: 'src/other.ts', line: 9 },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'no-in-scope-findings',
    });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.attemptIds).toEqual(['attempt-example-1']);
  });

  it('f) the call uses the prior\'s own baseCommit, the prior\'s head and the prior\'s recorded host', async () => {
    const harness = await makeHarness(runRecord({ attemptIds: ['attempt-example-1', 'attempt-example-2'] }), [
      collectedAttempt(),
      laterCollectedAttempt(),
    ]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setChangedPaths(['src/ex.ts']);
    // The prior is a fix attempt, so its frozen prose is a handover whose
    // original-brief section is the only trusted source of the round-2 text.
    harness.setProse(
      `# Handover\n\n1. fix the thing\n\n${ORIGINAL_BRIEF_MARKER}\n\n## Original brief (task reference; the numbered items above take priority)\n\n${DEFAULT_PROSE}`,
    );

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 3),
      result: 'completed',
      reasonCode: 'prepared',
    });
    // The base is the prior's own baseCommit (never the first attempt's, which
    // is older here), the head is the prior's collected head, and the host is
    // the prior's recorded runner.
    expect(harness.changedPathReads).toEqual([
      { worktreePath: WORKTREE, baseCommit: LATER_BASE, headCommit: '1'.repeat(40), recordedHost: CONDUCTED_RUNNER },
    ]);
    expect(harness.fixRequests[0]?.priorAttemptId).toBe('attempt-example-2');
  });
});

describe('AdvanceLaneRunUseCase fix-round prepare refusal details (MX7)', () => {
  /** The detail of the prepare key's single result entry, after one advance. */
  async function refusedPrepareDetailOf(harness: Harness): Promise<string | null> {
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', result: 'refused', reasonCode: 'prepare-refused' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter(
      (entry) => entry.kind === 'result' && entry.key === (result as { key: string }).key,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'refused', reasonCode: 'prepare-refused' });
    return (results[0]!.detail as string | null) ?? null;
  }

  it('AR1 without changed paths fails closed: the fix prepare hands the minor-only brief-check receipt behind the review-findings rejection', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    // The MX7 journal: the GB1 minor-only brief-check pass, the code-review
    // pass, then the accept rejected with the review-findings detail.
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
    // The brief-check receipt is failed with one minor finding — the
    // unresolved finding the acceptance rejection named.
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'minor', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
        ],
      },
    }));

    // no changed paths: summaries carry no disposition, so the walk refuses instead of guessing scope
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-scope-unavailable');
  });


  it('prepare-round-out-of-range: a round-3 prepare decision refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const ctx: AdvanceStepContext = { deps: harness.deps };
    const request: AdvanceLaneRunRequest = {
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    };
    // The key's round part only goes up to 2, so a round-3 decision carries
    // the round-2 key shape; the refusal is journalled under that key.
    const outOfRangeKey = prepareKey(2, 0, 2);
    const decision = {
      kind: 'act' as const,
      step: 'prepare' as const,
      key: outOfRangeKey,
      round: 3,
      seatIndex: 0,
      head12: null,
      retry: null,
    };
    const refuse = async (reasonCode: LaneRunResultReasonCode, detail: string | null = null) => {
      const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
      expect(intentRefusal).toBeNull();
      const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail);
      expect(resultRefusal).toBeNull();
      return {
        outcome: 'acted' as const,
        step: decision.step,
        key: decision.key,
        result: 'refused' as const,
        reasonCode,
        ...(detail ? { detail } : {}),
      };
    };
    const gathered = { facts: { state: 'fixing' } } as unknown as GatheredLaneRunFacts;
    const record = (await harness.runRepo.get(RUN_ID))!;
    const result = await performFixPrepare(ctx, record, gathered, decision, request, refuse);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: outOfRangeKey,
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-round-out-of-range',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === outOfRangeKey);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      outcome: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-round-out-of-range',
    });
  });

  it('prepare-no-head: a prior whose head is not a commit id refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [
      { ...collectedAttempt(), artifacts: { headCommit: 'not-a-commit', commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' } },
    ]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-head');
  });

  it('prepare-no-failure-source: a fixing run with no failure entry refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'fixing', NOW);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-failure-source');
  });

  it('prepare-no-review-findings: a review-findings rejection with no receipt carrying findings refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    await appendIntent(harness, briefKey, 'review-' + harness.deps.newUlid(), NOW);
    await appendResult(harness, briefKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
    harness.setChangedPaths(['src/ex.ts']);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-review-findings');
  });

  it('the newest failed receipt is all out of scope and an older one has an in-scope finding: the prepare refuses no-in-scope-findings', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    const codeRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, codeKey, codeRequestId, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-failed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');

    harness.setChangedPaths(['src/ex.ts']);
    harness.setFindReceiptAnswer(async (request) => {
      if (request.requestId === codeRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + codeRequestId,
            requestId: codeRequestId,
            kind: 'code-review',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'failed',
            findings: [
              { findingId: 'finding-out-1', severity: 'blocker', summary: 'already marked out of scope', filePath: 'src/ex.ts', line: 4, state: 'out-of-scope' },
              { findingId: 'finding-out-2', severity: 'major', summary: 'path not changed', filePath: 'src/other.ts', line: 10 },
            ],
          },
        };
      }
      if (request.requestId === briefRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + briefRequestId,
            requestId: briefRequestId,
            kind: 'brief-check',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'failed',
            findings: [
              { findingId: 'finding-in-1', severity: 'minor', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
            ],
          },
        };
      }
      return { outcome: 'not-found' };
    });

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'no-in-scope-findings',
    });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('a newer passed receipt with only out-of-scope findings does not decide: the older failed receipt with an in-scope finding is handed over', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    const codeRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, codeKey, codeRequestId, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');

    harness.setChangedPaths(['src/ex.ts']);
    harness.setFindReceiptAnswer(async (request) => {
      if (request.requestId === codeRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + codeRequestId,
            requestId: codeRequestId,
            kind: 'code-review',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'passed',
            findings: [
              { findingId: 'finding-pass-out', severity: 'minor', summary: 'path not changed', filePath: 'src/other.ts', line: 10 },
            ],
          },
        };
      }
      if (request.requestId === briefRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + briefRequestId,
            requestId: briefRequestId,
            kind: 'brief-check',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'failed',
            findings: [
              { findingId: 'finding-in-1', severity: 'major', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
            ],
          },
        };
      }
      return { outcome: 'not-found' };
    });

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — tighten the guard']);
  });

  it('hands over the minors of the failed review behind a rejected acceptance', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, codeKey, null, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-passed', NOW);
    await appendIntent(harness, acceptKeyAt(HEAD12_A), null, NOW);
    await appendResult(harness, acceptKeyAt(HEAD12_A), 'completed', 'acceptance-rejected', NOW, 'review-findings');

    harness.setChangedPaths(['src/ex.ts']);
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'major', summary: 'tighten the guard', filePath: 'src/ex.ts', line: 4 },
          minorFinding(),
        ],
      },
    }));

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — tighten the guard']);
    expect(harness.briefRequests[0]!.proseMarkdown).toContain('- [minor] src/ex.ts:30 — a small remark');
  });

  it('no failed receipt has an in-scope finding: the prepare refuses no-in-scope-findings', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await conduct(harness, 'accepting', NOW);
    const briefKey = reviewKey('brief-check', 0, HEAD12_A);
    const briefRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, briefKey, briefRequestId, NOW);
    await appendResult(harness, briefKey, 'completed', 'review-passed', NOW, 'minor-only-findings');
    const codeKey = reviewKey('code-review', 0, HEAD12_A);
    const codeRequestId = 'review-' + harness.deps.newUlid();
    await appendIntent(harness, codeKey, codeRequestId, NOW);
    await appendResult(harness, codeKey, 'completed', 'review-failed', NOW);
    const acceptKey = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, acceptKey, null, NOW);
    await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');

    harness.setChangedPaths(['src/ex.ts']);
    harness.setFindReceiptAnswer(async (request) => {
      if (request.requestId === codeRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + codeRequestId,
            requestId: codeRequestId,
            kind: 'code-review',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'failed',
            findings: [
              { findingId: 'finding-code-out', severity: 'blocker', summary: 'path not changed', filePath: 'src/other.ts', line: 10 },
            ],
          },
        };
      }
      if (request.requestId === briefRequestId) {
        return {
          outcome: 'found',
          receipt: {
            receiptId: 'rcpt-' + briefRequestId,
            requestId: briefRequestId,
            kind: 'brief-check',
            reviewerModel: 'review-model-1',
            candidateHeadSha: COMMIT_A,
            verdict: 'failed',
            findings: [
              { findingId: 'finding-brief-out', severity: 'minor', summary: 'already out of scope', filePath: 'src/ex.ts', line: 4, state: 'out-of-scope' },
            ],
          },
        };
      }
      return { outcome: 'not-found' };
    });

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'no-in-scope-findings',
    });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('prepare-no-review-request: a review failure whose intent has no minted request id refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const key = reviewKey('code-review', 0, HEAD12_A);
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'completed', 'review-failed', NOW);
    await conduct(harness, 'fixing', NOW);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-review-request');
  });

  it('prepare-review-receipt-unavailable: a review receipt the port cannot find refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFindReceiptAnswer(async () => ({ outcome: 'not-found' }));
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-review-receipt-unavailable');
  });

  it('a fix attempt that added no commit still finds the receipt filed under the attempt that was latest at review time', async () => {
    const first = collectedAttempt();
    const second: AttemptRecord = { ...first, id: 'attempt-example-2' };
    const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
    await seedReviewFailure(harness, [blockerFinding()]);
    const seen: string[] = [];
    harness.setFindReceiptAnswer(async (request) => {
      seen.push(request.attemptId);
      return request.attemptId === first.id
        ? {
            outcome: 'found',
            receipt: {
              receiptId: 'rcpt-' + request.requestId,
              requestId: request.requestId,
              kind: 'code-review',
              reviewerModel: 'review-model-1',
              candidateHeadSha: COMMIT_A,
              verdict: 'failed',
              findings: [blockerFinding()],
            },
          }
        : { outcome: 'not-found' };
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(seen).toEqual(['attempt-example-2', 'attempt-example-1']);
  });

  it('never takes a receipt from an attempt that collected a different head', async () => {
    const first = collectedAttempt();
    const base = collectedAttempt('b'.repeat(40));
    const second: AttemptRecord = { ...base, id: 'attempt-example-2' };
    const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
    await seedReviewFailure(harness, [blockerFinding()]);
    const seen: string[] = [];
    harness.setFindReceiptAnswer(async (request) => {
      seen.push(request.attemptId);
      return { outcome: 'not-found' };
    });
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-review-receipt-unavailable');
    expect(seen).toEqual(['attempt-example-2']);
  });

  describe('same-head attempts (receipt owners)', () => {
    const majorReceipt = (request: FindReviewReceiptRequest, summary: string): FindReviewReceiptResult => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId + '-' + request.attemptId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [{ findingId: 'finding-1', severity: 'major', summary, filePath: 'src/ex.ts', line: 4 }],
      },
    });

    async function acceptHeadHarness(attempts: readonly AttemptRecord[]): Promise<Harness> {
      const harness = await makeHarness({ ...runRecord(), attemptIds: attempts.map((a) => a.id) }, attempts);
      await conduct(harness, 'accepting', NOW);
      const briefKey = reviewKey('brief-check', 0, HEAD12_A);
      await appendIntent(harness, briefKey, 'review-' + harness.deps.newUlid(), NOW);
      await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
      const acceptKey = acceptKeyAt(HEAD12_A);
      await appendIntent(harness, acceptKey, null, NOW);
      await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
      harness.setChangedPaths(['src/ex.ts']);
      expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
      return harness;
    }

    const twoAttempts = (): [AttemptRecord, AttemptRecord] => {
      const first = collectedAttempt();
      return [first, { ...first, id: 'attempt-example-2' }];
    };

    it('accept-head walk: receipts under both attempts, the newest attempt (the prior) wins', async () => {
      const [first, second] = twoAttempts();
      const harness = await acceptHeadHarness([first, second]);
      harness.setFindReceiptAnswer(async (request) =>
        majorReceipt(request, request.attemptId === second.id ? 'newest owner' : 'older owner'),
      );
      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — newest owner']);
    });

    it('accept-head walk: the older owner holds the exact receipt', async () => {
      const [first, second] = twoAttempts();
      const harness = await acceptHeadHarness([first, second]);
      harness.setFindReceiptAnswer(async (request) =>
        request.attemptId === first.id ? majorReceipt(request, 'older owner') : { outcome: 'not-found' },
      );
      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[major] src/ex.ts:4 — older owner']);
    });

    it('accept-head walk: a missing exact receipt never falls back to a superseded review of an older owner', async () => {
      const [first, second] = twoAttempts();
      const harness = await acceptHeadHarness([first, second]);
      harness.setFindReceiptAnswer(async () => ({ outcome: 'not-found' }));
      const kindOwners: string[] = [];
      harness.setFindLatestReceiptAnswer(async (request) => {
        kindOwners.push(request.attemptId);
        return request.attemptId === first.id
          ? {
              outcome: 'found' as const,
              receipt: {
                receiptId: 'rcpt-old',
                requestId: null,
                kind: 'brief-check' as const,
                reviewerModel: 'review-model-1',
                candidateHeadSha: COMMIT_A,
                verdict: 'failed' as const,
                findings: [{ findingId: 'finding-1', severity: 'major' as const, summary: 'superseded', filePath: 'src/ex.ts', line: 4 }],
              },
            }
          : { outcome: 'not-found' as const };
      });
      expect(await advance(harness)).toMatchObject({ result: 'refused', reasonCode: 'prepare-refused', detail: 'prepare-no-review-findings' });
      expect(kindOwners).toEqual([second.id]);
      expect(harness.fixRequests).toHaveLength(0);
    });

    it('accept-head walk: when the prior holds the receipt exactly one lookup happens', async () => {
      const [first, second] = twoAttempts();
      const harness = await acceptHeadHarness([first, second]);
      const seen: string[] = [];
      harness.setFindReceiptAnswer(async (request) => {
        seen.push(request.attemptId);
        return majorReceipt(request, 'newest owner');
      });
      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(seen).toEqual([second.id]);
    });

    it('a different head between same-head attempts (X, Y, X) is never an owner', async () => {
      const x1 = collectedAttempt();
      const y = { ...collectedAttempt('b'.repeat(40)), id: 'attempt-example-2' };
      const x2 = { ...x1, id: 'attempt-example-3' };
      const harness = await acceptHeadHarness([x1, y, x2]);
      const seen: string[] = [];
      harness.setFindReceiptAnswer(async (request) => {
        seen.push(request.attemptId);
        return { outcome: 'not-found' };
      });
      await advance(harness);
      expect(seen).toEqual([x2.id]);
    });

    it('an attempt with no record (unknown head) between same-head attempts breaks the chain', async () => {
      const x1 = collectedAttempt();
      const x2 = { ...x1, id: 'attempt-example-3' };
      const harness = await makeHarness(
        { ...runRecord(), attemptIds: [x1.id, 'attempt-example-missing', x2.id] },
        [x1, x2],
      );
      await conduct(harness, 'accepting', NOW);
      const briefKey = reviewKey('brief-check', 0, HEAD12_A);
      await appendIntent(harness, briefKey, 'review-' + harness.deps.newUlid(), NOW);
      await appendResult(harness, briefKey, 'completed', 'review-failed', NOW);
      const acceptKey = acceptKeyAt(HEAD12_A);
      await appendIntent(harness, acceptKey, null, NOW);
      await appendResult(harness, acceptKey, 'completed', 'acceptance-rejected', NOW, 'review-findings');
      harness.setChangedPaths(['src/ex.ts']);
      expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
      const seen: string[] = [];
      harness.setFindReceiptAnswer(async (request) => {
        seen.push(request.attemptId);
        return { outcome: 'not-found' };
      });
      await advance(harness);
      expect(seen).toEqual([x2.id]);
    });

    it('gate walk: the receipt filed under an older same-head attempt is carried beside the gate deltas', async () => {
      const [first, second] = twoAttempts();
      const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
      await seedReviewFailure(harness, [blockerFinding()], 'brief-check');
      const seen: string[] = [];
      harness.setFindReceiptAnswer(async (request) => {
        seen.push(request.attemptId);
        return request.attemptId === first.id ? majorReceipt(request, 'older owner') : { outcome: 'not-found' };
      });
      await seedGateFailure(harness);
      await harness.executionJournal.appendJournalEntry({
        id: second.id + ':accept:' + COMMIT_A + ':0',
        attemptId: second.id,
        workOrderId: 'wo-example-1',
        action: 'accept',
        baseCommit: COMMIT_A,
        recordedAtIso: NOW,
        status: 'completed',
        sessionId: null,
        detail: JSON.stringify({ predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 10, detail: 'x' }),
      });
      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(seen).toEqual([second.id, first.id]);
      expect(harness.fixRequests[0]!.numberedFixes).toEqual([
        '[major] src/ex.ts:4 — older owner',
        '[gate] command 1 — fail, exit 1',
      ]);
    });

    it('gate walk: when the prior holds the receipt exactly one lookup happens', async () => {
      const [first, second] = twoAttempts();
      const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
      await seedReviewFailure(harness, [blockerFinding()], 'brief-check');
      const seen: string[] = [];
      harness.setFindReceiptAnswer(async (request) => {
        seen.push(request.attemptId);
        return majorReceipt(request, 'newest owner');
      });
      await seedGateFailure(harness);
      await harness.executionJournal.appendJournalEntry({
        id: second.id + ':accept:' + COMMIT_A + ':0',
        attemptId: second.id,
        workOrderId: 'wo-example-1',
        action: 'accept',
        baseCommit: COMMIT_A,
        recordedAtIso: NOW,
        status: 'completed',
        sessionId: null,
        detail: JSON.stringify({ predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 10, detail: 'x' }),
      });
      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(seen).toEqual([second.id]);
    });
  });

  it('prepare-no-brief-package: a prior without a brief package path refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [{ ...collectedAttempt(), briefPackagePath: null }]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-brief-package');
  });

  it('prepare-no-recorded-host: a prior without a recorded host refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [{ ...collectedAttempt(), runner: null }]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-recorded-host');
  });

  it('prepare-brief-read-failed: a throwing brief read refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setBriefFileError('boom');
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-brief-read-failed');
  });

  it('prepare-brief-unreadable: a missing prose read refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setProse(null);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-brief-unreadable');
  });

  it('prepare-brief-digest-mismatch: untrusted on-disk prose refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setProse('# tampered prose\n');
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-brief-digest-mismatch');
  });

  it('prepare-manifest-unreadable: a trusted disk state whose manifest is not a JSON object refuses with its own token', async () => {
    const manifestJson = '"not an object"';
    const proseText = '# handover on disk\n';
    const cancelled: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-cancelled', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(proseText + '\n' + manifestJson),
    };
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-cancelled'] }),
      [collectedAttempt(), cancelled],
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setProse(proseText);
    harness.setManifest(manifestJson);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-manifest-unreadable');
  });

  it('prepare-gate-journal-unreadable: an unreadable gate journal refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);
    // Driven through performFixPrepare directly: the unreadable journal must
    // be caught INSIDE the prepare, never escaping the advance.
    (
      harness.executionJournal as unknown as { listJournalEntriesForAttempt: () => Promise<never> }
    ).listJournalEntriesForAttempt = async () => {
      throw new Error('unreadable');
    };
    const ctx: AdvanceStepContext = { deps: harness.deps };
    const request: AdvanceLaneRunRequest = {
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    };
    const decision = {
      kind: 'act' as const,
      step: 'prepare' as const,
      key: prepareKey(1, 0, 2),
      round: 1,
      seatIndex: 0,
      head12: null,
      retry: null,
    };
    const refuse = async (reasonCode: LaneRunResultReasonCode, detail: string | null = null) => {
      const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
      expect(intentRefusal).toBeNull();
      const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail);
      expect(resultRefusal).toBeNull();
      return {
        outcome: 'acted' as const,
        step: decision.step,
        key: decision.key,
        result: 'refused' as const,
        reasonCode,
        ...(detail ? { detail } : {}),
      };
    };
    const gathered = { facts: { state: 'fixing' }, attemptRecords: [collectedAttempt()] } as unknown as GatheredLaneRunFacts;
    const record = (await harness.runRepo.get(RUN_ID))!;
    const result = await performFixPrepare(ctx, record, gathered, decision, request, refuse);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-gate-journal-unreadable',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === prepareKey(1, 0, 2));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      outcome: 'refused',
      reasonCode: 'prepare-refused',
      detail: 'prepare-gate-journal-unreadable',
    });
  });

  it('prepare-no-gate-checks: a gate-failed with no failed check refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-no-gate-checks');
  });

  it('prepare-acceptance-spec-invalid: a frozen manifest without a usable acceptance spec refuses with its own token', async () => {
    // A tampered manifest cannot reach the spec check (the digest refuses
    // first), so the trusted cancelled-handover path carries the incomplete
    // manifest onto the disk.
    const manifestJson = JSON.stringify({ stepLimit: 100 });
    const cancelled: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-cancelled', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + manifestJson),
    };
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-cancelled'] }),
      [collectedAttempt(), cancelled],
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setManifest(manifestJson);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-acceptance-spec-invalid');
  });

  it('prepare-no-original-brief: a fix prior whose prose has no original-brief marker refuses with its own token', async () => {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-prior'] }),
      [collectedAttempt()],
    );
    const fixPrior: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-fix-prior', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'collected',
      briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + FULL_MANIFEST_JSON),
      artifacts: { headCommit: COMMIT_A, commitsSinceBase: [COMMIT_A], collectedArtifactPaths: [], notes: 'present' },
    };
    await harness.attemptRepo.saveAttempt(fixPrior);
    await seedReviewFailure(harness, [blockerFinding()]);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(2, 1, 3), result: 'refused', reasonCode: 'prepare-refused' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === prepareKey(2, 1, 3));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'refused', reasonCode: 'prepare-refused', detail: 'prepare-no-original-brief' });
  });

  it('prepare-nothing-to-fix: a receipt with only nit findings refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-1', severity: 'nit', summary: 'nit only', filePath: 'src/ex.ts', line: 4 },
    ]);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-nothing-to-fix');
  });

  it('prepare-handover-invalid-finding-path: a major finding escaping the worktree reports the real render refusal (PF1)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      { findingId: 'finding-1', severity: 'major', summary: 'escapes the worktree', filePath: '../escape.ts', line: 4 },
    ]);
    harness.setChangedPaths(['../escape.ts']);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-handover-invalid-finding-path');
  });

  it('a major finding on a Nitro dynamic-route path prepares (PF1)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [
      {
        findingId: 'finding-1',
        severity: 'major',
        summary: 'validate the route input',
        filePath: 'apps/api/server/routes/v1/threads/[id]/permissions/index.post.ts',
        line: 30,
      },
    ]);
    harness.setChangedPaths(['apps/api/server/routes/v1/threads/[id]/permissions/index.post.ts']);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]!.numberedFixes).toEqual([
      '[major] apps/api/server/routes/v1/threads/[id]/permissions/index.post.ts:30 — validate the route input',
    ]);
  });

  it('prepare-brief-request-incomplete: a manifest missing a required request field refuses with its own token', async () => {
    // A tampered manifest cannot reach the brief request (the digest refuses
    // first), so the trusted cancelled-handover path carries the incomplete
    // manifest onto the disk, with a handover prose the original brief is
    // extracted from.
    const manifest = JSON.parse(FULL_MANIFEST_JSON) as Record<string, unknown>;
    delete manifest.repository;
    const manifestJson = JSON.stringify(manifest);
    const handoverProse =
      '# Handover\n\n1. fix the thing\n\n' +
      `${ORIGINAL_BRIEF_MARKER}\n\n## Original brief (task reference; the numbered items above take priority)\n\n${DEFAULT_PROSE}`;
    const cancelled: AttemptRecord = {
      ...buildFixAttempt(
        { fixAttemptId: 'attempt-cancelled', workOrderId: 'wo-example-1', priorAttemptId: 'attempt-example-1', numberedFixes: [] },
        0,
      ),
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(handoverProse + '\n' + manifestJson),
    };
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-cancelled'] }),
      [collectedAttempt(), cancelled],
    );
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setProse(handoverProse);
    harness.setManifest(manifestJson);
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-brief-request-incomplete');
  });

  it('prepare-brief-rejected: a rejected brief placement refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setBriefAnswer(async () => ({ outcome: 'rejected', reason: 'example' }));
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-brief-rejected');
  });

  it('prepare-fix-refused: a refused fix attempt port refuses with its own token', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFixAnswer(async () => ({ outcome: 'refused', reason: 'example' }));
    expect(await refusedPrepareDetailOf(harness)).toBe('prepare-fix-refused');
  });
});

describe('AdvanceLaneRunUseCase dispatch seat override (KF-18)', () => {
  it('q) a fix attempt dispatches on its own fix seat through a seat override (KF-18)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    // The fix port selects the plan's fix seat (`fx-1` / `fix-model-1` at
    // index 0, per the fixture plan): the override names that seat and the
    // dispatch would be refused on the seat binding without it.
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', result: 'completed', reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toEqual({
      model: 'fix-model-1',
      seatTool: 'opencode',
      reason: 'fix seat fx-1',
      setBy: 'conductor',
      expiresAtIso: new Date(Date.parse(LATER) + 2700 * 1000).toISOString(),
    });
  });

  it('q1) a fix seat with no variant dispatches with variant default when the assignment sets one (KF-26)', async () => {
    // The prior's recorded digest seals the frozen manifest, so the variant
    // assignment is baked into the prior before the harness reads it back.
    const manifestWithVariant = JSON.parse(FULL_MANIFEST_JSON) as Record<string, unknown>;
    (manifestWithVariant['modelAssignment'] as Record<string, unknown>)['variant'] = 'low';
    const manifestWithVariantJson = JSON.stringify(manifestWithVariant);
    const prior = {
      ...collectedAttempt(),
      briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + manifestWithVariantJson),
    };
    const harness = await makeHarness(runRecord(), [prior]);
    harness.setManifest(manifestWithVariantJson);
    await prepareAndDispatchFixWith(harness, {});
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toMatchObject({
      model: 'fix-model-1',
      variant: 'default',
      reason: 'fix seat fx-1',
      setBy: 'conductor',
    });
  });

  it('q2) a fix seat with its own variant dispatches with that variant (KF-26)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const variantPlan = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'fix-model-1', tool: 'opencode', variant: 'low' }],
      review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
    };
    await prepareAndDispatchFixWith(harness, {
      seatPlan: variantPlan,
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fx-1',
        model: 'fix-model-1',
        tool: 'opencode',
        variant: 'low',
        agent: null,
      },
    });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toMatchObject({
      model: 'fix-model-1',
      variant: 'low',
      reason: 'fix seat fx-1',
      setBy: 'conductor',
    });
  });

  it('r) an initial pivot attempt still dispatches with the seat-plan pivot override (KF-18)', async () => {
    const pivotAttempt: AttemptRecord = {
      ...collectedAttempt(),
      id: 'attempt-example-2',
      priorAttemptId: 'attempt-example-1',
      state: 'intent-recorded',
      completionReceipt: null,
      artifacts: null,
    };
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-example-2'] }),
      [collectedAttempt(), pivotAttempt],
    );
    await admit(harness, 'attempt-example-2');
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', result: 'completed', reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toMatchObject({
      model: 'model-example-1',
      reason: 'seat-plan pivot to fp-1',
      setBy: 'conductor',
    });
    // A pivot (initial attempt) is unchanged: no variant override is added.
    expect(harness.dispatchRequests[0]?.seatOverride?.variant).toBeUndefined();
  });

  it('s) a first attempt dispatches without a seat override (KF-18)', async () => {
    const firstAttempt: AttemptRecord = {
      ...collectedAttempt(),
      state: 'intent-recorded',
      completionReceipt: null,
      artifacts: null,
    };
    const harness = await makeHarness(runRecord(), [firstAttempt]);
    await admit(harness, 'attempt-example-1');
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', result: 'completed', reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toBeUndefined();
  });

  /** Seed a review failure, prepare a fix attempt carrying `overrides` on its record, and dispatch it. */
  async function prepareAndDispatchFixWith(harness: Harness, overrides: Partial<AttemptRecord>): Promise<void> {
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFixAnswer(async (request) => ({
      outcome: 'prepared',
      attempt: { ...buildFixAttempt(request, 0), ...overrides },
    }));
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', result: 'completed', reasonCode: 'dispatch-started',
    });
  }

  /** Seed a review failure, prepare a fix attempt carrying `overrides`, and expect its dispatch to park unsent. */
  async function prepareAndRefuseFixWith(harness: Harness, overrides: Partial<AttemptRecord>, detail: string): Promise<void> {
    await seedReviewFailure(harness, [blockerFinding()]);
    harness.setFixAnswer(async (request) => ({
      outcome: 'prepared',
      attempt: { ...buildFixAttempt(request, 0), ...overrides },
    }));
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const afterPrepare = await harness.runRepo.get(RUN_ID);
    const fixAttemptId = afterPrepare?.attemptIds[1];
    expect(typeof fixAttemptId).toBe('string');
    await admit(harness, fixAttemptId as string);
    await advance(harness);
    expect(harness.dispatchRequests).toHaveLength(0);
    const parked = await harness.runRepo.get(RUN_ID);
    expect(parked?.parked).toMatchObject({ reason: 'step-refused', qualifier: 'dispatch' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const refused = entries.find((entry) => entry.kind === 'result' && entry.outcome === 'refused');
    expect(refused).toMatchObject({ reasonCode: 'dispatch-refused', detail });
  }

  it('t) a fix selection naming a seat id outside the frozen plan parks unsent (KF-18)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await prepareAndRefuseFixWith(harness, {
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fx-example',
        model: 'example-provider/fix-model',
        tool: 'opencode',
        variant: 'low',
        agent: 'lane-fix',
      },
    }, 'seat-not-in-plan');
  });

  it('u) a fix selection whose model differs from its frozen-plan seat parks unsent (KF-18)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await prepareAndRefuseFixWith(harness, {
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fx-1',
        model: 'different-model',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
    }, 'seat-not-in-plan');
  });

  it('v) a fix selection with no frozen plan to check it against parks unsent (KF-18)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await prepareAndRefuseFixWith(harness, { seatPlan: null }, 'seat-not-in-plan');
  });

  it('w) a fix attempt without a seat selection keeps no override (KF-18)', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await prepareAndDispatchFixWith(harness, { seatSelection: null });
    expect(harness.dispatchRequests[0]?.seatOverride).toBeUndefined();
  });
});

describe('fixSeatForDispatch names a fix seat only when an override can express it (KF-18)', () => {
  const FIX_PLAN = {
    version: 1 as const,
    'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode', agent: 'lane' }],
    fix: [
      { id: 'fx-a', model: 'fix-model-a', tool: 'opencode', agent: 'lane-fix', variant: 'low' },
      { id: 'fx-b', model: 'fix-model-b', tool: 'agy' },
      { id: 'fx-c', model: 'fix-model-c', tool: 'opencode' },
    ],
    review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
  };
  function fixAttempt(seatIndex: number): AttemptRecord {
    const seat = FIX_PLAN.fix[seatIndex]!;
    return {
      ...collectedAttempt(),
      kind: 'fix',
      seatPlan: FIX_PLAN,
      seatSelection: {
        role: 'fix',
        seatIndex,
        seatId: seat.id,
        model: seat.model,
        tool: seat.tool,
        variant: 'variant' in seat ? (seat.variant as string) : null,
        agent: 'agent' in seat ? (seat.agent as string) : null,
      },
    } as AttemptRecord;
  }
  const manifest = (assignment: Record<string, unknown>) => ({ modelAssignment: assignment });

  it('names a plan seat whose tool, agent and variant the override can carry', () => {
    expect(fixSeatForDispatch(fixAttempt(0), manifest({ model: 'model-example-1', agent: 'lane' }))).toMatchObject({
      kind: 'seat',
    });
  });
  it('names a plain agy fix seat on another tool and refuses one naming an agent or a variant', () => {
    expect(fixSeatForDispatch(fixAttempt(1), manifest({ model: 'model-example-1' }))).toMatchObject({ kind: 'seat' });
    for (const named of [{ agent: 'lane' }, { variant: 'high' }]) {
      const attempt = fixAttempt(1);
      const plan = { ...FIX_PLAN, fix: FIX_PLAN.fix.map((seat, index) => (index === 1 ? { ...seat, ...named } : seat)) };
      const withField = {
        ...attempt, seatPlan: plan, seatSelection: { ...attempt.seatSelection!, ...named },
      } as AttemptRecord;
      expect(fixSeatForDispatch(withField, manifest({ model: 'model-example-1' }))).toEqual({
        kind: 'refused', detail: 'seat-not-expressible',
      });
    }
  });
  it('refuses a fix seat with no agent when the assignment sets one (it would inherit the first-pass agent)', () => {
    expect(fixSeatForDispatch(fixAttempt(2), manifest({ model: 'model-example-1', agent: 'lane' }))).toEqual({
      kind: 'refused', detail: 'seat-not-expressible',
    });
  });
  it('names a fix seat with no variant when the assignment sets one: the override carries variant default (KF-26)', () => {
    const result = fixSeatForDispatch(fixAttempt(2), manifest({ model: 'model-example-1', variant: 'high' }));
    expect(result).toMatchObject({ kind: 'seat', overrideVariant: 'default' });
    expect((result as { seat: { variant: string | null } }).seat.variant).toBeNull();
  });
  it('refuses a fix attempt whose selection is not a fix seat (no first-pass fallback)', () => {
    const attempt = fixAttempt(0);
    const firstPass = { ...attempt, seatSelection: { ...attempt.seatSelection!, role: 'first-pass' as const, seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', agent: 'lane', variant: null } } as AttemptRecord;
    expect(fixSeatForDispatch(firstPass, manifest({ model: 'model-example-1', agent: 'lane' }))).toEqual({
      kind: 'refused', detail: 'seat-not-in-plan',
    });
  });
  it('is none for a first attempt or a fix attempt with no selection', () => {
    expect(fixSeatForDispatch({ ...fixAttempt(0), kind: 'initial' } as AttemptRecord, null)).toEqual({ kind: 'none' });
    expect(fixSeatForDispatch({ ...fixAttempt(0), seatSelection: null } as AttemptRecord, null)).toEqual({ kind: 'none' });
  });
});

describe('dispatchRefusalDetail maps every dispatch refusal to a fixed code (KF-16)', () => {
  it.each([
    ['Worktree /example/wt does not match the base commit (checked out abc)', 'worktree-head-mismatch'],
    [`Worktree /example/wt does not match the prior attempt's head (checked out def)`, 'worktree-head-mismatch'],
    ['Worktree /example/wt has uncommitted changes: src/ex.ts', 'worktree-uncommitted'],
    ['Worktree /example/wt has untracked files: src/new.ts', 'worktree-untracked'],
    ['Worktree /example/wt contains residue from earlier attempts: old.txt', 'worktree-residue'],
    ['No active capacity reservation for attempt', 'no-reservation'],
    [
      'Reservation host host-a is not the configured runner host host-b; several lane-runner hosts need H9b/H10',
      'reservation-host-mismatch',
    ],
    ['Worktree path does not match the path allocated by the capacity reservation', 'reservation-worktree-mismatch'],
    ['Runner capabilities do not satisfy required isolation', 'capabilities-missing'],
    [
      'Prior attempt attempt-1 is ended; a fix attempt starts only after it is collected or cancelled',
      'prior-not-settled',
    ],
    ['Prior attempt not found for work order', 'prior-not-found'],
    ['Prior attempt attempt-1 is collected but has no sealed head commit', 'prior-head-missing'],
    ['Work order not found: wo-1', 'work-order-missing'],
    ['runner-not-available', 'runner-unavailable'],
    ['No runner port can be described for dispatch', 'runner-unavailable'],
    [
      'Frozen brief model assignment example-model does not match seat fx-example (example-provider/fix-model) selected for attempt attempt-1',
      'seat-mismatch',
    ],
    ['Seat override example-provider/fix-model shares underlying model family with recorded reviewer seat rev-1', 'seat-family-conflict'],
    ['something new', 'other'],
    // A path with spaces still maps by its phrase.
    ['Worktree /example/work tree does not match the base commit (checked out abc)', 'worktree-head-mismatch'],
    ['Worktree /example/work tree has untracked files: a.ts', 'worktree-untracked'],
    // A listed file name never changes the code: the phrase after the path decides.
    ['Worktree /example/wt has untracked files: does not match the base commit.txt', 'worktree-untracked'],
    ['Worktree /example/wt has uncommitted changes: No active capacity reservation.md', 'worktree-uncommitted'],
  ])('maps %s to %s', (reason, expected) => {
    expect(dispatchRefusalDetail(reason)).toBe(expected);
    expect(expected).toMatch(LANE_RUN_JOURNAL_REASON_CODE_PATTERN);
    expect(dispatchRefusalDetail(reason)).not.toBe(reason);
  });
});

describe('KF-20: the gate and the review open the evidence assessment with the model that ran the attempt', () => {
  const FIX_GATE_RESULT: GatePredicateResult = {
    name: 'command 1: check-1',
    kind: 'command',
    verdict: 'pass',
    exitCode: 0,
    durationMs: 1,
    detail: 'exit 0',
  };

  it('a fix attempt the fix seat ran passes the gate and the brief-check opens the same assessment, so the review is requested', async () => {
    const fixAttempt: AttemptRecord = {
      ...collectedAttempt(),
      id: 'attempt-fix-1',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-example-1',
      // The fix seat ran the attempt: the runner model is the fix seat's model.
      runner: { ...CONDUCTED_RUNNER, model: 'fix-model-1' },
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fx-1',
        model: 'fix-model-1',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
    };
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-1'] }),
      [collectedAttempt(), fixAttempt],
      { wireGate: true, wireReviewAssessment: true, wireGateReceipts: true },
    );
    harness.setGateAnswer({ verdict: 'passed', results: [FIX_GATE_RESULT] });
    await conduct(harness, 'gating', NOW);

    // The gate opens the evidence assessment with the model that ran the
    // attempt — the fix seat's model, not the manifest's first-pass model.
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-passed',
    });
    // The gate act starts the brief-check review beside the gate (KS6): the
    // in-flight review opens its assessment with the same implementer model,
    // head and policy as the gate's own receipt-recording open — never a
    // `head-mismatch` refusal — and its receipt is recorded before the
    // gate's result entry.
    expect(harness.reviewOpenRequests).toHaveLength(2);
    for (const open of harness.reviewOpenRequests) {
      expect(open).toMatchObject({
        attemptId: 'attempt-fix-1',
        candidateHeadSha: COMMIT_A,
        policyRevision: 'policy-example-1',
        implementerModel: 'fix-model-1',
        requiredChecks: ['check-1'],
      });
    }
    expect(harness.gateReceiptRequests).toHaveLength(1);
    // The review is requested beside the gate, not refused `assessment-unavailable`.
    expect(harness.reviewRequests).toHaveLength(1);
    expect(harness.reviewRequests[0]).toMatchObject({ kind: 'brief-check', implementerModel: 'fix-model-1' });

    // The recorded receipt is read: the brief-check state opens no second
    // assessment and requests no second review.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
    expect(harness.reviewOpenRequests).toHaveLength(2);
    expect(harness.reviewRequests).toHaveLength(1);
  });
});

describe('AdvanceLaneRunUseCase CI-red fix round (GB4)', () => {
  /** A watching-ci run whose CI read failed at the collected head; the next advance is the `act ci` step. */
  async function seedCiRed(harness: Harness): Promise<void> {
    // The run watched CI at an ACCEPTED head: the accept result carries the
    // head the facts read (the decider's head-change guard needs it).
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'failed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);
  }

  it('a CI-red open-PR run acts the keyed ci step, records the failure and prepares its fix round without parking', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    await seedCiRed(harness);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: ciKey(),
      result: 'refused',
      reasonCode: 'ci-failed',
    });
    // Exactly one intent and one result under the ci key; the CI read went to the exact head.
    let entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())[0]).toMatchObject({
      outcome: 'refused',
      reasonCode: 'ci-failed',
    });
    expect(harness.ciRequests).toEqual([{ headSha: COMMIT_A }]);

    // The fix round is prepared, never parked `step-refused`.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.parkNoticeRequests).toHaveLength(0);
    entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
  });

  it('the CI fix handover names the ci-failed reason and no gate check', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    await seedCiRed(harness);
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed' });

    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('[gate] ci-failed');
    expect(prose).not.toContain('[gate] command');
  });

  it('a crash after the ci intent reconciles it: one intent, one result, no second intent', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    await appendIntent(harness, ciKey(), null, NOW);
    await seedCiRed(harness);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: ciKey(),
      result: 'refused',
      reasonCode: 'ci-failed',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
    expect(harness.parkNoticeRequests).toHaveLength(0);
  });

  it('a pending ci intent whose head no longer matches the facts is overtaken, never journalled ci-failed', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    const HEAD12_STALE = 'b'.repeat(12);
    const staleKey = ciKey(HEAD12_STALE);
    await appendIntent(harness, staleKey, null, NOW);
    await seedCiRed(harness);

    // The stale intent is reconciled as overtaken under its own key — no ci-failed under it.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: staleKey,
      result: 'overtaken',
      reasonCode: 'ci-overtaken',
    });
    let entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === staleKey)).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === staleKey)).toHaveLength(1);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'ci-failed')).toBe(false);
    expect(harness.parkNoticeRequests).toHaveLength(0);

    // The resolved pending intent lets the decider issue a fresh ci act at the current head.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: ciKey(),
      result: 'refused',
      reasonCode: 'ci-failed',
    });
    entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
  });

  it('CB16: a pending ci intent reconciled while CI reads unknown counts the read and parks after 10 reads and 20 minutes', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    await appendIntent(harness, ciKey(), null, NOW);
    harness.setCiAnswer({ headSha: 'e'.repeat(40), state: 'passed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);
    const passAt = async (minutes: number) => {
      const nowIso = new Date(Date.parse(LATER) + minutes * 60_000).toISOString();
      const renewed = await harness.runRepo.renewLease(RUN_ID, {
        holderId: HOLDER, fence: 1, nowIso, leaseUntilIso: new Date(Date.parse(nowIso) + 5 * 60_000).toISOString(),
      });
      expect(renewed.outcome).toBe('saved');
      return advance(harness, { nowIso });
    };

    // Eleven reads two minutes apart: the 10th read (18 minutes in) still waits, the 11th (20 minutes) parks.
    for (let read = 0; read < 10; read += 1) {
      expect(await passAt(read * 2)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    }
    expect((await harness.runRepo.get(RUN_ID))?.ciUnreadable).toMatchObject({ count: 10 });
    expect(await passAt(20)).toEqual({ outcome: 'parked', reason: 'ci-unreadable', qualifier: null });
    expect((await harness.runRepo.get(RUN_ID))?.ciUnreadable ?? null).toBeNull();
  });

  it('a crash after the ci intent followed by a CI pass resolves the pending intent and reaches merging', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    await appendIntent(harness, ciKey(), null, NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'passed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);

    // The reconcile resolves the pending intent as overtaken — never ci-failed.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: ciKey(),
      result: 'overtaken',
      reasonCode: 'ci-overtaken',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'ci-failed')).toBe(false);
    expect(harness.parkNoticeRequests).toHaveLength(0);

    // With the intent resolved, the normal watching-ci → merging transition proceeds.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'merging' });
  });

  it('a crash after the ci result resumes only the transition to fixing', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    await appendIntent(harness, ciKey(), null, NOW);
    await appendResult(harness, ciKey(), 'refused', 'ci-failed', NOW);
    await conduct(harness, 'watching-ci', NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'failed', reason: 'read' });

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
    expect(harness.parkNoticeRequests).toHaveLength(0);
  });

  it('a CI failure after an overtaken intent journals under a new retry key, enters fixing, and prepares its fix round', async () => {
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()], { wireParkNotice: true });
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    await appendIntent(harness, ciKey(), null, NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'passed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);

    // 1. Pending intent is reconciled as overtaken because CI passed.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: ciKey(),
      result: 'overtaken',
      reasonCode: 'ci-overtaken',
    });
    let entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === ciKey())[0]).toMatchObject({
      outcome: 'overtaken',
      reasonCode: 'ci-overtaken',
    });

    // 2. Later, CI fails at the same head (a failed rerun).
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'failed', reason: 'read' });

    const retryKey = ciKey(HEAD12_A, 1);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'ci',
      key: retryKey,
      result: 'refused',
      reasonCode: 'ci-failed',
    });

    // The ci-failed result is journalled under the fresh retry key.
    entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === retryKey)).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === retryKey)).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === retryKey)[0]).toMatchObject({
      outcome: 'refused',
      reasonCode: 'ci-failed',
    });

    // 3. The run has entered fixing; the next prepare succeeds with the CI failure source, not prepare-no-failure-source.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.parkNoticeRequests).toHaveLength(0);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('[gate] ci-failed');
    expect(prose).not.toContain('[gate] command');
  });

  it('d) a gate failure with a failed brief-check receipt at the same head carries the findings beside the gate deltas', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    // The failed brief-check receipt is recorded at the same head the gate
    // failed: its findings join the gate's failed checks in the fix brief.
    await seedReviewFailure(harness, [blockerFinding()], 'brief-check');
    await seedGateFailure(harness);
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 1',
        kind: 'command',
        verdict: 'fail',
        exitCode: 1,
        durationMs: 10,
        detail: 'gate detail text that must never appear',
      }),
    });

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[blocker] src/ex.ts:4 — blocks the acceptance check');
    expect(prose).toContain('[gate] command 1 — fail, exit 1');
    expect(harness.fixRequests[0]!.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — blocks the acceptance check',
      '[gate] command 1 — fail, exit 1',
    ]);
  });

  it('d2) a gate failure with a pending review intent whose receipt is recorded carries the findings beside the gate deltas', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    // The brief-check outcome was unknown: its intent stays without a result
    // (K5-4b), yet its receipt is already recorded at the same head the gate
    // failed. The gate-failure fix scan reads the pending intent's receipt too.
    const gateKeyStr = gateKey();
    await appendIntent(harness, gateKeyStr, null, NOW);
    await appendIntent(harness, reviewKey('brief-check', 0, HEAD12_A), 'review-' + harness.deps.newUlid(), NOW);
    await appendResult(harness, gateKeyStr, 'completed', 'gate-failed', NOW);
    await conduct(harness, 'fixing', NOW);
    harness.setFindReceiptAnswer(async (request) => ({
      outcome: 'found',
      receipt: {
        receiptId: 'rcpt-' + request.requestId,
        requestId: request.requestId,
        kind: 'brief-check',
        reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT_A,
        verdict: 'failed',
        findings: [blockerFinding()],
      },
    }));
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 1',
        kind: 'command',
        verdict: 'fail',
        exitCode: 1,
        durationMs: 10,
        detail: 'gate detail text that must never appear',
      }),
    });

    const ctx: AdvanceStepContext = { deps: harness.deps };
    const request: AdvanceLaneRunRequest = {
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    };
    const decision = {
      kind: 'act' as const,
      step: 'prepare' as const,
      key: prepareKey(1, 0, 2),
      round: 1,
      seatIndex: 0,
      head12: null,
      retry: null,
    };
    const refuse = async (reasonCode: LaneRunResultReasonCode, detail: string | null = null) => {
      const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
      expect(intentRefusal).toBeNull();
      const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail);
      expect(resultRefusal).toBeNull();
      return {
        outcome: 'acted' as const,
        step: decision.step,
        key: decision.key,
        result: 'refused' as const,
        reasonCode,
        ...(detail ? { detail } : {}),
      };
    };
    const gathered = { facts: { state: 'fixing' }, attemptRecords: [collectedAttempt()] } as unknown as GatheredLaneRunFacts;
    const record = (await harness.runRepo.get(RUN_ID))!;
    // The prepare fake asserts the intent precedes the port call: set the
    // journal baseline to the current length (the act appends exactly one
    // intent before the fake runs).
    harness.setJournalBaseline((await harness.runJournal.listForRun(RUN_ID)).length);
    const result = await performFixPrepare(ctx, record, gathered, decision, request, refuse);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[blocker] src/ex.ts:4 — blocks the acceptance check');
    expect(prose).toContain('[gate] command 1 — fail, exit 1');
    expect(harness.fixRequests[0]!.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — blocks the acceptance check',
      '[gate] command 1 — fail, exit 1',
    ]);
  });

  it('e) a gate failure with no review receipt keeps today’s brief exactly', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedGateFailure(harness);
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 1',
        kind: 'command',
        verdict: 'fail',
        exitCode: 1,
        durationMs: 10,
        detail: 'gate detail text that must never appear',
      }),
    });

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: prepareKey(1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[gate] command 1 — fail, exit 1');
    expect(prose).not.toContain('[blocker]');
    expect(harness.fixRequests[0]!.numberedFixes).toEqual(['[gate] command 1 — fail, exit 1']);
  });
});

describe('AdvanceLaneRunUseCase fix-round prepare: seat escalation round (R7b)', () => {
  const ESCALATED_ATTEMPTS = ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'];

  /** A run parked at round 2 and escalated into fixing: the review failure, then the escalation-seat conduct. */
  /** The seat-escalation payload an older build kept on the run record. */
  const RECORDED_ESCALATION = { seat: 'seat-b', freshSession: true as const, findings: [] };

  async function escalatedHarness(
    markerMode: 'escalation-seat' | null,
    options: Parameters<typeof makeHarness>[2] = {},
    recorded: Partial<LaneRunRecord> = {},
  ): Promise<Harness> {
    const run = runRecord({ round: 2, attemptIds: ESCALATED_ATTEMPTS, ...recorded });
    const harness = await makeHarness(run, [collectedAttempt()], options);
    await seedReviewFailure(harness, [blockerFinding()]);
    if (markerMode !== null) {
      const appended = await harness.runJournal.append(
        laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'fixing', LATER, markerMode),
      );
      expect(appended.outcome).toBe('appended');
    }
    // The real use case selects the seat, over its own copy of the prior (the harness saves the attempt it is answered).
    const scratch = new AttemptRepositoryAdapter();
    await scratch.saveAttempt(collectedAttempt());
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo: scratch });
    harness.setFixAnswer((request) => useCase.prepareFixAttempt(request));
    return harness;
  }

  it('without the escalation marker a round-2 fixing run parks blocker-after-round-2', async () => {
    const harness = await escalatedHarness(null);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('a commit-pending marker is not a seat escalation: the run still parks blocker-after-round-2', async () => {
    const harness = await makeHarness(runRecord({ round: 2, attemptIds: ESCALATED_ATTEMPTS }), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    const appended = await harness.runJournal.append(
      laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'fixing', LATER, 'commit-pending'),
    );
    expect(appended.outcome).toBe('appended');
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('parks a run escalated by an older build as escalation-seat-unavailable, preparing nothing, and journals the cause', async () => {
    const harness = await escalatedHarness('escalation-seat');

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'escalation-seat-unavailable', qualifier: null });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(escalationRefusalOf(entries, RUN_ID)).toBe('escalation-seat-unconfigured');
  });

  it('keeps the recorded escalation on an escalation-seat-unavailable park', async () => {
    const harness = await escalatedHarness('escalation-seat', {}, { seatEscalation: RECORDED_ESCALATION });

    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'escalation-seat-unavailable' });
    expect((await harness.runRepo.get(RUN_ID))!.seatEscalation).toEqual(RECORDED_ESCALATION);
  });

  it('clears the recorded escalation on any other park', async () => {
    const harness = await escalatedHarness(null, {}, { seatEscalation: RECORDED_ESCALATION });

    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'blocker-after-round-2' });
    expect((await harness.runRepo.get(RUN_ID))!.seatEscalation).toBeNull();
  });

  it('refuses the dispatch of a fix attempt prepared by an older build for an escalated run', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    const run = (await harness.runRepo.get(RUN_ID))!;
    await admit(harness, run.attemptIds[1] as string);
    // The round is already raised, so the prepared attempt is the one due for dispatch.
    const lease = { holderId: HOLDER, fence: 1, nowIso: LATER };
    expect((await harness.deps.runRepo.save({ ...run, round: 1, revision: run.revision + 1 }, lease)).outcome).toBe('saved');
    const appended = await harness.runJournal.append(
      laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'fixing', LATER, 'escalation-seat'),
    );
    expect(appended.outcome).toBe('appended');

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    expect(harness.dispatchRequests).toHaveLength(0);
    const refused = (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.reasonCode === 'dispatch-refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ outcome: 'refused', detail: 'seat-not-in-plan' });
  });

  it('refuses to prepare a fix on the round-robin seat for a run an older build escalated', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    const ctx: AdvanceStepContext = { deps: harness.deps };
    const request: AdvanceLaneRunRequest = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER };
    const decision = { kind: 'act' as const, step: 'prepare' as const, key: prepareKey(1, 0, 2), round: 1, seatIndex: 0, head12: null, retry: null };
    const refuse = async (reasonCode: LaneRunResultReasonCode, detail: string | null = null) => {
      expect(await appendRunIntent(ctx, request, decision.key, null)).toBeNull();
      expect(await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail)).toBeNull();
      return { outcome: 'acted' as const, step: decision.step, key: decision.key, result: 'refused' as const, reasonCode, detail };
    };
    const gathered = {
      facts: { state: 'fixing', seatEscalated: true },
      attemptRecords: [collectedAttempt()],
    } as unknown as GatheredLaneRunFacts;
    const record = (await harness.runRepo.get(RUN_ID))!;

    const result = await performFixPrepare(ctx, record, gathered, decision, request, refuse);

    expect(result).toMatchObject({ result: 'refused', reasonCode: 'prepare-refused', detail: 'prepare-fix-refused' });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('clears the recorded escalation when a fix attempt dispatches', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviewFailure(harness, [blockerFinding()]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    const run = (await harness.runRepo.get(RUN_ID))!;
    await admit(harness, run.attemptIds[1] as string);
    const lease = { holderId: HOLDER, fence: 1, nowIso: LATER };
    const recorded = { ...run, round: 1, seatEscalation: RECORDED_ESCALATION, revision: run.revision + 1 };
    expect((await harness.deps.runRepo.save(recorded, lease)).outcome).toBe('saved');

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });
    expect((await harness.runRepo.get(RUN_ID))!.seatEscalation).toBeNull();
  });

  it('an escalation-seat-unavailable park raises exactly one owner question and one notice', async () => {
    const harness = await escalatedHarness('escalation-seat', { wireParkNotice: true });
    const notice = harness.deps.parkNotice as NonNullable<typeof harness.deps.parkNotice>;
    const calls = { attention: 0, question: 0 };
    const attention = notice.recordParkAttention.bind(notice);
    const question = notice.askParkQuestion.bind(notice);
    Object.assign(notice, {
      recordParkAttention: async (request: LaneRunParkRequest) => { calls.attention += 1; return attention(request); },
      askParkQuestion: async (request: LaneRunParkRequest) => { calls.question += 1; return question(request); },
    });

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'escalation-seat-unavailable', qualifier: null });
    expect(calls).toEqual({ attention: 1, question: 1 });
    expect(harness.parkNoticeRequests.every((request) => request.reason === 'escalation-seat-unavailable')).toBe(true);
  });

});

describe('AdvanceLaneRunUseCase CI-fix round (CB41)', () => {
  const ROUND_TWO_ATTEMPTS = ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'];
  const SONAR_ISSUES: HeadCiFailureDetails = {
    headSha: COMMIT_A,
    failureClass: 'quality-only',
    issues: [
      { rule: 'typescript:S3776', filePath: 'src/ex.ts', line: 12, message: 'Refactor this function to reduce its Cognitive Complexity from 21 to the 15 allowed.' },
      { rule: 'Reliability Rating', filePath: null, line: null, message: 'D rating on new code' },
    ],
  };

  function ciKeyAtRound(round: number, head12: string = HEAD12_A): string {
    const built = buildLaneRunStepKey({ runId: RUN_ID, round, step: 'ci', seatIndex: 0, attemptOrdinal: null, head12, retry: null });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a ci key');
    }
    return built.key;
  }

  /** A run at round 2 (both review rounds spent) watching a CI that failed at the collected head. */
  async function spentRoundsHarness(
    details: HeadCiFailureDetails | null,
    wiring: { readonly ciFixRounds?: number } = {},
    run: Partial<LaneRunRecord> = { round: 2, attemptIds: ROUND_TWO_ATTEMPTS },
  ): Promise<{ readonly harness: Harness; readonly detailReads: string[] }> {
    const first = collectedAttempt();
    const harness = await makeHarness(
      runRecord({ prNumber: 7, ...run }),
      [first, { ...first, id: 'attempt-example-2' }, { ...first, id: 'attempt-example-3' }],
      { wireParkNotice: true },
    );
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'failed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);
    const detailReads: string[] = [];
    const port: CiFailureDetailsPort = {
      readHeadCiFailureDetails: async (request) => {
        detailReads.push(request.headSha);
        return details ?? { headSha: request.headSha, failureClass: 'unknown', issues: [] };
      },
    };
    Object.assign(harness.deps, { ciFailureDetails: port, ...wiring });
    return { harness, detailReads };
  }

  it('a run started with one fix round gets the CI-fix round after that round', async () => {
    const { harness } = await spentRoundsHarness(SONAR_ISSUES, {}, {
      round: 1, fixRoundLimit: 1, attemptIds: ROUND_TWO_ATTEMPTS.slice(0, 2),
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'ci', key: ciKeyAtRound(1), reasonCode: 'ci-failed' });
    const prepared = await advance(harness);
    expect(prepared).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect((prepared as { key: string }).key).toMatch(/\/r2\/prepare\/\d+\/a3$/);
  });

  it('a run started with one fix round and no CI-fix round parks at its first CI failure after it', async () => {
    const { harness } = await spentRoundsHarness(SONAR_ISSUES, { ciFixRounds: 0 }, {
      round: 1, fixRoundLimit: 1, attemptIds: ROUND_TWO_ATTEMPTS.slice(0, 2),
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ci-failed-no-rounds' });
  });

  it('a quality-only failure with the rounds spent gets one CI-fix round whose brief lists the issues', async () => {
    const { harness } = await spentRoundsHarness(SONAR_ISSUES);

    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'ci', key: ciKeyAtRound(2), result: 'refused', reasonCode: 'ci-failed',
    });
    // The CI-fix round is placed in the last round as a fresh attempt (the fourth of the run), never parked.
    const prepared = await advance(harness);
    expect(prepared).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect((prepared as { key: string }).key).toMatch(/\/r2\/prepare\/\d+\/a4$/);
    expect(harness.fixRequests).toHaveLength(1);

    const prose = harness.briefRequests[0]!.proseMarkdown!;
    expect(prose).toContain('[major] src/ex.ts:12 — [typescript:S3776] Refactor this function to reduce its Cognitive Complexity');
    expect(prose).toContain('[major]  — [Reliability Rating] D rating on new code');
    expect(harness.fixRequests[0]!.numberedFixes.some((fix) => fix.includes('typescript:S3776'))).toBe(true);
  });

  it('a CI failure records in one fixed code why its wanted rerun was not done, and nothing when none was wanted', async () => {
    const answers = [
      ['not-eligible', true, 'ci-rerun-not-eligible'],
      ['unknown', true, 'ci-rerun-unknown'],
      ['throws', true, 'ci-rerun-unknown'],
      ['not-eligible', false, null],
    ] as const;
    for (const [answer, ciRerunFailedOnce, detail] of answers) {
      const { harness } = await spentRoundsHarness(SONAR_ISSUES);
      Object.assign(harness.deps, {
        ciRerunFailedOnce,
        ciFailureDetails: {
          readHeadCiFailureDetails: async () => SONAR_ISSUES,
          rerunFailedJobsOnce: async () => {
            if (answer === 'throws') {
              throw new Error('forge down');
            }
            return { outcome: answer };
          },
        },
      });
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'ci', reasonCode: 'ci-failed' });
      const results = (await harness.runJournal.listForKey(ciKeyAtRound(2))).filter((entry) => entry.kind === 'result');
      expect(results.map((entry) => [entry.reasonCode, entry.detail]), `${answer} ${ciRerunFailedOnce}`).toEqual([['ci-failed', detail]]);
      // The record never changes what the failure leads to: the same fix round is prepared.
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    }
  });

  it('a second CI failure after the CI-fix round parks ci-failed-no-rounds after reading the details once more', async () => {
    const { harness, detailReads } = await spentRoundsHarness(SONAR_ISSUES);
    // The CI-fix round already ran for an earlier head of this run.
    const earlier = ciKeyAtRound(2, 'b'.repeat(12));
    await appendIntent(harness, earlier, null, NOW);
    await appendResult(harness, earlier, 'refused', 'ci-failed', NOW);

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
    expect(harness.fixRequests).toHaveLength(0);
    expect(detailReads).toEqual([COMMIT_A]);
  });

  it('a test failure (not a quality check) keeps today\'s park with the rounds spent', async () => {
    const { harness, detailReads } = await spentRoundsHarness({ headSha: COMMIT_A, failureClass: 'other', issues: [] });

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
    expect(detailReads).toEqual([COMMIT_A]);
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('a quality failure beside running checks waits, then takes its round or parks by how they end', async () => {
    const running: HeadCiFailureDetails = { headSha: COMMIT_A, failureClass: 'pending', issues: [] };
    for (const [ending, expected] of [
      [SONAR_ISSUES, { outcome: 'acted', step: 'ci', reasonCode: 'ci-failed' }],
      [{ headSha: COMMIT_A, failureClass: 'other', issues: [] }, { outcome: 'parked', reason: 'ci-failed-no-rounds' }],
    ] as const) {
      const { harness } = await spentRoundsHarness(null);
      let answer: HeadCiFailureDetails = running;
      Object.assign(harness.deps, { ciFailureDetails: { readHeadCiFailureDetails: async () => answer } });
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
      answer = ending;
      expect(await advance(harness)).toMatchObject(expected);
    }
  });

  it('running checks hold a run only while it has a CI-fix budget or an unchanged non-required quality check', async () => {
    const running: HeadCiFailureDetails = { headSha: COMMIT_A, failureClass: 'pending', issues: [] };
    const held = await spentRoundsHarness(running, { ciFixRounds: 1 });
    expect(await advance(held.harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect(held.detailReads).toEqual([COMMIT_A]);
    const { harness, detailReads } = await spentRoundsHarness(running, { ciFixRounds: 0 });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ci-failed-no-rounds' });
    expect(detailReads).toEqual([COMMIT_A]);

    const unchanged: HeadCiFailureDetails = {
      ...running, qualityOnChangedLines: 'none', qualityCheckRequired: false,
    };
    const passing = await spentRoundsHarness(unchanged, { ciFixRounds: 0 });
    expect(await advance(passing.harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect(passing.detailReads).toEqual([COMMIT_A]);
  });

  /** Minutes after the run began to watch CI (`NOW`), as the pass clock. */
  const minutesAfter = (minutes: number, ms = 0) => new Date(Date.parse(NOW) + minutes * 60_000 + ms).toISOString();

  /** One step of a driver that started anew at `nowIso`: its own lease and use case, over the same stores. */
  async function advanceRestarted(harness: Harness, nowIso: string) {
    const observedFence = (await harness.runRepo.get(RUN_ID))?.lease?.fence ?? 0;
    const holderId = `driver-restarted-${observedFence + 1}`;
    const leaseUntilIso = new Date(Date.parse(nowIso) + 60_000).toISOString();
    const leased = await harness.runRepo.acquireLease(RUN_ID, { holderId, observedFence, leaseUntilIso, nowIso });
    expect(leased.outcome).toBe('saved');
    const lease = { holderId, fence: observedFence + 1 };
    const result = await advance(harness, { nowIso, lease });
    expect((await harness.runRepo.releaseLease(RUN_ID, { ...lease, nowIso })).outcome).toBe('saved');
    return result;
  }

  it('checks that never finish park the run at the limit, counted from the journal across restarts', async () => {
    const running: HeadCiFailureDetails = { headSha: COMMIT_A, failureClass: 'pending', issues: [] };
    const { harness } = await spentRoundsHarness(running);
    for (const nowIso of [minutesAfter(6), minutesAfter(30), minutesAfter(CI_SUITE_WAIT_LIMIT_MINUTES, -1)]) {
      expect(await advanceRestarted(harness, nowIso), nowIso).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    }
    expect(harness.parkNoticeRequests).toEqual([]);
    expect(await advanceRestarted(harness, minutesAfter(CI_SUITE_WAIT_LIMIT_MINUTES))).toEqual({
      outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null,
    });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toMatchObject({ reason: 'ci-failed-no-rounds', qualifier: null });

    const inspected = await new InspectLaneRunsUseCase({
      runRepo: harness.runRepo, runJournal: harness.runJournal, halt: new ConductorHaltAdapter(), driverLease: new ConductorDriverLeaseAdapter(),
    }).inspectLaneRuns({ nowIso: LATER });
    expect(inspected).toMatchObject({ outcome: 'listed', runs: [{ parkDetail: 'checks-did-not-finish', parkLabel: 'unlabelled' }] });

    // The notice is raised again on every later advance and still names the checks.
    await advanceRestarted(harness, minutesAfter(CI_SUITE_WAIT_LIMIT_MINUTES + 1));
    const qualifiers = harness.parkNoticeRequests.map((request) => request.qualifier);
    expect(qualifiers.length).toBeGreaterThan(1);
    expect(new Set(qualifiers)).toEqual(new Set(['checks-did-not-finish']));
  });

  it('a new watch of CI starts the limit again', async () => {
    const { harness } = await spentRoundsHarness({ headSha: COMMIT_A, failureClass: 'pending', issues: [] });
    await conduct(harness, 'merging', minutesAfter(20));
    await conduct(harness, 'watching-ci', minutesAfter(30));
    expect(await advanceRestarted(harness, minutesAfter(CI_SUITE_WAIT_LIMIT_MINUTES + 1))).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect(await advanceRestarted(harness, minutesAfter(30 + CI_SUITE_WAIT_LIMIT_MINUTES))).toMatchObject({ outcome: 'parked' });
  });

  it('running checks of another head never hold the run, and its park names no checks', async () => {
    const { harness, detailReads } = await spentRoundsHarness({ headSha: 'f'.repeat(40), failureClass: 'pending', issues: [] });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
    expect(detailReads).toEqual([COMMIT_A]);
    expect(harness.parkNoticeRequests.map((request) => request.qualifier)).toEqual([undefined]);
  });

  it('an unwired or unreadable failure read never opens a CI-fix round', async () => {
    const unreadable = await spentRoundsHarness(null);
    expect(await advance(unreadable.harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });

    const unwired = await spentRoundsHarness(SONAR_ISSUES);
    Object.assign(unwired.harness.deps, { ciFailureDetails: undefined });
    expect(await advance(unwired.harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
  });

  it('a throwing failure read or an answer for another head never opens a CI-fix round', async () => {
    const thrown = await spentRoundsHarness(SONAR_ISSUES);
    Object.assign(thrown.harness.deps, {
      ciFailureDetails: { readHeadCiFailureDetails: async () => { throw new Error('forge down'); } },
    });
    expect(await advance(thrown.harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });

    const moved = await spentRoundsHarness({ ...SONAR_ISSUES, headSha: 'e'.repeat(40) });
    expect(await advance(moved.harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
    expect(moved.harness.fixRequests).toHaveLength(0);
  });

  it('the budget comes from the wiring: 0 turns the round off, 2 allows a second one', async () => {
    const off = await spentRoundsHarness(SONAR_ISSUES, { ciFixRounds: 0 });
    expect(await advance(off.harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
    expect(off.detailReads).toEqual([COMMIT_A]);

    const two = await spentRoundsHarness(SONAR_ISSUES, { ciFixRounds: 2 });
    const earlier = ciKeyAtRound(2, 'b'.repeat(12));
    await appendIntent(two.harness, earlier, null, NOW);
    await appendResult(two.harness, earlier, 'refused', 'ci-failed', NOW);
    expect(await advance(two.harness)).toMatchObject({ outcome: 'acted', step: 'ci', result: 'refused', reasonCode: 'ci-failed' });
  });

  /** A round-0 run watching a failed CI at its collected head, with a pull request. */
  async function roundZeroHarness(
    details: HeadCiFailureDetails | null,
    wiring: { readonly ciFixRounds?: number } = {},
    manifest: string = FULL_MANIFEST_JSON,
  ): Promise<{ readonly harness: Harness; readonly detailReads: ReadHeadCiFailureDetailsRequest[] }> {
    const attempt = { ...collectedAttempt(), briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + manifest) };
    const harness = await makeHarness(runRecord({ prNumber: 7 }), [attempt], { wireParkNotice: true });
    harness.setManifest(manifest);
    const accept = acceptKeyAt(HEAD12_A);
    await appendIntent(harness, accept, null, NOW);
    await appendResult(harness, accept, 'completed', 'accepted', NOW);
    harness.setCiAnswer({ headSha: COMMIT_A, state: 'failed', reason: 'read' });
    await conduct(harness, 'watching-ci', NOW);
    const detailReads: ReadHeadCiFailureDetailsRequest[] = [];
    const port: CiFailureDetailsPort = {
      readHeadCiFailureDetails: async (request) => {
        detailReads.push(request);
        return details ?? { headSha: request.headSha, failureClass: 'unknown', issues: [] };
      },
    };
    Object.assign(harness.deps, { ciFailureDetails: port, ...wiring });
    return { harness, detailReads };
  }

  /** A cancelled fix attempt over the collected one: the previous seat left its work behind. */
  function cancelledFixAttempt(): AttemptRecord {
    return {
      ...collectedAttempt(),
      id: 'attempt-fix-cancelled',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-example-1',
      state: 'cancelled',
      outcome: 'stopped',
      briefDigest: simpleDeterministicHexDigest(NORMALIZED_HANDOVER + '\n' + FULL_MANIFEST_JSON),
      completionReceipt: null,
      artifacts: null,
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fx-1',
        model: 'fix-model-1',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
    };
  }

  describe('the merged tree the checks ran on', () => {
    const READ: ReadPullRequestMergeResult = {
      outcome: 'read', mergeCommit: 'd'.repeat(40), baseCommit: 'b'.repeat(40), committedAtMs: Date.parse(NOW),
      changedPaths: ['packages/example/src/list.ts'],
    };
    const PROFILE = { repository: 'https://forge.example/example/repo', clones: { 'lane-host-example': { path: '/srv/clone' } } };

    /** The CI failure and its prepare, with the switch on unless `answer` is undefined. */
    async function prepareWith(
      answer: (() => Promise<ReadPullRequestMergeResult>) | undefined,
      profile: unknown = PROFILE,
      manifest: string = FULL_MANIFEST_JSON,
      entriesForRun?: (entries: readonly LaneRunJournalEntryRecord[]) => readonly LaneRunJournalEntryRecord[],
    ) {
      const { harness } = await roundZeroHarness({ headSha: COMMIT_A, failureClass: 'other', issues: [] }, {}, manifest);
      const requests: ReadPullRequestMergeRequest[] = [];
      Object.assign(harness.deps, {
        profileRead: { readProjectProfile: async () => profile },
        ...(answer === undefined ? {} : {
          pullRequestMerge: {
            readPullRequestMerge: (request: ReadPullRequestMergeRequest) => { requests.push(request); return answer(); },
          },
        }),
      });
      expect(await advance(harness)).toMatchObject({ step: 'ci', reasonCode: 'ci-failed' });
      if (entriesForRun !== undefined) {
        const journal = harness.runJournal;
        Object.assign(harness.deps, {
          runJournal: {
            append: journal.append.bind(journal),
            listForRun: async (runId: string) => entriesForRun(await journal.listForRun(runId)),
            listForKey: journal.listForKey.bind(journal),
          },
        });
      }
      expect(await advance(harness)).toMatchObject({ step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      return {
        harness, requests, prose: harness.briefRequests[0]!.proseMarkdown!,
        details: entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'prepared').map((entry) => entry.detail),
      };
    }

    it('is named in the brief of the fix round, at the head the checks failed at', async () => {
      const told = await prepareWith(async () => READ);
      expect(told.requests).toEqual([{
        clonePath: '/srv/clone', pullRequestNumber: 7, headCommit: COMMIT_A, recordedHost: CONDUCTED_RUNNER,
        expectedRepository: PROFILE.repository,
      }]);
      expect(told.prose).toContain(MERGED_TREE_SECTION_HEADING);
      expect(told.prose).toContain('d'.repeat(40));
      expect(told.details).toEqual(['merged-tree-told']);
      expect(told.harness.fixRequests[0]).not.toHaveProperty('baseCommit');
      expect(told.harness.fixRequests[0]!.numberedFixes).toEqual(['[gate] ci-failed']);
    });

    it('omits the merged tree and journals it newer when the merge commit is newer than the CI failure', async () => {
      const newer = await prepareWith(async () => ({ ...READ, committedAtMs: Date.parse('2100-01-01T00:00:00.000Z') }));
      expect(newer.prose).not.toContain(MERGED_TREE_SECTION_HEADING);
      expect(newer.details).toEqual(['merged-tree-newer']);
    });

    it.each([
      ['missing', undefined],
      ['invalid', 'not-a-date'],
    ])('omits the merged tree and journals it unread when the recorded CI failure time is %s', async (_case, recordedAtIso) => {
      const unread = await prepareWith(
        async () => READ,
        PROFILE,
        FULL_MANIFEST_JSON,
        (entries) => entries.map((entry) => entry.reasonCode === 'ci-failed'
          ? { ...entry, recordedAtIso: recordedAtIso as string }
          : entry),
      );
      expect(unread.prose).not.toContain(MERGED_TREE_SECTION_HEADING);
      expect(unread.details).toEqual(['merged-tree-unread']);
    });

    it('leaves brief and journal as they are while the switch is off', async () => {
      const off = await prepareWith(undefined);
      expect(off.prose).not.toContain(MERGED_TREE_SECTION_HEADING);
      expect(off.details).toEqual([null]);
    });

    it.each<[string, () => Promise<ReadPullRequestMergeResult>, string]>([
      ['the head contains the base branch', async () => ({ ...READ, changedPaths: [] }), 'merged-tree-same'],
      ['there is no merge commit', async () => ({ outcome: 'missing' }), 'merged-tree-missing'],
      ['the merge commit holds another head', async () => ({ outcome: 'other-head' }), 'merged-tree-other-head'],
      ['nothing could be read', async () => ({ outcome: 'unknown' }), 'merged-tree-unread'],
      ['the read throws', async () => { throw new Error('no connection'); }, 'merged-tree-unread'],
    ])('prepares the round with the brief of today and says why when %s', async (_case, answer, detail) => {
      const off = await prepareWith(undefined);
      const on = await prepareWith(answer);
      expect(on.prose).toBe(off.prose);
      expect(on.details).toEqual([detail]);
    });

    it('asks nothing without a clone on the host of the attempt', async () => {
      const without = await prepareWith(async () => READ, { ...PROFILE, clones: {} });
      expect(without.requests).toEqual([]);
      expect(without.details).toEqual(['merged-tree-unread']);
    });

    it('is not asked for by a round that a review opened', async () => {
      const harness = await makeHarness(runRecord({ prNumber: 7 }), [collectedAttempt()]);
      await seedReviewFailure(harness, [blockerFinding()]);
      const readPullRequestMerge = vi.fn(async () => READ);
      Object.assign(harness.deps, {
        profileRead: { readProjectProfile: async () => PROFILE }, pullRequestMerge: { readPullRequestMerge },
      });
      expect(await advance(harness)).toMatchObject({ step: 'prepare', reasonCode: 'prepared' });
      expect(readPullRequestMerge).not.toHaveBeenCalled();
    });

    it('tells the lane about the uncommitted work of the previous seat, without the commands that overwrite it', async () => {
      // A CI fix round whose previous fix seat was cancelled after a dispatch
      // refused for a dirty worktree: that seat left its uncommitted work
      // behind, so the merged-tree section must not tell the lane to apply the
      // base branch over it.
      const harness = await makeHarness(
        runRecord({ prNumber: 7, round: 1, attemptIds: ['attempt-example-1', 'attempt-fix-cancelled'] }),
        [collectedAttempt(), cancelledFixAttempt()],
        { wireParkNotice: true },
      );
      const accept = acceptKeyAt(HEAD12_A);
      await appendIntent(harness, accept, null, NOW);
      await appendResult(harness, accept, 'completed', 'accepted', NOW);
      const ci = ciKeyAt(HEAD12_A);
      await appendIntent(harness, ci, null, NOW);
      await appendResult(harness, ci, 'refused', 'ci-failed', NOW);
      await conduct(harness, 'fixing', NOW);
      const dispatch = dispatchKey(1, 0, 2);
      await appendIntent(harness, dispatch, 'attempt-fix-cancelled', NOW);
      await appendResult(harness, dispatch, 'refused', 'dispatch-refused', NOW, 'worktree-uncommitted');
      // The cancelled seat wrote its own handover over the brief.
      harness.setProse(NORMALIZED_HANDOVER);
      Object.assign(harness.deps, {
        profileRead: { readProjectProfile: async () => PROFILE },
        pullRequestMerge: { readPullRequestMerge: async () => READ },
      });
      expect(await advance(harness)).toMatchObject({ step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      const prose = harness.briefRequests[0]!.proseMarkdown!;
      expect(prose).toContain('uncommitted edits from the previous seat');
      expect(prose).not.toContain(`git diff --binary HEAD ${'d'.repeat(40)} | git apply`);
      expect(prose).not.toContain('must be empty before you edit');
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'prepared').map((entry) => entry.detail))
        .toEqual(['merged-tree-told']);
    });

    it('journals the section as omitted when it does not fit, and still prepares the round', async () => {
      /** A manifest whose proof commands carry about `size` bytes of arguments. */
      const manifestOf = (size: number) => {
        const argument = 'x'.repeat(199);
        const words = Array.from({ length: Math.floor(size / 200) }, () => argument);
        const commands = Array.from({ length: Math.ceil(words.length / 50) }, (_, index) => ({
          argv: ['yarn', 'build', ...words.slice(index * 50, (index + 1) * 50)],
        }));
        return JSON.stringify({
          ...(JSON.parse(FULL_MANIFEST_JSON) as Record<string, unknown>),
          acceptanceSpec: { commitRequired: true, diffCheck: true, commands },
        });
      };
      const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;
      const fits = await prepareWith(async () => READ, PROFILE, manifestOf(50_000));
      expect(fits.prose).toContain(MERGED_TREE_SECTION_HEADING);
      expect(fits.details).toEqual(['merged-tree-told']);

      // About 700 bytes more than the free room: less than the section itself takes.
      const room = MAX_HANDOVER_BRIEF_BYTES - bytesOf(fits.prose);
      const tooLong = await prepareWith(async () => READ, PROFILE, manifestOf(50_000 + room + 800));
      expect(tooLong.prose).not.toContain(MERGED_TREE_SECTION_HEADING);
      expect(tooLong.prose).not.toContain('d'.repeat(40));
      expect(originalBriefOf(tooLong.prose)).toBe(DEFAULT_PROSE);
      expect(bytesOf(tooLong.prose)).toBeLessThanOrEqual(MAX_HANDOVER_BRIEF_BYTES);
      expect(tooLong.details).toEqual(['merged-tree-omitted']);
    });

    it('counts a file with a token-shaped name without naming it', async () => {
      // The name is assembled at runtime, so this source holds no such literal.
      const tokenShapedPath = `src/${'gh'}${'p_'}${'A'.repeat(30)}.ts`;
      const told = await prepareWith(async () => ({ ...READ, changedPaths: [...READ.changedPaths, tokenShapedPath] }));
      expect(told.prose).toContain('packages/example/src/list.ts\n… and 1 more files');
      expect(told.prose).not.toContain(tokenShapedPath);
      expect(told.details).toEqual(['merged-tree-told']);
    });

    it('journals the section as omitted when the screen leaves it out', async () => {
      // The path rule lets this credential-shaped name through, so the section
      // names it and only the screen of the renderer keeps it from the lane.
      // Assembled at runtime, so this source holds no such literal.
      const credentialShapedPath = `src/${['antigravity', 'oauth', 'token'].join('-')}.ts`;
      expect(isRenderableHandoverPath(credentialShapedPath)).toBe(true);
      const screened = await prepareWith(async () => ({ ...READ, changedPaths: [credentialShapedPath] }));
      expect(screened.prose).not.toContain(credentialShapedPath);
      expect(screened.prose).not.toContain(MERGED_TREE_SECTION_HEADING);
      expect(screened.details).toEqual(['merged-tree-omitted']);
    });
  });

  describe('the recorded CI failure time', () => {
    const failure = (recordedAtIso: string = NOW, key: string = 'failure-key'): LaneRunJournalEntryRecord =>
      laneRunResultEntry('entry-example', RUN_ID, key, 'refused', 'ci-failed', recordedAtIso);

    it('uses the last matching CI failure and ignores a later result for another key', () => {
      const earlier = failure(NOW);
      const later = failure(LATER);
      const other = failure('2026-10-27T10:02:00.000Z', 'other-key');
      expect(ciFailedAtIsoOf([earlier, later], 'failure-key')).toBe(LATER);
      expect(ciFailedAtIsoOf([earlier, other], 'failure-key')).toBe(NOW);
    });

    it('answers null for a null key, no matching entry, an accessor, a wrong type, a hole, an array-like listing or a throwing trap', () => {
      let accessorReads = 0;
      const accessor = {
        ...failure(),
        get recordedAtIso(): string {
          accessorReads += 1;
          return LATER;
        },
      };
      const wrongType = { ...failure(), recordedAtIso: 123 } as unknown as LaneRunJournalEntryRecord;
      const sparse: LaneRunJournalEntryRecord[] = [];
      sparse[1] = failure();
      const arrayLike = { 0: failure(), length: 1 } as unknown as readonly LaneRunJournalEntryRecord[];
      const throwing = new Proxy(failure(), {
        getOwnPropertyDescriptor: () => { throw new Error('hostile descriptor'); },
      });

      expect(ciFailedAtIsoOf([failure()], null)).toBeNull();
      expect(ciFailedAtIsoOf([], 'failure-key')).toBeNull();
      expect(ciFailedAtIsoOf([accessor], 'failure-key')).toBeNull();
      expect(accessorReads).toBe(0);
      expect(ciFailedAtIsoOf([wrongType], 'failure-key')).toBeNull();
      expect(ciFailedAtIsoOf(sparse, 'failure-key')).toBeNull();
      expect(ciFailedAtIsoOf(arrayLike, 'failure-key')).toBeNull();
      expect(ciFailedAtIsoOf([throwing], 'failure-key')).toBeNull();
    });
  });

  const UNCHANGED_PASS: HeadCiFailureDetails = {
    headSha: COMMIT_A,
    failureClass: 'quality-only',
    issues: [],
    qualityOnChangedLines: 'none',
    qualityCheckRequired: false,
  };

  it('reads the ci failure details with the pull request number in round 0 and passes only a non-required check without findings on changed lines', async () => {
    const { harness, detailReads } = await roundZeroHarness(UNCHANGED_PASS);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'merging' });
    expect(detailReads).toEqual([{ headSha: COMMIT_A, pullRequestNumber: 7 }]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    // The state entry names the state; the plain reason rides a keyed result of its own, because
    // the journal carries a detail only on a result.
    expect(entries.filter((entry) => entry.kind === 'conduct' && entry.state === 'merging'))
      .toEqual([expect.objectContaining({ detail: null })]);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.detail === 'quality-check-no-findings-on-changed-lines'))
      .toEqual([expect.objectContaining({ outcome: 'completed', reasonCode: null })]);
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.parkNoticeRequests).toHaveLength(0);
  });

  it('passes an unchanged non-required quality check in the last round even with no CI-fix budget', async () => {
    const { harness, detailReads } = await spentRoundsHarness(UNCHANGED_PASS, { ciFixRounds: 0 });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'merging' });
    expect(detailReads).toEqual([COMMIT_A]);
  });

  it('parks an unchanged non-required quality check when the merge queue already dropped the head', async () => {
    const { harness } = await spentRoundsHarness(UNCHANGED_PASS);
    const enqueue = `${RUN_ID}/r2/merge-enqueue@${HEAD12_A}`;
    await appendIntent(harness, enqueue, null, NOW);
    await appendResult(harness, enqueue, 'completed', 'merge-dropped', NOW, 'checks');
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
  });

  it('starts an ordinary round-0 ci fix round when quality findings hit changed lines or another check failed', async () => {
    for (const details of [
      { ...UNCHANGED_PASS, qualityOnChangedLines: 'some' as const, qualityCheckRequired: true },
      { ...UNCHANGED_PASS, qualityCheckRequired: true },
      { ...UNCHANGED_PASS, qualityCheckRequired: 'unknown' as const },
      { headSha: COMMIT_A, failureClass: 'other' as const, issues: [] },
      { headSha: COMMIT_A, failureClass: 'unknown' as const, issues: [] },
    ]) {
      const { harness, detailReads } = await roundZeroHarness(details);
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'ci', key: ciKeyAtRound(0), reasonCode: 'ci-failed' });
      expect(detailReads).toEqual([{ headSha: COMMIT_A, pullRequestNumber: 7 }]);
    }
  });

  /** Advance a round-0 run over its recorded CI failure and into the prepare of its fix round. */
  async function prepareAfterCiFailure(details: HeadCiFailureDetails) {
    const built = await roundZeroHarness(details);
    expect(await advance(built.harness)).toMatchObject({ outcome: 'acted', step: 'ci', key: ciKeyAtRound(0), reasonCode: 'ci-failed' });
    return { ...built, prepared: await advance(built.harness) };
  }

  it('the brief of an ordinary fix round lists the quality issues, also while other checks still run', async () => {
    for (const failureClass of ['quality-only', 'pending'] as const) {
      const { harness, detailReads, prepared } = await prepareAfterCiFailure({
        ...SONAR_ISSUES, failureClass, qualityOnChangedLines: 'some', qualityCheckRequired: true,
      });
      expect(prepared, failureClass).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2), reasonCode: 'prepared' });
      expect(detailReads.at(-1)).toEqual({ headSha: COMMIT_A, forFixRound: true });
      expect(harness.briefRequests[0]!.proseMarkdown).toContain('[major] src/ex.ts:12 — [typescript:S3776] Refactor this function');
      expect(harness.fixRequests[0]!.numberedFixes.some((fix) => fix.includes('typescript:S3776'))).toBe(true);
    }
  });

  it('the brief of an ordinary fix round names the failed checks that are not quality checks', async () => {
    for (const failureClass of ['other', 'unknown'] as const) {
      const { harness, prepared } = await prepareAfterCiFailure({
        headSha: COMMIT_A, failureClass, issues: [], failedChecks: ['build-test', 'tests (cli)'],
      });
      expect(prepared, failureClass).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
      const prose = harness.briefRequests[0]!.proseMarkdown;
      expect(prose).toContain('[build-test] this check failed');
      expect(prose).toContain('[tests (cli)] this check failed');
    }
  });

  it('quality issues take the places of the list first, and one failed check is still named when they would fill it', async () => {
    const issues = Array.from({ length: 20 }, (_, index) => ({ rule: `rule-${index}`, filePath: 'src/ex.ts', line: index + 1, message: 'fix it' }));
    const { harness } = await prepareAfterCiFailure({ headSha: COMMIT_A, failureClass: 'other', issues, failedChecks: ['build-test', 'e2e'] });
    const fixes = harness.fixRequests[0]!.numberedFixes.join('\n');
    expect(fixes).toContain('[rule-18] fix it');
    expect(fixes).not.toContain('[rule-19] fix it');
    expect(fixes).toContain('[build-test] this check failed');
    expect(fixes).not.toContain('[e2e] this check failed');
  });

  it('waits in round 0 while other checks still run after a non-required quality check fails with no findings on changed lines', async () => {
    const { harness } = await roundZeroHarness({ ...UNCHANGED_PASS, failureClass: 'pending' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
  });

  it('keeps today\'s ordinary round-0 fix round with its bare reason when the failure read throws, names nothing, answers for another head or is unwired', async () => {
    const ports: readonly (readonly [string, CiFailureDetailsPort | undefined])[] = [
      ['throws', { readHeadCiFailureDetails: async () => { throw new Error('forge down'); } }],
      ['names nothing', { readHeadCiFailureDetails: async () => ({ headSha: COMMIT_A, failureClass: 'unknown', issues: [] }) }],
      ['another head', { readHeadCiFailureDetails: async () => ({ ...SONAR_ISSUES, headSha: 'e'.repeat(40), failedChecks: ['build-test'] }) }],
      ['unwired', undefined],
    ];
    for (const [name, ciFailureDetails] of ports) {
      const { harness } = await roundZeroHarness(null);
      Object.assign(harness.deps, { ciFailureDetails });
      expect(await advance(harness), name).toMatchObject({ outcome: 'acted', step: 'ci', key: ciKeyAtRound(0) });
      expect(await advance(harness), name).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2), reasonCode: 'prepared' });
      expect(harness.fixRequests[0]!.numberedFixes, name).toEqual([expect.stringContaining('[gate] ci-failed')]);
      expect(harness.parkNoticeRequests, name).toHaveLength(0);
    }
  });
});

describe('CB53: each fix seat is tried at most once per round, and transient exhaustion is resumable', () => {
  const ONE_FIX_SEAT_PLAN = { ...SEAT_PLAN, fix: [SEAT_PLAN.fix[0]!] };

  /** Prepare the fix attempt `ordinal`, admit it and have the runner refuse it with `stopReason`. */
  async function refuseNextFix(harness: Harness, ordinal: number, stopReason: AttemptRecord['stopReason'], seatIndex: number): Promise<void> {
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, seatIndex, ordinal), reasonCode: 'prepared',
    });
    const attemptId = (await harness.runRepo.get(RUN_ID))?.attemptIds[ordinal - 1] as string;
    await admit(harness, attemptId);
    harness.setDispatchAnswer(async (request) => {
      await harness.markAttemptCancelled(request.attemptId, stopReason);
      return { outcome: 'refused', reason: stopReason === 'runner-unavailable' ? 'runner-not-available' : 'no new commit' };
    });
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'dispatch', key: dispatchKey(1, seatIndex, ordinal), result: 'refused', reasonCode: 'runner-refused',
    });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  }

  async function tokens(harness: Harness): Promise<string[]> {
    return (await harness.runJournal.listForRun(RUN_ID))
      .filter((entry) => entry.kind === 'result' && entry.detail?.startsWith('next-seat-'))
      .map((entry) => entry.detail as string);
  }

  afterEach(() => {
    fixPlanOverride = null;
  });

  async function seedFixRound(plan: typeof SEAT_PLAN): Promise<Harness> {
    fixPlanOverride = plan;
    const harness = await makeHarness(runRecord(), [{ ...collectedAttempt(), seatPlan: plan }]);
    await seedReviewFailure(harness, [blockerFinding()]);
    return harness;
  }

  it('the DC8 wrap: seat 0 then seat 1 refused runner-unavailable never wraps back to seat 0; the run parks seat-plan-exhausted', async () => {
    const harness = await seedFixRound(SEAT_PLAN);
    await refuseNextFix(harness, 2, 'runner-unavailable', 0);
    await refuseNextFix(harness, 3, 'runner-unavailable', 1);
    expect(await tokens(harness)).toEqual(['next-seat-provider-error-1', 'next-seat-provider-error-none']);
    // Before the fix the walk wrapped to seat 0 and prepared a fourth attempt, round after round.
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds).toHaveLength(3);
  });

  it('a one-seat plan refused runner-unavailable parks seat-plan-exhausted, and a resume tries the seat again', async () => {
    const harness = await seedFixRound(ONE_FIX_SEAT_PLAN);
    await refuseNextFix(harness, 2, 'runner-unavailable', 0);
    expect(await tokens(harness)).toEqual(['next-seat-provider-error-none']);
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });

    const parked = (await harness.runRepo.get(RUN_ID))!;
    const check = checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: parked.revision, seatEscalated: false });
    expect(check).toEqual({ ok: true, to: 'seat-failed' });
    // Resume: the intent clears the round's transient spent set and its exhausted advance.
    const resumeKey = laneRunResumeKey(RUN_ID, parked.parkCount, 'web');
    expect(resumeKey.ok).toBe(true);
    const resumed = await harness.runJournal.append({
      ...laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, resumeKey.ok ? resumeKey.key : '', null, LATER),
      expectedRevision: parked.revision,
    });
    expect(resumed.outcome).toBe('appended');
    const saved = await harness.deps.runRepo.save(
      { ...parked, parked: null, revision: parked.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    await conduct(harness, 'seat-failed', LATER);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 3), reasonCode: 'prepared' });
  });

  /** The fix port binds the first fix to the second seat, as a ticket commit can; later ones to the first. */
  function commitSecondSeatFirst(harness: Harness): void {
    let prepares = 0;
    harness.setFixAnswer(async (request) => {
      if (prepares++ > 0) {
        return { outcome: 'prepared', attempt: buildFixAttempt(request, 0) };
      }
      const attempt = buildFixAttempt(request, 1);
      return { outcome: 'prepared', attempt: { ...attempt, seatSelection: { ...attempt.seatSelection!, ticket: 1, availableCount: 2 } } };
    });
  }

  /** Dispatch the fix attempt on the seat it recorded and have the runner refuse it with `stopReason`. */
  async function refuseCommittedSeat(harness: Harness, stopReason: AttemptRecord['stopReason']): Promise<void> {
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    await refusePreparedSecondSeat(harness, stopReason);
  }

  /** Admit the prepared second-seat attempt and have the runner refuse its dispatch with `stopReason`. */
  async function refusePreparedSecondSeat(harness: Harness, stopReason: AttemptRecord['stopReason']): Promise<void> {
    await admit(harness, (await harness.runRepo.get(RUN_ID))?.attemptIds[1] as string);
    harness.setDispatchAnswer(async (request) => {
      await harness.markAttemptCancelled(request.attemptId, stopReason);
      return { outcome: 'refused', reason: 'no new commit' };
    });
    expect(await advance(harness)).toMatchObject({ step: 'dispatch', key: dispatchKey(1, 1, 2), reasonCode: 'runner-refused' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  }

  it('a no-commit on a seat other than the one first keyed leaves the keyed seat to be tried', async () => {
    const harness = await seedFixRound(SEAT_PLAN);
    commitSecondSeatFirst(harness);
    await refuseCommittedSeat(harness, 'no-commit');
    expect(await advance(harness)).toMatchObject({ step: 'prepare', key: prepareKey(1, 0, 3), reasonCode: 'prepared' });
  });

  it('a runner refusal on a seat other than the one first keyed moves on to the untried seat', async () => {
    const harness = await seedFixRound(SEAT_PLAN);
    commitSecondSeatFirst(harness);
    await refuseCommittedSeat(harness, 'runner-unavailable');
    expect(await tokens(harness)).toEqual(['next-seat-provider-error-0']);
    expect(await advance(harness)).toMatchObject({ step: 'prepare', key: prepareKey(1, 0, 3), reasonCode: 'prepared' });
  });

  /** The harness with a journal that refuses the intent under `failKey` while `refuse.on` holds. */
  function withRefusingJournal(harness: Harness, failKey: string, refuse: { on: boolean }): Harness {
    const real = harness.runJournal;
    const journal = new Proxy(real, {
      get(target, prop) {
        if (prop === 'append') {
          return async (entry: Parameters<typeof real.append>[0], ...rest: unknown[]) =>
            refuse.on && entry.kind === 'intent' && entry.key === failKey
              ? { outcome: 'refused' as const, reason: 'precondition-failed' as const, detail: null }
              : (real.append as (...args: unknown[]) => unknown)(entry, ...rest);
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...harness, deps: { ...harness.deps, runJournal: journal } };
  }

  async function entriesUnder(harness: Harness, key: string) {
    return (await harness.runJournal.listForKey(key)).map((entry) => entry.kind);
  }

  /** Run the first fix prepare up to the stop between the attempt save and the second seat's key. */
  async function stopAfterAttemptSave(refuse: { on: boolean }): Promise<{ harness: Harness; crashing: Harness; attemptId: string }> {
    const harness = await seedFixRound(SEAT_PLAN);
    commitSecondSeatFirst(harness);
    const crashing = withRefusingJournal(harness, prepareKey(1, 1, 2), refuse);
    expect(await advance(crashing)).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    const attemptId = harness.fixRequests[0]!.fixAttemptId;
    expect(await harness.attemptRepo.findAttemptById(attemptId)).not.toBeNull();
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds).not.toContain(attemptId);
    return { harness, crashing, attemptId };
  }

  it('a crash after the fix attempt save reconciles the attempt onto the seat it recorded', async () => {
    const { harness, attemptId } = await stopAfterAttemptSave({ on: true });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2), reasonCode: 'prepared' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunAttemptPlacement(entries, RUN_ID, attemptId)).toEqual({ round: 1, seatIndex: 1 });
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds.filter((id) => id === attemptId)).toHaveLength(1);
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent', 'result']);
    expect(await entriesUnder(harness, prepareKey(1, 1, 2))).toEqual(['intent', 'result']);
  });

  it('the reconcile keys the recorded seat before it journals the original result', async () => {
    const { harness } = await stopAfterAttemptSave({ on: true });
    await advance(harness);
    const order = (await harness.runJournal.listForRun(RUN_ID))
      .filter((entry) => entry.key === prepareKey(1, 0, 2) || entry.key === prepareKey(1, 1, 2))
      .map((entry) => `${entry.kind}:${entry.key === prepareKey(1, 1, 2) ? 'second' : 'original'}`);
    expect(order).toEqual(['intent:original', 'intent:second', 'result:second', 'result:original']);
  });

  it('keying a seat twice appends nothing the second time and finishes a half-keyed seat', async () => {
    const { harness, attemptId } = await stopAfterAttemptSave({ on: true });
    const ctx = { deps: harness.deps };
    const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER } as AdvanceLaneRunRequest;
    const attempt = (await harness.attemptRepo.findAttemptById(attemptId))!;
    // Half keyed: the intent exists, the result does not.
    expect(await appendRunIntent(ctx, request, prepareKey(1, 1, 2), attemptId)).toBeNull();
    expect(await keyRecordedSeat(ctx, request, prepareKey(1, 0, 2), attempt)).toBeNull();
    expect(await entriesUnder(harness, prepareKey(1, 1, 2))).toEqual(['intent', 'result']);
    const before = (await harness.runJournal.listForRun(RUN_ID)).length;
    expect(await keyRecordedSeat(ctx, request, prepareKey(1, 0, 2), attempt)).toBeNull();
    expect((await harness.runJournal.listForRun(RUN_ID)).length).toBe(before);
  });

  /** Call the prepare reconcile itself for the pending original key. */
  async function reconcileOriginalPrepare(harness: Harness) {
    const record = (await harness.runRepo.get(RUN_ID))!;
    return reconcilePrepare(
      { deps: harness.deps },
      record,
      { kind: 'reconcile', step: 'prepare', key: prepareKey(1, 0, 2) },
      { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER } as AdvanceLaneRunRequest,
    );
  }

  /** The first fix prepare, stopped after the attempt save by a run record save that is refused. */
  async function stopBeforeRecordSave(harness: Harness): Promise<string> {
    const real = harness.deps.runRepo;
    const refusing = new Proxy(real, {
      get(target, prop) {
        if (prop === 'save') {
          return async () => ({ outcome: 'refused' as const });
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const crashing = { ...harness, deps: { ...harness.deps, runRepo: refusing } };
    expect(await advance(crashing)).toMatchObject({ outcome: 'refused', reason: 'save-refused' });
    const attemptId = harness.fixRequests[0]!.fixAttemptId;
    expect(await harness.attemptRepo.findAttemptById(attemptId)).not.toBeNull();
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds).not.toContain(attemptId);
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent']);
    return attemptId;
  }

  it.each([
    ['on the keyed seat', false],
    ['without a ticket', true],
  ])('a reconcile of an attempt %s adds no second key', async (_name, withoutTicket) => {
    const harness = await seedFixRound(SEAT_PLAN);
    harness.setFixAnswer(async (request) => {
      // The keyed seat is seat 0; without a ticket the attempt records seat 1.
      const attempt = buildFixAttempt(request, withoutTicket ? 1 : 0);
      return { outcome: 'prepared', attempt: { ...attempt, seatSelection: { ...attempt.seatSelection!, ticket: withoutTicket ? undefined : 1 } } };
    });
    const attemptId = await stopBeforeRecordSave(harness);

    expect(await reconcileOriginalPrepare(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2), reasonCode: 'prepared' });
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds).toContain(attemptId);
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent', 'result']);
    expect(await entriesUnder(harness, prepareKey(1, 1, 2))).toEqual([]);
  });

  it('a second key owned by another attempt refuses duplicate-key and leaves the original intent pending', async () => {
    const refuse = { on: true };
    const { harness } = await stopAfterAttemptSave(refuse);
    const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER } as AdvanceLaneRunRequest;
    expect(await appendRunIntent({ deps: harness.deps }, request, prepareKey(1, 1, 2), 'attempt-example-other')).toBeNull();

    expect(await reconcileOriginalPrepare(harness)).toMatchObject({ outcome: 'refused', reason: 'journal-refused', journalRefusal: 'duplicate-key' });
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent']);
    expect(await entriesUnder(harness, prepareKey(1, 1, 2))).toEqual(['intent']);
  });

  it.each(['no-commit', 'runner-unavailable'] as const)(
    'after a reconciled prepare, a dispatch refused %s walks on to the untried seat',
    async (stopReason) => {
      const { harness } = await stopAfterAttemptSave({ on: true });
      expect(await reconcileOriginalPrepare(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
      await refusePreparedSecondSeat(harness, stopReason);
      expect(await tokens(harness)).toEqual(['next-seat-provider-error-0']);
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 3), reasonCode: 'prepared' });
    },
  );

  it('a refusal while keying leaves the original intent pending, with the run record already holding the id', async () => {
    const refuse = { on: true };
    const { harness, crashing, attemptId } = await stopAfterAttemptSave(refuse);
    expect(await advance(crashing)).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds).toContain(attemptId);
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent']);

    refuse.on = false;
    expect(await advance(crashing)).toMatchObject({ outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2) });
    expect(await entriesUnder(harness, prepareKey(1, 0, 2))).toEqual(['intent', 'result']);
    expect((await harness.runRepo.get(RUN_ID))?.attemptIds.filter((id) => id === attemptId)).toHaveLength(1);
  });

  it('an exhaustion that includes a no-commit attempt stays fix-seats-exhausted and is not resumable', async () => {
    const harness = await seedFixRound(SEAT_PLAN);
    await refuseNextFix(harness, 2, 'runner-unavailable', 0);
    await refuseNextFix(harness, 3, 'no-commit', 1);
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'fix-seats-exhausted' });
    const parked = (await harness.runRepo.get(RUN_ID))!;
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: parked.revision, seatEscalated: false }))
      .toEqual({ ok: false, reason: 'fix-seats-exhausted' });
  });
});

describe('a fix round whose seats end on a provider rate limit', { timeout: 30_000 }, () => {
  const stateDirs: string[] = [];
  afterEach(() => {
    for (const dir of stateDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** The harness over newly opened stores, with the real fix prepare and the real collection, as after a restart. */
  function opened(harness: Harness, stateDir: string): Harness {
    const stores = openStores(stateDir);
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      ...stores,
      prepareFixAttempt: new PrepareFixAttemptUseCase(stores),
      // The lane left nothing uncommitted and no new commit: it stands at the head of the attempt it was to fix.
      commitEditOnlyAttempt: { commitEditOnlyAttempt: async () => ({ outcome: 'not-applicable' }) },
      collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({
        attemptRepo: stores.attemptRepo,
        journal: stores.executionJournal,
        artifactPort: {
          collectCompletedAttemptArtifacts: async () => ({
            outcome: 'collected',
            artifacts: { headCommit: COMMIT_A, commitsSinceBase: [COMMIT_A], collectedArtifactPaths: [], notes: 'missing' },
          }),
        } as unknown as AttemptArtifactPort,
        usage: {
          readUsage: async ({ attempt }) => ({
            outcome: 'read',
            usage: {
              source: 'opencode-api', readAtIso: LATER, sessionId: attempt.sessionId, steps: 1, wallSeconds: 89.1, runnerMinutes: 2,
              tokensInput: 3559, tokensOutput: 39, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: 0,
              model: 'fix-model-1', agent: 'lane', reason: null,
              terminalErrorClass: 'rate-limit', terminalStatusCode: 429, finishReason: 'error',
            },
          }),
        },
      }),
    };
    return { ...harness, ...stores, deps };
  }

  async function failedReview(): Promise<{ harness: Harness; restart: (from: Harness) => Harness }> {
    const stateDir = mkdtempSync(join(tmpdir(), 'fix-round-limit-'));
    stateDirs.push(stateDir);
    const harness = await makeHarness(runRecord(), [collectedAttempt()], { stateDir });
    await seedReviewFailure(harness, [blockerFinding()]);
    return { harness: opened(harness, stateDir), restart: (from) => opened(from, stateDir) };
  }

  /** Prepare fix attempt `ordinal` on seat `seatIndex`, let its lane end on the limit, and collect it. */
  async function runLimitedFix(harness: Harness, ordinal: number, seatIndex: number): Promise<void> {
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, seatIndex, ordinal), reasonCode: 'prepared',
    });
    const attemptId = (await harness.runRepo.get(RUN_ID))?.attemptIds[ordinal - 1] as string;
    const sessionId = 'session-fix-' + ordinal;
    await admit(harness, attemptId);
    harness.setDispatchAnswer(async () => {
      const prepared = (await harness.attemptRepo.findAttemptById(attemptId))!;
      const ended: AttemptRecord = {
        ...prepared, revision: (prepared.revision ?? 0) + 1, state: 'ended', sessionId, updatedAtIso: LATER,
        completionReceipt: { attemptId, sessionId, endedAtIso: LATER, authoritative: true, exitStatus: null, stoppedByRequest: false },
      };
      await harness.attemptRepo.saveAttempt(ended);
      return { outcome: 'started', attempt: ended, sessionId };
    });
    expect(await advance(harness)).toMatchObject({ step: 'dispatch', key: dispatchKey(1, seatIndex, ordinal), reasonCode: 'dispatch-started' });
    let step = await advance(harness);
    while (step.outcome === 'entered' && step.state !== 'seat-failed') {
      step = await advance(harness);
    }
    expect(step).toMatchObject({ outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' });
    expect(await harness.attemptRepo.findAttemptById(attemptId)).toMatchObject({
      state: 'collected', outcome: 'no-commit', stopReason: 'rate-limited', seatSelection: { role: 'fix', seatIndex },
    });
  }

  it('tries every fix seat once and then parks, without a gate, a review or a new round', async () => {
    const { harness } = await failedReview();
    await runLimitedFix(harness, 2, 0);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    await runLimitedFix(harness, 3, 1);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });

    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: expect.stringMatching(/^(fix-seats|seat-plan)-exhausted$/) });
    const parked = await harness.runRepo.get(RUN_ID);
    expect(parked).toMatchObject({ round: 1, parkCount: 1 });
    const fixes = (await harness.attemptRepo.listAttemptsByWorkOrder('wo-example-1')).filter((attempt) => attempt.kind === 'fix');
    expect(fixes.map((attempt) => attempt.seatSelection?.seatId).sort()).toEqual(['fx-1', 'fx-2']);
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.reviewRequests).toHaveLength(0);
  });

  it('goes on with the next seat after a restart between the result and the next start', async () => {
    const { harness, restart } = await failedReview();
    await runLimitedFix(harness, 2, 0);
    const second = restart(harness);
    expect(await advance(second)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    const third = restart(second);
    await runLimitedFix(third, 3, 1);
    const last = restart(third);
    expect(await advance(last)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await advance(restart(last))).toMatchObject({ outcome: 'parked' });
    expect((await last.runRepo.get(RUN_ID))?.attemptIds).toHaveLength(3);
  });
});

describe('the review step reads the owned paths once across prior serious receipts', () => {
  const COMMIT_B = 'b'.repeat(40);
  const COMMIT_C = 'c'.repeat(40);
  const HEAD12_B = 'b'.repeat(12);

  interface PriorReceiptHead {
    readonly head: string;
    /** The head that carries a serious code-review receipt, or null to answer not-found for it. */
    readonly receiptAt: string | null;
  }

  /**
   * A round-2 harness at the latest fix attempt's code-review. Head B sits between the reviewed head A
   * and head C; each entry decides whether that head carries a serious code-review receipt, so the
   * one-receipt and two-receipt scenarios differ only in the receipt answers.
   */
  async function reReviewHarness(heads: readonly PriorReceiptHead[]): Promise<{ harness: Harness; workOrderReads: () => number }> {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }),
      [
        { ...collectedAttempt(COMMIT_A), baseCommit: 'd'.repeat(40) },
        { ...collectedAttempt(COMMIT_B), id: 'attempt-example-2', kind: 'fix' as const, fixNumber: 1, priorAttemptId: 'attempt-example-1' },
        { ...collectedAttempt(COMMIT_C), id: 'attempt-example-3', kind: 'fix' as const, fixNumber: 2, priorAttemptId: 'attempt-example-2' },
      ],
      { wireReviewAssessment: true },
    );
    await conduct(harness, 'code-review', NOW);
    // The facts reader checks the CI read against the exact head.
    harness.setCiAnswer({ headSha: COMMIT_C, state: 'passed', reason: 'read' });
    const withReceipt = new Set(heads.filter((head) => head.receiptAt !== null).map((head) => head.receiptAt as string));
    harness.setFindLatestReceiptAnswer(async (request) => {
      if (request.kind !== 'code-review' || !withReceipt.has(request.candidateHeadSha)) {
        return { outcome: 'not-found' };
      }
      return {
        outcome: 'found',
        receipt: {
          receiptId: 'rcpt-' + request.candidateHeadSha.slice(0, 1),
          requestId: 'review-prior',
          kind: 'code-review' as const,
          reviewerModel: 'review-model-1',
          candidateHeadSha: request.candidateHeadSha,
          verdict: 'failed' as const,
          findings: [blockerFinding()],
        },
      };
    });
    harness.setChangedPaths(['src/ex.ts']);
    let reads = 0;
    const workOrderRepo = harness.deps.workOrderRepo;
    if (workOrderRepo === undefined) {
      throw new Error('fixture must wire the work order store');
    }
    const inner = workOrderRepo.findWorkOrderById.bind(workOrderRepo);
    Object.assign(harness.deps, {
      workOrderRepo: {
        findWorkOrderById: async (id: string) => {
          reads += 1;
          return inner(id);
        },
      },
    });
    return { harness, workOrderReads: () => reads };
  }

  it('two prior serious receipts read the work order no more often than one does', async () => {
    const one = await reReviewHarness([{ head: HEAD12_A, receiptAt: COMMIT_A }, { head: HEAD12_B, receiptAt: null }]);
    await advance(one.harness);
    const oneReceiptReads = one.workOrderReads();
    expect(oneReceiptReads).toBeGreaterThan(0);

    const two = await reReviewHarness([{ head: HEAD12_A, receiptAt: COMMIT_A }, { head: HEAD12_B, receiptAt: COMMIT_B }]);
    await advance(two.harness);
    expect(two.workOrderReads()).toBe(oneReceiptReads);
  });
});

describe('AdvanceLaneRunUseCase fix-round prepare with two failed reviews of one head', () => {
  const briefFinding: ReviewRequestFinding = { findingId: 'finding-1', severity: 'major', summary: 'misses a requirement', filePath: 'src/ex.ts', line: 9 };
  const BRIEF_FIX = '[major] src/ex.ts:9 — misses a requirement';
  const CODE_FIX = '[blocker] src/ex.ts:4 — blocks the acceptance check';

  interface SeededReview {
    readonly step: 'brief-check' | 'code-review';
    readonly reasonCode: 'review-failed' | 'review-passed';
    readonly findings: readonly ReviewRequestFinding[];
    readonly head12?: string;
    readonly receipt?: 'absent';
    /** How the receipt is stored, when its verdict word does not follow the step result. */
    readonly stored?: { readonly verdict: 'passed' } | { readonly verdict: 'failed'; readonly clearedByScope: true };
  }

  /** Journals the reviews in order, each with its own receipt, then enters `fixing`. */
  async function seedReviews(harness: Harness, reviews: readonly SeededReview[]): Promise<void> {
    const byRequest = new Map<string, SeededReview>();
    for (const review of reviews) {
      const key = reviewKey(review.step, 0, review.head12 ?? HEAD12_A);
      const requestId = 'review-' + harness.deps.newUlid();
      await appendIntent(harness, key, requestId, NOW);
      await appendResult(harness, key, 'completed', review.reasonCode, NOW);
      byRequest.set(requestId, review);
    }
    await conduct(harness, 'fixing', NOW);
    harness.setFindReceiptAnswer(async (request) => {
      const review = byRequest.get(request.requestId);
      if (review === undefined || review.receipt === 'absent') {
        return { outcome: 'not-found' };
      }
      return {
        outcome: 'found',
        receipt: {
          receiptId: 'rcpt-' + request.requestId,
          requestId: request.requestId,
          kind: review.step,
          reviewerModel: 'review-model-1',
          candidateHeadSha: COMMIT_A,
          verdict: review.reasonCode === 'review-failed' ? 'failed' : 'passed',
          findings: review.findings,
          ...review.stored,
        },
      };
    });
  }

  const briefFailed: SeededReview = { step: 'brief-check', reasonCode: 'review-failed', findings: [briefFinding] };
  const codeFailed: SeededReview = { step: 'code-review', reasonCode: 'review-failed', findings: [blockerFinding()] };

  async function numberedFixesOf(harness: Harness): Promise<readonly string[] | undefined> {
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'prepare', key: prepareKey(1, 0, 2), result: 'completed', reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    return harness.fixRequests[0]?.numberedFixes;
  }

  it('one brief of round 1 names the findings of both', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [briefFailed, codeFailed]);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX]);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain(BRIEF_FIX);
    expect(prose).toContain(CODE_FIX);
  });

  it('the order of the two reviews does not matter: the brief lists by severity', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [codeFailed, briefFailed]);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX]);
  });

  it('a minor finding of the other review does not stand in for blocking ones that are out of scope', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const minor: ReviewRequestFinding = { findingId: 'finding-7', severity: 'minor', summary: 'a small remark', filePath: 'src/ex.ts', line: 30 };
    const outside = { filePath: 'src/other.ts' };
    await seedReviews(harness, [
      { ...briefFailed, findings: [{ ...briefFinding, ...outside }, minor] },
      { ...codeFailed, findings: [{ ...blockerFinding(), ...outside }] },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'no-in-scope-findings' });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('a passed review of the same head adds nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [briefFailed, { ...codeFailed, reasonCode: 'review-passed' }]);

    expect(await numberedFixesOf(harness)).toEqual([BRIEF_FIX]);
  });

  it('a failed review of another head adds nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [{ ...codeFailed, head12: 'e'.repeat(12) }, briefFailed]);

    expect(await numberedFixesOf(harness)).toEqual([BRIEF_FIX]);
  });

  it('an unreadable receipt of the other review adds nothing and refuses nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [{ ...briefFailed, receipt: 'absent' }, codeFailed]);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX]);
  });

  it('the other review still makes a brief when every finding of the latest one is out of scope', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [briefFailed, { ...codeFailed, findings: [{ ...blockerFinding(), filePath: 'src/other.ts' }] }]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await numberedFixesOf(harness)).toEqual([BRIEF_FIX]);
  });

  it('two failed reviews with nothing in scope refuse no-in-scope-findings', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [briefFailed, codeFailed]);
    harness.setChangedPaths(['src/unrelated.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'no-in-scope-findings' });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('a gate failure of the head carries both reviews beside the failed command', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [briefFailed, codeFailed]);
    await seedGateFailure(harness);
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({ predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 10, detail: 'text' }),
    });

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX, '[gate] command 1 — fail, exit 1']);
  });

  it('a failed gate does not hand over the cleared major of a passed review', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const minor: ReviewRequestFinding = { findingId: 'finding-7', severity: 'minor', summary: 'a small remark', filePath: 'src/ex.ts', line: 30 };
    const cleared: ReviewRequestFinding = { findingId: 'finding-8', severity: 'major', summary: 'a cleared defect', filePath: 'src/ex.ts', line: 12 };
    await seedReviews(harness, [
      { step: 'code-review', reasonCode: 'review-passed', findings: [cleared, minor], stored: { verdict: 'failed', clearedByScope: true } },
    ]);
    await seedGateFailure(harness);
    await harness.executionJournal.appendJournalEntry({
      id: 'attempt-example-1:accept:' + COMMIT_A + ':0',
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT_A,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: JSON.stringify({ predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 10, detail: 'text' }),
    });

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('a small remark');
    expect(prose).not.toContain('a cleared defect');
  });

  it('the newest failed step decides, whatever the verdict word of its receipt', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [
      briefFailed,
      { ...codeFailed, findings: [{ ...briefFinding, filePath: 'src/other.ts' }], stored: { verdict: 'passed' } },
    ]);
    await appendIntent(harness, acceptKeyAt(HEAD12_A), null, NOW);
    await appendResult(harness, acceptKeyAt(HEAD12_A), 'completed', 'acceptance-rejected', NOW, 'review-findings');
    await conduct(harness, 'fixing', NOW);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'no-in-scope-findings' });
    expect(harness.fixRequests).toHaveLength(0);
  });

  it('hands over the minors of both failed reviews of one head', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [
      { ...briefFailed, findings: [briefFinding, { ...minorFinding(), findingId: 'finding-5', line: 31, summary: 'a brief minor' }] },
      { ...codeFailed, findings: [blockerFinding(), { ...minorFinding(), findingId: 'finding-6', line: 32, summary: 'a code minor' }] },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX]);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('- [minor] src/ex.ts:31 — a brief minor');
    expect(prose).toContain('- [minor] src/ex.ts:32 — a code minor');
  });

  it('leaves out a minor that is out of scope and never hands over a nit', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const outsideMinor: ReviewRequestFinding = { ...minorFinding(), findingId: 'finding-5', filePath: 'src/other.ts' };
    const stateMinor: ReviewRequestFinding = { ...minorFinding(), findingId: 'finding-6', line: 31, state: 'out-of-scope' };
    await seedReviews(harness, [
      { ...briefFailed, findings: [briefFinding, outsideMinor, stateMinor, nitFinding()] },
      { ...codeFailed, findings: [blockerFinding(), { ...outsideMinor, findingId: 'finding-7' }, { ...nitFinding(), findingId: 'finding-8' }] },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX]);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).not.toContain('a small remark');
    expect(prose).not.toContain('a tiny remark');
  });

  it('refuses as before when only minors are in scope', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [
      { ...briefFailed, findings: [{ ...briefFinding, filePath: 'src/other.ts' }, minorFinding()] },
      { ...codeFailed, findings: [{ ...blockerFinding(), filePath: 'src/other.ts' }, { ...minorFinding(), findingId: 'finding-5' }] },
    ]);
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', reasonCode: 'no-in-scope-findings' });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('hands over no minor when the changed paths are unknown', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [
      { ...briefFailed, findings: [briefFinding, minorFinding()] },
      { ...codeFailed, findings: [blockerFinding(), { ...minorFinding(), findingId: 'finding-5' }] },
    ]);

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX, BRIEF_FIX]);
    expect(harness.briefRequests[0]!.proseMarkdown).not.toContain('a small remark');
  });

  it('names no proof command for the test file of a minor', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedReviews(harness, [
      {
        ...codeFailed,
        findings: [blockerFinding(), { ...minorFinding(), findingId: 'finding-5', filePath: 'packages/other/src/x.test.ts', line: 12 }],
      },
    ]);
    harness.setChangedPaths(['src/ex.ts']);
    harness.deps.artifactPort.readTrackedPaths = async () => null;

    expect(await numberedFixesOf(harness)).toEqual([CODE_FIX]);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('- [minor] packages/other/src/x.test.ts:12 — a small remark');
    const proofBlock = (prose ?? '').split('Proof commands (each must exit 0):\n```\n')[1]?.split('\n```')[0] ?? '';
    expect(proofBlock).not.toContain('x.test.ts');
  });
});

describe('AdvanceLaneRunUseCase fix-round prepare from a failed pre-merge receipt', () => {
  type PreMergeReceipt = Extract<FindLatestReceiptOfKindResult, { readonly outcome: 'found' }>['receipt'];
  const major: ReviewRequestFinding = { findingId: 'finding-1', severity: 'major', summary: 'drops a field', filePath: 'src/ex.ts', line: 9 };
  const minor: ReviewRequestFinding = { findingId: 'finding-2', severity: 'minor', summary: 'a small remark', filePath: 'src/ex.ts', line: 30 };
  const MAJOR_FIX = '[major] src/ex.ts:9 — drops a field';

  const stepKey = (step: 'pre-merge' | 'premerge'): string => {
    const built = step === 'premerge'
      ? laneRunPremergeKey(RUN_ID, 0, HEAD12_A)
      : buildLaneRunStepKey({ runId: RUN_ID, round: 0, step, seatIndex: 0, attemptOrdinal: null, head12: HEAD12_A, retry: null });
    if (!built.ok) {
      throw new Error('fixture must build a ' + step + ' key');
    }
    return built.key;
  };

  /** A receipt an operator recorded with `evidence record-review`: the conductor never minted its request id. */
  const recorded = (findings: readonly ReviewRequestFinding[], verdict: 'passed' | 'failed' = 'failed'): PreMergeReceipt => ({
    receiptId: 'rcpt-recorded',
    requestId: 'review-recorded-by-hand',
    kind: 'pre-merge',
    reviewerModel: 'review-model-1',
    candidateHeadSha: COMMIT_A,
    verdict,
    findings,
  });

  /** The conductor's own pre-merge review ended `reviewReason`; the hold then failed on `receiptOf`'s receipt. */
  async function seedFailedHold(
    harness: Harness,
    reviewReason: 'review-passed' | 'review-failed',
    receiptOf: (attemptId: string) => PreMergeReceipt | null,
    options: { readonly post?: boolean } = {},
  ): Promise<void> {
    await appendIntent(harness, stepKey('pre-merge'), 'review-' + harness.deps.newUlid(), NOW);
    await appendResult(harness, stepKey('pre-merge'), 'completed', reviewReason, NOW);
    if (options.post !== false) {
      await appendIntent(harness, stepKey('premerge'), 'forge-' + harness.deps.newUlid(), NOW);
      await appendResult(harness, stepKey('premerge'), 'completed', 'premerge-failure', NOW);
    }
    await conduct(harness, 'fixing', NOW);
    harness.setFindLatestReceiptAnswer(async (request) => {
      const receipt = request.kind === 'pre-merge' && request.candidateHeadSha === COMMIT_A ? receiptOf(request.attemptId) : null;
      return receipt === null ? { outcome: 'not-found' } : { outcome: 'found', receipt };
    });
  }

  async function expectRefused(harness: Harness, expected: Record<string, unknown>): Promise<void> {
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'refused', ...expected });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  }

  it('a recorded failure after the conductor\'s own pre-merge review passed reaches the brief, and nothing says review-passed', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(harness, 'review-passed', () => recorded([major, minor]));

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);
    const prose = harness.briefRequests[0]!.proseMarkdown;
    expect(prose).toContain('1. ' + MAJOR_FIX);
    expect(prose).not.toContain('review-passed');
  });

  it('hands over the minors of a failed pre-merge review beside its serious finding', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(harness, 'review-failed', () => recorded([major, minor]));
    harness.setChangedPaths(['src/ex.ts']);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);
    expect(harness.briefRequests[0]!.proseMarkdown).toContain('- [minor] src/ex.ts:30 — a small remark');
  });

  it('a recorded minor-only failure hands its minor finding to the fix round', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(harness, 'review-passed', () => recorded([minor]));

    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([['[minor] src/ex.ts:30 — a small remark']]);
  });

  it('a recorded minor-only failure on a file the lane did not change still prepares, naming the finding', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(harness, 'review-passed', () => recorded([{ ...minor, filePath: 'src/other.ts' }]));
    harness.setChangedPaths(['src/ex.ts']);
    // The path must be tracked for the scope rule to read it as out of scope.
    harness.deps.artifactPort.readTrackedPaths = async () => ['src/ex.ts', 'src/other.ts'];

    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([['[minor] src/other.ts:30 — a small remark']]);
  });

  it('a recorded minor out of scope beside an in-scope nit still names the minor', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const nit: ReviewRequestFinding = { ...minor, findingId: 'finding-4', severity: 'nit', summary: 'a nit' };
    await seedFailedHold(harness, 'review-passed', () => recorded([{ ...minor, filePath: 'src/other.ts' }, nit]));
    harness.setChangedPaths(['src/ex.ts']);
    harness.deps.artifactPort.readTrackedPaths = async () => ['src/ex.ts', 'src/other.ts'];

    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([['[minor] src/other.ts:30 — a small remark']]);
  });

  it('a failure of the conductor\'s own pre-merge review hands its findings over too, with or without the posted status', async () => {
    for (const post of [true, false]) {
      const harness = await makeHarness(runRecord(), [collectedAttempt()]);
      await seedFailedHold(harness, 'review-failed', () => recorded([major]), { post });

      expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
      expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);
    }
  });

  it('after a fix attempt that added no commit, the next brief carries the receipt of the attempt the hold failed on', async () => {
    const roundOne = renderHandoverBrief({
      runId: RUN_ID, round: 1, branchName: 'wt', head12: HEAD12_A, source: 'review', findings: [major],
      gateReasonCodes: [], gatePredicates: [], proofCommands: [['corepack', 'yarn', 'build']], originalBrief: DEFAULT_PROSE,
    });
    if (!roundOne.ok) {
      throw new Error('fixture must render a round-1 handover');
    }
    const first = collectedAttempt();
    const noCommit: AttemptRecord = {
      ...buildFixAttempt({ fixAttemptId: 'attempt-example-2', workOrderId: 'wo-example-1', priorAttemptId: first.id, numberedFixes: [] }, 0),
      state: 'collected',
      briefDigest: simpleDeterministicHexDigest(roundOne.text + '\n' + FULL_MANIFEST_JSON),
      artifacts: first.artifacts,
    };
    const harness = await makeHarness(runRecord({ round: 1, attemptIds: [first.id, noCommit.id] }), [first, noCommit]);
    harness.setProse(roundOne.text);
    await seedFailedHold(harness, 'review-passed', (attemptId) => (attemptId === first.id ? recorded([major]) : null));
    await appendIntent(harness, prepareKey(1, 0, 2), noCommit.id, LATER);
    await appendResult(harness, prepareKey(1, 0, 2), 'completed', 'prepared', LATER);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);
  });

  it('when the hold failed under the newest attempt, an older attempt\'s receipt never stands in for a missing one', async () => {
    const first = collectedAttempt();
    const second: AttemptRecord = { ...first, id: 'attempt-example-2' };
    const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
    await appendIntent(harness, prepareKey(1, 0, 2), second.id, NOW);
    await appendResult(harness, prepareKey(1, 0, 2), 'completed', 'prepared', NOW);
    await seedFailedHold(harness, 'review-passed', (attemptId) => (attemptId === first.id ? recorded([major]) : null));

    await expectRefused(harness, { reasonCode: 'prepare-refused', detail: 'prepare-no-review-findings' });
  });

  it('refuses instead of sending a lane with nothing to fix when no failed receipt is found', async () => {
    for (const receipt of [null, recorded([], 'passed'), recorded([])]) {
      const harness = await makeHarness(runRecord(), [collectedAttempt()]);
      await seedFailedHold(harness, 'review-passed', () => receipt);
      await expectRefused(harness, { reasonCode: 'prepare-refused', detail: 'prepare-no-review-findings' });
    }
  });

  it('refuses when the receipt cannot be read, and never falls back to an older attempt\'s receipt', async () => {
    const first = collectedAttempt();
    const second: AttemptRecord = { ...first, id: 'attempt-example-2' };
    for (const unreadable of ['answer', 'throw'] as const) {
      const harness = await makeHarness({ ...runRecord(), attemptIds: [first.id, second.id] }, [first, second]);
      await seedFailedHold(harness, 'review-passed', () => recorded([major]));
      harness.setFindLatestReceiptAnswer(async (request) => {
        if (request.attemptId === first.id) {
          return { outcome: 'found', receipt: recorded([major]) };
        }
        if (unreadable === 'throw') {
          throw new Error('store unreadable');
        }
        return { outcome: 'unavailable', reason: 'unreadable' };
      });
      await expectRefused(harness, { reasonCode: 'prepare-refused', detail: 'prepare-review-receipt-unavailable' });
    }
  });

  it('hands over the in-scope findings only, and refuses when none is in scope', async () => {
    const outside: ReviewRequestFinding = { ...major, findingId: 'finding-3', filePath: 'src/other.ts' };
    const mixed = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(mixed, 'review-passed', () => recorded([outside, major]));
    mixed.setChangedPaths(['src/ex.ts']);
    expect(await advance(mixed)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(mixed.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);

    const none = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(none, 'review-passed', () => recorded([outside]));
    none.setChangedPaths(['src/ex.ts']);
    await expectRefused(none, { reasonCode: 'no-in-scope-findings' });
  });

  it('refuses to prepare a fix from a pre-merge review that its step passed by its scope', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    let requestId: string | null = null;
    await seedFailedHold(harness, 'review-passed', () => ({ ...recorded([major]), requestId: requestId!, clearedByScope: true }));
    const entries = await harness.runJournal.listForRun(RUN_ID);
    requestId = entries.find((entry) => entry.kind === 'intent' && entry.key === stepKey('pre-merge'))!.mintedId;
    expect(requestId).not.toBeNull();
    harness.setChangedPaths(null);

    await expectRefused(harness, { reasonCode: 'prepare-refused', detail: 'prepare-no-review-findings' });
  });

  it('a cleared mark without the passed step of this run changes nothing', async () => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    await seedFailedHold(harness, 'review-passed', () => ({ ...recorded([major]), clearedByScope: true }));
    harness.setChangedPaths(null);

    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests.map((request) => request.numberedFixes)).toEqual([[MAJOR_FIX]]);
  });

});
