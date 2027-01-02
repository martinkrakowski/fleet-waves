/**
 * Unit tests for K4-6: the conductor acts `stop` (a timeout and a forced run
 * stop mapped by the plan's §3.8 table), `collect` (with the edit-only commit
 * step first for an agy attempt) and `gate` (the typed verdict). Each writes
 * its keyed intent, performs the one external action and appends its result; a
 * refused stop is never read from its text. Every store is in-memory; no
 * runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type {
  AttemptRecord,
  CollectedAttemptArtifacts,
  CommandCompletionReceipt,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey, laneRunStopForceKey, laneRunStopKey } from '../../../domain/lane-run-keys.js';
import type { LaneDiffFinding } from '../../../domain/lane-diff-check.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import { laneRunGateUnknown } from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from '../../../domain/lane-run-journal.js';
import { parkLabelOf } from '../../../domain/park-label.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import type { ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import type {
  StopAttemptRequest,
  StopAttemptResult,
} from '../../ports/in/StopAttemptPort.in-port.js';
import type {
  CollectAttemptArtifactsRequest,
  CollectAttemptArtifactsResult,
} from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type {
  CommitEditOnlyAttemptRequest,
  CommitEditOnlyAttemptResult,
} from '../../ports/in/CommitEditOnlyAttemptPort.in-port.js';
import type {
  EvaluateAttemptGateRequest,
  EvaluateAttemptGateResult,
} from '../../ports/in/EvaluateAttemptGatePort.in-port.js';
import type {
  OpenReviewAssessmentRequest,
  OpenReviewAssessmentResult,
} from '../../ports/out/ReviewAssessmentPort.out-port.js';
import type {
  RecordGateReceiptsRequest,
  RecordGateReceiptsResult,
} from '../../ports/out/GateReceiptPort.out-port.js';
import type { GatePredicatePort, EvaluateGatePredicatesResult } from '../../ports/out/GatePredicatePort.out-port.js';
import type { ReviewRequest, ReviewRequestResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import type {
  DispatchAttemptRequest,
  DispatchAttemptResult,
} from '../../ports/in/DispatchAttemptPort.in-port.js';
import type {
  CancelPreparedAttemptRequest,
  CancelPreparedAttemptResult,
} from '../../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { GatePredicateResult } from '../../ports/out/GatePredicatePort.out-port.js';
import { boundedRedactedOutputTail } from '../../../infrastructure/adapters/GatePredicateAdapter.adapter.js';
import { RequestAttemptAcceptanceUseCase } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import { SessionStartSpacing } from '../advance-lane-run/session-start-gate.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const EXPIRED = '2026-10-27T11:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const DISPATCHED_AT = '2026-10-27T09:10:00.000Z';
const PROSE = '# brief\n';
const DEFAULT_MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const digestFor = (json: string): string => simpleDeterministicHexDigest(PROSE + '\n' + json);
const SHA = digestFor(DEFAULT_MANIFEST_JSON);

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

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

/** A seat plan with one review seat, so a brief-check can start beside the gate. */
const SEAT_PLAN_WITH_REVIEW = {
  ...SEAT_PLAN,
  review: [{ id: 'rv-1', model: 'reviewer-example-1', tool: 'opencode' }],
};

/** A seat plan with two review seats, so an unavailable seat can fall through to the next. */
const SEAT_PLAN_WITH_TWO_REVIEWS = {
  ...SEAT_PLAN,
  review: [
    { id: 'rv-1', model: 'reviewer-example-1', tool: 'opencode' },
    { id: 'rv-2', model: 'reviewer-example-2', tool: 'opencode' },
  ],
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

const AGY_RUNNER = {
  kind: 'agy' as const,
  remotePort: null,
  host: null,
  hostName: 'lane-host',
  agent: 'agy-agent',
  model: 'model-example-1',
  variant: null,
};

/** The recorded host of a conducted opencode attempt (KF-10/Q2a-2 invariant). */
const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: 'model-example-1',
  variant: null,
};

const WORK_ORDER_FIXTURE: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  ownedPaths: ['src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function receipt(overrides: Partial<CommandCompletionReceipt> = {}): CommandCompletionReceipt {
  return {
    attemptId: 'attempt-example-1',
    sessionId: 'session-example-1',
    endedAtIso: LATER,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
    ...overrides,
  };
}

function endedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attemptFixture({
    state: 'ended',
    sessionId: 'session-example-1',
    completionReceipt: receipt(),
    ...overrides,
  });
}

/** A run record via the domain entity, like the earlier K4 fixtures. */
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

function stepKey(parts: {
  readonly round: number;
  readonly step: 'dispatch' | 'stop' | 'collect' | 'gate' | 'prepare' | 'brief-check' | 'accept' | 'code-review';
  readonly seatIndex: number;
  readonly attemptOrdinal: number | null;
  readonly head12: string | null;
}): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: parts.round,
    step: parts.step,
    seatIndex: parts.seatIndex,
    attemptOrdinal: parts.attemptOrdinal,
    head12: parts.head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

function dispatchKey(): string {
  return stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
}

function stopKey(): string {
  return stepKey({ round: 0, step: 'stop', seatIndex: 0, attemptOrdinal: null, head12: null });
}

function retryStopKey(retry: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'stop',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: null,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a retry stop key');
  }
  return built.key;
}

function collectKey(): string {
  return stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 1, head12: null });
}

