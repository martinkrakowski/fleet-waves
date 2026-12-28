/**
 * A seat whose start settles refused late: the real reconcile use case reads
 * the settled outcome and cancels the running attempt, the run enters
 * seat-failed, and the next advance prepares the same next seat as an immediate
 * refusal does. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  AttemptRunnerRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import {
  laneRunAttemptPlacement,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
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
import type {
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  ReviewRequestFinding,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import type { ExecutionRunnerPort, RunnerSessionStatus } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ReconcileAttemptUseCase } from '../ReconcileAttemptUseCase.use-case.js';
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

type Plan = typeof PLAN_TWO;

/** The same plan with one seat for each role. */
const PLAN_ONE: Plan = {
  ...PLAN_TWO,
  'first-pass': PLAN_TWO['first-pass'].slice(0, 1),
  fix: PLAN_TWO.fix.slice(0, 1),
};

const ACTIVE: RunnerSessionStatus = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'active',
  completionReceipt: null,
  artifactsCollected: false,
};

/** The status of a start that answered `started` and was refused later. */
const REFUSED_LATE: RunnerSessionStatus = {
  ...ACTIVE,
  workerCommand: 'ended',
  settledStart: { result: { outcome: 'refused', reason: '429 rate limited' } },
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

function runRecord(): LaneRunRecord {
  const result = LaneRun.create(BASE_RECORD);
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

function stepKey(fields: Omit<Parameters<typeof buildLaneRunStepKey>[0], 'runId' | 'retry'>): string {
  const built = buildLaneRunStepKey({ runId: RUN_ID, retry: null, ...fields });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

function attemptStepKey(step: 'prepare' | 'dispatch', round: number, seatIndex: number, attemptOrdinal: number): string {
  return stepKey({ round, step, seatIndex, attemptOrdinal, head12: null });
}

function selectionOf(plan: Plan, role: 'first-pass' | 'fix', seatIndex: number): AttemptRecord['seatSelection'] {
  const seat = plan[role][seatIndex]!;
  return { role, seatIndex, seatId: seat.id, model: seat.model, tool: 'opencode', variant: null, agent: null };
}

function activeAttempt(plan: Plan, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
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
    seatSelection: selectionOf(plan, 'first-pass', 0),
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function collectedAttempt(plan: Plan): AttemptRecord {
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

function fixAttempt(request: PrepareFixAttemptRequest, plan: Plan, seatIndex: number): AttemptRecord {
  return activeAttempt(plan, {
    id: request.fixAttemptId,
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: request.priorAttemptId,
    revision: 0,
    seatSelection: selectionOf(plan, 'fix', seatIndex),
    createdAtIso: LATER,
    updatedAtIso: LATER,
  });
}

const BLOCKER: ReviewRequestFinding = {
  findingId: 'finding-1',
  severity: 'blocker',
  summary: 'blocks the acceptance check',
  filePath: 'src/ex.ts',
  line: 4,
};

type DispatchAnswer = (request: DispatchAttemptRequest) => Promise<DispatchAttemptResult>;

/** What the fakes answer; a test replaces an answer in place. */
interface Answers {
  dispatch: DispatchAnswer;
  sessionStatus: RunnerSessionStatus;
  findReceipt: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult>;
}

type Harness = Awaited<ReturnType<typeof makeHarness>>;

async function makeHarness(first: AttemptRecord, plan: Plan) {
  const record = runRecord();
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const fixRequests: PrepareFixAttemptRequest[] = [];
  const answers: Answers = {
    dispatch: async () => {
      throw new Error('no dispatch answer was set');
    },
    sessionStatus: ACTIVE,
    findReceipt: async () => ({ outcome: 'not-found' }),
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
  await attemptRepo.saveAttempt(first);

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
    reconcileAttempt: new ReconcileAttemptUseCase({
      attemptRepo,
      journal: executionJournal,
      runner: { inspectSession: async () => answers.sessionStatus } as unknown as ExecutionRunnerPort,
    }),
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    sameModelFamily: (left, right) => left.split('-')[0] === right.split('-')[0],
    newUlid: makeUlidMinter(),
    dispatchAttempt: { dispatchAttempt: async (request) => answers.dispatch(request) },
    cancelPreparedAttempt: { cancelPreparedAttempt: async () => ({ outcome: 'refused', reason: 'not-prepared' }) },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } as unknown as ExecutionRunnerPort,
      }),
    },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    reviewRequest: {
      requestReview: async () => ({ outcome: 'receipt', receipt: {} as never }),
      findReviewReceipt: async (request) => answers.findReceipt(request),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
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
      previewBriefPackage: async () => {
        throw new Error('no preview is expected');
      },
    },
    ciState: { readHeadCiState: async () => ({ headSha: COMMIT, state: 'passed', reason: 'read' }) },
  };

  return { runRepo, runJournal, attemptRepo, executionJournal, fixRequests, answers, deps };
}

function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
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

async function seedReviewFailure({ runJournal, deps, answers }: Harness): Promise<void> {
  const key = stepKey({ round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
  for (const entry of [
    laneRunIntentEntry(deps.newUlid(), RUN_ID, key, 'review-1', NOW),
    laneRunResultEntry(deps.newUlid(), RUN_ID, key, 'completed', 'review-failed', NOW),
    laneRunConductEntry(deps.newUlid(), RUN_ID, 'fixing', NOW),
  ]) {
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  }
  answers.findReceipt = async (request) => ({
    outcome: 'found',
    receipt: {
      receiptId: 'rcpt-' + request.requestId,
      requestId: request.requestId,
      kind: 'code-review',
      reviewerModel: 'review-model-1',
      candidateHeadSha: COMMIT,
      verdict: 'failed',
      findings: [BLOCKER],
    },
  });
}

async function attemptOf(harness: Harness, attemptId: string | undefined): Promise<AttemptRecord> {
  const attempt = attemptId === undefined ? null : await harness.attemptRepo.findAttemptById(attemptId);
  if (attempt === null) {
    throw new Error('the attempt is missing');
  }
  return attempt;
}

async function saveChanged(harness: Harness, attemptId: string, change: Partial<AttemptRecord>): Promise<AttemptRecord> {
  const existing = await attemptOf(harness, attemptId);
  const changed = { ...existing, revision: (existing.revision ?? 0) + 1, updatedAtIso: LATER, ...change };
  await harness.attemptRepo.saveAttempt(changed);
  return changed;
}

/** Dispatch answers a refusal at once, with the record dispatch saves for it. */
async function refuseAtStart(harness: Harness): Promise<void> {
  harness.answers.dispatch = async (request) => {
    await saveChanged(harness, request.attemptId, { state: 'cancelled', sessionId: null, stopReason: 'rate-limited' });
    return { outcome: 'refused', reason: '429 rate limited' };
  };
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'dispatch',
    result: 'refused',
    reasonCode: 'runner-refused',
  });
}

/** Dispatch answers `started`; the next session status reports the refusal. */
async function refuseLate(harness: Harness): Promise<void> {
  harness.answers.dispatch = async (request) => {
    const sessionId = 'session-example-1';
    const attempt = await saveChanged(harness, request.attemptId, { state: 'running', sessionId });
    return { outcome: 'started', attempt, sessionId };
  };
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'dispatch',
    result: 'completed',
    reasonCode: 'dispatch-started',
  });
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'running' });
  harness.answers.sessionStatus = REFUSED_LATE;
}

