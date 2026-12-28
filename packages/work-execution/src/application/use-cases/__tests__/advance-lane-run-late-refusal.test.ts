/**
 * A seat whose start settles refused late: reconcile cancels the running
 * attempt, the run enters seat-failed, and the next advance prepares the same
 * next seat as an immediate refusal does. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  AttemptRunnerRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import {
  laneRunAttemptPlacement,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type {
  PrepareFixAttemptPort,
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../../ports/in/PrepareFixAttemptPort.in-port.js';
import type {
  DispatchAttemptRequest,
  DispatchAttemptResult,
} from '../../ports/in/DispatchAttemptPort.in-port.js';
import type { ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import type {
  FindLatestReceiptOfKindResult,
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  ReviewRequestFinding,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-27T10:00:00.000Z';
const LATER = '2026-12-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-12-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROSE = '# Task\n\nFix the acceptance problem.\n';
const ATTEMPT_ID = 'attempt-example-1';

const MANIFEST_JSON = JSON.stringify({
  workOrderId: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  policyRevision: 'policy-example-1',
  modelAssignment: { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' },
  independentReviewer: 'review-model-1',
  ownedPaths: ['src/ex.ts'],
  allowedPathPrefixes: ['src/ex.ts'],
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
const SHA = simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST_JSON);

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: [ATTEMPT_ID],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

const PLAN_TWO = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [
    { id: 'fx-1', model: 'fix-model-1', tool: 'opencode' },
    { id: 'fx-2', model: 'fix-model-2', tool: 'opencode' },
  ],
  review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
};

const PLAN_ONE_FIRST_PASS = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'fix-model-1', tool: 'opencode' }],
  review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
};

const CONDUCTED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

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

function attemptStepKey(
  step: 'prepare' | 'dispatch',
  round: number,
  seatIndex: number,
  attemptOrdinal: number,
): string {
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

function reviewKey(): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'code-review',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: HEAD12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

function activeAttempt(
  plan: typeof PLAN_TWO | typeof PLAN_ONE_FIRST_PASS,
  overrides: Partial<AttemptRecord> = {},
): AttemptRecord {
  return {
    id: ATTEMPT_ID,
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
    seatPlan: plan,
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
    ...overrides,
  };
}

function collectedAttempt(
  plan: typeof PLAN_TWO | typeof PLAN_ONE_FIRST_PASS,
): AttemptRecord {
  return activeAttempt(plan, {
    state: 'collected',
    revision: 0,
    sessionId: null,
    completionReceipt: {
      attemptId: ATTEMPT_ID,
      sessionId: 'session-example-1',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: {
      headCommit: COMMIT,
      commitsSinceBase: [COMMIT],
      collectedArtifactPaths: [],
      notes: 'present',
    },
  });
}

function fixAttempt(
  request: PrepareFixAttemptRequest,
  plan: typeof PLAN_TWO | typeof PLAN_ONE_FIRST_PASS,
  seatIndex: number,
): AttemptRecord {
  const seat = plan.fix[seatIndex] ?? plan.fix[0]!;
  return {
    id: request.fixAttemptId,
    workOrderId: request.workOrderId,
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: request.priorAttemptId,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    revision: 0,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: plan,
    seatSelection: {
      role: 'fix',
      seatIndex,
      seatId: seat.id,
      model: seat.model,
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    createdAtIso: LATER,
    updatedAtIso: LATER,
  };
}

function blockerFinding(): ReviewRequestFinding {
  return {
    findingId: 'finding-1',
    severity: 'blocker',
    summary: 'blocks the acceptance check',
    filePath: 'src/ex.ts',
    line: 4,
  };
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly fixRequests: PrepareFixAttemptRequest[];
  readonly dispatchRequests: DispatchAttemptRequest[];
  readonly deps: AdvanceLaneRunDependencies;
  setDispatchAnswer(answer: (request: DispatchAttemptRequest) => Promise<DispatchAttemptResult>): void;
  setReconcileAnswer(answer: (attemptId: string, nowIso: string) => Promise<ReconcileAttemptResult>): void;
  setFindReceiptAnswer(answer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult>): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  plan: typeof PLAN_TWO | typeof PLAN_ONE_FIRST_PASS,
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const fixRequests: PrepareFixAttemptRequest[] = [];
  const dispatchRequests: DispatchAttemptRequest[] = [];
  let dispatchAnswer: (request: DispatchAttemptRequest) => Promise<DispatchAttemptResult> = async (request) => ({
    outcome: 'started',
    attempt: activeAttempt(plan, { id: request.attemptId, state: 'intent-recorded' }),
    sessionId: 'session-example-1',
  });
  let reconcileAnswer: (attemptId: string, nowIso: string) => Promise<ReconcileAttemptResult> = async (
    attemptId,
  ) => {
    const current = await attemptRepo.findAttemptById(attemptId);
    if (current === null) {
      return { outcome: 'not-found', attemptId };
    }
    return {
      outcome: 'active',
      attempt: current,
      status: {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      },
    };
  };
  let findReceiptAnswer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult> = async () => ({
    outcome: 'not-found',
  });
  const findLatestReceiptAnswer = async (): Promise<FindLatestReceiptOfKindResult> => ({ outcome: 'not-found' });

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

  const prepareFixAttempt: PrepareFixAttemptPort = {
    prepareFixAttempt: async (request, freezeBrief) => {
      fixRequests.push(request);
      const frozen = await freezeBrief?.('opencode');
      if (frozen?.outcome === 'refused') {
        return frozen;
      }
      const entries = await runJournal.listForRun(RUN_ID);
      const intent = [...entries]
        .reverse()
        .find((entry) => entry.kind === 'intent' && entry.mintedId === request.fixAttemptId);
      const parsed = intent?.key === null || intent?.key === undefined ? null : parseLaneRunKey(intent.key);
      const seatIndex = parsed !== null && parsed.kind === 'step' ? parsed.seatIndex : 0;
      const attempt = fixAttempt(request, plan, seatIndex);
      await attemptRepo.saveAttempt(attempt);
      return { outcome: 'prepared', attempt } satisfies PrepareFixAttemptResult;
    },
  };

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => MANIFEST_JSON,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      readChangedPaths: async () => ['src/ex.ts'],
      readTrackedPaths: async () => ['src/ex.ts'],
      readFileLineCount: async () => 10,
    },
    reconcileAttempt: {
      reconcileAttempt: async (request) =>
        reconcileAnswer(request.attemptId, request.nowIso ?? LATER),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    sameModelFamily: (left, right) => left.split('-')[0] === right.split('-')[0],
    newUlid: makeUlidMinter(),
    dispatchAttempt: {
      dispatchAttempt: async (request) => {
        dispatchRequests.push(request);
        return dispatchAnswer(request);
      },
    },
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async (request) => {
        const existing = await attemptRepo.findAttemptById(request.attemptId);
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
        await attemptRepo.saveAttempt(cancelled);
        const released = await executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
        return {
          outcome: 'cancelled',
          attempt: cancelled,
          capacity: released ? ('released' as const) : ('none-held' as const),
        };
      },
    },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: {
          inspectWorktreeRun: async () => ({ state: 'idle' }),
        } as unknown as ExecutionRunnerPort,
      }),
    },
    workOrderRepo: {
      findWorkOrderById: async () => WORK_ORDER,
    },
    reviewRequest: {
      requestReview: async () => ({ outcome: 'receipt', receipt: {} as never }),
      findReviewReceipt: async (request) => findReceiptAnswer(request),
      findLatestReceiptOfKind: async () => findLatestReceiptAnswer(),
    },
    prepareFixAttempt,
    prepareBrief: {
      prepareBriefPackage: async (request) => ({
        outcome: 'prepared',
        prepared: {
          attemptId: '',
          briefDigest: simpleDeterministicHexDigest((request.proseMarkdown ?? '') + '\n' + MANIFEST_JSON),
          prosePath: '.lane/brief.md',
          manifestPath: '.lane/brief-manifest.json',
          selectedKnowledgeVersions: [],
        },
      }),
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
    ciState: {
      readHeadCiState: async () => ({ headSha: COMMIT, state: 'passed', reason: 'read' }),
    },
  };

  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    fixRequests,
    dispatchRequests,
    deps,
    setDispatchAnswer: (answer) => {
      dispatchAnswer = answer;
    },
    setReconcileAnswer: (answer) => {
      reconcileAnswer = answer;
    },
    setFindReceiptAnswer: (answer) => {
      findReceiptAnswer = answer;
    },
  };
}

function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function conduct(harness: Harness, state: LaneRunStateValue): Promise<void> {
  const appended = await harness.runJournal.append(
    laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW),
  );
  expect(appended.outcome).toBe('appended');
}

async function appendIntent(
  harness: Harness,
  key: string,
  mintedId: string | null,
): Promise<void> {
  const appended = await harness.runJournal.append(
    laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, mintedId, NOW),
  );
  expect(appended.outcome).toBe('appended');
}

async function appendResult(
  harness: Harness,
  key: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
): Promise<void> {
  const appended = await harness.runJournal.append(
    laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, NOW),
  );
  expect(appended.outcome).toBe('appended');
}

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

async function seedReviewFailure(harness: Harness): Promise<void> {
  const key = reviewKey();
  const requestId = 'review-1';
  await appendIntent(harness, key, requestId);
  await appendResult(harness, key, 'completed', 'review-failed');
  await conduct(harness, 'fixing');
  harness.setFindReceiptAnswer(async (request) => ({
    outcome: 'found',
    receipt: {
      receiptId: 'rcpt-' + request.requestId,
      requestId: request.requestId,
      kind: 'code-review',
      reviewerModel: 'review-model-1',
      candidateHeadSha: COMMIT,
      verdict: 'failed',
      findings: [blockerFinding()],
    },
  }));
}

async function saveCancelled(harness: Harness, attemptId: string, stopReason: AttemptRecord['stopReason']): Promise<void> {
  const existing = await harness.attemptRepo.findAttemptById(attemptId);
  expect(existing).not.toBeNull();
  if (existing === null) {
    throw new Error('fixture attempt is missing');
  }
  await harness.attemptRepo.saveAttempt({
    ...existing,
    revision: (existing.revision ?? 0) + 1,
    state: 'cancelled',
    sessionId: null,
    stopReason,
    updatedAtIso: LATER,
  });
}

async function saveRunning(harness: Harness, attemptId: string): Promise<void> {
  const existing = await harness.attemptRepo.findAttemptById(attemptId);
  expect(existing).not.toBeNull();
  if (existing === null) {
    throw new Error('fixture attempt is missing');
  }
  await harness.attemptRepo.saveAttempt({
    ...existing,
    revision: (existing.revision ?? 0) + 1,
    state: 'running',
    sessionId: 'session-example-1',
    updatedAtIso: LATER,
  });
}

/** Start a prepared attempt as running and enter the run's running state. */
async function startRunning(harness: Harness, attemptId: string): Promise<void> {
  await admit(harness, attemptId);
  harness.setDispatchAnswer(async (request) => {
    await saveRunning(harness, request.attemptId);
    const running = await harness.attemptRepo.findAttemptById(request.attemptId);
    return {
      outcome: 'started',
      attempt: running as AttemptRecord,
      sessionId: 'session-example-1',
    };
  });
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'dispatch',
    result: 'completed',
    reasonCode: 'dispatch-started',
  });
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'running' });
}