function gateKey(): string {
  return stepKey({ round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
}

/** The brief-check key the in-flight start builds: the same shape the brief-check state uses. */
function briefCheckKey(): string {
  return briefCheckAt(0, HEAD12);
}

/** The brief-check key of one seat at one head. */
function briefCheckAt(seatIndex: number, head12: string): string {
  return stepKey({ round: 0, step: 'brief-check', seatIndex, attemptOrdinal: null, head12 });
}

/** The code-review key the in-flight start builds: the same shape the code-review state uses. */
function codeReviewKey(): string {
  return stepKey({ round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
}

/** Reserve capacity for one prepared attempt, like the conductor's admission. */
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

function activeAnswer(attempt: AttemptRecord): ReconcileAttemptResult {
  return {
    outcome: 'active',
    attempt,
    status: {
      runnerReachable: 'reachable',
      workspacePreparation: 'prepared',
      workerCommand: 'active',
      completionReceipt: null,
      artifactsCollected: false,
    },
  };
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly stopRequests: readonly StopAttemptRequest[];
  readonly collectRequests: readonly CollectAttemptArtifactsRequest[];
  readonly commitRequests: readonly CommitEditOnlyAttemptRequest[];
  readonly gateRequests: readonly EvaluateAttemptGateRequest[];
  readonly callOrder: string[];
  readonly deps: AdvanceLaneRunDependencies;
  readonly reviewOpenRequests: readonly OpenReviewAssessmentRequest[];
  readonly reviewRequests: readonly ReviewRequest[];
  readonly gateReceiptRequests: readonly RecordGateReceiptsRequest[];
  /** The harness's work-order store (KF-36a-2); seeded with a copy of the fixture. */
  readonly workOrders: Map<string, WorkOrderRecord>;
  setManifest(json: string | null): Promise<void>;
  /** Serves a changed manifest on disk without re-freezing any attempt digest (SEC-5b digest-mismatch tests). */
  setChangedManifestOnDisk(json: string | null): void;
  setManifestVerdict(verdict: 'sealed' | 'missing' | 'mismatch'): void;
  setReconcileAnswer(answer: ReconcileAttemptResult): void;
  setStopAnswer(answer: (request: StopAttemptRequest) => Promise<StopAttemptResult>): void;
  setCollectAnswer(answer: (request: CollectAttemptArtifactsRequest) => Promise<CollectAttemptArtifactsResult>): void;
  setCommitAnswer(answer: CommitEditOnlyAttemptResult): void;
  setGateAnswer(answer: EvaluateAttemptGateResult): void;
  setReviewAssessmentAnswer(answer: OpenReviewAssessmentResult): void;
  setGateReceiptsAnswer(answer: RecordGateReceiptsResult): void;
}

interface HarnessOptions {
  readonly ceiling?: number;
  readonly wireStop?: boolean;
  readonly wireCollect?: boolean;
  readonly wireCommit?: boolean;
  readonly wireGate?: boolean;
  readonly wireReviewAssessment?: boolean;
  readonly wireGateReceipts?: boolean;
  /** Wire the KS6 brief-check fake: it records the request and answers a passed receipt. */
  readonly wireReviewRequest?: boolean;
  /** Wire the KF-36a `workOrderRelease` fake over the harness's work-order map. */
  readonly wireWorkOrderRelease?: boolean;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const stopRequests: StopAttemptRequest[] = [];
  const collectRequests: CollectAttemptArtifactsRequest[] = [];
  const commitRequests: CommitEditOnlyAttemptRequest[] = [];
  const gateRequests: EvaluateAttemptGateRequest[] = [];
  const reviewOpenRequests: OpenReviewAssessmentRequest[] = [];
  const gateReceiptRequests: RecordGateReceiptsRequest[] = [];
  const reviewRequests: ReviewRequest[] = [];
  const callOrder: string[] = [];
  // KF-36a-2: a per-harness work-order store, seeded with a copy of the fixture
  // (never the fixture itself — the release fake writes only into this map).
  const workOrders = new Map<string, WorkOrderRecord>([['wo-example-1', { ...WORK_ORDER_FIXTURE }]]);
  let manifestJson: string | null = DEFAULT_MANIFEST_JSON;
  let manifestVerdict: 'sealed' | 'missing' | 'mismatch' = 'missing';
  let reconcileAnswer: ReconcileAttemptResult = activeAnswer(attempts[attempts.length - 1] ?? attemptFixture());
  let reviewAssessmentAnswer: OpenReviewAssessmentResult = { outcome: 'open' };
  // null answers `recorded` with one receipt per request receipt (the honest default).
  let gateReceiptsAnswer: RecordGateReceiptsResult | null = null;
  let stopAnswer: (request: StopAttemptRequest) => Promise<StopAttemptResult> = async (request) => {
    const existing = await attemptRepo.findAttemptById(request.attemptId);
    if (existing === null) {
      return { outcome: 'refused', reason: 'attempt missing' };
    }
    const endedReceipt: CommandCompletionReceipt = {
      attemptId: existing.id,
      sessionId: existing.sessionId ?? 'session-example-1',
      endedAtIso: request.nowIso ?? LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: true,
    };
    const ended: AttemptRecord = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      state: 'ended',
      outcome: 'stopped',
      completionReceipt: endedReceipt,
      updatedAtIso: request.nowIso ?? LATER,
    };
    await attemptRepo.saveAttempt(ended);
    return { outcome: 'terminated', attempt: ended, receipt: endedReceipt, capacityReleased: true };
  };
  let collectAnswer: (request: CollectAttemptArtifactsRequest) => Promise<CollectAttemptArtifactsResult> = async (request) => {
    const existing = await attemptRepo.findAttemptById(request.attemptId);
    const collected: AttemptRecord = {
      ...(existing ?? attemptFixture({ id: request.attemptId })),
      revision: (existing?.revision ?? 0) + 1,
      state: 'collected',
      artifacts: COLLECTED_ARTIFACTS,
      updatedAtIso: LATER,
    };
    await attemptRepo.saveAttempt(collected);
    return { outcome: 'collected', artifacts: COLLECTED_ARTIFACTS };
  };
  let commitAnswer: CommitEditOnlyAttemptResult = { outcome: 'committed', headCommit: COMMIT, alreadyCommitted: false };
  let gateAnswer: EvaluateAttemptGateResult = { verdict: 'passed' };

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
    // AB-CB17B (fix): the trusted Proxy detector the gate-infrastructure
    // classifier requires (production wires `types.isProxy`).
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => manifestJson,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: manifestVerdict }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => reconcileAnswer,
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    workOrderRepo: {
      findWorkOrderById: async () => WORK_ORDER_FIXTURE,
    },
    ...(options.wireWorkOrderRelease === true
      ? {
          workOrderRelease: {
            saveWorkOrder: async (record: WorkOrderRecord) => {
              const stored = workOrders.get(record.id);
              // Mirror WorkOrderRepositoryAdapter.adapter.ts:76-78: a stale revision is an error.
              if (stored !== undefined && record.revision <= stored.revision) {
                throw new Error('stale work order revision');
              }
              workOrders.set(record.id, record);
            },
            findWorkOrderById: async (workOrderId: string) => workOrders.get(workOrderId) ?? null,
          },
        }
      : {}),
    newUlid: makeUlidMinter(),
    ...(options.ceiling !== undefined ? { perLaneCostCeiling: options.ceiling } : {}),
    ...(options.wireStop === false
      ? {}
      : {
          stopAttempt: {
            stopAttempt: async (request) => {
              stopRequests.push(request);
              return stopAnswer(request);
            },
          },
        }),
    ...(options.wireCollect === false
      ? {}
      : {
          collectAttemptArtifacts: {
            collectAttemptArtifacts: async (request) => {
              collectRequests.push(request);
              callOrder.push('collect');
              return collectAnswer(request);
            },
          },
        }),
    ...(options.wireCommit === false
      ? {}
      : {
          commitEditOnlyAttempt: {
            commitEditOnlyAttempt: async (request) => {
              commitRequests.push(request);
              callOrder.push('commit');
              return commitAnswer;
            },
          },
        }),
    ...(options.wireGate === false
      ? {}
      : {
          evaluateAttemptGate: {
            evaluateAttemptGate: async (request) => {
              gateRequests.push(request);
              return gateAnswer;
            },
          },
        }),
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
    ...(options.wireReviewRequest === true
      ? {
          sameModelFamily: (left: string, right: string) => left === right,
          reviewRequest: {
            requestReview: async (request: ReviewRequest): Promise<ReviewRequestResult> => {
              reviewRequests.push(request);
              return {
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
              };
            },
            findReviewReceipt: async () => ({ outcome: 'not-found' }) as const,
            findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }) as const,
          },
        }
      : {}),
    ...(options.wireGateReceipts === true
      ? {
          gateReceipts: {
            recordGateReceipts: async (request) => {
              gateReceiptRequests.push(request);
              return gateReceiptsAnswer ?? { outcome: 'recorded', count: request.receipts.length };
            },
          },
        }
      : {}),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    stopRequests,
    collectRequests,
    commitRequests,
    gateRequests,
    reviewOpenRequests,
    reviewRequests,
    gateReceiptRequests,
    workOrders,
    callOrder,
    deps,
    setManifest: async (json) => {
      manifestJson = json;
      // SEC-5b: a re-frozen manifest re-freezes the stored attempts' digests
      // too, so every read of the served manifest verifies against it.
      if (json !== null) {
        const digest = digestFor(json);
        for (const attempt of await attemptRepo.listAllAttempts()) {
          if (attempt.briefDigest !== digest) {
            await attemptRepo.saveAttempt({
              ...attempt,
              revision: (attempt.revision ?? 0) + 1,
              briefDigest: digest,
            });
          }
        }
      }
    },
    // The changed-on-disk path (SEC-5b): the served manifest changes without
    // any attempt digest being re-frozen — every digest read then mismatches.
    setChangedManifestOnDisk: (json) => {
      manifestJson = json;
    },
    setManifestVerdict: (verdict) => {
      manifestVerdict = verdict;
    },
    setReconcileAnswer: (answer) => {
      reconcileAnswer = answer;
    },
    setStopAnswer: (answer) => {
      stopAnswer = answer;
    },
    setCollectAnswer: (answer) => {
      collectAnswer = answer;
    },
    setCommitAnswer: (answer) => {
      commitAnswer = answer;
    },
    setGateAnswer: (answer) => {
      gateAnswer = answer;
    },
    setReviewAssessmentAnswer: (answer) => {
      reviewAssessmentAnswer = answer;
    },
    setGateReceiptsAnswer: (answer) => {
      gateReceiptsAnswer = answer;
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

async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function lastJournalState(harness: Harness): Promise<string | null> {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  const last = entries[entries.length - 1];
  return last === undefined ? null : last.kind === 'conduct' ? last.state : last.kind;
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
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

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

describe('AdvanceLaneRunUseCase stop, collect and gate acts (K4-6)', () => {
  it('test 1: a running attempt past its time limit is stopped as a timeout and the next advance seats it failed', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await appendIntent(harness, dispatchKey(), 'attempt-example-1', DISPATCHED_AT);
    await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', DISPATCHED_AT);
    harness.setReconcileAnswer(activeAnswer(running));
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-timeout',
    });
    expect(harness.stopRequests).toEqual([{ attemptId: 'attempt-example-1', nowIso: LATER }]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries[entries.length - 2]).toMatchObject({ kind: 'intent', key: stopKey() });
    expect(entries[entries.length - 1]).toMatchObject({
      kind: 'result',
      key: stopKey(),
      outcome: 'completed',
      reasonCode: 'stop-timeout',
    });
    const failed = await advance(harness);
    expect(failed).toEqual({ outcome: 'entered', state: 'seat-failed' });
  });

  it('test 2: a still-running stop is stop-unconfirmed and the next stop retries under /retry1', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await appendIntent(harness, dispatchKey(), 'attempt-example-1', DISPATCHED_AT);
    await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', DISPATCHED_AT);
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setStopAnswer(async () => ({ outcome: 'still-running', attempt: running, reason: 'the runner is still live' }));
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-unconfirmed',
    });
    const second = await advance(harness);
    expect(second).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: retryStopKey(1),
      result: 'completed',
      reasonCode: 'stop-unconfirmed',
    });
    expect(harness.stopRequests).toHaveLength(2);
  });

  it('test 3: a forced stop maps all four rows of the stop table', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });

    const hReleased = await makeHarness(runRecord(), [running]);
    await conduct(hReleased, 'running', NOW);
    await appendStopIntent(hReleased, 'force', NOW);
    const released = await advance(hReleased);
    expect(released).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force',
    });
    expect(await lastJournalState(hReleased)).toBe('stopped');

    const hHeld = await makeHarness(runRecord(), [attemptFixture({ state: 'running', sessionId: 'session-example-1' })]);
    await conduct(hHeld, 'running', NOW);
    await appendStopIntent(hHeld, 'force', NOW);
    hHeld.setStopAnswer(async (request) => {
      const existing = await hHeld.attemptRepo.findAttemptById(request.attemptId);
      const heldReceipt: CommandCompletionReceipt = {
        attemptId: existing?.id ?? request.attemptId,
        sessionId: existing?.sessionId ?? 'session-example-1',
        endedAtIso: request.nowIso ?? LATER,
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: true,
      };
      const ended: AttemptRecord = {
        ...(existing ?? attemptFixture({ id: request.attemptId })),
        revision: (existing?.revision ?? 0) + 1,
        state: 'ended',
        outcome: 'stopped',
        completionReceipt: heldReceipt,
        updatedAtIso: request.nowIso ?? LATER,
      };
      await hHeld.attemptRepo.saveAttempt(ended);
      return { outcome: 'terminated', attempt: ended, receipt: heldReceipt, capacityReleased: false };
    });
    const held = await advance(hHeld);
    expect(held).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force-slot-held',
    });
    expect(await lastJournalState(hHeld)).toBe('stopped');

    const hRunning = await makeHarness(runRecord(), [attemptFixture({ state: 'running', sessionId: 'session-example-1' })]);
    await conduct(hRunning, 'running', NOW);
    await appendStopIntent(hRunning, 'force', NOW);
    hRunning.setStopAnswer(async () => ({
      outcome: 'still-running',
      attempt: attemptFixture({ state: 'running', sessionId: 'session-example-1' }),
      reason: 'the runner is still live',
    }));
    const stillRunning = await advance(hRunning);
    expect(stillRunning).toEqual({ outcome: 'parked', reason: 'stop-unconfirmed', qualifier: null });
    const afterRunning = await hRunning.runRepo.get(RUN_ID);
    expect(afterRunning?.parked).toEqual({
      reason: 'stop-unconfirmed',
      qualifier: null,
      parkedFrom: 'running',
      questionId: null,
      class: 'other',
    });
    expect(afterRunning?.parkCount).toBe(1);

    const hRefused = await makeHarness(runRecord(), [attemptFixture({ state: 'running', sessionId: 'session-example-1' })]);
    await conduct(hRefused, 'running', NOW);
    await appendStopIntent(hRefused, 'force', NOW);
    hRefused.setStopAnswer(async (request) => {
      const existing = await hRefused.attemptRepo.findAttemptById(request.attemptId);
      await hRefused.attemptRepo.saveAttempt({
        ...(existing ?? attemptFixture({ id: request.attemptId })),
        revision: (existing?.revision ?? 0) + 1,
        state: 'cancelled',
        outcome: 'stopped',
        updatedAtIso: request.nowIso ?? LATER,
      });
      return { outcome: 'refused', reason: 'the example runner refused the stop' };
    });
    const refused = await advance(hRefused);
    expect(refused).toEqual({ outcome: 'parked', reason: 'stop-refused', qualifier: 'attempt-terminal' });
    const afterRefused = await hRefused.runRepo.get(RUN_ID);
    expect(afterRefused?.parked).toEqual({
      reason: 'stop-refused',
      qualifier: 'attempt-terminal',
      parkedFrom: 'running',
      questionId: null,
      class: 'other',
    });
  });

  it('test 4: a graceful stop during running before the deadline drains without calling the stop', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await appendIntent(harness, dispatchKey(), 'attempt-example-1', LATER);
    await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', LATER);
    await appendStopIntent(harness, 'graceful', NOW);
    harness.setReconcileAnswer(activeAnswer(running));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'stop-draining' });
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('test 5: collecting an ended opencode attempt runs the commit step first (SN1) and then collects', async () => {
    const ended = endedAttempt({ runner: CONDUCTED_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'completed',
      reasonCode: 'collected',
    });
    expect(harness.commitRequests).toEqual([{ attemptId: 'attempt-example-1', nowIso: LATER }]);
    expect(harness.collectRequests).toHaveLength(1);
    expect(harness.collectRequests[0]).toEqual({
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      expectedArtifacts: [],
      completionReceipt: ended.completionReceipt,
    });
    const stored = await harness.attemptRepo.findAttemptById('attempt-example-1');
    expect(stored?.state).toBe('collected');
  });

  it('test 6a: an agy collect runs the edit-only commit first, then collects', async () => {
    const ended = endedAttempt({ runner: AGY_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'completed',
      reasonCode: 'collected',
    });
    expect(harness.callOrder).toEqual(['commit', 'collect']);
    expect(harness.commitRequests).toEqual([{ attemptId: 'attempt-example-1', nowIso: LATER }]);
  });

  it('test 6b: a diff-findings commit refusal journals edit-only-diff-findings and the next advance parks step-refused collect', async () => {
    const findings: readonly LaneDiffFinding[] = [
      { path: 'packages/example/secret.txt', line: 3, rule: 'secret-shape' },
    ];
    const ended = endedAttempt({ runner: AGY_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    harness.setCommitAnswer({ outcome: 'refused', reason: 'diff-findings', findings });
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'refused',
      reasonCode: 'edit-only-diff-findings',
    });
    expect(harness.collectRequests).toHaveLength(0);
    const parked = await advance(harness);
    expect(parked).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'collect' });
  });

  it('test 6b2: an edit-only refusal without its own code journals the commit refusal as the detail; a coded one journals none', async () => {
    const coded = await makeHarness(runRecord(), [endedAttempt({ runner: AGY_RUNNER })]);
    await conduct(coded, 'collecting', NOW);
    coded.setCommitAnswer({ outcome: 'refused', reason: 'diff-findings', findings: [] });
    await advance(coded);
    const codedResult = (await coded.runJournal.listForKey(collectKey())).filter((entry) => entry.kind === 'result');
    expect(codedResult.map((entry) => [entry.reasonCode, entry.detail])).toEqual([['edit-only-diff-findings', null]]);

    const plain = await makeHarness(runRecord(), [endedAttempt({ runner: AGY_RUNNER })]);
    await conduct(plain, 'collecting', NOW);
    plain.setCommitAnswer({ outcome: 'refused', reason: 'brief-changed', findings: [] });
    expect(await advance(plain)).toMatchObject({ result: 'refused', reasonCode: 'edit-only-refused' });
    const plainResult = (await plain.runJournal.listForKey(collectKey())).filter((entry) => entry.kind === 'result');
    expect(plainResult.map((entry) => [entry.reasonCode, entry.detail])).toEqual([['edit-only-refused', 'brief-changed']]);
  });

  it('test 6c: an unknown commit is ambiguous and the next advance parks ambiguous collect', async () => {
    const ended = endedAttempt({ runner: AGY_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    harness.setCommitAnswer({ outcome: 'unknown', reason: 'host unreadable', step: 'diff', code: 'diff-error' });
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'ambiguous',
      reasonCode: 'edit-only-unknown',
    });
    // CB24: the ambiguous result carries the step and code, never null.
    const unknownResults = (await harness.runJournal.listForKey(collectKey())).filter((entry) => entry.kind === 'result');
    expect(unknownResults.map((entry) => entry.detail)).toEqual(['unknown-diff-diff-error']);
    expect(harness.collectRequests).toHaveLength(0);
    const parked = await advance(harness);
    expect(parked).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'collect' });
  });

  it('test 6d: a nothing-to-commit commit collects and a zero-commit collection seats the attempt failed', async () => {
    const ended = endedAttempt({ runner: AGY_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    harness.setCommitAnswer({ outcome: 'nothing-to-commit' });
    harness.setCollectAnswer(async (request) => {
      const existing = await harness.attemptRepo.findAttemptById(request.attemptId);
      const artifacts: CollectedAttemptArtifacts = {
        headCommit: COMMIT,
        commitsSinceBase: [],
        collectedArtifactPaths: [],
        notes: 'present',
      };
      await harness.attemptRepo.saveAttempt({
        ...(existing ?? attemptFixture({ id: request.attemptId })),
        revision: (existing?.revision ?? 0) + 1,
        state: 'collected',
        artifacts,
        updatedAtIso: LATER,
      });
      return { outcome: 'collected', artifacts };
    });
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'completed',
      reasonCode: 'collected',
    });
    const failed = await advance(harness);
    expect(failed).toEqual({ outcome: 'entered', state: 'seat-failed' });
  });

  it('test 7: a graceful drain still collects', async () => {
    const ended = endedAttempt();
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    await appendStopIntent(harness, 'graceful', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'completed',
      reasonCode: 'collected',
    });
    expect(harness.collectRequests).toHaveLength(1);
  });

  it('GATEPHASE: with the switch on the gate act asks for the fast phase and journals a phased pass', async () => {
    const h = await makeHarness(runRecord(), [attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS })]);
    h.setManifestVerdict('sealed');
    (h.deps as { gatePhases?: boolean }).gatePhases = true;
    h.setGateAnswer({ verdict: 'passed', results: [], commandIndexes: [] });
    await conduct(h, 'gating', NOW);
    expect(await advance(h)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-passed' });
    expect(h.gateRequests).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true, phase: 'fast' }]);
    const journal = await h.runJournal.listForRun(RUN_ID);
    expect(journal.some((entry) => entry.reasonCode === 'gate-passed' && entry.detail === 'phased')).toBe(true);
  });

  it('test 8: the gate act journals the typed verdict at the collected head and the next advance follows it', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });

    const hPass = await makeHarness(runRecord(), [collected]);
    hPass.setManifestVerdict('sealed');
    await conduct(hPass, 'gating', NOW);
    const passed = await advance(hPass);
    expect(passed).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(hPass.gateRequests).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true }]);
    expect(await advance(hPass)).toEqual({ outcome: 'entered', state: 'brief-check' });

    const hFail = await makeHarness(runRecord(), [collected]);
    hFail.setManifestVerdict('sealed');
    await conduct(hFail, 'gating', NOW);
    hFail.setGateAnswer({ verdict: 'failed', reason: 'Gate predicate command 1 failed' });
    const failed = await advance(hFail);
    expect(failed).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-failed',
    });
    // GD1: the run's single gate-failed run retries once under /retry1; the
    // retry's own failure is the second gate-failed at (round, head), so the
    // advance after it takes the failure path into fixing.
    const hFailRetryBuilt = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: 1,
    });
    expect(hFailRetryBuilt.ok).toBe(true);
    if (!hFailRetryBuilt.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    expect(await advance(hFail)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: hFailRetryBuilt.key,
      result: 'completed',
      reasonCode: 'gate-failed',
    });
    expect(await advance(hFail)).toEqual({ outcome: 'entered', state: 'fixing' });

    const hUnknown = await makeHarness(runRecord(), [collected]);
    hUnknown.setManifestVerdict('sealed');
    await conduct(hUnknown, 'gating', NOW);
    hUnknown.setGateAnswer({ verdict: 'unknown', reason: 'predicates unavailable' });
    const unknown = await advance(hUnknown);
    expect(unknown).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'ambiguous',
      reasonCode: 'gate-unknown',
    });
    const retryBuilt = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'gate',
      seatIndex: 0,
      attemptOrdinal: null,
      head12: HEAD12,
      retry: 1,
    });
    expect(retryBuilt.ok).toBe(true);
    if (!retryBuilt.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    const retried = await advance(hUnknown);
    expect(retried).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retryBuilt.key,
      result: 'ambiguous',
      reasonCode: 'gate-unknown',
    });
    expect(await advance(hUnknown)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'gate' });
  });

  it('LINTARCH2: an unknown gate for a linter that could not run is ambiguous gate-unknown and enters no fix round', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'unknown', reason: 'linter could not run (exit 2)' });
    const result = await advance(h);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'ambiguous',
      reasonCode: 'gate-unknown',
    });
    expect(result).not.toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('GC2: an unknown gate journals a code-only detail, never the free text reason', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'unknown', reason: 'Unknown: gate run 4 requires a stored run /home/x/secret-path alice' });
    await advance(h);
    const results = (await h.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(1);
    const detail = results[0]!.kind === 'result' ? results[0]!.detail : 'wrong-kind';
    expect(detail).toBe('prior-run-ineligible');
    // Free text that matches no known code is never copied into the journal.
    const h2 = await makeHarness(runRecord(), [collected]);
    h2.setManifestVerdict('sealed');
    await conduct(h2, 'gating', NOW);
    h2.setGateAnswer({ verdict: 'unknown', reason: 'Unknown: alice secret phrase' });
    await advance(h2);
    const results2 = (await h2.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results2[0]!.kind === 'result' ? results2[0]!.detail : null).toBe('gate-reason-unclassified');
  });

  it('GC2: a refused gate run with two stored failures is a gate-failed result and takes the fix path, not a retry', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'unknown', reason: 'Unknown: refused', refused: 'failures-exhausted' });
    expect(await advance(h)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-failed',
    });
    const results = (await h.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results[0]!.kind === 'result' ? results[0]!.detail : null).toBe('gate-failures-exhausted');
  });

  it('GC2: any other refused gate run gets gate-run-refused, which is no unknown retry and burns no budget', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'unknown', reason: 'Unknown: refused', refused: 'prior-run-ineligible' });
    expect(await advance(h)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-run-refused',
    });
    const entries = await h.runJournal.listForRun(RUN_ID);
    expect(laneRunGateUnknown(entries, RUN_ID, HEAD12)).toMatchObject({ retry: 0, refused: true });
    // The refusal parks (resumable, visible), never waits forever and never mints a retry.
    expect(await advance(h)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'gate' });
    expect(h.gateRequests).toHaveLength(1);

    // A resume from that park grants one more gate run.
    const saved = await h.runRepo.get(RUN_ID);
    const resume = new ResumeLaneRunUseCase({ runRepo: h.runRepo, runJournal: h.runJournal, newUlid: h.deps.newUlid });
    const requested = await resume.requestResume({
      runId: RUN_ID, via: 'cli', expectedRevision: saved?.revision, entryId: h.deps.newUlid(),
      nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(requested.outcome).toBe('resume-recorded');
    const applied = await resume.applyPendingResume({
      runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(applied.outcome).toBe('resumed');
    h.setGateAnswer({ verdict: 'passed' });
    const retryBuilt = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: 1,
    });
    if (!retryBuilt.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    expect(await advance(h, { nowIso: '2026-10-27T10:03:00.000Z' })).toMatchObject({
      outcome: 'acted', step: 'gate', key: retryBuilt.key, result: 'completed', reasonCode: 'gate-passed',
    });
  });

  it('a .git folder that changed during a check parks at once under its own label, and only a resume gates again', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'unknown', reason: 'Gate predicate unknown', gitFolderChanged: 'the .git folder of the worktree changed while the command ran' });
    expect(await advance(h)).toMatchObject({ outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-run-refused' });
    expect(await advance(h)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const entries = await h.runJournal.listForRun(RUN_ID);
    expect(parkLabelOf(entries, RUN_ID)).toBe('git-folder-changed');
    expect(entries.find((entry) => entry.kind === 'result' && entry.key === gateKey())).toMatchObject({ detail: 'git-folder-changed-while-the-command-ran' });
    await advance(h);
    expect(h.gateRequests).toHaveLength(1);

    const resume = new ResumeLaneRunUseCase({ runRepo: h.runRepo, runJournal: h.runJournal, newUlid: h.deps.newUlid });
    const nowIso = '2026-10-27T10:02:00.000Z';
    const saved = await h.runRepo.get(RUN_ID);
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', expectedRevision: saved?.revision, entryId: h.deps.newUlid(), nowIso })).toMatchObject({ outcome: 'resume-recorded' });
    expect(await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso })).toMatchObject({ outcome: 'resumed' });
    h.setGateAnswer({ verdict: 'passed' });
    expect(await advance(h, { nowIso })).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-passed' });
    expect(h.gateRequests).toMatchObject([{}, { gateRun: 1 }]);
  });

  it('test 8f (ASYNC-GATE): a pending gate waits without a result, and each later advance reconciles the same key until the verdict', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const h = await makeHarness(runRecord(), [collected]);
    h.setManifestVerdict('sealed');
    await conduct(h, 'gating', NOW);
    h.setGateAnswer({ verdict: 'pending', reason: 'gate jobs are running' });

    // The act and two reconciles wait; none journals a result or runs a second gate.
    expect(await advance(h)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(await advance(h)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(await advance(h)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(h.gateRequests.every((request) => request.allowPending === true)).toBe(true);

    h.setGateAnswer({ verdict: 'passed' });
    expect(await advance(h)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(await advance(h)).toEqual({ outcome: 'entered', state: 'brief-check' });
  });

  it('test 8c: a congested gate run records gate-congested, waits the backoff, then retries under /retry1 and passes into brief-check', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'unknown', reason: 'gate slot wait limit reached', congested: true });

    // Run 0: congestion is completed (never ambiguous) and the run is not parked.
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-congested',
    });
    expect(harness.gateRequests).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true }]);

    // Within the backoff the decider waits, never parks.
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-congested' });

    // After the backoff the next advance acts the gate under /retry1, passing gateRun 1.
    const retryBuilt = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'gate',
      seatIndex: 0,
      attemptOrdinal: null,
      head12: HEAD12,
      retry: 1,
    });
    expect(retryBuilt.ok).toBe(true);
    if (!retryBuilt.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    const retryKey = retryBuilt.key;
    harness.setGateAnswer({ verdict: 'passed', results: [] });
    const second = await advance(harness, { nowIso: '2026-10-27T10:02:01.000Z' });
    expect(second).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retryKey,
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests).toEqual([
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true },
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true, gateRun: 1 },
    ]);
    // The retry's journal entries exist under /retry1: run 0 never sealed the head.
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'intent' && entry.key === retryKey)).toBe(true);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === retryKey && entry.reasonCode === 'gate-passed')).toBe(true);

    // A pass then enters brief-check.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
  });

  it('test 8d: repeated congestion retries to the bound and then parks ambiguous gate', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'unknown', reason: 'gate slot wait limit reached', congested: true });

    // Run 0 is congested (recorded at LATER by the default advance) and never parks.
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-congested',
    });

    // The retry sequence spans the 60s backoffs, so extend the run lease past it
    // (the lease window is bounded at 10 minutes).
    const renewed = await harness.runRepo.renewLease(RUN_ID, {
      holderId: HOLDER,
      fence: 1,
      leaseUntilIso: '2026-10-27T10:10:00.000Z',
      nowIso: NOW,
    });
    expect(renewed.outcome).toBe('saved');

    // Retries 1..6, each past the backoff, all congested; never parked.
    let tick = Date.parse('2026-10-27T10:02:01.000Z');
    for (let n = 1; n <= 6; n += 1) {
      const acted = await advance(harness, { nowIso: new Date(tick).toISOString() });
      expect(acted).toMatchObject({
        outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-congested',
      });
      tick += 61_000;
    }

    // Past the bound the next advance parks ambiguous at the gate.
    expect(await advance(harness, { nowIso: new Date(tick).toISOString() })).toEqual({
      outcome: 'parked', reason: 'ambiguous', qualifier: 'gate',
    });
  });

  it('test 8e (KF-30c2, real path): a real gate recovers a congested run under /retry1 and journals /g1 predicates', async () => {
    // A real RequestAttemptAcceptanceUseCase over the harness's execution
    // journal: its first evaluation hits a gate-slot congestion, its second
    // passes. The conductor's gate step runs it through AdvanceLaneRunUseCase,
    // so the run waits out the backoff and the retry reads /retry1.
    const GATE_PROSE = '# Brief\n';
    const GATE_SPEC = { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] };
    const GATE_MANIFEST = JSON.stringify({
      baseCommit: COMMIT,
      allowedPathPrefixes: ['src'],
      acceptanceSpec: GATE_SPEC,
    });
    const gateAttempt = attemptFixture({
      state: 'collected',
      artifacts: COLLECTED_ARTIFACTS,
      briefDigest: simpleDeterministicHexDigest(GATE_PROSE + '\n' + GATE_MANIFEST),
    });
    const harness = await makeHarness(runRecord(), [gateAttempt]);
    harness.setManifestVerdict('sealed');

    class FlakyGatePredicatePort implements GatePredicatePort {
      private calls = 0;
      async evaluateGatePredicates(): Promise<EvaluateGatePredicatesResult> {
        this.calls += 1;
        const verdict: GatePredicateResult['verdict'] = this.calls === 1 ? 'unknown' : 'pass';
        return {
          outcome: 'evaluated',
          results: [
            { name: 'commit', kind: 'commit', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'head ' + COMMIT },
            { name: 'diff-check', kind: 'diff-check', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'clean' },
            {
              name: 'command 1: corepack yarn build',
              kind: 'command',
              verdict,
              exitCode: this.calls === 1 ? 75 : 0,
              durationMs: 1,
              detail: this.calls === 1 ? 'gate slot wait limit reached' : 'exit 0',
              ...(this.calls === 1 ? { cause: 'gate-slot-wait-limit' as const } : {}),
            },
          ],
        };
      }
    }
    const realGate = new RequestAttemptAcceptanceUseCase({
      attemptRepo: harness.attemptRepo,
      acceptancePort: {
        assessHeadAcceptance: async () => {
          throw new Error('not used by this test');
        },
        assessHeadReceipts: async () => {
          throw new Error('not used by this test');
        },
      },
      artifactPort: {
        readBriefFile: async () => GATE_PROSE,
        readBriefManifest: async () => GATE_MANIFEST,
      },
      gatePredicates: new FlakyGatePredicatePort(),
      journal: harness.executionJournal,
    });
    const wired = {
      evaluateAttemptGate: async (request: Parameters<typeof realGate.evaluateAttemptGate>[0]) => {
        (harness.gateRequests as EvaluateAttemptGateRequest[]).push(request);
        return realGate.evaluateAttemptGate(request);
      },
    };
    Object.assign(harness.deps, { evaluateAttemptGate: wired });

    await conduct(harness, 'gating', NOW);

    // Run 0: the real gate is congested and the conductor records it completed.
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-congested',
    });
    expect(harness.gateRequests).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true }]);

    // Within the backoff the run waits.
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-congested' });

    // After the backoff the next advance re-runs under /retry1 and passes.
    const retryBuilt = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'gate',
      seatIndex: 0,
      attemptOrdinal: null,
      head12: HEAD12,
      retry: 1,
    });
    expect(retryBuilt.ok).toBe(true);
    if (!retryBuilt.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    const second = await advance(harness, { nowIso: '2026-10-27T10:02:01.000Z' });
    expect(second).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retryBuilt.key,
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests).toEqual([
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true },
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true, gateRun: 1 },
    ]);

    // The execution journal holds the /g1 predicate entries and run 0's are
    // unchanged (still the congestion, with its cause).
    const journalEntries = await harness.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
    const g1 = journalEntries.filter((entry) => entry.id.startsWith(`attempt-example-1:accept:${COMMIT}/g1:`));
    expect(g1.map((entry) => entry.id)).toEqual([
      `attempt-example-1:accept:${COMMIT}/g1:0`,
      `attempt-example-1:accept:${COMMIT}/g1:1`,
      `attempt-example-1:accept:${COMMIT}/g1:2`,
      `attempt-example-1:accept:${COMMIT}/g1:3`,
    ]);
    const run0 = journalEntries.filter((entry) => entry.id.startsWith(`attempt-example-1:accept:${COMMIT}:`));
    expect(run0.map((entry) => entry.id)).toEqual([
      `attempt-example-1:accept:${COMMIT}:0`,
      `attempt-example-1:accept:${COMMIT}:1`,
      `attempt-example-1:accept:${COMMIT}:2`,
      `attempt-example-1:accept:${COMMIT}:3`,
    ]);
    expect(run0[3]).toMatchObject({ status: 'ambiguous' });
    expect(JSON.parse(run0[3]?.detail ?? '{}')).toMatchObject({
      predicate: 'command 1: corepack yarn build',
      verdict: 'unknown',
      cause: 'gate-slot-wait-limit',
    });
  });

  it('test 8b: a gating run whose collection is not sealed parks artifacts-unsealed and never gates', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    for (const verdict of ['missing', 'mismatch'] as const) {
      const harness = await makeHarness(runRecord(), [collected]);
      harness.setManifestVerdict(verdict);
      await conduct(harness, 'gating', NOW);
      expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'artifacts-unsealed', qualifier: null });
      expect(harness.gateRequests).toEqual([]);
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === gateKey())).toEqual([]);
    }
  });

  it('test 5b: a manifest whose expectedArtifacts is not a string array refuses the collect without calling it', async () => {
    const ended = endedAttempt({ runner: CONDUCTED_RUNNER });
    const harness = await makeHarness(runRecord(), [ended]);
    await harness.setManifest(JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: 'all' }));
    await conduct(harness, 'collecting', NOW);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'refused',
      reasonCode: 'collect-refused',
    });
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('test 5c: an absent frozen manifest refuses the collect before the edit-only commit or the collector', async () => {
    const agyEnded = endedAttempt({ runner: AGY_RUNNER });
    for (const attempt of [endedAttempt(), agyEnded]) {
      const harness = await makeHarness(runRecord(), [attempt]);
      await harness.setManifest(null);
      await conduct(harness, 'collecting', NOW);
      // RSTPARK1b: two transient waits, then the refusal.
      for (let wait = 0; wait < 2; wait += 1) {
        expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
      }
      expect(await advance(harness)).toEqual({
        outcome: 'acted',
        step: 'collect',
        key: collectKey(),
        result: 'refused',
        reasonCode: 'collect-refused',
      });
      expect(harness.collectRequests).toHaveLength(0);
      expect(harness.commitRequests).toHaveLength(0);
    }
  });

  it('test 5d: a changed frozen manifest refuses the collect, read digest-verified (SEC-5b)', async () => {
    // The served manifest is a legitimate re-freeze whose bytes no attempt
    // recorded: the collect must refuse on the digest itself, before the
    // edit-only commit touches git (the changed-on-disk path, never
    // `setManifest`, which re-freezes the digests).
    const ended = endedAttempt();
    const harness = await makeHarness(runRecord(), [ended]);
    harness.setChangedManifestOnDisk(
      JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: ['src/index.ts'] }),
    );
    await conduct(harness, 'collecting', NOW);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'refused',
      reasonCode: 'collect-refused',
    });
    expect(harness.collectRequests).toHaveLength(0);
    expect(harness.commitRequests).toHaveLength(0);
  });

  it('test 9: each absent port is not-wired with its step and writes nothing', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const hStop = await makeHarness(runRecord(), [running], { wireStop: false });
    await conduct(hStop, 'running', NOW);
    await appendIntent(hStop, dispatchKey(), 'attempt-example-1', DISPATCHED_AT);
    await appendResult(hStop, dispatchKey(), 'completed', 'dispatch-started', DISPATCHED_AT);
    hStop.setReconcileAnswer(activeAnswer(running));
    expect(await advance(hStop)).toEqual({ outcome: 'not-wired', step: 'stop' });
    expect(await hStop.runJournal.listForRun(RUN_ID)).toHaveLength(3);

    const hCollect = await makeHarness(runRecord(), [endedAttempt()], { wireCollect: false });
    await conduct(hCollect, 'collecting', NOW);
    expect(await advance(hCollect)).toEqual({ outcome: 'not-wired', step: 'collect' });
    expect(await hCollect.runJournal.listForRun(RUN_ID)).toHaveLength(1);

    const hCommit = await makeHarness(runRecord(), [endedAttempt({ runner: AGY_RUNNER })], { wireCommit: false });
    await conduct(hCommit, 'collecting', NOW);
    expect(await advance(hCommit)).toEqual({ outcome: 'not-wired', step: 'collect' });
    expect(await hCommit.runJournal.listForRun(RUN_ID)).toHaveLength(1);
    expect(hCommit.collectRequests).toHaveLength(0);

    const hGate = await makeHarness(runRecord(), [attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS })], { wireGate: false });
    await conduct(hGate, 'gating', NOW);
    expect(await advance(hGate)).toEqual({ outcome: 'not-wired', step: 'gate' });
    expect(await hGate.runJournal.listForRun(RUN_ID)).toHaveLength(1);
  });

  it('test 10: halt during a drain parks before collect or gate, and lifts back into the collect', async () => {
    const hCollect = await makeHarness(runRecord(), [endedAttempt()]);
    await conduct(hCollect, 'collecting', NOW);
    await appendStopIntent(hCollect, 'graceful', NOW);
    const parkedCollect = await advance(hCollect, { halted: true });
    expect(parkedCollect).toEqual({ outcome: 'parked', reason: 'halted', qualifier: null });
    expect(hCollect.commitRequests).toHaveLength(0);
    expect(hCollect.collectRequests).toHaveLength(0);
    const lifted = await advance(hCollect, { halted: false });
    expect(lifted).toEqual({ outcome: 'entered', state: 'collecting' });
    const collectedResult = await advance(hCollect);
    expect(collectedResult).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: collectKey(),
      result: 'completed',
      reasonCode: 'collected',
    });

    const hGate = await makeHarness(
      runRecord(),
      [attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS })],
    );
    await conduct(hGate, 'gating', NOW);
    await appendStopIntent(hGate, 'graceful', NOW);
    const parkedGate = await advance(hGate, { halted: true });
    expect(parkedGate).toEqual({ outcome: 'parked', reason: 'halted', qualifier: null });
    expect(hGate.gateRequests).toHaveLength(0);
  });

  it('test 11: a lapsed lease refuses lease-expired before any collect write', async () => {
    const harness = await makeHarness(runRecord(), [endedAttempt()]);
    await conduct(harness, 'collecting', NOW);
    const result = await advance(harness, { nowIso: EXPIRED });
    expect(result).toEqual({ outcome: 'refused', reason: 'lease-expired' });
    expect(harness.collectRequests).toHaveLength(0);
    expect(await harness.runJournal.listForRun(RUN_ID)).toHaveLength(1);
  });

  it('test 12: a forced-stop reconcile reads the reservation: a still-held slot is stop-force-slot-held, else stop-force', async () => {
    const terminal = () => attemptFixture({ state: 'ended', sessionId: 'session-example-1', completionReceipt: receipt() });

    const heldHarness = await makeHarness(runRecord(), [terminal()]);
    await conduct(heldHarness, 'running', NOW);
    await appendStopIntent(heldHarness, 'force', NOW);
    await appendIntent(heldHarness, stopKey(), null, NOW);
    await heldHarness.executionJournal.saveCapacityReservation({
      id: heldHarness.deps.newUlid(),
      attemptId: 'attempt-example-1',
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const held = await advance(heldHarness);
    expect(held).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force-slot-held',
    });
    expect(heldHarness.stopRequests).toHaveLength(0);
    expect(await lastJournalState(heldHarness)).toBe('stopped');

    const releasedHarness = await makeHarness(runRecord(), [terminal()]);
    await conduct(releasedHarness, 'running', NOW);
    await appendStopIntent(releasedHarness, 'force', NOW);
    await appendIntent(releasedHarness, stopKey(), null, NOW);
    const released = await advance(releasedHarness);
    expect(released).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force',
    });
    expect(await lastJournalState(releasedHarness)).toBe('stopped');
  });

  describe('KF-13a: a wired gate records one verification receipt per acceptance check', () => {
    const CHECKS_MANIFEST = JSON.stringify({
      stepLimit: 100,
      timeLimitSeconds: 2700,
      expectedArtifacts: [],
      acceptanceChecks: ['build', 'test'],
      modelAssignment: { model: 'model-example-1' },
    });

    function commandResult(
      name: string,
      verdict: GatePredicateResult['verdict'],
      exitCode: number | null,
      kind: GatePredicateResult['kind'] = 'command',
    ): GatePredicateResult {
      return { name, kind, verdict, exitCode, durationMs: 1, detail: 'exit ' + String(exitCode) };
    }

    it('records two receipts in check order after opening the assessment with the same requiredChecks', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('commit', 'pass', null, 'commit'),
          commandResult('diff-check', 'pass', null, 'diff-check'),
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      expect(harness.reviewOpenRequests).toHaveLength(1);
      expect(harness.reviewOpenRequests[0]).toEqual({
        attemptId: 'attempt-example-1',
        projectId: 'project-example-1',
        candidateHeadSha: COMMIT,
        policyRevision: 'policy-example-1',
        implementerModel: 'model-example-1',
        requiredChecks: ['build', 'test'],
      });
      expect(harness.gateReceiptRequests).toHaveLength(1);
      expect(harness.gateReceiptRequests[0]).toMatchObject({
        attemptId: 'attempt-example-1',
        projectId: 'project-example-1',
        candidateHeadSha: COMMIT,
        hostId: 'lane-host-example',
        policyRevision: 'policy-example-1',
        completedAtIso: LATER,
        evidenceRef: 'run-journal:' + gateKey(),
        receipts: [
          { procedureName: 'build', result: 'pass', exitCode: 0 },
          { procedureName: 'test', result: 'pass', exitCode: 0 },
        ],
      });
      // Receipts are recorded before the run result is appended.
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(entries[entries.length - 1]).toMatchObject({
        kind: 'result',
        key: gateKey(),
        outcome: 'completed',
        reasonCode: 'gate-passed',
      });
    });

    it('records the failing receipt and the run result is still gate-failed', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'failed',
        reason: 'Gate predicate command 1 failed',
        results: [
          commandResult('commit', 'pass', null, 'commit'),
          commandResult('diff-check', 'pass', null, 'diff-check'),
          commandResult('command 1: build', 'fail', 2),
          commandResult('command 2: test', 'skipped', null),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-failed',
      });
      expect(harness.gateReceiptRequests).toHaveLength(1);
      expect(harness.gateReceiptRequests[0]?.receipts).toEqual([
        { procedureName: 'build', result: 'fail', exitCode: 2 },
        { procedureName: 'test', result: 'skipped', exitCode: null },
      ]);
    });

    it('records nothing when the gateReceipts dep is absent', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], { wireReviewAssessment: true });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      expect(harness.reviewOpenRequests).toHaveLength(0);
      expect(harness.gateReceiptRequests).toHaveLength(0);
    });

    it('fails closed to gate-unknown when the assessment open is unavailable', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setReviewAssessmentAnswer({ outcome: 'unavailable', reason: 'head-mismatch' });
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'ambiguous',
        reasonCode: 'gate-unknown',
      });
      expect(harness.gateReceiptRequests).toHaveLength(0);
      const gateResults = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
      expect(gateResults[gateResults.length - 1]!.kind === 'result' ? gateResults[gateResults.length - 1]!.detail : 'wrong').toBe('assessment-head-mismatch');
    });

    it('GATERETRY1: receipts that failed once are recorded again by the retry, which then passes', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], { wireReviewAssessment: true, wireGateReceipts: true });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      const passed = {
        verdict: 'passed' as const,
        results: [commandResult('command 1: build', 'pass', 0), commandResult('command 2: test', 'pass', 0)],
      };
      harness.setGateReceiptsAnswer({ outcome: 'unavailable', reason: 'host gone' });
      harness.setGateAnswer(passed);
      await conduct(harness, 'gating', NOW);
      expect(await advance(harness)).toMatchObject({ result: 'ambiguous', reasonCode: 'gate-unknown' });

      harness.setGateReceiptsAnswer({ outcome: 'recorded', count: 2 });
      const retried = await advance(harness);
      expect(retried).toMatchObject({ result: 'completed', reasonCode: 'gate-passed' });
      expect(harness.gateRequests[1]).toEqual({ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, gateRun: 1, allowPending: true });
      expect(harness.gateReceiptRequests).toHaveLength(2);
      expect(harness.gateReceiptRequests[1]!.receipts.map((receipt) => receipt.procedureName)).toEqual(['build', 'test']);
    });

    it('GATERETRY1: an unreadable assessment store journals assessment-store-unreadable, not null', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], { wireReviewAssessment: true, wireGateReceipts: true });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setReviewAssessmentAnswer({ outcome: 'unavailable', reason: 'unreadable' });
      harness.setGateAnswer({ verdict: 'passed', results: [commandResult('command 1: build', 'pass', 0), commandResult('command 2: test', 'pass', 0)] });
      await conduct(harness, 'gating', NOW);
      await advance(harness);
      const gateResults = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
      expect(gateResults[gateResults.length - 1]!.kind === 'result' ? gateResults[gateResults.length - 1]!.detail : 'wrong').toBe('assessment-store-unreadable');
    });

    it('fails closed to gate-unknown when the record is unavailable', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateReceiptsAnswer({ outcome: 'unavailable', reason: 'host gone' });
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'ambiguous',
        reasonCode: 'gate-unknown',
      });
      expect(harness.gateReceiptRequests).toHaveLength(1);
      const gateResults = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
      expect(gateResults[gateResults.length - 1]!.kind === 'result' ? gateResults[gateResults.length - 1]!.detail : 'wrong').toBe('receipt-unrecorded');
    });

    it('fails closed to gate-unknown when two checks share a name, with no record (KF-13a Luna pre-merge)', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(JSON.stringify({ ...JSON.parse(CHECKS_MANIFEST), acceptanceChecks: ['same', 'same'] }));
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toMatchObject({ outcome: 'acted', step: 'gate', result: 'ambiguous', reasonCode: 'gate-unknown' });
      expect(harness.gateReceiptRequests).toHaveLength(0);
    });

    it('fails closed to gate-unknown when the receipt port records fewer receipts than checks (KF-13a Luna)', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateReceiptsAnswer({ outcome: 'recorded', count: 0 });
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toMatchObject({ outcome: 'acted', step: 'gate', result: 'ambiguous', reasonCode: 'gate-unknown' });
    });

    it('fails closed to gate-unknown on a checks/command count mismatch with no partial record', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(
        JSON.stringify({
          stepLimit: 100,
          timeLimitSeconds: 2700,
          expectedArtifacts: [],
          acceptanceChecks: ['build', 'test', 'lint'],
          modelAssignment: { model: 'model-example-1' },
        }),
      );
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'ambiguous',
        reasonCode: 'gate-unknown',
      });
      expect(harness.gateReceiptRequests).toHaveLength(0);
    });

    it('opens the assessment with the runner model when it equals the manifest model (KF-20)', async () => {
      const collected = attemptFixture({
        state: 'collected',
        artifacts: COLLECTED_ARTIFACTS,
        runner: { ...CONDUCTED_RUNNER, model: 'model-example-1' },
        seatSelection: null,
      });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      expect(harness.reviewOpenRequests[0]).toMatchObject({
        attemptId: 'attempt-example-1',
        implementerModel: 'model-example-1',
      });
    });

    it('opens the assessment with the RUNNER model when the runner model differs from the manifest model (KF-20, a fix seat)', async () => {
      const collected = attemptFixture({
        state: 'collected',
        artifacts: COLLECTED_ARTIFACTS,
        runner: { ...CONDUCTED_RUNNER, model: 'fix-model-1' },
      });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      // The manifest's model is 'model-example-1'; the model that ran the
      // attempt is the fix seat's 'fix-model-1' and it wins.
      expect(harness.reviewOpenRequests[0]).toMatchObject({
        attemptId: 'attempt-example-1',
        implementerModel: 'fix-model-1',
      });
    });

    it('a fix attempt with no recorded model opens no assessment and never passes the gate (KF-20)', async () => {
      const collected = attemptFixture({
        kind: 'fix',
        priorAttemptId: 'attempt-example-0',
        state: 'collected',
        artifacts: COLLECTED_ARTIFACTS,
        runner: { ...CONDUCTED_RUNNER, model: null },
        seatSelection: null,
      });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(harness.reviewOpenRequests).toHaveLength(0);
      expect(result).not.toMatchObject({ reasonCode: 'gate-passed' });
    });

    it('falls back to the manifest model when the attempt has no runner model (KF-20)', async () => {
      const collected = attemptFixture({
        state: 'collected',
        artifacts: COLLECTED_ARTIFACTS,
        runner: { ...CONDUCTED_RUNNER, model: null },
        seatSelection: null,
      });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      await harness.setManifest(CHECKS_MANIFEST);
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      expect(harness.reviewOpenRequests[0]).toMatchObject({
        attemptId: 'attempt-example-1',
        implementerModel: 'model-example-1',
      });
    });

    it('fails closed to gate-unknown when the on-disk manifest changed after the attempt froze it (SEC-5b)', async () => {
      // The served manifest changed without any attempt digest being
      // re-frozen: the gate receipts read digest-verified and fail closed to
      // `gate-unknown` instead of recording receipts for a manifest no
      // attempt recorded (the changed-on-disk path, never `setManifest`).
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      harness.setManifestVerdict('sealed');
      harness.setChangedManifestOnDisk(
        JSON.stringify({
          stepLimit: 100,
          timeLimitSeconds: 2700,
          expectedArtifacts: [],
          acceptanceChecks: ['build', 'test'],
          modelAssignment: { model: 'model-example-1' },
        }),
      );
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('commit', 'pass', null, 'commit'),
          commandResult('diff-check', 'pass', null, 'diff-check'),
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'ambiguous',
        reasonCode: 'gate-unknown',
      });
      expect(harness.reviewOpenRequests).toHaveLength(0);
      expect(harness.gateReceiptRequests).toHaveLength(0);
    });

    it('regression guard (SEC-5b): an absent manifest — no briefPackagePath — still skips the receipts and passes the gate', async () => {
      const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, briefPackagePath: null });
      const harness = await makeHarness(runRecord(), [collected], {
        wireReviewAssessment: true,
        wireGateReceipts: true,
      });
      harness.setManifestVerdict('sealed');
      harness.setGateAnswer({
        verdict: 'passed',
        results: [
          commandResult('commit', 'pass', null, 'commit'),
          commandResult('diff-check', 'pass', null, 'diff-check'),
          commandResult('command 1: build', 'pass', 0),
          commandResult('command 2: test', 'pass', 0),
        ],
      });
      await conduct(harness, 'gating', NOW);

      const result = await advance(harness);

      // Nothing recorded to read: no receipts are attempted and the gate is
      // never turned `gate-unknown` by the missing manifest.
      expect(result).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-passed',
      });
      expect(harness.reviewOpenRequests).toHaveLength(0);
      expect(harness.gateReceiptRequests).toHaveLength(0);
    });
  });
});

