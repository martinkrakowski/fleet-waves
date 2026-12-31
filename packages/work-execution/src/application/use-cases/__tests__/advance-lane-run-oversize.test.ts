/**
 * Tests for the early oversize park: right after a successful collect, a head whose review prompt a
 * required reviewer role has no seat to take parks `diff-too-large`, before the gate or any review.
 * Every store is in-memory; no runner, no subprocess, no network.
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
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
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
import type { ReviewRequest, ReviewRequestResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import {
  MAX_OCM_EMBEDDED_DIFF_BYTES,
  MAX_OCM_PROMPT_BYTES,
  REVIEW_PROMPT_FRAMING_RESERVE_BYTES,
  type ReviewEmbedLimits,
} from '@fleet/evidence-and-acceptance';
import type {
  AttemptDiffFactsPort,
  ReadAttemptDiffFactsRequest,
} from '../../ports/out/AttemptDiffFactsPort.out-port.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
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
  readonly step: 'dispatch' | 'stop' | 'collect' | 'gate' | 'prepare' | 'brief-check' | 'code-review';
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

function collectKey(): string {
  return stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 1, head12: null });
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

async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

const OCM = { diffBytes: MAX_OCM_EMBEDDED_DIFF_BYTES, promptBytes: MAX_OCM_PROMPT_BYTES };
const CLI = { diffBytes: null, promptBytes: 120_000 };
const API = { diffBytes: 524_288, promptBytes: null };

function limitsOf(...roles: ReviewEmbedLimits['roles'][number][]): ReviewEmbedLimits {
  return { roles };
}

interface FactsFake {
  readonly port: AttemptDiffFactsPort;
  readonly reads: ReadAttemptDiffFactsRequest[];
}

function factsFake(patchBytes: number, generatedPatchBytes = 0): FactsFake {
  return factsCountFake(1, ['src/a.ts'], patchBytes, generatedPatchBytes);
}

/** A facts fake whose changed-line count, changed files and byte sizes are all chosen. */
function factsCountFake(
  changedLines: number,
  files: readonly string[],
  patchBytes = 0,
  generatedPatchBytes = 0,
): FactsFake {
  const reads: ReadAttemptDiffFactsRequest[] = [];
  return {
    reads,
    port: {
      readAttemptDiffFacts: async (request) => {
        reads.push(request);
        return { outcome: 'read', changedLines, files, patchBytes, generatedPatchBytes };
      },
    },
  };
}

/** A brief of the given UTF-8 length whose frozen manifest and digest are served consistently. */
function briefOfBytes(bytes: number): { readonly prose: string; readonly digest: string } {
  const prose = '#'.repeat(bytes);
  return { prose, digest: simpleDeterministicHexDigest(prose + '\n' + DEFAULT_MANIFEST_JSON) };
}

async function collectWith(
  options: {
    readonly facts?: AttemptDiffFactsPort;
    readonly limits?: ReviewEmbedLimits;
    readonly briefBytes?: number;
    readonly tier?: number;
    readonly maxDiffLines?: number;
    readonly maxDiffFiles?: number;
  },
): Promise<{ readonly harness: Harness; readonly result: Awaited<ReturnType<AdvanceLaneRunUseCase['advanceLaneRun']>> }> {
  const brief = options.briefBytes === undefined ? null : briefOfBytes(options.briefBytes);
  const ended = endedAttempt({ runner: CONDUCTED_RUNNER, ...(brief === null ? {} : { briefDigest: brief.digest }) });
  const harness = await makeHarness(runRecord(options.tier === undefined ? {} : { tier: options.tier }), [ended]);
  if (brief !== null) {
    harness.deps.artifactPort.readBriefFile = async () => brief.prose;
  }
  await conduct(harness, 'collecting', NOW);
  const deps: AdvanceLaneRunDependencies = {
    ...harness.deps,
    ...(options.facts === undefined ? {} : { attemptDiffFacts: options.facts }),
    ...(options.limits === undefined ? {} : { reviewEmbedLimits: options.limits }),
    ...(options.maxDiffLines === undefined ? {} : { maxDiffLines: options.maxDiffLines }),
    ...(options.maxDiffFiles === undefined ? {} : { maxDiffFiles: options.maxDiffFiles }),
  };
  const result = await new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
  return { harness, result };
}

async function collectResultOf(
  harness: Harness,
  key: string = collectKey(),
): Promise<LaneRunJournalEntryRecord | undefined> {
  const entries = await harness.runJournal.listForKey(key);
  return entries.filter((entry) => entry.kind === 'result').pop();
}