/** Make the next reconcile cancel the running attempt with `stopReason`. */
function cancelLate(harness: Harness, stopReason: AttemptRecord['stopReason']): void {
  harness.setReconcileAnswer(async (attemptId, nowIso) => {
    const existing = await harness.attemptRepo.findAttemptById(attemptId);
    if (existing === null) {
      return { outcome: 'not-found', attemptId };
    }
    const cancelled: AttemptRecord = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      state: 'cancelled',
      sessionId: null,
      stopReason,
      updatedAtIso: nowIso,
    };
    await harness.attemptRepo.saveAttempt(cancelled);
    return {
      outcome: 'cancelled',
      attempt: cancelled,
      reason: `The start settled as refused: ${stopReason ?? 'unknown'}`,
    };
  });
}

async function nextSeatTokens(harness: Harness): Promise<string[]> {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  return entries
    .filter((entry) => entry.kind === 'result' && (entry.detail ?? '').startsWith('next-seat-'))
    .map((entry) => entry.detail as string);
}

async function preparedAttempt(harness: Harness): Promise<AttemptRecord> {
  const record = await harness.runRepo.get(RUN_ID);
  const attemptId = record?.attemptIds.at(-1);
  expect(typeof attemptId).toBe('string');
  const attempt = attemptId === undefined ? null : await harness.attemptRepo.findAttemptById(attemptId);
  expect(attempt).not.toBeNull();
  return attempt as AttemptRecord;
}