describe('AdvanceLaneRunUseCase force stops release the work order (KF-36a-2)', () => {
  function heldReservation(harness: Harness, attemptId: string): void {
    void harness.executionJournal.saveCapacityReservation({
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

  it('test 13: finishForceStop stop-force releases the work order stopped at revision + 1 and nowIso', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running], { wireWorkOrderRelease: true });
    await conduct(harness, 'running', NOW);
    await appendStopIntent(harness, 'force', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force',
    });
    expect(await lastJournalState(harness)).toBe('stopped');
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({
      id: 'wo-example-1',
      state: 'stopped',
      revision: 2,
      updatedAtIso: LATER,
    });
  });

  it('test 14: finishForceStop stop-force-slot-held leaves the work order approved at its revision', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running], { wireWorkOrderRelease: true });
    await conduct(harness, 'running', NOW);
    await appendStopIntent(harness, 'force', NOW);
    heldReservation(harness, 'attempt-example-1');
    harness.setStopAnswer(async (request) => {
      const existing = await harness.attemptRepo.findAttemptById(request.attemptId);
      const heldReceipt: CommandCompletionReceipt = {
        attemptId: existing?.id ?? request.attemptId,
        sessionId: existing?.sessionId ?? 'session-example-1',
        endedAtIso: request.nowIso ?? LATER,
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: true,
      };
      const ended: AttemptRecord = {
        ...(existing ?? attemptFixture({ id: request.attemptId })),
        revision: (existing?.revision ?? 0) + 1,
        state: 'ended',
        outcome: 'stopped',
        completionReceipt: heldReceipt,
        updatedAtIso: request.nowIso ?? LATER,
      };
      await harness.attemptRepo.saveAttempt(ended);
      return { outcome: 'terminated', attempt: ended, receipt: heldReceipt, capacityReleased: false };
    });
    const held = await advance(harness);
    expect(held).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force-slot-held',
    });
    expect(await lastJournalState(harness)).toBe('stopped');
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({
      id: 'wo-example-1',
      state: 'approved',
      revision: 1,
    });
  });

  it('test 15: the forced-stop reconcile releases stopped when released and keeps approved when held', async () => {
    const terminal = () => attemptFixture({ state: 'ended', sessionId: 'session-example-1', completionReceipt: receipt() });

    const releasedHarness = await makeHarness(runRecord(), [terminal()], { wireWorkOrderRelease: true });
    await conduct(releasedHarness, 'running', NOW);
    await appendStopIntent(releasedHarness, 'force', NOW);
    await appendIntent(releasedHarness, stopKey(), null, NOW);
    const released = await advance(releasedHarness);
    expect(released).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force',
    });
    expect(releasedHarness.workOrders.get('wo-example-1')).toMatchObject({
      state: 'stopped',
      revision: 2,
      updatedAtIso: LATER,
    });

    const heldHarness = await makeHarness(runRecord(), [terminal()], { wireWorkOrderRelease: true });
    await conduct(heldHarness, 'running', NOW);
    await appendStopIntent(heldHarness, 'force', NOW);
    await appendIntent(heldHarness, stopKey(), null, NOW);
    heldReservation(heldHarness, 'attempt-example-1');
    const held = await advance(heldHarness);
    expect(held).toEqual({
      outcome: 'acted',
      step: 'stop',
      key: stopKey(),
      result: 'completed',
      reasonCode: 'stop-force-slot-held',
    });
    expect(heldHarness.workOrders.get('wo-example-1')).toMatchObject({
      state: 'approved',
      revision: 1,
    });
  });

  it('test 16: without wireWorkOrderRelease a force stop leaves the work-order map unchanged', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await appendStopIntent(harness, 'force', NOW);
    const before = structuredClone(harness.workOrders.get('wo-example-1'));
    const result = await advance(harness);
    expect(result).toMatchObject({ reasonCode: 'stop-force' });
    expect(before).toMatchObject({ state: 'approved', revision: 1 });
    expect(harness.workOrders.get('wo-example-1')).toEqual(before);
  });

  it('test 17: a held reservation for an attempt outside the run still releases stopped (pins the attemptIds filter)', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running], { wireWorkOrderRelease: true });
    await conduct(harness, 'running', NOW);
    await appendStopIntent(harness, 'force', NOW);
    heldReservation(harness, 'attempt-other-1');
    const result = await advance(harness);
    expect(result).toMatchObject({ reasonCode: 'stop-force' });
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({
      state: 'stopped',
      revision: 2,
    });
  });

  it('test 18 (F87): a refused pivot dispatch hands the dirty worktree over and the re-prepared a3 collects under its ordinal key', async () => {
    // a1's journal, as an old (pre-F87) journal has it: its collect sits under
    // the legacy ordinal-less key r0/collect/0. Seat 0 fails, the next seat is
    // prepared as a2, and a2's dispatch is refused with a dirty worktree — the
    // GB3c round-0 handover cancels a2 and re-prepares seat 0 as a3 in the
    // same round. Before the fix a3's collect reused r0/collect/0 and the
    // journal refused it duplicate-key forever.
    const WORKTREE_REFUSAL = 'Worktree ' + WORKTREE + ' has uncommitted changes: src/ex.ts';
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1'] }),
      [endedAttempt()],
    );
    const dispatch1 = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    await appendIntent(harness, dispatch1, 'attempt-example-1', NOW);
    await appendResult(harness, dispatch1, 'completed', 'dispatch-started', NOW);
    const legacyCollect = `${RUN_ID}/r0/collect/0`;
    await appendIntent(harness, legacyCollect, 'attempt-example-1', NOW);
    await appendResult(harness, legacyCollect, 'completed', 'collected', NOW);
    await conduct(harness, 'seat-failed', NOW);

    // Wire the pivot dispatch path the collect-gate harness leaves unwired:
    // the first dispatch refuses with a dirty worktree, later ones start.
    const dispatchRequests: DispatchAttemptRequest[] = [];
    let refuseDispatch = true;
    Object.assign(harness.deps, {
      dispatchAttempt: {
        dispatchAttempt: async (request: DispatchAttemptRequest): Promise<DispatchAttemptResult> => {
          dispatchRequests.push(request);
          if (refuseDispatch) {
            return { outcome: 'refused', reason: WORKTREE_REFUSAL };
          }
          const attempt = await harness.attemptRepo.findAttemptById(request.attemptId);
          return {
            outcome: 'started',
            attempt: attempt ?? attemptFixture({ id: request.attemptId }),
            sessionId: 'session-' + request.attemptId,
          };
        },
      },
      cancelPreparedAttempt: {
        cancelPreparedAttempt: async (request: CancelPreparedAttemptRequest): Promise<CancelPreparedAttemptResult> => {
          const existing = await harness.attemptRepo.findAttemptById(request.attemptId);
          if (existing === null || existing.state !== 'intent-recorded') {
            return { outcome: 'refused', reason: 'not-prepared' };
          }
          const cancelled: AttemptRecord = {
            ...existing,
            revision: (existing.revision ?? 0) + 1,
            state: 'cancelled',
            outcome: 'stopped',
            updatedAtIso: request.nowIso,
          };
          await harness.attemptRepo.saveAttempt(cancelled);
          await harness.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
          return { outcome: 'cancelled', attempt: cancelled, capacity: 'released' };
        },
      },
    });

    // Advance 1: seat 0 failed, so the decider prepares the next first-pass
    // seat as a2 (r0/prepare/1/a2).
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: `${RUN_ID}/r0/prepare/1/a2`,
      result: 'completed',
      reasonCode: 'prepared',
    });
    const attempt2 = (await harness.runRepo.get(RUN_ID))?.attemptIds[1] ?? null;
    expect(typeof attempt2).toBe('string');
    await admit(harness, attempt2 as string);
    // Advance 2: a2's dispatch is refused with a dirty worktree; the round-0
    // pivot handover cancels a2 and hands the worktree over unchanged.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'dispatch',
      key: `${RUN_ID}/r0/dispatch/1/a2`,
      result: 'refused',
      reasonCode: 'dispatch-refused',
    });
    expect((await harness.attemptRepo.findAttemptById(attempt2 as string))?.state).toBe('cancelled');
    // SN1: the round-0 pivot seat's first dispatch already carries the handover.
    expect(dispatchRequests[0]?.allowUncommittedHandover).toBe(true);
    refuseDispatch = false;

    // Advance 3: the handover re-prepares seat 0 in the same round as a3.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: `${RUN_ID}/r0/prepare/0/a3`,
      result: 'completed',
      reasonCode: 'prepared',
    });
    const attempt3 = (await harness.runRepo.get(RUN_ID))?.attemptIds[2] ?? null;
    expect(typeof attempt3).toBe('string');
    await admit(harness, attempt3 as string);
    // Advance 4: a3 dispatches on the handed-over worktree.
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'dispatch',
      key: `${RUN_ID}/r0/dispatch/0/a3`,
      result: 'completed',
      reasonCode: 'dispatch-started',
    });
    expect(dispatchRequests[1]?.allowUncommittedHandover).toBe(true);
    const stored3 = await harness.attemptRepo.findAttemptById(attempt3 as string);
    expect(stored3).not.toBeNull();
    await harness.attemptRepo.saveAttempt({
      ...stored3!,
      revision: (stored3!.revision ?? 0) + 1,
      state: 'ended',
      sessionId: 'session-example-3',
      completionReceipt: receipt({ attemptId: attempt3 as string, sessionId: 'session-example-3' }),
    });
    await conduct(harness, 'collecting', LATER);

    // a3's collect must carry its ordinal: journalled under r0/collect/0/a3,
    // never the legacy key.
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'collect',
      key: `${RUN_ID}/r0/collect/0/a3`,
      result: 'completed',
      reasonCode: 'collected',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(
      expect.objectContaining({ kind: 'intent', key: `${RUN_ID}/r0/collect/0/a3` }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ kind: 'intent', key: legacyCollect }),
    );
  });

  it('test 19 (F87): a refused collect intent carries the journal refusal and its detail', async () => {
    const ended = endedAttempt();
    const harness = await makeHarness(runRecord(), [ended]);
    await conduct(harness, 'collecting', NOW);
    // The collect key is already spent (an intent with a final result), so it is
    // not a pending intent: the decider still acts, and the collect's own intent
    // append is refused duplicate-key.
    await appendIntent(harness, collectKey(), 'attempt-example-1', NOW);
    await appendResult(harness, collectKey(), 'completed', 'collected', NOW);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'journal-refused',
      journalRefusal: 'duplicate-key',
      detail: null,
    });
  });

  it('test 20 (KS6): the gate act starts only the brief-check review beside the gate; code-review is not started', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, seatPlan: SEAT_PLAN_WITH_REVIEW });
    const harness = await makeHarness(runRecord(), [collected], { wireReviewRequest: true, wireReviewAssessment: true });
    await harness.setManifest(JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], acceptanceChecks: ['command 1'] }));
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    // Only the brief-check went out beside the gate, on the sealed diff (the collected head).
    expect(harness.reviewRequests).toEqual([
      expect.objectContaining({ kind: 'brief-check', candidateHeadSha: COMMIT }),
    ]);
    // The journal holds the gate intent, then the brief-check intent and
    // result, then the gate's result; no code-review entry exists.
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const gateIntentIndex = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === gateKey());
    const briefIntentIndex = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === briefCheckKey());
    const briefResultIndex = entries.findIndex((entry) => entry.kind === 'result' && entry.key === briefCheckKey());
    const codeIntentIndex = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === codeReviewKey());
    const codeResultIndex = entries.findIndex((entry) => entry.kind === 'result' && entry.key === codeReviewKey());
    const gateResultIndex = entries.findIndex((entry) => entry.kind === 'result' && entry.key === gateKey());
    expect(gateIntentIndex).toBeGreaterThanOrEqual(0);
    expect(briefIntentIndex).toBeGreaterThan(gateIntentIndex);
    expect(briefResultIndex).toBeGreaterThan(briefIntentIndex);
    expect(codeIntentIndex).toBe(-1);
    expect(codeResultIndex).toBe(-1);
    expect(gateResultIndex).toBeGreaterThan(briefResultIndex);
    expect(entries[briefIntentIndex]).toMatchObject({ kind: 'intent', mintedId: expect.stringMatching(/^review-/) });
    expect(entries[briefResultIndex]).toMatchObject({ kind: 'result', outcome: 'completed', reasonCode: 'review-passed' });
    expect(entries[gateResultIndex]).toMatchObject({ kind: 'result', outcome: 'completed', reasonCode: 'gate-passed' });
  });

  it('test 21 (KS6): the brief-check state reads the recorded receipt; the code-review state still requests its own review', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, seatPlan: SEAT_PLAN_WITH_REVIEW });
    const harness = await makeHarness(runRecord(), [collected], { wireReviewRequest: true, wireReviewAssessment: true });
    await harness.setManifest(JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], acceptanceChecks: ['command 1'] }));
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-passed' });
    // The gate's verdict is consumed only after the review's receipt is recorded: the next advance enters brief-check.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
    // The recorded receipt is read: the brief-check state requests no second review.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'code-review' });
    expect(harness.reviewRequests).toHaveLength(1);
    // The code-review was not in flight: its own state requests it.
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'code-review' });
    expect(harness.reviewRequests).toHaveLength(2);
    expect(harness.reviewRequests[1]).toMatchObject({ kind: 'code-review' });
  });

  it('test 22 (KS6): without the review wiring the gate act behaves exactly as before', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, seatPlan: SEAT_PLAN_WITH_REVIEW });
    const harness = await makeHarness(runRecord(), [collected], { wireReviewAssessment: true });
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);

    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, allowPending: true }]);
    expect(harness.reviewRequests).toHaveLength(0);
    // No brief-check intent or result was appended: the review never started.
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind !== 'conduct' && entry.key === briefCheckKey())).toBe(false);
  });
});