const COLLECTED = { outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' };

describe('early oversize park after collect', () => {
  it('parks diff-too-large right after collect when a required reviewer role has no seat that can take the head', async () => {
    const facts = factsFake(200_000, 0);
    const { harness, result } = await collectWith({ facts: facts.port, limits: limitsOf({ role: 'reviewer', seats: [OCM] }) });
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    // The collect happened, the gate and the review did not start.
    expect(harness.callOrder).toEqual(['commit', 'collect']);
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.reviewRequests).toHaveLength(0);
    expect(facts.reads).toEqual([{ attemptId: 'attempt-example-1', headCommit: COMMIT }]);
    const final = await collectResultOf(harness);
    expect(final).toMatchObject({
      outcome: 'completed',
      reasonCode: 'diff-too-large',
      detail: `p200000-g0-b8-l${MAX_OCM_EMBEDDED_DIFF_BYTES}-reviewer`,
    });
    const saved = await harness.runRepo.get(RUN_ID);
    expect(saved?.parked?.reason).toBe('diff-too-large');
    expect(saved?.parked?.parkedFrom).toBe('collecting');
    const stored = await harness.attemptRepo.findAttemptById('attempt-example-1');
    expect(stored?.state).toBe('collected');
  });

  it('parks when one required role cannot read a head that another role can', async () => {
    const limits = limitsOf({ role: 'reviewer', seats: [API] }, { role: 'high-risk-reviewer', seats: [OCM] });
    const tier2 = await collectWith({ facts: factsFake(200_000).port, limits });
    expect(tier2.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(tier2.harness))?.detail).toBe(
      `p200000-g0-b0-l${MAX_OCM_EMBEDDED_DIFF_BYTES}-high-risk-reviewer`,
    );
    // The best seat across all roles would pass; per role it must not. A Tier 1 run does not use the high-risk role.
    const tier1 = await collectWith({ facts: factsFake(200_000).port, limits, tier: 1 });
    expect(tier1.result).toMatchObject(COLLECTED);
  });

  it('does not park a head that every required role can take, or when no limits are injected', async () => {
    const limits = limitsOf({ role: 'reviewer', seats: [OCM, API] }, { role: 'high-risk-reviewer', seats: [API] });
    const fits = await collectWith({ facts: factsFake(200_000).port, limits });
    expect(fits.result).toMatchObject(COLLECTED);
    expect((await collectResultOf(fits.harness))?.reasonCode).toBe('collected');
    const noLimits = await collectWith({ facts: factsFake(900_000_000).port });
    expect(noLimits.result).toMatchObject(COLLECTED);
    const noFacts = await collectWith({ limits: limitsOf({ role: 'reviewer', seats: [OCM] }) });
    expect(noFacts.result).toMatchObject(COLLECTED);
    const noRoles = await collectWith({ facts: factsFake(900_000_000).port, limits: limitsOf() });
    expect(noRoles.result).toMatchObject(COLLECTED);
  });

  it('counts the brief and the framing against the prompt cap and the whole CLI prompt against its cap', async () => {
    const ocm = limitsOf({ role: 'reviewer', seats: [OCM] });
    const ocmPatch = MAX_OCM_EMBEDDED_DIFF_BYTES - 500;
    const ocmBigBrief = MAX_OCM_PROMPT_BYTES - ocmPatch - REVIEW_PROMPT_FRAMING_RESERVE_BYTES + 1;
    // Bytes just under the diff cap pass it alone; a small brief still fits the prompt cap ...
    const small = await collectWith({ facts: factsFake(ocmPatch).port, limits: ocm, briefBytes: 8 });
    expect(small.result).toMatchObject(COLLECTED);
    // ... a brief that leaves one byte less room than the diff, with the framing reserve, tips it over.
    const big = await collectWith({ facts: factsFake(ocmPatch).port, limits: ocm, briefBytes: ocmBigBrief });
    expect(big.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(big.harness))?.detail).toBe(
      `p${ocmPatch}-g0-b${ocmBigBrief}-l${ocmPatch - 1}-reviewer`,
    );
    // A CLI seat has no diff cap of its own: the whole prompt must fit 120,000.
    const cli = limitsOf({ role: 'reviewer', seats: [CLI] });
    const cliFits = await collectWith({ facts: factsFake(100_000).port, limits: cli, briefBytes: 8 });
    expect(cliFits.result).toMatchObject(COLLECTED);
    const cliOver = await collectWith({ facts: factsFake(100_000).port, limits: cli, briefBytes: 20_000 });
    expect(cliOver.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(cliOver.harness))?.detail).toBe(
      `p100000-g0-b20000-l${120_000 - 20_000 - REVIEW_PROMPT_FRAMING_RESERVE_BYTES}-reviewer`,
    );
  });

  it('parks when the brief alone exceeds the prompt cap, whatever the diff size', async () => {
    // A negative room is never clamped to zero: an empty diff (0 bytes) and a one-byte diff both park.
    const cases: [string, ReviewEmbedLimits, number][] = [
      ['opencode prompt cap', limitsOf({ role: 'reviewer', seats: [OCM] }), MAX_OCM_PROMPT_BYTES],
      ['CLI whole-prompt cap', limitsOf({ role: 'reviewer', seats: [CLI] }), 120_000],
    ];
    for (const [label, limits, briefBytes] of cases) {
      for (const patchBytes of [0, 1]) {
        const { harness, result } = await collectWith({ facts: factsFake(patchBytes).port, limits, briefBytes });
        expect(result, `${label} with a ${patchBytes}-byte diff`).toEqual({
          outcome: 'parked',
          reason: 'diff-too-large',
          qualifier: null,
        });
        expect((await collectResultOf(harness))?.detail, label).toBe(
          `p${patchBytes}-g0-b${briefBytes}-l0-reviewer`,
        );
      }
    }
    // A seat with room left for the diff still passes an empty diff: only a negative room parks it.
    const roomy = await collectWith({ facts: factsFake(0).port, limits: limitsOf({ role: 'reviewer', seats: [OCM] }), briefBytes: 8 });
    expect(roomy.result).toMatchObject(COLLECTED);
  });

  it('reports generated barrel bytes without subtracting them', async () => {
    const { harness, result } = await collectWith({
      facts: factsFake(200_000, 150_000).port,
      limits: limitsOf({ role: 'reviewer', seats: [OCM] }),
    });
    // 50,000 bytes of real change would fit, but the generated share is reported, not subtracted.
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(harness))?.detail).toBe(
      `p200000-g150000-b8-l${MAX_OCM_EMBEDDED_DIFF_BYTES}-reviewer`,
    );
  });

  it('parks a head past the measuring limits as too large, while a real read failure still does not park', async () => {
    const limits = limitsOf({ role: 'reviewer', seats: [API] });
    const overLimit: AttemptDiffFactsPort = {
      readAttemptDiffFacts: async () => ({ outcome: 'unavailable', reason: 'too-large' }),
    };
    const { harness, result } = await collectWith({ facts: overLimit, limits });
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(harness))?.detail).toBe('over-measuring-limit');
    expect(harness.gateRequests).toHaveLength(0);
    // No limits injected: nothing is checked, so a head past the limits is not parked either.
    expect((await collectWith({ facts: overLimit })).result).toMatchObject(COLLECTED);
    // Only roles that are required count: a Tier 1 run with only a high-risk entry has none.
    const onlyHighRisk = await collectWith({ facts: overLimit, limits: limitsOf({ role: 'high-risk-reviewer', seats: [API] }), tier: 1 });
    expect(onlyHighRisk.result).toMatchObject(COLLECTED);
    for (const reason of ['unreadable', 'not-configured'] as const) {
      const failing: AttemptDiffFactsPort = { readAttemptDiffFacts: async () => ({ outcome: 'unavailable', reason }) };
      expect((await collectWith({ facts: failing, limits })).result).toMatchObject(COLLECTED);
    }
  });

  it('does not park on an unavailable measurement and lets a resumed park proceed', async () => {
    const limits = limitsOf({ role: 'reviewer', seats: [OCM] });
    const unavailable: AttemptDiffFactsPort = {
      readAttemptDiffFacts: async () => ({ outcome: 'unavailable', reason: 'unreadable' }),
    };
    const unreadable = await collectWith({ facts: unavailable, limits });
    expect(unreadable.result).toMatchObject(COLLECTED);
    const throwing: AttemptDiffFactsPort = {
      readAttemptDiffFacts: async () => {
        throw new Error('boom');
      },
    };
    expect((await collectWith({ facts: throwing, limits })).result).toMatchObject(COLLECTED);
    const noBytes: AttemptDiffFactsPort = {
      readAttemptDiffFacts: async () => ({ outcome: 'read', changedLines: 1, files: [] }),
    };
    expect((await collectWith({ facts: noBytes, limits })).result).toMatchObject(COLLECTED);

    // A resumed park proceeds as today: nothing measures the head again, and the run moves on to the gate.
    const facts = factsFake(200_000);
    const { harness, result } = await collectWith({ facts: facts.port, limits });
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    const saved = await harness.runRepo.get(RUN_ID);
    const resume = new ResumeLaneRunUseCase({ runRepo: harness.runRepo, runJournal: harness.runJournal, newUlid: harness.deps.newUlid });
    const requested = await resume.requestResume({
      runId: RUN_ID, via: 'cli', expectedRevision: saved?.revision, entryId: harness.deps.newUlid(), nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(requested.outcome).toBe('resume-recorded');
    const applied = await resume.applyPendingResume({
      runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: '2026-10-27T10:02:00.000Z',
    });
    expect(applied.outcome).toBe('resumed');
    harness.setManifestVerdict('sealed');
    const next = await new AdvanceLaneRunUseCase({
      ...harness.deps,
      attemptDiffFacts: facts.port,
      reviewEmbedLimits: limits,
    }).advanceLaneRun({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: '2026-10-27T10:03:00.000Z' });
    expect(next.outcome).not.toBe('parked');
    expect(next.outcome).not.toBe('refused');
    // The run moves on until the gate itself is asked (the gate never ran before the resume), and the head is
    // never measured again.
    harness.setGateAnswer({ verdict: 'passed' });
    for (let pass = 0; pass < 4 && harness.gateRequests.length === 0; pass += 1) {
      await new AdvanceLaneRunUseCase({
        ...harness.deps,
        attemptDiffFacts: facts.port,
        reviewEmbedLimits: limits,
      }).advanceLaneRun({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: '2026-10-27T10:04:00.000Z' });
    }
    expect(harness.gateRequests).toHaveLength(1);
    expect(facts.reads).toHaveLength(1);
  });

  it('parks diff-too-large before acceptance when changed lines exceed maxDiffLines', async () => {
    const facts = factsCountFake(1501, ['src/a.ts']);
    const { harness, result } = await collectWith({ facts: facts.port });
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    // The collect happened, the gate and the review did not start.
    expect(harness.callOrder).toEqual(['commit', 'collect']);
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.reviewRequests).toHaveLength(0);
    expect(facts.reads).toEqual([{ attemptId: 'attempt-example-1', headCommit: COMMIT }]);
    expect((await collectResultOf(harness))?.detail).toBe('l1501-max1500-f1-max30');
    const saved = await harness.runRepo.get(RUN_ID);
    expect(saved?.parked?.reason).toBe('diff-too-large');
    expect(saved?.parked?.parkedFrom).toBe('collecting');
  });

  it('parks diff-too-large before acceptance when changed files exceed maxDiffFiles', async () => {
    const files = Array.from({ length: 31 }, (_, index) => `src/file-${index}.ts`);
    const facts = factsCountFake(10, files);
    const { harness, result } = await collectWith({ facts: facts.port });
    expect(result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.reviewRequests).toHaveLength(0);
    expect((await collectResultOf(harness))?.detail).toBe('l10-max1500-f31-max30');
  });

  it('allows diffs at exact maxDiffLines and maxDiffFiles bounds', async () => {
    const files = Array.from({ length: 30 }, (_, index) => `src/file-${index}.ts`);
    const facts = factsCountFake(1500, files);
    const atDefaults = await collectWith({ facts: facts.port });
    expect(atDefaults.result).toMatchObject(COLLECTED);
    expect((await atDefaults.harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    // One line or one file past the bound parks.
    const parked = { outcome: 'parked', reason: 'diff-too-large', qualifier: null };
    expect((await collectWith({ facts: factsCountFake(1501, files).port })).result).toEqual(parked);
    expect((await collectWith({ facts: factsCountFake(1500, [...files, 'src/one-more.ts']).port })).result).toEqual(parked);
    // A configured bound counts lines and files up to itself exactly.
    const facts2 = factsCountFake(100, ['src/a.ts', 'src/b.ts']);
    const atConfigured = await collectWith({ facts: facts2.port, maxDiffLines: 100, maxDiffFiles: 2 });
    expect(atConfigured.result).toMatchObject(COLLECTED);
    expect((await collectResultOf(atConfigured.harness))?.reasonCode).toBe('collected');
  });

  it('applies configured maxDiffLines and maxDiffFiles overrides and reads diff facts once', async () => {
    const lower = await collectWith({ facts: factsCountFake(101, ['src/a.ts']).port, maxDiffLines: 100 });
    expect(lower.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(lower.harness))?.detail).toBe('l101-max100-f1-max30');
    const higher = await collectWith({ facts: factsCountFake(2000, ['src/a.ts']).port, maxDiffLines: 2000 });
    expect(higher.result).toMatchObject(COLLECTED);
    const facts = factsCountFake(100, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    const both = await collectWith({ facts: facts.port, maxDiffLines: 2000, maxDiffFiles: 2 });
    expect(both.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(both.harness))?.detail).toBe('l100-max2000-f3-max2');
    expect(facts.reads).toHaveLength(1);
    // Below the line and file limits, the one read also serves the reviewer check.
    const embed = factsCountFake(100, ['src/a.ts'], 200_000);
    const byReviewer = await collectWith({ facts: embed.port, limits: limitsOf({ role: 'reviewer', seats: [OCM] }) });
    expect((await collectResultOf(byReviewer.harness))?.detail).toBe(`p200000-g0-b8-l${MAX_OCM_EMBEDDED_DIFF_BYTES}-reviewer`);
    expect(embed.reads).toHaveLength(1);
  });

  /** A run in `collecting` whose attempt is collected, with a journalled collect intent and no saved park. */
  async function interruptedCollect(): Promise<Harness> {
    const ended = endedAttempt({ runner: CONDUCTED_RUNNER });
    const harness = await makeHarness(runRecord(), [{ ...ended, state: 'collected', artifacts: COLLECTED_ARTIFACTS }]);
    harness.setManifestVerdict('sealed');
    await conduct(harness, 'collecting', NOW);
    const intent = await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, collectKey(), null, NOW));
    expect(intent.outcome).toBe('appended');
    return harness;
  }

  async function journalCollectResult(harness: Harness, reasonCode: 'collected' | 'diff-too-large'): Promise<void> {
    const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, collectKey(), 'completed', reasonCode, NOW);
    expect((await harness.runJournal.append(entry)).outcome).toBe('appended');
  }

  function nextPass(
    deps: Harness['deps'],
    nowIso: string = LATER,
  ): ReturnType<AdvanceLaneRunUseCase['advanceLaneRun']> {
    return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso,
    });
  }

  async function resumeParked(harness: Harness, nowIso: string): Promise<void> {
    const saved = await harness.runRepo.get(RUN_ID);
    const resume = new ResumeLaneRunUseCase({
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      newUlid: harness.deps.newUlid,
    });
    const requested = await resume.requestResume({
      runId: RUN_ID, via: 'cli', expectedRevision: saved?.revision, entryId: harness.deps.newUlid(), nowIso,
    });
    expect(requested.outcome).toBe('resume-recorded');
    const applied = await resume.applyPendingResume({
      runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso,
    });
    expect(applied.outcome).toBe('resumed');
  }

  /** Seed an ended fix attempt whose collect returns `artifacts`, and point the run at it. */
  async function seedFixAttempt(
    harness: Harness,
    artifacts: CollectedAttemptArtifacts,
    options: { readonly id?: string; readonly fixNumber?: number; readonly priorAttemptId?: string } = {},
  ): Promise<void> {
    const saved = await harness.runRepo.get(RUN_ID);
    expect(saved).not.toBeNull();
    if (saved === null) {
      return;
    }
    const id = options.id ?? 'attempt-example-2';
    const fix = endedAttempt({
      id,
      kind: 'fix',
      fixNumber: options.fixNumber ?? 1,
      priorAttemptId: options.priorAttemptId ?? 'attempt-example-1',
      completionReceipt: receipt({ attemptId: id }),
    });
    await harness.attemptRepo.saveAttempt(fix);
    const updated: LaneRunRecord = {
      ...saved,
      attemptIds: [...saved.attemptIds, fix.id],
      cursors: { 'first-pass': 0, fix: 0, review: null },
      round: 1,
      revision: saved.revision + 1,
    };
    expect((await harness.runRepo.save(updated, { holderId: HOLDER, fence: 1, nowIso: LATER })).outcome).toBe('saved');
    harness.setCollectAnswer(async (request) => {
      const existing = await harness.attemptRepo.findAttemptById(request.attemptId);
      await harness.attemptRepo.saveAttempt({
        ...(existing ?? attemptFixture({ id: request.attemptId })),
        revision: (existing?.revision ?? 0) + 1,
        state: 'collected',
        artifacts,
        updatedAtIso: LATER,
      });
      return { outcome: 'collected', artifacts };
    });
  }

  it('parks diff-too-large first when another park is decided while the size park is open', async () => {
    const harness = await interruptedCollect();
    harness.setManifestVerdict('missing');
    await journalCollectResult(harness, 'diff-too-large');
    const facts = factsCountFake(1501, ['src/a.ts']);
    expect(await nextPass({ ...harness.deps, attemptDiffFacts: facts.port })).toEqual({
      outcome: 'parked', reason: 'diff-too-large', qualifier: null,
    });
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe('diff-too-large');
    expect(harness.gateRequests).toHaveLength(0);
    expect(facts.reads).toHaveLength(0);

    // After the size park is resumed, the other park is decided again and the gate is still not asked.
    await resumeParked(harness, '2026-10-27T10:02:00.000Z');
    expect(await nextPass({ ...harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:03:00.000Z')).toEqual({
      outcome: 'parked', reason: 'artifacts-unsealed', qualifier: null,
    });
    expect(harness.gateRequests).toHaveLength(0);

    // Only after both parks are resumed does the head enter the gate.
    await resumeParked(harness, '2026-10-27T10:04:00.000Z');
    harness.setManifestVerdict('sealed');
    harness.setGateAnswer({ verdict: 'passed' });
    for (let pass = 0; pass < 4 && harness.gateRequests.length === 0; pass += 1) {
      expect(await nextPass({ ...harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:04:00.000Z'))
        .not.toMatchObject({ outcome: 'parked' });
    }
    expect(harness.gateRequests).toHaveLength(1);
    expect(facts.reads).toHaveLength(0);
  });

  it('does not park the same head twice after resuming diff-too-large while still parking a new oversized head', async () => {
    const fixCollectKey = stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 2, head12: null });
    const facts = factsCountFake(1501, ['src/a.ts']);
    const same = await collectWith({ facts: facts.port });
    expect(same.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    await resumeParked(same.harness, '2026-10-27T10:02:00.000Z');
    same.harness.setManifestVerdict('sealed');
    await seedFixAttempt(same.harness, COLLECTED_ARTIFACTS);
    expect(await nextPass({ ...same.harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:03:00.000Z'))
      .toMatchObject(COLLECTED);
    expect((await collectResultOf(same.harness, fixCollectKey))?.reasonCode).toBe('collected');
    expect((await same.harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(facts.reads).toEqual([
      { attemptId: 'attempt-example-1', headCommit: COMMIT },
      { attemptId: 'attempt-example-2', headCommit: COMMIT },
    ]);

    // A different, still-oversized head is measured and parked as before.
    const otherFacts = factsCountFake(1501, ['src/a.ts']);
    const otherHead = 'b'.repeat(40);
    const otherArtifacts: CollectedAttemptArtifacts = {
      ...COLLECTED_ARTIFACTS, headCommit: otherHead, commitsSinceBase: [otherHead],
    };
    const fresh = await collectWith({ facts: otherFacts.port });
    expect(fresh.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    await resumeParked(fresh.harness, '2026-10-27T10:02:00.000Z');
    fresh.harness.setManifestVerdict('sealed');
    await seedFixAttempt(fresh.harness, otherArtifacts);
    expect(await nextPass({ ...fresh.harness.deps, attemptDiffFacts: otherFacts.port }, '2026-10-27T10:03:00.000Z'))
      .toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(fresh.harness, fixCollectKey))?.reasonCode).toBe('diff-too-large');
    expect(otherFacts.reads).toEqual([
      { attemptId: 'attempt-example-1', headCommit: COMMIT },
      { attemptId: 'attempt-example-2', headCommit: otherHead },
    ]);
  });

  it('keeps same-head suppression for every resumed oversized head after multiple diff-too-large parks', async () => {
    const facts = factsCountFake(1501, ['src/a.ts']);
    const secondHead = 'b'.repeat(40);
    const secondArtifacts: CollectedAttemptArtifacts = {
      ...COLLECTED_ARTIFACTS, headCommit: secondHead, commitsSinceBase: [secondHead],
    };
    const secondCollectKey = stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 2, head12: null });
    const thirdCollectKey = stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 3, head12: null });
    const started = await collectWith({ facts: facts.port });
    expect(started.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    await resumeParked(started.harness, '2026-10-27T10:02:00.000Z');
    started.harness.setManifestVerdict('sealed');
    await seedFixAttempt(started.harness, secondArtifacts);
    expect(await nextPass({ ...started.harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:03:00.000Z'))
      .toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect((await collectResultOf(started.harness, secondCollectKey))?.reasonCode).toBe('diff-too-large');
    await resumeParked(started.harness, '2026-10-27T10:04:00.000Z');
    await seedFixAttempt(started.harness, secondArtifacts, {
      id: 'attempt-example-3', fixNumber: 2, priorAttemptId: 'attempt-example-2',
    });
    expect(await nextPass({ ...started.harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:04:30.000Z'))
      .toMatchObject(COLLECTED);
    expect((await collectResultOf(started.harness, thirdCollectKey))?.reasonCode).toBe('collected');
    expect((await started.harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(facts.reads).toEqual([
      { attemptId: 'attempt-example-1', headCommit: COMMIT },
      { attemptId: 'attempt-example-2', headCommit: secondHead },
      { attemptId: 'attempt-example-3', headCommit: secondHead },
    ]);
  });

  it('exempts a resumed head only when its park directly follows its size result', async () => {
    const runWith = async (between: readonly LaneRunStateValue[]): Promise<Awaited<ReturnType<typeof nextPass>>> => {
      const harness = await interruptedCollect();
      await journalCollectResult(harness, 'diff-too-large');
      for (const state of [...between, 'parked', 'collecting'] as const) {
        await conduct(harness, state, NOW);
      }
      await seedFixAttempt(harness, COLLECTED_ARTIFACTS);
      return nextPass({ ...harness.deps, attemptDiffFacts: factsCountFake(1501, ['src/a.ts']).port });
    };
    expect(await runWith([])).toMatchObject(COLLECTED);
    // The run went on to another state first, so the later park was not the size park.
    expect(await runWith(['fixing'])).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
  });

  it('exempts only the resumed head when an interrupted collect is reconciled', async () => {
    const fixCollectKey = stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 2, head12: null });
    const otherHead = 'b'.repeat(40);
    const reconcileWith = async (artifacts: CollectedAttemptArtifacts) => {
      const facts = factsCountFake(1501, ['src/a.ts']);
      const { harness } = await collectWith({ facts: facts.port });
      await resumeParked(harness, '2026-10-27T10:02:00.000Z');
      harness.setManifestVerdict('sealed');
      await seedFixAttempt(harness, artifacts);
      // The fix attempt was saved as collected, but its collect result never reached the journal.
      const intent = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, fixCollectKey, null, LATER);
      expect((await harness.runJournal.append(intent)).outcome).toBe('appended');
      const fix = await harness.attemptRepo.findAttemptById('attempt-example-2');
      expect(fix).not.toBeNull();
      if (fix !== null) {
        await harness.attemptRepo.saveAttempt({ ...fix, revision: (fix.revision ?? 0) + 1, state: 'collected', artifacts });
      }
      return nextPass({ ...harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:03:00.000Z');
    };
    expect(await reconcileWith(COLLECTED_ARTIFACTS)).toMatchObject({
      outcome: 'acted', step: 'collect', result: 'reconciled', reasonCode: 'collected',
    });
    expect(await reconcileWith({ ...COLLECTED_ARTIFACTS, headCommit: otherHead, commitsSinceBase: [otherHead] }))
      .toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
  });

  it('journals no collect result when the journal cannot be read after an oversized measurement', async () => {
    const harness = await makeHarness(runRecord(), [endedAttempt({ runner: CONDUCTED_RUNNER })]);
    await conduct(harness, 'collecting', NOW);
    const facts = factsCountFake(1501, ['src/a.ts']);
    const runJournal: Harness['deps']['runJournal'] = {
      append: (...args) => harness.runJournal.append(...args),
      listForKey: (key) => harness.runJournal.listForKey(key),
      listForRun: async (runId) => {
        if (facts.reads.length > 0) {
          throw new Error('journal unreadable');
        }
        return harness.runJournal.listForRun(runId);
      },
    };
    await expect(nextPass({ ...harness.deps, runJournal, attemptDiffFacts: facts.port })).rejects.toThrow('journal unreadable');
    expect(facts.reads).toHaveLength(1);
    expect(await collectResultOf(harness)).toBeUndefined();
    expect(harness.gateRequests).toHaveLength(0);
  });

  it('proceeds to the gate after operator resume of a policy diff-too-large park and after a recovery park', async () => {
    const facts = factsCountFake(1501, ['src/a.ts']);
    const policy = await collectWith({ facts: facts.port });
    expect(policy.result).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    await resumeParked(policy.harness, '2026-10-27T10:02:00.000Z');
    policy.harness.setManifestVerdict('sealed');
    policy.harness.setGateAnswer({ verdict: 'passed' });
    for (let pass = 0; pass < 4 && policy.harness.gateRequests.length === 0; pass += 1) {
      expect(await nextPass({ ...policy.harness.deps, attemptDiffFacts: facts.port }, '2026-10-27T10:03:00.000Z'))
        .not.toMatchObject({ outcome: 'parked' });
    }
    expect(policy.harness.gateRequests).toHaveLength(1);
    expect(facts.reads).toHaveLength(1);

    const recovery = await interruptedCollect();
    await journalCollectResult(recovery, 'diff-too-large');
    const recoveryFacts = factsCountFake(1501, ['src/a.ts']);
    expect(await nextPass({ ...recovery.deps, attemptDiffFacts: recoveryFacts.port })).toEqual({
      outcome: 'parked', reason: 'diff-too-large', qualifier: null,
    });
    await resumeParked(recovery, '2026-10-27T10:02:00.000Z');
    recovery.setGateAnswer({ verdict: 'passed' });
    for (let pass = 0; pass < 4 && recovery.gateRequests.length === 0; pass += 1) {
      expect(await nextPass({ ...recovery.deps, attemptDiffFacts: recoveryFacts.port }, '2026-10-27T10:03:00.000Z'))
        .not.toMatchObject({ outcome: 'parked' });
    }
    expect(recovery.gateRequests).toHaveLength(1);
    expect(recoveryFacts.reads).toHaveLength(0);
  });

  it('parks on the next pass when a journalled diff-too-large result has no park yet', async () => {
    const harness = await interruptedCollect();
    await journalCollectResult(harness, 'diff-too-large');
    const facts = factsCountFake(1501, ['src/a.ts']);
    expect(await nextPass({ ...harness.deps, attemptDiffFacts: facts.port })).toEqual({
      outcome: 'parked', reason: 'diff-too-large', qualifier: null,
    });
    expect((await harness.runRepo.get(RUN_ID))?.parked?.parkedFrom).toBe('collecting');
    expect(harness.gateRequests).toHaveLength(0);
    // The recorded decision is used; nothing is measured again.
    expect(facts.reads).toHaveLength(0);
    // A collect within the limits enters the gate as before.
    const within = await interruptedCollect();
    await journalCollectResult(within, 'collected');
    expect(await nextPass(within.deps)).toMatchObject({ outcome: 'entered', state: 'gating' });
  });

  it('does not go on when the journal cannot be read, and parks on the pass after it', async () => {
    const harness = await interruptedCollect();
    await journalCollectResult(harness, 'diff-too-large');
    const runJournal: Harness['deps']['runJournal'] = {
      append: (...args) => harness.runJournal.append(...args),
      listForKey: (key) => harness.runJournal.listForKey(key),
      listForRun: async () => {
        throw new Error('journal unreadable');
      },
    };
    const before = await harness.runJournal.listForRun(RUN_ID);
    expect(await nextPass({ ...harness.deps, runJournal })).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    expect(await harness.runJournal.listForRun(RUN_ID)).toEqual(before);
    expect(harness.gateRequests).toHaveLength(0);
    expect(await nextPass(harness.deps)).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
  });

  it('measures a collected head whose collect result was never journalled', async () => {
    const harness = await interruptedCollect();
    const facts = factsCountFake(1501, ['src/a.ts']);
    expect(await nextPass({ ...harness.deps, attemptDiffFacts: facts.port })).toEqual({
      outcome: 'parked', reason: 'diff-too-large', qualifier: null,
    });
    expect(await collectResultOf(harness)).toMatchObject({
      outcome: 'reconciled', reasonCode: 'diff-too-large', detail: 'l1501-max1500-f1-max30',
    });
    expect(facts.reads).toHaveLength(1);
    // At the bound the collect is reconciled as before.
    const within = await interruptedCollect();
    expect(await nextPass({ ...within.deps, attemptDiffFacts: factsCountFake(1500, ['src/a.ts']).port })).toMatchObject({
      outcome: 'acted', step: 'collect', result: 'reconciled', reasonCode: 'collected',
    });
  });
});