async function runFirstPassImmediate(stopReason: AttemptRecord['stopReason']) {
  const harness = await makeHarness(runRecord(), [activeAttempt(PLAN_TWO)], PLAN_TWO);
  await admit(harness, ATTEMPT_ID);
  harness.setDispatchAnswer(async (request) => {
    await saveCancelled(harness, request.attemptId, stopReason);
    return { outcome: 'refused', reason: '429 rate limited' };
  });
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'dispatch',
    result: 'refused',
    reasonCode: 'runner-refused',
  });
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  const prepared = await advance(harness);
  return { harness, prepared, attempt: await preparedAttempt(harness) };
}

async function runFirstPassLate(stopReason: AttemptRecord['stopReason']) {
  const harness = await makeHarness(runRecord(), [activeAttempt(PLAN_TWO)], PLAN_TWO);
  await startRunning(harness, ATTEMPT_ID);
  cancelLate(harness, stopReason);
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  const prepared = await advance(harness);
  return { harness, prepared, attempt: await preparedAttempt(harness) };
}

async function prepareFirstFixAndStartRunning() {
  const harness = await makeHarness(runRecord(), [collectedAttempt(PLAN_TWO)], PLAN_TWO);
  await seedReviewFailure(harness);
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'prepare',
    key: attemptStepKey('prepare', 1, 0, 2),
    result: 'completed',
    reasonCode: 'prepared',
  });
  const attemptId = harness.fixRequests[0]?.fixAttemptId;
  expect(typeof attemptId).toBe('string');
  return { harness, attemptId: attemptId as string };
}