describe('the in-flight review seat for the collected head', () => {
  /** A gating run with a brief-check seat already recorded `seat-busy` at `busyHead12`. */
  async function gateWithBusySeat(busyHead12: string): Promise<Harness> {
    const collected = attemptFixture({
      state: 'collected',
      artifacts: COLLECTED_ARTIFACTS,
      seatPlan: SEAT_PLAN_WITH_TWO_REVIEWS,
    });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewRequest: true,
      wireReviewAssessment: true,
    });
    await harness.setManifest(
      JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], acceptanceChecks: ['command 1'] }),
    );
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    const busyKey = briefCheckAt(0, busyHead12);
    await appendIntent(harness, busyKey, 'review-request-busy', NOW);
    await appendResult(harness, busyKey, 'completed', 'seat-busy', LATER);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    return harness;
  }

  it('starts the in-flight review past a seat unavailable at this head', async () => {
    const harness = await gateWithBusySeat(HEAD12);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(
      expect.objectContaining({ kind: 'intent', key: briefCheckAt(1, HEAD12), mintedId: expect.stringMatching(/^review-/) }),
    );
    expect(harness.reviewRequests).toEqual([
      expect.objectContaining({
        kind: 'brief-check',
        candidateHeadSha: COMMIT,
        reviewerModel: 'reviewer-example-2',
      }),
    ]);
  });

  it('keeps the first seat when the record is for another head', async () => {
    const harness = await gateWithBusySeat('b'.repeat(12));
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(
      expect.objectContaining({ kind: 'intent', key: briefCheckAt(0, HEAD12), mintedId: expect.stringMatching(/^review-/) }),
    );
    expect(harness.reviewRequests).toEqual([
      expect.objectContaining({
        kind: 'brief-check',
        candidateHeadSha: COMMIT,
        reviewerModel: 'reviewer-example-1',
      }),
    ]);
  });
});