/** Bring one seat to its refusal, then take the step that follows `seat-failed`. */
async function afterRefusal(role: 'first-pass' | 'fix', refuse: (harness: Harness) => Promise<void>, plan: Plan) {
  const harness = await makeHarness(role === 'fix' ? collectedAttempt(plan) : activeAttempt(plan), plan);
  if (role === 'fix') {
    await seedReviewFailure(harness);
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted',
      step: 'prepare',
      key: attemptStepKey('prepare', 1, 0, 2),
      result: 'completed',
      reasonCode: 'prepared',
    });
  }
  const refusedId = role === 'fix' ? harness.fixRequests[0]!.fixAttemptId : ATTEMPT_ID;
  await admit(harness, refusedId);
  await refuse(harness);
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
  const next = await advance(harness);
  const attemptIds = (await harness.runRepo.get(RUN_ID))?.attemptIds ?? [];
  const entries = await harness.runJournal.listForRun(RUN_ID);
  return {
    harness,
    next,
    entries,
    attemptIds,
    refused: await attemptOf(harness, refusedId),
    latest: await attemptOf(harness, attemptIds.at(-1)),
    seatMoves: entries.filter((entry) => entry.kind === 'result' && (entry.detail ?? '').startsWith('next-seat-')),
  };
}

describe.each([
  { role: 'first-pass', round: 0, ordinal: 2, seatId: 'fp-2', reason: 'seat-plan-exhausted', attempts: 1 },
  { role: 'fix', round: 1, ordinal: 3, seatId: 'fx-2', reason: 'fix-seats-exhausted', attempts: 2 },
] as const)('a late refusal of a running $role seat', ({ role, round, ordinal, seatId, reason, attempts }) => {
  it('prepares the same next seat after a late refusal as after a refusal at the start', async () => {
    const immediate = await afterRefusal(role, refuseAtStart, PLAN_TWO);
    const late = await afterRefusal(role, refuseLate, PLAN_TWO);

    expect(immediate.next).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: attemptStepKey('prepare', round, 1, ordinal),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(late.next).toEqual(immediate.next);
    expect(late.latest.seatSelection).toMatchObject({ seatId, seatIndex: 1 });
    expect(late.latest.seatSelection).toEqual(immediate.latest.seatSelection);
    expect(late.seatMoves).toEqual([]);
    expect(immediate.seatMoves.length).toBeGreaterThan(0);
    expect(laneRunAttemptPlacement(late.entries, RUN_ID, late.latest.id)).toEqual({ round, seatIndex: 1 });

    // The late cancel is the one reconcile wrote from the settled outcome.
    expect(late.refused).toMatchObject({ state: 'cancelled', sessionId: null, stopReason: 'rate-limited' });
    expect(await late.harness.executionJournal.listJournalEntriesForAttempt(late.refused.id)).toContainEqual(
      expect.objectContaining({ action: 'dispatch', status: 'refused', detail: '429 rate limited' }),
    );
  });

  it('parks as exhausted when the last seat is refused late', async () => {
    const late = await afterRefusal(role, refuseLate, PLAN_ONE);

    expect(late.next).toMatchObject({ outcome: 'parked', reason });
    expect(late.attemptIds).toHaveLength(attempts);
    expect(late.latest.id).toBe(late.refused.id);
    expect(late.seatMoves).toEqual([]);
  });
});