async function runFixImmediate(stopReason: AttemptRecord['stopReason']) {
  const { harness, attemptId } = await prepareFirstFixAndStartRunning();
  await admit(harness, attemptId);
  harness.setDispatchAnswer(async (request) => {
    await saveCancelled(harness, request.attemptId, stopReason);
    return { outcome: 'refused', reason: '429 rate limited' };
  });
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'dispatch',
    key: attemptStepKey('dispatch', 1, 0, 2),
    result: 'refused',
    reasonCode: 'runner-refused',
  });
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  const prepared = await advance(harness);
  return { harness, prepared, attempt: await preparedAttempt(harness) };
}

async function runFixLate(stopReason: AttemptRecord['stopReason']) {
  const { harness, attemptId } = await prepareFirstFixAndStartRunning();
  await startRunning(harness, attemptId);
  cancelLate(harness, stopReason);
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  const prepared = await advance(harness);
  return { harness, prepared, attempt: await preparedAttempt(harness) };
}

describe('a late refusal of a running seat', () => {
  it('prepares the same next seat after a late refusal as after a refusal at the start', async () => {
    const immediate = await runFirstPassImmediate('rate-limited');
    const late = await runFirstPassLate('rate-limited');

    expect(immediate.prepared).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: attemptStepKey('prepare', 0, 1, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(late.prepared).toEqual(immediate.prepared);
    expect(late.attempt.seatSelection?.seatId).toBe('fp-2');
    expect(late.attempt.seatSelection?.seatIndex).toBe(1);
    expect(late.attempt.seatSelection).toEqual(immediate.attempt.seatSelection);
    expect(await nextSeatTokens(late.harness)).toEqual([]);
    expect((await nextSeatTokens(immediate.harness)).length).toBeGreaterThan(0);

    const immediateFix = await runFixImmediate('rate-limited');
    const lateFix = await runFixLate('rate-limited');

    expect(immediateFix.prepared).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: attemptStepKey('prepare', 1, 1, 3),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(lateFix.prepared).toEqual(immediateFix.prepared);
    expect(lateFix.attempt.seatSelection?.seatId).toBe('fx-2');
    expect(lateFix.attempt.seatSelection?.seatIndex).toBe(1);
    expect(lateFix.attempt.seatSelection).toEqual(immediateFix.attempt.seatSelection);
    expect(await nextSeatTokens(lateFix.harness)).toEqual([]);
    expect((await nextSeatTokens(immediateFix.harness)).length).toBeGreaterThan(0);
    const lateRecord = await lateFix.harness.runRepo.get(RUN_ID);
    const lateEntries = await lateFix.harness.runJournal.listForRun(RUN_ID);
    expect(laneRunAttemptPlacement(lateEntries, RUN_ID, lateFix.attempt.id)).toEqual({
      round: 1,
      seatIndex: 1,
    });
    expect(lateRecord?.attemptIds).toContain(lateFix.attempt.id);
  });

  it('parks as exhausted when the last seat is refused late', async () => {
    const firstPass = await makeHarness(
      runRecord(),
      [activeAttempt(PLAN_ONE_FIRST_PASS)],
      PLAN_ONE_FIRST_PASS,
    );
    await startRunning(firstPass, ATTEMPT_ID);
    cancelLate(firstPass, 'rate-limited');
    expect(await advance(firstPass)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await advance(firstPass)).toMatchObject({
      outcome: 'parked',
      reason: 'seat-plan-exhausted',
    });
    expect((await firstPass.runRepo.get(RUN_ID))?.attemptIds).toEqual([ATTEMPT_ID]);

    const fix = await makeHarness(
      runRecord(),
      [collectedAttempt(PLAN_ONE_FIRST_PASS)],
      PLAN_ONE_FIRST_PASS,
    );
    await seedReviewFailure(fix);
    expect(await advance(fix)).toMatchObject({
      outcome: 'acted',
      step: 'prepare',
      key: attemptStepKey('prepare', 1, 0, 2),
      reasonCode: 'prepared',
    });
    const fixAttemptId = fix.fixRequests[0]?.fixAttemptId as string;
    await startRunning(fix, fixAttemptId);
    cancelLate(fix, 'rate-limited');
    expect(await advance(fix)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await advance(fix)).toMatchObject({
      outcome: 'parked',
      reason: 'fix-seats-exhausted',
    });
    const recordAfter = await fix.runRepo.get(RUN_ID);
    expect(recordAfter?.attemptIds).toEqual([ATTEMPT_ID, fixAttemptId]);
    expect(await nextSeatTokens(fix)).toEqual([]);
  });
});