describe('the code review beside the brief check (policy.conductor.codeReviewBesideBriefCheck)', () => {
  type Answer = 'passed' | 'failed' | 'busy' | 'unknown' | 'throws';

  interface Beside {
    readonly harness: Harness;
    /** `kind head` of every review asked for, in order. */
    readonly asked: string[];
  }

  /** A run in `state` whose reviews answer as told; `on` is the policy key. */
  async function besideRun(
    answers: { readonly 'brief-check': Answer; readonly 'code-review': Answer },
    options: { readonly on?: boolean; readonly state?: LaneRunStateValue; readonly seatPlan?: AttemptRecord['seatPlan'] } = {},
  ): Promise<Beside> {
    const seatPlan = options.seatPlan ?? SEAT_PLAN_WITH_REVIEW;
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, seatPlan });
    const harness = await makeHarness(runRecord(), [collected], { wireReviewRequest: true, wireReviewAssessment: true });
    await harness.setManifest(JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], acceptanceChecks: ['command 1'] }));
    harness.setManifestVerdict('sealed');
    harness.setGateAnswer({ verdict: 'pending' } as EvaluateAttemptGateResult);
    const asked: string[] = [];
    const deps = harness.deps as { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };
    if (options.on !== undefined) {
      deps.codeReviewBesideBriefCheck = options.on;
    }
    deps.reviewRequest = {
      ...deps.reviewRequest!,
      requestReview: async (request: ReviewRequest): Promise<ReviewRequestResult> => {
        asked.push(`${request.kind} ${request.candidateHeadSha}`);
        const answer = answers[request.kind as 'brief-check' | 'code-review'];
        if (answer === 'throws') {
          throw new Error('review transport failed');
        }
        if (answer === 'unknown') {
          return { outcome: 'unknown', reason: 'delegate-failed' };
        }
        if (answer === 'busy') {
          return { outcome: 'no-receipt', reason: 'review-unavailable', detail: 'seat-busy' };
        }
        return {
          outcome: 'receipt',
          receipt: {
            receiptId: 'rcpt-' + request.requestId,
            requestId: request.requestId,
            kind: request.kind,
            reviewerModel: request.reviewerModel,
            candidateHeadSha: request.candidateHeadSha,
            verdict: answer,
            findings: answer === 'passed'
              ? []
              : [{ findingId: 'finding-' + request.kind, severity: 'blocker', summary: 'blocks', filePath: 'src/ex.ts', line: 4 }],
          },
        };
      },
    };
    await conduct(harness, options.state ?? 'gating', NOW);
    return { harness, asked };
  }

  const BRIEF_AT_HEAD = `brief-check ${COMMIT}`;
  const CODE_AT_HEAD = `code-review ${COMMIT}`;
  const GATE_PENDING = { outcome: 'waiting', reason: 'gate-pending' };

  async function resultsOf(harness: Harness): Promise<string[]> {
    const entries = await harness.runJournal.listForRun(RUN_ID);
    return entries.flatMap((entry) => (entry.kind === 'result' ? [`${entry.key} ${entry.reasonCode}`] : []));
  }

  it('on: a head that fails its brief check gets its code review in the same step, and the two failures make one fix round', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { on: true });

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect(await resultsOf(harness)).toEqual([`${briefCheckKey()} review-failed`, `${codeReviewKey()} review-failed`]);

    // The next steps abandon the running gate once and enter one fix round for both.
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-abandoned-on-review-fail' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const fixing = (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'conduct' && entry.state === 'fixing');
    expect(fixing).toHaveLength(1);
    expect(asked).toHaveLength(2);
  });

  it.each([undefined, false])('off (%s): only the brief check runs beside the gate', async (on) => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, on === undefined ? {} : { on });

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD]);
  });

  it('on: a run parked while its reviews started records no gate result', async () => {
    const { harness } = await besideRun({ 'brief-check': 'passed', 'code-review': 'passed' }, { on: true });
    harness.setGateAnswer({ verdict: 'passed' });
    const deps = harness.deps as { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };
    const review = deps.reviewRequest!;
    let parks = 0;
    deps.reviewRequest = {
      ...review,
      requestReview: async (request: ReviewRequest): Promise<ReviewRequestResult> => {
        const answer = await review.requestReview(request);
        const stored = (await harness.runRepo.get(RUN_ID))!;
        if (stored.parked === null) {
          const saved = await harness.runRepo.save(
            {
              ...stored,
              revision: stored.revision + 1,
              parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'gating', questionId: null, class: 'other' },
              parkCount: stored.parkCount + 1,
            },
            { holderId: HOLDER, fence: 1, nowIso: LATER },
          );
          expect(saved.outcome).toBe('saved');
          parks += 1;
        }
        return answer;
      },
    };

    expect(await advance(harness)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    expect(parks).toBe(1);
    expect((await resultsOf(harness)).filter((line) => line.startsWith(`${gateKey()} `))).toEqual([]);
  });

  it('records nothing over a run that was parked meanwhile', async () => {
    const { harness } = await besideRun({ 'brief-check': 'passed', 'code-review': 'passed' }, { on: true });
    harness.setGateAnswer({ verdict: 'passed' });
    const deps = harness.deps as { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };
    const review = deps.reviewRequest!;
    deps.reviewRequest = {
      ...review,
      requestReview: async (request: ReviewRequest): Promise<ReviewRequestResult> => {
        const answer = await review.requestReview(request);
        const stored = (await harness.runRepo.get(RUN_ID))!;
        if (stored.parked === null) {
          const saved = await harness.runRepo.save(
            {
              ...stored,
              revision: stored.revision + 1,
              parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'gating', questionId: null, class: 'other' },
              parkCount: stored.parkCount + 1,
            },
            { holderId: HOLDER, fence: 1, nowIso: LATER },
          );
          expect(saved.outcome).toBe('saved');
        }
        return answer;
      },
    };

    expect(await advance(harness)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === gateKey())).toEqual([]);
  });

  it('on: a failed code review after a passed brief check ends the wait for the gate', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'passed', 'code-review': 'failed' }, { on: true });

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-abandoned-on-review-fail' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it.each(['busy', 'unknown', 'throws'] as const)('on: a brief check that ends %s starts no code review', async (answer) => {
    const { harness, asked } = await besideRun({ 'brief-check': answer, 'code-review': 'passed' }, { on: true });

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD]);
  });

  it.each(['busy', 'unknown', 'throws'] as const)('on: a code review that ends %s is no pass: the run does not leave review on it, and it does not park here', async (answer) => {
    const { harness, asked } = await besideRun({ 'brief-check': 'passed', 'code-review': answer }, { on: true });

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    harness.setGateAnswer({ verdict: 'passed' });
    for (let step = 0; step < 8; step += 1) {
      await advance(harness);
    }
    const states = (await harness.runJournal.listForRun(RUN_ID)).flatMap((entry) => (entry.kind === 'conduct' ? [entry.state] : []));
    expect(states).not.toContain('accepting');
    expect(await resultsOf(harness)).not.toContain(`${codeReviewKey()} review-passed`);
  });

  it('on: a busy code review leaves its own retry state, for its own step and head', async () => {
    const { harness } = await besideRun({ 'brief-check': 'passed', 'code-review': 'busy' }, { on: true });

    await advance(harness);
    expect((await harness.runRepo.get(RUN_ID))?.reviewTransportRetry).toMatchObject({ step: 'code-review', head12: HEAD12, count: 1 });
  });

  it('on: a brief check that fails in its own state is followed by the code review in the same step', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { on: true, state: 'brief-check' });

    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'brief-check', key: briefCheckKey(), result: 'completed', reasonCode: 'review-failed',
    });
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('on: a brief check that passes in its own state leaves the code review to the next state', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'passed', 'code-review': 'passed' }, { on: true, state: 'brief-check' });

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-passed' });
    expect(asked).toEqual([BRIEF_AT_HEAD]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'code-review' });
  });

  it('off: a brief check that fails in its own state is followed by the fix round only', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { state: 'brief-check' });

    await advance(harness);
    expect(asked).toEqual([BRIEF_AT_HEAD]);
  });

  it('on: a review seat with the implementer model never takes the code review', async () => {
    const { harness, asked } = await besideRun(
      { 'brief-check': 'failed', 'code-review': 'failed' },
      { on: true, seatPlan: { ...SEAT_PLAN, review: [{ id: 'rv-same', model: 'model-example-1', tool: 'opencode' }] } },
    );

    expect(await advance(harness)).toEqual(GATE_PENDING);
    expect(asked).toEqual([]);
  });

  it('on: the code review waits for its own session start', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { on: true });
    const slept: number[] = [];
    (harness.deps as { sleep?: (ms: number) => Promise<void> }).sleep = async (ms) => {
      slept.push(ms);
    };

    expect(await advance(harness, { startGate: new SessionStartSpacing(20_000, null) })).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect(slept).toEqual([20_000]);
  });

  it.each([
    ['longer than the spacing: the code review starts without a wait', 45_000, []],
    ['shorter than the spacing: the code review waits only for what is left of it', 5_000, [15_000]],
    ['with a clock that stepped back: the code review waits the whole spacing', -5_000, [20_000]],
  ] as const)('on: a brief check %s', async (_title, briefCheckMs, waits) => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { on: true });
    const slept: number[] = [];
    (harness.deps as { sleep?: (ms: number) => Promise<void> }).sleep = async (ms) => {
      slept.push(ms);
    };
    const currentNowIso = (): string =>
      new Date(Date.parse(LATER) + (asked.length === 0 ? 0 : briefCheckMs)).toISOString();

    expect(
      await advance(harness, { nowIso: LATER, currentNowIso, startGate: new SessionStartSpacing(20_000, null) }),
    ).toEqual(GATE_PENDING);
    expect(asked).toEqual([BRIEF_AT_HEAD, CODE_AT_HEAD]);
    expect(slept).toEqual(waits);
  });

  it('on: a session start refused again after the wait starts no code review', async () => {
    const { harness, asked } = await besideRun({ 'brief-check': 'failed', 'code-review': 'failed' }, { on: true });
    (harness.deps as { sleep?: (ms: number) => Promise<void> }).sleep = async () => undefined;
    let starts = 0;
    const startGate = {
      tryStart: () => {
        starts += 1;
        return starts === 1 ? { ok: true as const } : { ok: false as const, retryAfterMs: 5 };
      },
    };

    expect(await advance(harness, { startGate })).toEqual(GATE_PENDING);
    expect(starts).toBe(3);
    expect(asked).toEqual([BRIEF_AT_HEAD]);
  });
});

const AMBIGUOUS_GATE_PARK = {
  reason: 'ambiguous',
  qualifier: 'gate',
  parkedFrom: 'gating',
  questionId: null,
} as const;

/** HN1's shape: parked `ambiguous` at gate over an open, ambiguous gate intent, the work order released through the harness store. */
async function parkedAmbiguousGateHarness(): Promise<Harness> {
  const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
  const harness = await makeHarness(runRecord({ parked: AMBIGUOUS_GATE_PARK, parkCount: 1 }), [collected], {
    wireWorkOrderRelease: true,
  });
  await conduct(harness, 'gating', NOW);
  await appendIntent(harness, gateKey(), null, NOW);
  await appendResult(harness, gateKey(), 'ambiguous', 'gate-unknown', NOW);
  await conduct(harness, 'parked', NOW);
  return harness;
}

function finalResultsOn(entries: readonly LaneRunJournalEntryRecord[], key: string): readonly LaneRunJournalEntryRecord[] {
  return entries.filter((entry) => entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous');
}

describe('AdvanceLaneRunUseCase abandons an ambiguous pending intent on a recorded stop (PT1b3a / F171)', () => {
  it('PT1b3a: force stop on parked ambiguous gate run abandons pending gate intent, enters stopped, and releases work order', async () => {
    const harness = await parkedAmbiguousGateHarness();
    await appendStopIntent(harness, 'force', NOW);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const finals = finalResultsOn(entries, gateKey());
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(entries.indexOf(finals[0]!)).toBeLessThan(entries.length - 1);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped', revision: 2, updatedAtIso: LATER });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('PT1b3a: a graceful stop on a parked ambiguous gate run abandons the intent and enters stopped', async () => {
    const harness = await parkedAmbiguousGateHarness();
    await appendStopIntent(harness, 'graceful', NOW);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(entries, gateKey())).toHaveLength(1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
  });

  it('PT1b3a: replay after crash between intent-abandoned-by-operator result and stopped conduct never double-writes', async () => {
    const harness = await parkedAmbiguousGateHarness();
    await appendStopIntent(harness, 'force', NOW);

    let armed = true;
    const crashing: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: async (entry) => {
          if (armed && entry.kind === 'conduct' && entry.state === 'stopped') {
            armed = false;
            return { outcome: 'refused', reason: 'invalid-entry', detail: null };
          }
          return harness.runJournal.append(entry);
        },
        listForRun: (runId) => harness.runJournal.listForRun(runId),
        listForKey: (key) => harness.runJournal.listForKey(key),
      },
    };
    const crashed = await new AdvanceLaneRunUseCase(crashing).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(crashed).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect(finalResultsOn(await harness.runJournal.listForRun(RUN_ID), gateKey())).toHaveLength(1);
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('parked');

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(entries, gateKey())).toHaveLength(1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped', revision: 2 });
  });

  it('PT1b3a: non-ambiguous parked run stop path is unchanged and makes no abandon result write', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(
      runRecord({ parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null }, parkCount: 1 }),
      [collected],
      { wireWorkOrderRelease: true },
    );
    await conduct(harness, 'gating', NOW);
    await conduct(harness, 'parked', NOW);
    await appendStopIntent(harness, 'force', NOW);

    const keyReads: string[] = [];
    const appended: LaneRunJournalEntryRecord[] = [];
    const spied: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: async (entry) => {
          appended.push(entry);
          return harness.runJournal.append(entry);
        },
        listForRun: (runId) => harness.runJournal.listForRun(runId),
        listForKey: (key) => {
          keyReads.push(key);
          return harness.runJournal.listForKey(key);
        },
      },
    };
    const result = await new AdvanceLaneRunUseCase(spied).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });

    expect(result).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(keyReads).toEqual([]);
    // G4k: the parked stop first closes its pending stop intent key with one
    // `stopped-by-intent` result, then appends the terminal conduct entry.
    expect(appended).toHaveLength(2);
    expect(appended[0]).toMatchObject({ kind: 'result', outcome: 'completed', reasonCode: 'stopped-by-intent' });
    expect(appended[1]).toMatchObject({ kind: 'conduct', state: 'stopped' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.reasonCode === 'intent-abandoned-by-operator')).toBe(false);
  });

  it('PT1b3a: G3f merged PR carrying lane head still enters merged even with ambiguous pending intent and stop recorded', async () => {
    const harness = await parkedAmbiguousGateHarness();
    await appendStopIntent(harness, 'force', NOW);
    const mergedRead: ReadPullRequestResult = {
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'merged',
        mergeState: 'clean',
        headSha: COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'owner-example',
        baseRef: 'main',
        mergedAtIso: LATER,
        closedAtIso: null,
        mergeCommitSha: COMMIT,
      },
    };
    const withForge: AdvanceLaneRunDependencies = {
      ...harness.deps,
      forgeRead: {
        readPullRequest: async () => mergedRead,
        isConfigured: () => true,
        listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
      },
    };

    const result = await new AdvanceLaneRunUseCase(withForge).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });

    expect(result).toEqual({ outcome: 'entered', state: 'merged' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(finalResultsOn(entries, gateKey())).toHaveLength(0);
    expect(entries.some((entry) => entry.reasonCode === 'intent-abandoned-by-operator')).toBe(false);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('merged');
  });
});

describe('GU1: an unknown gate retries under a new key before parking', () => {
  const retryKey = (retry: number): string => {
    const built = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'gate',
      seatIndex: 0,
      attemptOrdinal: null,
      head12: HEAD12,
      retry,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    return built.key;
  };

  function gateHarness(): Promise<Harness> {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    return makeHarness(runRecord(), [collected]);
  }

  it('unknown then pass retries under /retry1 and never parks', async () => {
    const harness = await gateHarness();
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'unknown', reason: 'predicate returned neither pass nor fail' });

    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'ambiguous',
      reasonCode: 'gate-unknown',
    });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();

    harness.setGateAnswer({ verdict: 'passed' });
    const second = await advance(harness);
    expect(second).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retryKey(1),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests.some((request) => request.gateRun === 1)).toBe(true);

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) =>
      entry.kind === 'result' && entry.key === gateKey() && entry.outcome === 'overtaken' && entry.reasonCode === 'gate-unknown-retried',
    )).toBe(true);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('an unknown that stays unknown parks past the bound', async () => {
    const harness = await gateHarness();
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'unknown', reason: 'predicate returned neither pass nor fail' });

    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', key: retryKey(1), result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'gate' });
    expect(harness.gateRequests.every((request) => request.gateRun !== 2)).toBe(true);
  });

  it('a resume after that park re-gates the same head under /retry2', async () => {
    const harness = await gateHarness();
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'unknown', reason: 'predicate returned neither pass nor fail' });

    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted', step: 'gate', key: retryKey(1), result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'gate' });

    const saved = await harness.runRepo.get(RUN_ID);
    expect(saved).not.toBeNull();
    const resume = new ResumeLaneRunUseCase({
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      newUlid: harness.deps.newUlid,
    });
    const requested = await resume.requestResume({
      runId: RUN_ID,
      via: 'cli',
      expectedRevision: saved?.revision,
      entryId: harness.deps.newUlid(),
      nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(requested.outcome).toBe('resume-recorded');
    const applied = await resume.applyPendingResume({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(applied.outcome).toBe('resumed');

    harness.setGateAnswer({ verdict: 'passed' });
    const acted = await advance(harness, { nowIso: '2026-10-27T10:03:00.000Z' });
    expect(acted).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retryKey(2),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    if (acted.outcome !== 'acted') {
      throw new Error('expected an act decision');
    }
    expect(acted.key).not.toBe(gateKey());
    expect(acted.key).not.toBe(retryKey(1));

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) =>
      entry.kind === 'result' && entry.key === retryKey(1) && entry.outcome === 'overtaken' && entry.reasonCode === 'intent-abandoned-by-operator',
    )).toBe(true);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });
});

/** GD1: retry a failed gate once, and re-gate a clean gate-driven fix round. */
describe('GD1: gate retries and the clean fix-round re-gate', () => {
  interface InspectRequest {
    readonly worktreePath: string;
    readonly baseCommit: string;
    readonly expectedArtifactPaths: readonly string[];
    readonly recordedHost: unknown;
  }

  function fixAttempt(): AttemptRecord {
    return attemptFixture({
      id: 'attempt-fx-1',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-example-1',
      state: 'collected',
      artifacts: COLLECTED_ARTIFACTS,
    });
  }

  function fixRoundRecord(): LaneRunRecord {
    return runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] });
  }

  async function fixRoundHarness(
    options: { readonly inspectAnswer?: (request: InspectRequest) => unknown } = {},
  ): Promise<Harness> {
    const prior = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(fixRoundRecord(), [prior, fixAttempt()]);
    harness.setManifestVerdict('sealed');
    if (options.inspectAnswer !== undefined) {
      const requests: InspectRequest[] = [];
      const answer = options.inspectAnswer;
      (harness.deps as { worktreeInspect?: unknown }).worktreeInspect = {
        inspectWorktree: async (request: InspectRequest) => {
          requests.push(request);
          return answer(request);
        },
      };
      (harness.deps as { __inspectRequests?: InspectRequest[] }).__inspectRequests = requests;
    }
    await appendIntent(harness, stepKey({ round: 1, step: 'prepare', seatIndex: 0, attemptOrdinal: 1, head12: null }), 'attempt-fx-1', NOW);
    await appendResult(harness, stepKey({ round: 1, step: 'prepare', seatIndex: 0, attemptOrdinal: 1, head12: null }), 'completed', 'prepared', NOW);
    await conduct(harness, 'gating', NOW);
    await conduct(harness, 'fixing', NOW);
    await conduct(harness, 'collecting', NOW);
    return harness;
  }

  function inspectRequests(harness: Harness): readonly InspectRequest[] {
    return (harness.deps as { readonly __inspectRequests?: InspectRequest[] }).__inspectRequests ?? [];
  }

  it('a clean gate-driven fix round with an unchanged head enters gating once and gates run 0 at the same head', async () => {
    const harness = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: [] }),
    });
    const entered = await advance(harness);
    expect(entered).toEqual({ outcome: 'entered', state: 'gating' });
    // The read is read-only and carries the recorded host: no local fallback.
    expect(inspectRequests(harness)).toHaveLength(1);
    expect(inspectRequests(harness)[0]).toEqual({
      worktreePath: WORKTREE,
      baseCommit: COMMIT,
      expectedArtifactPaths: [],
      recordedHost: CONDUCTED_RUNNER,
    });

    // The re-gate is run 0 of round 1 at the unchanged head, then the replay
    // never double-runs: a settled pass never triggers a second evaluation.
    harness.setGateAnswer({ verdict: 'passed', results: [] });
    const gated = await advance(harness);
    expect(gated).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: stepKey({ round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 }),
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests).toEqual([{ attemptId: 'attempt-fx-1', candidateHeadSha: COMMIT, allowPending: true }]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
    expect(harness.gateRequests).toHaveLength(1);
  });

  const clean = (): unknown => ({ uncommittedPaths: [], untrackedPaths: [] });

  it.each([
    ['packages/other/old.test.ts', 'gate-unrelated', 'a clean worktree', clean],
    ['src/own.test.ts', 'fix-no-progress', 'a clean worktree', clean],
    ['packages/other/old.test.ts', 'fix-no-progress', 'uncommitted files', () => ({ uncommittedPaths: ['a.ts'], untrackedPaths: [] })],
    ['packages/other/old.test.ts', 'fix-no-progress', 'no inspection port', undefined],
    ['packages/other/old.test.ts', 'fix-no-progress', 'a failed inspection', () => { throw new Error('unreachable host'); }],
  ])('a fix round that changed nothing after %s failed parks %s with %s', async (file, reason, _worktree, inspectAnswer) => {
    const harness = await fixRoundHarness(inspectAnswer === undefined ? {} : { inspectAnswer });
    const head = COLLECTED_ARTIFACTS.headCommit;
    await harness.executionJournal.appendJournalEntry({
      id: `attempt-example-1:accept:${head}:0`,
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'refused',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 0', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1,
        detail: 'gate output', failingFiles: [file],
      }),
    });
    const key = stepKey({ round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12) });
    await appendIntent(harness, key, 'attempt-example-1', NOW);
    await appendResult(harness, key, 'completed', 'gate-failed', NOW);
    // The round was already gated again, so the unchanged head is not sent back to gating.
    const regate = stepKey({ round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12) });
    await appendIntent(harness, regate, 'attempt-fx-1', NOW);
    await appendResult(harness, regate, 'completed', 'gate-failed', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason, qualifier: null });
  });

  it.each([
    ['packages/other/old.test.ts', { outcome: 'entered', state: 'gating' }],
    ['src/own.test.ts', { outcome: 'parked', reason: 'fix-no-progress', qualifier: null }],
  ])('an unchanged fix round after the slow gate failed in %s', async (file, expected) => {
    const harness = await fixRoundHarness({ inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: [] }) });
    (harness.deps as { gatePhases?: boolean }).gatePhases = true;
    const head = COLLECTED_ARTIFACTS.headCommit;
    await harness.executionJournal.appendJournalEntry({
      id: `attempt-example-1:accept:${head}/g10:1`,
      attemptId: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      action: 'accept',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'refused',
      sessionId: null,
      detail: JSON.stringify({
        predicate: 'command 1', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1,
        detail: 'gate output', failingFiles: [file],
      }),
    });
    const key = stepKey({ round: 0, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12) });
    await appendIntent(harness, key, 'attempt-example-1', NOW);
    await harness.runJournal.append(
      laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, 'completed', 'acceptance-rejected', NOW, 'slow-gate'),
    );
    // The fix round was handed the slow gate's failure, so no gate drove it.
    await conduct(harness, 'accepting', NOW);
    await conduct(harness, 'fixing', NOW);
    await conduct(harness, 'collecting', NOW);
    expect(await advance(harness)).toEqual(expected);
  });

  it('parks fix-no-progress when inspectWorktree reports uncommitted or untracked paths, when the port is unwired, when it throws, or when it returns non-array paths', async () => {
    const dirty = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: ['src/x.ts'], untrackedPaths: [] }),
    });
    await conduct(dirty, 'gating', NOW);
    await conduct(dirty, 'fixing', NOW);
    await conduct(dirty, 'collecting', NOW);
    expect(await advance(dirty)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });
    // CRI C8: a no-op fix round is labelled `no-op` by the code.
    expect(parkLabelOf(await dirty.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('no-op');

    const untracked = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: ['notes.txt'] }),
    });
    expect(await advance(untracked)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });

    const throwing = await fixRoundHarness({
      inspectAnswer: () => {
        throw new Error('host unreachable');
      },
    });
    expect(await advance(throwing)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });

    const nonArray = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: 'none', untrackedPaths: [] }),
    });
    expect(await advance(nonArray)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });

    const unwired = await fixRoundHarness();
    expect(await advance(unwired)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });
    expect(inspectRequests(unwired)).toHaveLength(0);
  });

  it('re-gates at most once per round: a gate intent already at this round keeps the park', async () => {
    const harness = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: [] }),
    });
    // A gate intent of round 1 already exists at this head: the re-gate bound
    // is spent, so even a clean worktree parks instead of a second re-gate.
    const round1GateKey = stepKey({ round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
    await appendIntent(harness, round1GateKey, null, NOW);
    await appendResult(harness, round1GateKey, 'completed', 'gate-failed', NOW);
    await conduct(harness, 'fixing', NOW);
    await conduct(harness, 'collecting', NOW);
    expect(await advance(harness)).toEqual({
      outcome: 'parked', reason: 'fix-no-progress', qualifier: null,
    });
    expect(harness.gateRequests).toHaveLength(0);
  });

  it('a failed gate at a fix round retries once under /retry1 and passes', async () => {
    const harness = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: [] }),
    });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'gating' });
    harness.setGateAnswer({ verdict: 'failed', reason: 'Gate predicate command 1 failed' });
    const failed = await advance(harness);
    expect(failed).toMatchObject({ outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-failed' });

    harness.setGateAnswer({ verdict: 'passed', results: [] });
    const retry1 = stepKey({ round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 }) + '/retry1';
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retry1,
      result: 'completed',
      reasonCode: 'gate-passed',
    });
    expect(harness.gateRequests).toEqual([
      { attemptId: 'attempt-fx-1', candidateHeadSha: COMMIT, allowPending: true },
      { attemptId: 'attempt-fx-1', candidateHeadSha: COMMIT, allowPending: true, gateRun: 1 },
    ]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'brief-check' });
  });

  it('a failed gate at a fix round whose /retry1 also fails enters fixing', async () => {
    const harness = await fixRoundHarness({
      inspectAnswer: () => ({ uncommittedPaths: [], untrackedPaths: [] }),
    });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'gating' });
    harness.setGateAnswer({ verdict: 'failed', reason: 'Gate predicate command 1 failed' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', result: 'completed', reasonCode: 'gate-failed' });
    const retry1 = stepKey({ round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 }) + '/retry1';
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: retry1,
      result: 'completed',
      reasonCode: 'gate-failed',
    });
    // Two gate-failed intents at (round 1, head): the retry budget is spent.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });
});

describe('gate-infrastructure parks (AB-CB17B)', () => {
  function gateResults(exitCodes: readonly (number | null)[]): GatePredicateResult[] {
    return exitCodes.map((exitCode, index) => ({
      name: `command ${index + 1}: step ${index + 1}`,
      kind: 'command' as const,
      verdict: exitCode === 0 ? 'pass' as const : exitCode === 127 ? 'fail' as const : 'skipped' as const,
      exitCode,
      durationMs: 1,
      detail: 'exit ' + String(exitCode),
    }));
  }

  async function infraHarness(exitCodes: readonly (number | null)[]) {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'failed', reason: 'gate failed', results: gateResults(exitCodes) });
    return harness;
  }

  it('test 21: an install (first command) exiting 127 parks gate-infrastructure without advancing round or the fix cursor', async () => {
    const harness = await infraHarness([127, null]);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toMatchObject({ reason: 'gate-infrastructure', qualifier: null, parkedFrom: 'gating' });
    expect(record?.round).toBe(0);
    expect(record?.cursors.fix).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: 'command-not-found',
    }));
  });

  it('a command-not-found gate failure journals gateFailure with exit 127', async () => {
    const harness = await infraHarness([127, null]);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const entry = entries.find((e) => e.kind === 'result' && e.key === gateKey() && e.reasonCode === 'gate-failed');
    expect(entry?.detail).toBe('command-not-found');
    expect(entry?.gateFailure).toMatchObject({ name: 'command 1: step 1', exitCode: 127, durationMs: 1 });
  });

  it('a malformed-results gate failure records no gateFailure when no result is usable', async () => {
    const harness = await infraHarness([127, null]);
    Object.assign(harness.deps as { isProxy?: unknown }, { isProxy: undefined });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', reasonCode: 'gate-failed' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const entry = entries.find((e) => e.kind === 'result' && e.key === gateKey() && e.reasonCode === 'gate-failed');
    expect(entry).toBeDefined();
    expect(entry?.gateFailure).toBeUndefined();
  });

  it('test 22: every command exiting 127 parks gate-infrastructure with the fix cursor unchanged', async () => {
    const harness = await infraHarness([127, 127]);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked?.reason).toBe('gate-infrastructure');
    expect(record?.parked?.parkedFrom).toBe('gating');
    expect(record?.round).toBe(0);
    expect(record?.cursors.fix).toBeNull();
  });

  it('test 23: a later 127 after an earlier command passed stays the ordinary gate-failed path', async () => {
    const harness = await infraHarness([0, 127]);
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
  });

  it('parks without a fix round when the packages cannot be repaired, also after a command that passed', async () => {
    const harness = await infraHarness([0]);
    const reason = 'packages link out of the worktree again after an install';
    const unrepaired = { ...gateResults([0, 127])[1]!, cause: 'environment-not-installed' as const, outputTail: reason };
    harness.setGateAnswer({ verdict: 'failed', reason: 'gate failed', results: [...gateResults([0]), unrepaired] });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.round).toBe(0);
    expect(record?.cursors.fix).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.find((entry) => entry.reasonCode === 'gate-failed')?.gateFailure).toMatchObject({ outputTail: reason });
  });

  it('test 23a: a transparent Proxy around a 127 command element keeps the ordinary gate-failed path', async () => {
    const trapReads: string[] = [];
    const proxied = new Proxy(gateResults([127])[0], {
      get(target, key, receiver) {
        trapReads.push(String(key));
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        trapReads.push('descriptor:' + String(key));
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      ownKeys(target) {
        trapReads.push('ownKeys');
        return Reflect.ownKeys(target);
      },
    });
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({
      verdict: 'failed',
      reason: 'gate failed',
      results: [proxied as unknown as GatePredicateResult, ...gateResults([null])],
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
  });

  it('test 23b: an unwired isProxy detector keeps the ordinary gate-failed path', async () => {
    const harness = await infraHarness([127, null]);
    Object.assign(harness.deps as { isProxy?: unknown }, { isProxy: undefined });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
  });

  it('test 24: a refused gate-failed result append on the infrastructure path returns journal-refused and parks nothing', async () => {
    const harness = await infraHarness([127, null]);
    const inner = harness.deps.runJournal;
    const refusingJournal = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      append: async (entry: Parameters<typeof inner.append>[0]) =>
        entry.kind === 'result' && entry.reasonCode === 'gate-failed'
          ? ({ outcome: 'refused', reason: 'result-after-final', detail: null } as const)
          : inner.append(entry),
    });
    Object.assign(harness.deps, { runJournal: refusingJournal });
    expect(await advance(harness)).toEqual({
      outcome: 'refused', reason: 'journal-refused', journalRefusal: 'result-after-final', detail: null,
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
  });

  async function unknownHarness(recordsUnwritable: boolean) {
    const harness = await infraHarness([]);
    harness.setGateAnswer({
      verdict: 'unknown',
      reason: 'Unknown: gate job records',
      ...(recordsUnwritable ? { recordsUnwritable: true as const } : {}),
    });
    return harness;
  }

  it('an unknown verdict with recordsUnwritable journals gate-failed with gate-record-unwritable and parks gate-infrastructure', async () => {
    const harness = await unknownHarness(true);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toMatchObject({ reason: 'gate-infrastructure', parkedFrom: 'gating' });
    expect(record?.round).toBe(0);
    expect(record?.cursors.fix).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: 'gate-record-unwritable',
    }));
  });

  it('a refused gate-failed result append on the recordsUnwritable path returns journal-refused and parks nothing', async () => {
    const harness = await unknownHarness(true);
    const inner = harness.deps.runJournal;
    const refusingJournal = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      append: async (entry: Parameters<typeof inner.append>[0]) =>
        entry.kind === 'result' && entry.reasonCode === 'gate-failed'
          ? ({ outcome: 'refused', reason: 'result-after-final', detail: null } as const)
          : inner.append(entry),
    });
    Object.assign(harness.deps, { runJournal: refusingJournal });
    expect(await advance(harness)).toEqual({
      outcome: 'refused', reason: 'journal-refused', journalRefusal: 'result-after-final', detail: null,
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
  });

  it('an ordinary unknown verdict without recordsUnwritable still journals gate-unknown and does not park', async () => {
    const harness = await unknownHarness(false);
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
  });

  it('test 25: a refused park save on the infrastructure path returns save-refused with the result appended', async () => {
    const harness = await infraHarness([127, null]);
    const inner = harness.deps.runRepo;
    const refusingRepo = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      save: async () => ({ outcome: 'refused', reason: 'stale-revision' } as const),
    });
    Object.assign(harness.deps, { runRepo: refusingRepo });
    expect(await advance(harness)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: 'command-not-found',
    }));
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'parked')).toBe(false);
  });

  // Fix round 2: the classifier must run BEFORE the gate receipts inspect
  // `verdict.results`, so a throwing Proxy can never make the receipt
  // recording fail the whole gate to `ambiguous` / `gate-unknown`.
  it('test 26: a throwing Proxy results array keeps the ordinary gate-failed path, with no receipt attempted', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewAssessment: true,
      wireGateReceipts: true,
    });
    await harness.setManifest(JSON.stringify({
      stepLimit: 100,
      timeLimitSeconds: 2700,
      expectedArtifacts: [],
      acceptanceChecks: ['build'],
      modelAssignment: { model: 'model-example-1' },
    }));
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    const thrower = new Proxy([], {
      get() {
        throw new Error('proxy get trap');
      },
    });
    harness.setGateAnswer({
      verdict: 'failed',
      reason: 'gate failed',
      results: thrower as unknown as GatePredicateResult[],
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    // The classifier runs before the receipts: the malformed results array is
    // refused without any receipt inspection, so no assessment was opened and
    // no receipt was recorded.
    expect(harness.reviewOpenRequests).toHaveLength(0);
    expect(harness.gateReceiptRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'gate-unknown')).toBe(false);
  });

  it('test 26c: with the isProxy detector unwired, a throwing Proxy results array keeps the ordinary gate-failed path, with no receipt attempted', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewAssessment: true,
      wireGateReceipts: true,
    });
    await harness.setManifest(JSON.stringify({
      stepLimit: 100,
      timeLimitSeconds: 2700,
      expectedArtifacts: [],
      acceptanceChecks: ['build'],
      modelAssignment: { model: 'model-example-1' },
    }));
    harness.setManifestVerdict('sealed');
    Object.assign(harness.deps as { isProxy?: unknown }, { isProxy: undefined });
    await conduct(harness, 'gating', NOW);
    const thrower = new Proxy([], {
      get() {
        throw new Error('proxy get trap');
      },
    });
    harness.setGateAnswer({
      verdict: 'failed',
      reason: 'gate failed',
      results: thrower as unknown as GatePredicateResult[],
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    // The classifier runs before the receipts: the malformed results array is
    // refused without any receipt inspection, so no assessment was opened and
    // no receipt was recorded.
    expect(harness.reviewOpenRequests).toHaveLength(0);
    expect(harness.gateReceiptRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'gate-unknown')).toBe(false);
  });

  it('test 26b: a throwing Proxy around a command element keeps the ordinary gate-failed path, with no receipt attempted', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewAssessment: true,
      wireGateReceipts: true,
    });
    await harness.setManifest(JSON.stringify({
      stepLimit: 100,
      timeLimitSeconds: 2700,
      expectedArtifacts: [],
      acceptanceChecks: ['build'],
      modelAssignment: { model: 'model-example-1' },
    }));
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    const thrower = new Proxy(gateResults([127])[0], {
      get() {
        throw new Error('proxy get trap');
      },
    });
    harness.setGateAnswer({
      verdict: 'failed',
      reason: 'gate failed',
      results: [thrower as unknown as GatePredicateResult, ...gateResults([null])],
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    expect(harness.reviewOpenRequests).toHaveLength(0);
    expect(harness.gateReceiptRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'gate-unknown')).toBe(false);
  });

  it('test 27: a well-formed 127 failure still records its receipts before the infrastructure park', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewAssessment: true,
      wireGateReceipts: true,
    });
    await harness.setManifest(JSON.stringify({
      stepLimit: 100,
      timeLimitSeconds: 2700,
      expectedArtifacts: [],
      acceptanceChecks: ['build'],
      modelAssignment: { model: 'model-example-1' },
    }));
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'failed', reason: 'gate failed', results: gateResults([127]) });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    // The well-formed results are receipted as before, then the run parks.
    expect(harness.gateReceiptRequests).toHaveLength(1);
    expect(harness.gateReceiptRequests[0]?.receipts).toEqual([
      { procedureName: 'build', result: 'fail', exitCode: 127 },
    ]);
  });
});

describe('GRN1: a gate diff-check refusal reaches the journal and the receipts', () => {
  const CHECKS = JSON.stringify({
    stepLimit: 100,
    timeLimitSeconds: 2700,
    expectedArtifacts: [],
    acceptanceChecks: ['build'],
    modelAssignment: { model: 'model-example-1' },
  });
  const COMMIT_PASS: GatePredicateResult = {
    name: 'commit', kind: 'commit', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'HEAD is the candidate commit',
  };

  function resultsWith(diff: GatePredicateResult, command: GatePredicateResult): GatePredicateResult[] {
    return [COMMIT_PASS, diff, command];
  }

  async function receiptHarness(results: GatePredicateResult[]) {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected], {
      wireReviewAssessment: true,
      wireGateReceipts: true,
    });
    await harness.setManifest(CHECKS);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer({ verdict: 'failed', reason: 'gate failed', results });
    return harness;
  }

  it('journals gate-failed with the diff-check code and records the skipped receipt with the screened failing file', async () => {
    const harness = await receiptHarness(resultsWith(
      {
        name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: null, durationMs: 1,
        detail: '1 finding(s): outside/file.ts outside-allowed-paths',
      },
      {
        name: 'command 1: yarn build', kind: 'command', verdict: 'skipped', exitCode: null, durationMs: 0,
        detail: 'skipped (diff-check)',
      },
    ));
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed',
      detail: 'diff-check-outside-allowed-paths',
    }));
    expect(harness.gateReceiptRequests).toHaveLength(1);
    expect(harness.gateReceiptRequests[0]?.evidenceRef).toBe(
      'run-journal:' + gateKey() + '#skipped-diff-check:diff-check-outside-allowed-paths',
    );
    expect(harness.gateReceiptRequests[0]?.receipts).toEqual([
      { procedureName: 'build', result: 'skipped', exitCode: null, failingFile: 'outside/file.ts' },
    ]);
  });

  it('keeps detail null for a command failure with passing diff-check and keeps gate-infrastructure park for exit 127', async () => {
    const diffPass: GatePredicateResult = {
      name: 'diff-check', kind: 'diff-check', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'no findings',
    };
    const failed = await receiptHarness(resultsWith(diffPass, {
      name: 'command 1: yarn build', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1',
    }));
    expect(await advance(failed)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'completed', reasonCode: 'gate-failed',
    });
    expect(await failed.runJournal.listForRun(RUN_ID)).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: null,
    }));
    expect(failed.gateReceiptRequests[0]?.evidenceRef).toBe('run-journal:' + gateKey());
    expect(failed.gateReceiptRequests[0]?.receipts).toEqual([
      { procedureName: 'build', result: 'fail', exitCode: 1 },
    ]);

    const infra = await receiptHarness(resultsWith(diffPass, {
      name: 'command 1: yarn build', kind: 'command', verdict: 'fail', exitCode: 127, durationMs: 1, detail: 'exit 127',
    }));
    expect(await advance(infra)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    expect(await infra.runJournal.listForRun(RUN_ID)).toContainEqual(expect.objectContaining({
      kind: 'result', key: gateKey(), outcome: 'completed', reasonCode: 'gate-failed', detail: 'command-not-found',
    }));
    expect(infra.gateReceiptRequests[0]?.evidenceRef).toBe('run-journal:' + gateKey());
  });
});

describe('GUX1a: fixed detached-gate cause codes reach the run journal', () => {
  async function unknownHarness(answer: unknown) {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    harness.setGateAnswer(answer as Parameters<typeof harness.setGateAnswer>[0]);
    return harness;
  }

  async function journalledDetail(harness: Awaited<ReturnType<typeof unknownHarness>>): Promise<unknown> {
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'gate', key: gateKey(), result: 'ambiguous', reasonCode: 'gate-unknown',
    });
    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual(expect.objectContaining({ outcome: 'ambiguous', reasonCode: 'gate-unknown' }));
    return results[0]!.kind === 'result' ? results[0]!.detail : 'wrong-kind';
  }

  const CASES: readonly (readonly [string, string, string])[] = [
    [
      'job-unauthenticated',
      'journals job-unauthenticated for an unauthenticated detached gate result',
      'Unknown: command 1: yarn build: no exit code (job-unauthenticated)',
    ],
    [
      'job-output-overrun',
      'journals job-output-overrun for an overrun detached gate result',
      'Unknown: command 1: yarn build: no exit code (job-output-overrun)',
    ],
    [
      'job-lost',
      'journals job-lost for a lost detached gate job',
      'Unknown: command 1: yarn build: no exit code (job-lost)',
    ],
    [
      'job-timeout',
      'journals job-timeout for a timed-out detached gate job',
      'Unknown: command 1: yarn build timed out: no exit code (job-timeout)',
    ],
    [
      'job-died-no-exit',
      'journals job-died-no-exit for a detached gate job killed without an exit file',
      'Unknown: command 1: yarn build: no exit code (job-died-no-exit)',
    ],
  ];

  for (const [code, title, reason] of CASES) {
    it(title, async () => {
      const harness = await unknownHarness({ verdict: 'unknown', reason });
      expect(await journalledDetail(harness)).toBe(code);
    });
  }

  it('keeps a generic exit code reason as command-exit', async () => {
    const harness = await unknownHarness({ verdict: 'unknown', reason: 'Unknown: command 1: yarn build: no exit code' });
    expect(await journalledDetail(harness)).toBe('command-exit');
  });

  it('journals gate-reason-unclassified for null, non-string, or unclassified unknown reason', async () => {
    for (const reason of [null, undefined, 42, { text: 'job-lost' }, 'Unknown: alice secret phrase /home/x/path']) {
      const harness = await unknownHarness({ verdict: 'unknown', reason });
      expect(await journalledDetail(harness)).toBe('gate-reason-unclassified');
    }
  });

  it('returns not-wired when evaluateAttemptGate port is absent', async () => {
    const harness = await makeHarness(
      runRecord(),
      [attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS })],
      { wireGate: false },
    );
    await conduct(harness, 'gating', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'not-wired', step: 'gate' });
    expect(await harness.runJournal.listForRun(RUN_ID)).toHaveLength(1);
  });
});

describe('GATEDETAIL: the first failing gate predicate is journalled as structured detail', () => {
  const DIGEST = 'ab'.repeat(32);
  const COMMIT_PASS: GatePredicateResult = {
    name: 'commit', kind: 'commit', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'HEAD is the candidate commit',
  };
  const DIFF_PASS: GatePredicateResult = {
    name: 'diff-check', kind: 'diff-check', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'no findings',
  };

  function failing(extra: Partial<GatePredicateResult>): GatePredicateResult {
    return {
      name: 'command 2: yarn test', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 42, detail: 'exit 1',
      ...extra,
    };
  }

  async function gateFailedHarness(results: GatePredicateResult[]) {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    const archived: string[] = [];
    Object.assign(harness.deps as { evidenceArchive?: unknown }, {
      evidenceArchive: {
        archiveEvidence: async (request: { content: string }) => {
          archived.push(request.content);
          return { evidenceRef: 'evidence://x@' + DIGEST, digest: DIGEST };
        },
        readArchivedEvidence: async () => null,
      },
    });
    harness.setGateAnswer({ verdict: 'failed', reason: 'gate failed', results });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-failed' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const entry = entries.find((e) => e.kind === 'result' && e.key === gateKey() && e.reasonCode === 'gate-failed');
    return { entry, archived };
  }

  it('gate-failed journals command, exit, duration, pointer', async () => {
    const { entry, archived } = await gateFailedHarness([
      COMMIT_PASS, DIFF_PASS,
      { name: 'command 1: yarn build', kind: 'command', verdict: 'pass', exitCode: 0, durationMs: 5, detail: 'exit 0' },
      failing({ outputTail: 'FAIL src/a.test.ts\nexpected 1 got 2' }),
    ]);
    expect(entry?.detail).toBeNull();
    expect(entry?.gateFailure).toEqual({
      name: 'command 2: yarn test',
      exitCode: 1,
      cause: null,
      durationMs: 42,
      outputDigest: DIGEST,
      outputTail: 'FAIL src/a.test.ts\nexpected 1 got 2',
    });
    expect(archived).toEqual(['FAIL src/a.test.ts\nexpected 1 got 2']);
  });

  it('tail is bounded to 512 bytes and redacted', async () => {
    const secret = 'gh' + 'p_' + 'A'.repeat(30);
    // A multi-line, secret-free tail over 2 KiB with multibyte characters.
    const lines = Array.from({ length: 120 }, (_, i) => `line ${i} caf\u00e9 \u2713 \u{1F600} failed`);
    const long = lines.join('\n');
    expect(Buffer.byteLength(long, 'utf8')).toBeGreaterThan(2048);
    const bounded = await gateFailedHarness([COMMIT_PASS, DIFF_PASS, failing({ outputTail: long })]);
    const journalled = bounded.entry?.gateFailure?.outputTail ?? '';
    expect(Buffer.byteLength(journalled, 'utf8')).toBeLessThanOrEqual(512);
    expect(journalled.length).toBeGreaterThan(0);
    expect(journalled.endsWith(lines[lines.length - 1]!)).toBe(true);
    expect(journalled).not.toContain('\uFFFD');
    // The secret is redacted by the adapter's tail and never journalled.
    const tail = boundedRedactedOutputTail('noise '.repeat(2000) + 'token ' + secret + ' end', '');
    expect(tail).not.toContain(secret);
    const redacted = await gateFailedHarness([COMMIT_PASS, DIFF_PASS, failing({ outputTail: tail })]);
    expect(JSON.stringify(redacted.entry)).not.toContain(secret);
    // A tail that is somehow still secret-shaped is dropped, never journalled.
    const leaked = await gateFailedHarness([COMMIT_PASS, DIFF_PASS, failing({ outputTail: 'x ' + secret })]);
    expect(leaked.entry?.gateFailure?.outputTail).toBeNull();
    expect(JSON.stringify(leaked.entry)).not.toContain(secret);
  });

  it('control characters in the tail are replaced before journalling', async () => {
    const { entry } = await gateFailedHarness([
      COMMIT_PASS, DIFF_PASS, failing({ outputTail: 'a\u0000b\u001b[31mred\u007f\tok\nend' }),
    ]);
    expect(entry?.gateFailure?.outputTail).toBe('a b [31mred \tok\nend');
  });

  it('records the first of two failures with its cause', async () => {
    const { entry } = await gateFailedHarness([
      COMMIT_PASS, DIFF_PASS,
      failing({ name: 'command 1: yarn lint:arch', exitCode: null, cause: 'lint-arch-timeout', durationMs: 900 }),
      failing({ name: 'command 2: yarn test', exitCode: 1, outputTail: 'second' }),
    ]);
    expect(entry?.gateFailure).toMatchObject({
      name: 'command 1: yarn lint:arch', exitCode: null, cause: 'lint-arch-timeout', durationMs: 900, outputTail: null,
    });
  });

  it('a replayed verdict with only an evidence reference takes the digest and tail from the archive', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(runRecord(), [collected]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'gating', NOW);
    const stored = new Map<string, string>([['evidence://a@' + DIGEST, 'old output\nlast line']]);
    Object.assign(harness.deps as { evidenceArchive?: unknown }, {
      evidenceArchive: {
        archiveEvidence: async () => { throw new Error('replay must not archive'); },
        readArchivedEvidence: async (ref: string) => stored.get(ref) ?? null,
      },
    });
    const run = async (ref: string) => {
      harness.setGateAnswer({
        verdict: 'failed', reason: 'gate failed',
        results: [COMMIT_PASS, DIFF_PASS, failing({ outputEvidenceRef: ref })],
      });
      expect(await advance(harness)).toMatchObject({ reasonCode: 'gate-failed' });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      return entries.filter((e) => e.kind === 'result' && e.key === gateKey() && e.reasonCode === 'gate-failed')[0];
    };
    const entry = await run('evidence://a@' + DIGEST);
    expect(entry?.gateFailure).toMatchObject({ outputDigest: DIGEST, outputTail: 'old output\nlast line' });
  });

  it('diff-check refusal code is preserved', async () => {
    const { entry } = await gateFailedHarness([
      COMMIT_PASS,
      {
        name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: null, durationMs: 1,
        detail: '1 finding(s): outside/file.ts outside-allowed-paths',
      },
      { name: 'command 1: yarn build', kind: 'command', verdict: 'skipped', exitCode: null, durationMs: 0, detail: 'skipped (diff-check)' },
    ]);
    expect(entry?.detail).toBe('diff-check-outside-allowed-paths');
    expect(entry?.gateFailure).toMatchObject({ name: 'diff-check', exitCode: null });
  });
});
