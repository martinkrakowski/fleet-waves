/**
 * G4k: a parked lane run with a pending stop intent (`graceful` or `force`) and
 * no live or prepared attempt ends `stopped`. The decider enters `stopped`
 * (every park reason but the unhalted `halted` lift), the advance abandons an
 * ambiguous `reconcile` intent once the attempt is settled, `performEnter`
 * records one `stopped-by-intent` result on every unclosed stop intent key
 * BEFORE the work order is released and the terminal conduct entry is
 * appended, the park is cleared, and no capacity reservation is released.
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
import type { LaneRunRecord, LaneRunParkReason } from '../../../domain/lane-run-records.js';
import { LANE_RUN_PARK_QUALIFIER, LANE_RUN_PARK_REASONS } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import {
  buildLaneRunStepKey,
  laneRunMergeEnqueueKey,
  laneRunPremergeKey,
  laneRunStopForceKey,
  laneRunStopKey,
} from '../../../domain/lane-run-keys.js';
import {
  LANE_RUN_STOP_INTENT_SCAN_MAX,
  laneRunJournalPendingIntent,
  laneRunJournalState,
} from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import { nextLaneRunAction } from '../../../domain/lane-run-decider.js';
import type {
  LaneRunAttemptFact,
  LaneRunFacts,
} from '../../../domain/lane-run-decider.js';
import type { LeaseAcquireRequest, LeaseHoldRequest, LeaseRenewRequest } from '../../../domain/lane-run-lease.js';
import type { StopAttemptRequest, StopAttemptResult } from '../../ports/in/StopAttemptPort.in-port.js';
import type { ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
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
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const PASS_NOW = '2026-10-27T10:02:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const DRIVER = 'driver-example-1';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const STOPPED_BY_INTENT: LaneRunResultReasonCode = 'stopped-by-intent';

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
    briefDigest: 'b'.repeat(64),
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

function receipt(): CommandCompletionReceipt {
  return {
    attemptId: 'attempt-example-1',
    sessionId: 'session-example-1',
    endedAtIso: LATER,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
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

function mustBuild(built: { readonly ok: boolean; readonly key?: string }): string {
  expect(built.ok).toBe(true);
  if (!built.ok || built.key === undefined) {
    throw new Error('fixture must build a key');
  }
  return built.key;
}

function gracefulStopKey(): string {
  return mustBuild(laneRunStopKey(RUN_ID, 'web'));
}

function dispatchKey(): string {
  return mustBuild(buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  }));
}

function reconcileKey(): string {
  return mustBuild(buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'reconcile', seatIndex: 0, attemptOrdinal: null, head12: null, retry: null,
  }));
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
  readonly deps: AdvanceLaneRunDependencies;
  readonly workOrders: Map<string, WorkOrderRecord>;
  /** The run-journal snapshot each work-order release save saw, oldest first. */
  readonly releaseSightings: readonly (readonly LaneRunJournalEntryRecord[])[];}

interface HarnessOptions {
  readonly wireWorkOrderRelease?: boolean;
  /** The holder the harness pre-acquires the run lease for; the conductor pass renews it. */
  readonly holder?: string;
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
  const workOrders = new Map<string, WorkOrderRecord>([['wo-example-1', { ...WORK_ORDER_FIXTURE }]]);
  const releaseSightings: (readonly LaneRunJournalEntryRecord[])[] = [];
  const holder = options.holder ?? HOLDER;

  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: holder,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  const stopAnswer = async (request: StopAttemptRequest): Promise<StopAttemptResult> => {
    const existing = await attemptRepo.findAttemptById(request.attemptId);
    const endedReceipt: CommandCompletionReceipt = {
      attemptId: request.attemptId,
      sessionId: existing?.sessionId ?? 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: true,
    };
    const ended: AttemptRecord = {
      ...(existing ?? attemptFixture({ id: request.attemptId })),
      revision: (existing?.revision ?? 0) + 1,
      state: 'ended',
      outcome: 'stopped',
      completionReceipt: endedReceipt,
      updatedAtIso: LATER,
    };
    await attemptRepo.saveAttempt(ended);
    return { outcome: 'terminated', attempt: ended, receipt: endedReceipt, capacityReleased: true };
  };

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => null,
      readBriefFile: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => activeAnswer(attempts[attempts.length - 1] ?? attemptFixture()),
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
            saveWorkOrder: async (saved: WorkOrderRecord) => {
              // The journal state the release saw: proves the stop-intent
              // result landed before the work order was released.
              releaseSightings.push(await runJournal.listForRun(RUN_ID));
              const stored = workOrders.get(saved.id);
              if (stored !== undefined && saved.revision <= stored.revision) {
                throw new Error('stale work order revision');
              }
              workOrders.set(saved.id, saved);
            },
            findWorkOrderById: async (workOrderId: string) => workOrders.get(workOrderId) ?? null,
          },
        }
      : {}),
    newUlid: makeUlidMinter(),
    stopAttempt: {
      stopAttempt: async (request) => {
        stopRequests.push(request);
        return stopAnswer(request);
      },
    },
    collectAttemptArtifacts: {
      collectAttemptArtifacts: async (_request: CollectAttemptArtifactsRequest): Promise<CollectAttemptArtifactsResult> => {
        return { outcome: 'collected', artifacts: COLLECTED_ARTIFACTS };
      },
    },
    commitEditOnlyAttempt: {
      commitEditOnlyAttempt: async (_request: CommitEditOnlyAttemptRequest): Promise<CommitEditOnlyAttemptResult> => {
        return { outcome: 'committed', headCommit: COMMIT, alreadyCommitted: false };
      },
    },
    evaluateAttemptGate: {
      evaluateAttemptGate: async (_request: EvaluateAttemptGateRequest): Promise<EvaluateAttemptGateResult> => {
        return { verdict: 'passed' };
      },
    },
  };
  return { runRepo, runJournal, attemptRepo, executionJournal, stopRequests, deps, workOrders, releaseSightings };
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

function pass(harness: Harness): Promise<{ outcome: string; runs: readonly { runId: string; steps: readonly { outcome: string }[] }[] }> {
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: harness.runRepo,
    runJournal: harness.runJournal,
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: new AdvanceLaneRunUseCase(harness.deps),
    now: () => PASS_NOW,
  });
  return useCase.runPass({ holderId: DRIVER, nowIso: PASS_NOW }) as never;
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
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendStopIntent(harness: Harness, mode: 'graceful' | 'force', nowIso: string): Promise<void> {
  const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, 'web') : laneRunStopKey(RUN_ID, 'web');
  const key = mustBuild(built);
  const entry = {
    ...laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, null, nowIso),
    mode,
    expectedRevision: 1,
  };
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** The parked run with a settled (collected) attempt and a pending stop intent. */
async function parkedStopHarness(options: HarnessOptions = {}): Promise<Harness> {
  const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
  const harness = await makeHarness(
    runRecord({
      parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
      parkCount: 1,
    }),
    [collected],
    options,
  );
  await conduct(harness, 'parked', NOW);
  return harness;
}

function resultsOf(entries: readonly LaneRunJournalEntryRecord[], key: string): readonly LaneRunJournalEntryRecord[] {
  return entries.filter((entry) => entry.kind === 'result' && entry.key === key);
}

/**
 * A stored snapshot with a hole at its first index: the domain's
 * `pendingStopIntentKeys` cannot enumerate it and answers an empty key list.
 */
function sparseSnapshot(entries: readonly LaneRunJournalEntryRecord[]): readonly LaneRunJournalEntryRecord[] {
  const sparse: (LaneRunJournalEntryRecord | undefined)[] = [];
  entries.forEach((entry, index) => {
    if (index > 0) {
      sparse[index] = entry;
    }
  });
  return sparse as unknown as readonly LaneRunJournalEntryRecord[];
}

/**
 * A stored snapshot whose last entry carries an accessor: the domain's
 * `pendingStopIntentKeys` refuses it and answers an empty key list. The
 * getter must never run.
 */
function hostileSnapshot(
  entries: readonly LaneRunJournalEntryRecord[],
  getterCalls: { count: number },
): readonly LaneRunJournalEntryRecord[] {
  const hostile: Record<string, unknown> = { kind: 'intent', runId: RUN_ID, key: gracefulStopKey() };
  Object.defineProperty(hostile, 'outcome', {
    enumerable: true,
    get() {
      getterCalls.count += 1;
      throw new Error('getter boom');
    },
  });
  return [...entries, hostile as unknown as LaneRunJournalEntryRecord];
}

// ---------------------------------------------------------------------------
// The pure decider table.
// ---------------------------------------------------------------------------

const DECIDER_NOW = '2026-10-27T10:00:00.000Z';

function deciderRecord(overrides: Record<string, unknown>): LaneRunRecord {
  return runRecord(overrides);
}

function attemptFact(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-1',
    round: 0,
    seatIndex: 0,
    phase: 'running',
    stopReason: 'none',
    deadlineIso: null,
    stopsIssued: 0,
    dispatchResult: 'started',
    collection: null,
    ...overrides,
  };
}

function baseFacts(overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'ready',
    halted: false,
    stopMode: null,
    stopRequestedAtIso: null,
    stopGraceMinutes: 45,
    pendingIntent: null,
    admission: 'admitted',
    costCeilingReached: false,
    implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 },
    roundSeatIndexes: [],
    attempt: null,
    head12: null,
    acceptedHead12: null,
    gate: 'none',
    gateCongestion: null,
    gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none',
    premergePost: 'none',
    mergeEnqueue: 'none',
    acceptance: 'none',
    acceptanceRetry: null,
    ci: 'pending',
    pr: null,
    refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true },
    ...overrides,
  };
}

function decide(rec: LaneRunRecord, facts: LaneRunFacts): ReturnType<typeof nextLaneRunAction> {
  return nextLaneRunAction(rec, facts, DECIDER_NOW);
}

function qualifierFor(reason: LaneRunParkReason): string | null {
  const rule = LANE_RUN_PARK_QUALIFIER[reason];
  return rule === 'none' ? null : rule === 'step' ? 'gate' : 'other';
}

describe('the decider ends a parked stop without a live attempt (G4k)', () => {
  it('decider enters stopped for parked runs without a live attempt across all park reasons and unknown reasons', () => {
    for (const reason of LANE_RUN_PARK_REASONS) {
      const rec = deciderRecord({
        parked: { reason, qualifier: qualifierFor(reason), parkedFrom: 'running', questionId: null },
        parkCount: 1,
      });
      for (const stopMode of ['graceful', 'force'] as const) {
        for (const halted of [false, true]) {
          for (const attempt of [attemptFact({ phase: 'ended' }), null]) {
            const facts = baseFacts({ state: 'parked', stopMode, halted, attempt });
            // An unhalted `halted` park keeps its G4h lift exit for a graceful
            // stop (enter parkedFrom); a force stop with nothing to stop
            // already ends `stopped` through G4a, before the lift. Every other
            // parked reason ends `stopped`, under a halt in force too (no pull
            // request is read under a halt).
            const expected = reason === 'halted' && halted === false
              ? (stopMode === 'graceful' ? { kind: 'enter', to: 'running' } : { kind: 'enter', to: 'stopped' })
              : { kind: 'enter', to: 'stopped' };
            expect(decide(rec, facts), JSON.stringify({ reason, stopMode, halted })).toEqual(expected);
          }
        }
      }
    }

    // An unknown park reason is still a string, so the exit reads it as a
    // non-halted park reason and completes the stop for both modes, under a
    // halt too; only a missing (non-string) reason cannot manufacture the
    // exit (that refusal is domain-tested in lane-run-parked-stop.test.ts).
    const unknown = {
      ...deciderRecord({
        parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
    };
    const unknownReasonRec = { ...unknown, parked: { ...unknown.parked!, reason: 'unknown-park-reason' } } as unknown as LaneRunRecord;
    const ended = attemptFact({ phase: 'ended' });
    for (const halted of [false, true]) {
      for (const stopMode of ['graceful', 'force'] as const) {
        expect(
          decide(unknownReasonRec, baseFacts({ state: 'parked', stopMode, halted, attempt: ended })),
          JSON.stringify({ stopMode, halted }),
        ).toEqual({ kind: 'enter', to: 'stopped' });
      }
    }
  });

  it('parked run with live attempt keeps graceful wait and force stop', () => {
    const rec = deciderRecord({
      parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
      parkCount: 1,
    });
    const graceful = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact() });
    expect(decide(rec, graceful)).toEqual({ kind: 'wait', reason: 'parked' });
    const blocked = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact({ phase: 'blocked' }) });
    expect(decide(rec, blocked)).toEqual({ kind: 'wait', reason: 'parked' });
    const force = baseFacts({ state: 'parked', stopMode: 'force', attempt: attemptFact() });
    expect(decide(rec, force)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('a graceful stop on a parked run the queue merged waits for the pull request read and then ends merged', () => {
    const rec = deciderRecord({
      parked: { reason: 'step-refused', qualifier: 'merge-enqueue', parkedFrom: 'merging', questionId: null },
      parkCount: 1,
    });
    const head12 = COMMIT.slice(0, 12);
    for (const attempt of [attemptFact({ phase: 'collected' }), null]) {
      const merged = baseFacts({ state: 'parked', stopMode: 'graceful', attempt, head12, mergeEnqueue: 'merged' });
      for (const halted of [false, true]) {
        expect(decide(rec, { ...merged, halted }), JSON.stringify({ halted })).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
      }
      const pr = { state: 'merged', head12, containsLaneHead: true } as const;
      expect(decide(rec, { ...merged, pr })).toEqual({ kind: 'enter', to: 'merged' });
      expect(decide(rec, { ...merged, mergeEnqueue: 'none' })).toEqual({ kind: 'enter', to: 'stopped' });
    }
  });
});

// ---------------------------------------------------------------------------
// The advance and the conductor pass.
// ---------------------------------------------------------------------------

describe('AdvanceLaneRunUseCase completes a pending stop for a parked run (G4k)', () => {
  it('parked run with live attempt keeps graceful wait and force stop', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const graceful = await makeHarness(
      runRecord({
        parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
      [running],
    );
    await conduct(graceful, 'parked', NOW);
    await appendStopIntent(graceful, 'graceful', NOW);
    expect(await advance(graceful)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(graceful.stopRequests).toHaveLength(0);

    const force = await makeHarness(
      runRecord({
        parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
      [attemptFixture({ state: 'running', sessionId: 'session-example-1' })],
    );
    await conduct(force, 'parked', NOW);
    await appendStopIntent(force, 'force', NOW);
    expect(await advance(force)).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-force' });
    expect(force.stopRequests).toHaveLength(1);
  });

  it('parked run with prepared attempt and ambiguous reconcile intent does not abandon the intent or fail journal-refused', async () => {
    // `intent-recorded` is the attempt record of a prepared phase; the
    // journal's dispatch result is what makes it a started prepared attempt.
    const prepared = attemptFixture({ state: 'intent-recorded' });
    const harness = await makeHarness(
      runRecord({
        parked: { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
      [prepared],
    );
    await conduct(harness, 'parked', NOW);
    await appendIntent(harness, dispatchKey(), 'attempt-example-1', NOW);
    await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', NOW);
    await appendIntent(harness, reconcileKey(), 'attempt-example-1', NOW);
    await appendResult(harness, reconcileKey(), 'ambiguous', 'dispatch-unknown', NOW);
    await appendStopIntent(harness, 'graceful', NOW);

    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'parked' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, reconcileKey()).some((entry) => entry.outcome === 'overtaken')).toBe(false);
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toMatchObject({ step: 'reconcile', reconciliation: 'ambiguous' });
    expect(laneRunJournalState(entries, RUN_ID)).toBe('parked');
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
  });

  it('conductor pass abandons an ambiguous reconcile intent on parked stop when attempt is settled and completes stopped', async () => {
    const ended = attemptFixture({ state: 'ended', sessionId: 'session-example-1', completionReceipt: receipt() });
    const harness = await makeHarness(
      runRecord({
        parked: { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
      [ended],
      { wireWorkOrderRelease: true, holder: DRIVER },
    );
    await conduct(harness, 'parked', NOW);
    await appendIntent(harness, dispatchKey(), 'attempt-example-1', NOW);
    await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', NOW);
    await appendIntent(harness, reconcileKey(), 'attempt-example-1', NOW);
    await appendResult(harness, reconcileKey(), 'ambiguous', 'dispatch-unknown', NOW);
    await appendStopIntent(harness, 'graceful', NOW);

    const result = await pass(harness);
    expect(result.outcome).toBe('completed');
    expect(result.runs[0]!.steps[0]).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const overtaken = resultsOf(entries, reconcileKey()).filter((entry) => entry.outcome === 'overtaken');
    expect(overtaken).toHaveLength(1);
    expect(overtaken[0]).toMatchObject({ reasonCode: 'intent-abandoned-by-operator' });
    expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('conductor pass completes pending stop for parked run, records stopped-by-intent, closes work order, and releases no reservation', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true, holder: DRIVER });
    await appendStopIntent(harness, 'graceful', NOW);

    const result = await pass(harness);
    expect(result.outcome).toBe('completed');
    expect(result.runs[0]!.steps[0]).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(result.runs[0]!.steps[1]).toEqual({ outcome: 'done' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    const stopResults = resultsOf(entries, gracefulStopKey());
    expect(stopResults).toHaveLength(1);
    expect(stopResults[0]).toMatchObject({ outcome: 'completed', reasonCode: STOPPED_BY_INTENT });
    // The terminal conduct entry follows the stop-intent result.
    expect(entries.indexOf(stopResults[0]!)).toBeLessThan(entries.length - 1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped', revision: 2 });
    // The release saw the stop-intent result already journalled: the result
    // lands BEFORE the work order is released.
    expect(harness.releaseSightings.length).toBeGreaterThanOrEqual(1);
    expect(resultsOf(harness.releaseSightings[0]!, gracefulStopKey()).some((entry) => entry.reasonCode === STOPPED_BY_INTENT)).toBe(true);
    // No capacity-touching port was called by the completion itself.
    expect(harness.stopRequests).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
  });

  it('parked stop completion leaves a held capacity reservation for the reaper and keeps the work order claimed', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true, holder: DRIVER });
    await harness.executionJournal.saveCapacityReservation({
      id: harness.deps.newUlid(),
      attemptId: 'attempt-example-1',
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    await appendStopIntent(harness, 'graceful', NOW);

    expect(await pass(harness)).toMatchObject({ outcome: 'completed' });

    const reservations = await harness.executionJournal.listActiveReservations();
    expect(reservations.some((reservation) => reservation.attemptId === 'attempt-example-1' && reservation.held)).toBe(true);
    // KF-36a fail-closed: a run ending `stopped` with a slot still held does
    // not release the work order; the reservation is the reaper's, not ours.
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
  });

  it('second pass does not re-apply completed stop on terminal run', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true, holder: DRIVER });
    await appendStopIntent(harness, 'graceful', NOW);
    expect(await pass(harness)).toMatchObject({ outcome: 'completed' });
    const before = await harness.runJournal.listForRun(RUN_ID);

    const second = await pass(harness);
    expect(second.outcome).toBe('completed');
    expect(second.runs).toEqual([]);

    const after = await harness.runJournal.listForRun(RUN_ID);
    expect(after).toEqual(before);
    expect(resultsOf(after, gracefulStopKey())).toHaveLength(1);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped' });
  });

  it('journal refusal or throw during parked stop completion reports refusal without releasing work order or clearing park', async () => {
    // A refused stop-intent result append.
    const refusing = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(refusing, 'graceful', NOW);
    let refuseStopResult = true;
    const refusingDeps: AdvanceLaneRunDependencies = {
      ...refusing.deps,
      runJournal: {
        append: async (entry: LaneRunJournalEntryRecord) => {
          if (refuseStopResult && entry.kind === 'result' && entry.reasonCode === STOPPED_BY_INTENT) {
            return { outcome: 'refused', reason: 'invalid-entry', detail: null };
          }
          return refusing.runJournal.append(entry);
        },
        listForRun: (runId: string) => refusing.runJournal.listForRun(runId),
        listForKey: (key: string) => refusing.runJournal.listForKey(key),
      },
    };
    const refused = await new AdvanceLaneRunUseCase(refusingDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect(laneRunJournalState(await refusing.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('parked');
    expect((await refusing.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(refusing.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
    // The repeat completes: the still-unclosed key gets exactly one result.
    refuseStopResult = false;
    expect(await advance(refusing)).toEqual({ outcome: 'entered', state: 'stopped' });
    const entries = await refusing.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');

    // A throwing run-journal read inside the completion.
    const throwing = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(throwing, 'graceful', NOW);
    let listCalls = 0;
    const throwingDeps: AdvanceLaneRunDependencies = {
      ...throwing.deps,
      runJournal: {
        append: (entry: LaneRunJournalEntryRecord) => throwing.runJournal.append(entry),
        // The advance's own read is the first; the completion's read is the second.
        listForRun: (runId: string) => {
          listCalls += 1;
          if (listCalls >= 2) {
            throw new Error('journal read failed');
          }
          return throwing.runJournal.listForRun(runId);
        },
        listForKey: (key: string) => throwing.runJournal.listForKey(key),
      },
    };
    const thrown = await new AdvanceLaneRunUseCase(throwingDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(thrown).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    const thrownEntries = await throwing.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(thrownEntries, RUN_ID)).toBe('parked');
    expect(resultsOf(thrownEntries, gracefulStopKey())).toHaveLength(0);
    expect((await throwing.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(throwing.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
  });

  it('save refusal during parked stop completion reports refusal', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const refusingRepo = {
      create: (record: LaneRunRecord) => harness.runRepo.create(record),
      // Refuse only the terminal park-clearing save.
      save: (next: LaneRunRecord, guard: LeaseHoldRequest) =>
        next.parked === null
          ? Promise.resolve({ outcome: 'refused', reason: 'stale-revision' } as const)
          : harness.runRepo.save(next, guard),
      get: (runId: string) => harness.runRepo.get(runId),
      list: () => harness.runRepo.list(),
      acquireLease: (runId: string, request: LeaseAcquireRequest) => harness.runRepo.acquireLease(runId, request),
      renewLease: (runId: string, request: LeaseRenewRequest) => harness.runRepo.renewLease(runId, request),
      releaseLease: (runId: string, request: LeaseHoldRequest) => harness.runRepo.releaseLease(runId, request),
    };
    const savingDeps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runRepo: refusingRepo,
    };
    const result = await new AdvanceLaneRunUseCase(savingDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'save-refused' });
    // Everything before the save landed; the park itself was not cleared.
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped', revision: 2 });
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
  });

  it('parked stop completes without workOrderRelease wired', async () => {
    const harness = await parkedStopHarness();
    await appendStopIntent(harness, 'graceful', NOW);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    expect(resultsOf(entries, gracefulStopKey())[0]).toMatchObject({ outcome: 'completed', reasonCode: STOPPED_BY_INTENT });
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('over-bound run journal refuses parked stop completion instead of treating stop intents as closed', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const padded = [
      ...entries,
      ...Array.from(
        { length: LANE_RUN_STOP_INTENT_SCAN_MAX + 1 - entries.length },
        () => entries[entries.length - 1]!,
      ),
    ];
    const overBoundDeps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: (entry: LaneRunJournalEntryRecord) => harness.runJournal.append(entry),
        listForRun: async () => padded,
        listForKey: (key: string) => harness.runJournal.listForKey(key),
      },
    };
    const refused = await new AdvanceLaneRunUseCase(overBoundDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(refused).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    const after = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(after, RUN_ID)).toBe('parked');
    expect(resultsOf(after, gracefulStopKey())).toHaveLength(0);
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
  });

  it('sparse run journal refuses parked stop completion instead of treating stop intents as closed', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const sparse = sparseSnapshot(entries);
    let listCalls = 0;
    const sparseDeps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: (entry: LaneRunJournalEntryRecord) => harness.runJournal.append(entry),
        // The advance's own read is the first; the completion's read is the second.
        listForRun: (runId: string) => {
          listCalls += 1;
          return listCalls >= 2 ? Promise.resolve(sparse) : harness.runJournal.listForRun(runId);
        },
        listForKey: (key: string) => harness.runJournal.listForKey(key),
      },
    };
    const refused = await new AdvanceLaneRunUseCase(sparseDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(refused).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    // The run stays parked, its stop key stays open and the work order stays claimed.
    const after = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(after, RUN_ID)).toBe('parked');
    expect(resultsOf(after, gracefulStopKey())).toHaveLength(0);
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
  });

  it('hostile run journal entry refuses parked stop completion instead of treating stop intents as closed', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const getterCalls = { count: 0 };
    const hostile = hostileSnapshot(entries, getterCalls);
    let listCalls = 0;
    const hostileDeps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      runJournal: {
        append: (entry: LaneRunJournalEntryRecord) => harness.runJournal.append(entry),
        // The advance's own read is the first; the completion's read is the second.
        listForRun: (runId: string) => {
          listCalls += 1;
          return listCalls >= 2 ? Promise.resolve(hostile) : harness.runJournal.listForRun(runId);
        },
        listForKey: (key: string) => harness.runJournal.listForKey(key),
      },
    };
    const refused = await new AdvanceLaneRunUseCase(hostileDeps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(refused).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    // The accessor never ran: the snapshot was refused on its descriptor.
    expect(getterCalls.count).toBe(0);
    // The run stays parked, its stop key stays open and the work order stays claimed.
    const after = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(after, RUN_ID)).toBe('parked');
    expect(resultsOf(after, gracefulStopKey())).toHaveLength(0);
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
  });

  /** The harness with some store calls replaced; the stores behind them stay readable. */
  function withStores(
    harness: Harness,
    runJournal: Partial<AdvanceLaneRunDependencies['runJournal']>,
    runRepo: Partial<AdvanceLaneRunDependencies['runRepo']> = {},
  ): Harness {
    const { runJournal: journal, runRepo: repo } = harness;
    return {
      ...harness,
      deps: {
        ...harness.deps,
        runJournal: {
          append: (entry, fence) => journal.append(entry, fence),
          listForRun: (runId) => journal.listForRun(runId),
          listForKey: (key) => journal.listForKey(key),
          ...runJournal,
        },
        runRepo: {
          create: (record) => repo.create(record),
          save: (next, guard) => repo.save(next, guard),
          get: (runId) => repo.get(runId),
          list: () => repo.list(),
          acquireLease: (runId, request) => repo.acquireLease(runId, request),
          renewLease: (runId, request) => repo.renewLease(runId, request),
          releaseLease: (runId, request) => repo.releaseLease(runId, request),
          ...runRepo,
        },
      },
    };
  }

  function storeFailure(): never {
    throw new Error('store unavailable');
  }

  it.each(['key read', 'result append', 'refresh read'] as const)(
    'a throwing %s while the ambiguous reconcile intent is abandoned refuses the step, leaves the run parked and lets the pass complete',
    async (failing) => {
      const ended = attemptFixture({ state: 'ended', sessionId: 'session-example-1', completionReceipt: receipt() });
      const harness = await makeHarness(
        runRecord({
          parked: { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null },
          parkCount: 1,
        }),
        [ended],
        { wireWorkOrderRelease: true, holder: DRIVER },
      );
      await conduct(harness, 'parked', NOW);
      await appendIntent(harness, dispatchKey(), 'attempt-example-1', NOW);
      await appendResult(harness, dispatchKey(), 'completed', 'dispatch-started', NOW);
      await appendIntent(harness, reconcileKey(), 'attempt-example-1', NOW);
      await appendResult(harness, reconcileKey(), 'ambiguous', 'dispatch-unknown', NOW);
      await appendStopIntent(harness, 'graceful', NOW);
      let listCalls = 0;
      const broken = withStores(harness, {
        ...(failing === 'key read' ? { listForKey: async () => storeFailure() } : {}),
        ...(failing === 'result append' ? { append: async () => storeFailure() } : {}),
        ...(failing === 'refresh read'
          ? {
              // The advance's own read is the first; the refresh after the abandonment is the second.
              listForRun: async (runId: string) => {
                listCalls += 1;
                return listCalls >= 2 ? storeFailure() : harness.runJournal.listForRun(runId);
              },
            }
          : {}),
      });

      const result = await pass(broken);
      expect(result.outcome).toBe('completed');
      expect(result.runs[0]!.steps[0]).toEqual({ outcome: 'refused', reason: 'journal-refused' });
      const after = await harness.runJournal.listForRun(RUN_ID);
      expect(laneRunJournalState(after, RUN_ID)).toBe('parked');
      expect(resultsOf(after, gracefulStopKey())).toHaveLength(0);
      expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
      expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });

      // With the stores back, the next pass completes and closes each key once.
      const repeat = await pass(harness);
      expect(repeat.runs[0]!.steps[0]).toEqual({ outcome: 'entered', state: 'stopped' });
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(resultsOf(entries, reconcileKey()).filter((entry) => entry.outcome === 'overtaken')).toHaveLength(1);
      expect(resultsOf(entries, gracefulStopKey())).toHaveLength(1);
    },
  );

  it('a throwing stop result append refuses the step before the work order is released', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const broken = withStores(harness, {
      append: async (entry, fence) =>
        entry.reasonCode === STOPPED_BY_INTENT ? storeFailure() : harness.runJournal.append(entry, fence),
    });

    expect(await advance(broken)).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('parked');
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });
  });

  it('a throwing terminal entry append refuses the step and the repeat completes without a second stop result', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const broken = withStores(harness, {
      append: async (entry, fence) =>
        entry.kind === 'conduct' ? storeFailure() : harness.runJournal.append(entry, fence),
    });

    expect(await advance(broken)).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('parked');
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(resultsOf(await harness.runJournal.listForRun(RUN_ID), gracefulStopKey())).toHaveLength(1);
  });

  it('a throwing park-clearing save refuses the step and a direct repeat advance clears the park', async () => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    await appendStopIntent(harness, 'graceful', NOW);
    const broken = withStores(harness, {}, { save: async () => storeFailure() });

    expect(await advance(broken)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();

    expect(await advance(harness)).toEqual({ outcome: 'repaired', state: 'stopped' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(resultsOf(await harness.runJournal.listForRun(RUN_ID), gracefulStopKey())).toHaveLength(1);
  });

  it.each([
    ['gate', 'ambiguous'],
    ['premerge', 'unread'],
  ] as const)('a throwing key read while a parked %s intent (%s) is abandoned refuses the step and the repeat completes', async (step, read) => {
    const harness = await parkedStopHarness({ wireWorkOrderRelease: true });
    const head12 = COMMIT.slice(0, 12);
    const key = mustBuild(
      step === 'gate'
        ? buildLaneRunStepKey({ runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12, retry: null })
        : laneRunPremergeKey(RUN_ID, 0, head12),
    );
    await appendIntent(harness, key, null, NOW);
    if (read === 'ambiguous') {
      await appendResult(harness, key, 'ambiguous', 'gate-unknown', NOW);
    }
    await appendStopIntent(harness, 'graceful', NOW);
    const broken = withStores(harness, { listForKey: async () => storeFailure() });

    expect(await advance(broken)).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('parked');
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, key).filter((entry) => entry.outcome === 'overtaken')).toHaveLength(1);
  });

  it.each([
    ['graceful', 'a missing attempt record', 'keeps the intent and waits', ['attempt-example-1']],
    ['graceful', 'no attempt id', 'keeps the intent and waits', []],
    ['force', 'a missing attempt record', 'abandons the intent and ends stopped', ['attempt-example-1']],
    ['force', 'no attempt id', 'abandons the intent and ends stopped', []],
  ] as const)('a %s stop over an ambiguous reconcile intent with %s %s', async (mode, _shape, _effect, attemptIds) => {
    const harness = await makeHarness(
      runRecord({
        attemptIds: [...attemptIds],
        parked: { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null },
        parkCount: 1,
      }),
      [],
    );
    await conduct(harness, 'parked', NOW);
    await appendIntent(harness, reconcileKey(), 'attempt-example-1', NOW);
    await appendResult(harness, reconcileKey(), 'ambiguous', 'dispatch-unknown', NOW);
    await appendStopIntent(harness, mode, NOW);

    expect(await advance(harness)).toEqual(
      mode === 'force' ? { outcome: 'entered', state: 'stopped' } : { outcome: 'waiting', reason: 'parked' },
    );
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(resultsOf(entries, reconcileKey()).filter((entry) => entry.outcome === 'overtaken')).toHaveLength(mode === 'force' ? 1 : 0);
  });

  it('a graceful stop on a parked run the queue merged waits while the forge reads open and ends merged once it reads merged', async () => {
    const collected = attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS });
    const harness = await makeHarness(
      runRecord({
        prNumber: 9,
        parked: { reason: 'step-refused', qualifier: 'merge-enqueue', parkedFrom: 'merging', questionId: null },
        parkCount: 1,
      }),
      [collected],
      { wireWorkOrderRelease: true },
    );
    await conduct(harness, 'parked', NOW);
    const key = mustBuild(laneRunMergeEnqueueKey(RUN_ID, 0, COMMIT.slice(0, 12)));
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'completed', 'merged', NOW);
    await appendStopIntent(harness, 'graceful', NOW);
    let state: 'open' | 'merged' = 'open';
    const reading: Harness = {
      ...harness,
      deps: {
        ...harness.deps,
        forgeRead: {
          isConfigured: () => true,
          listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable', reason: 'not-used' }),
          readPullRequest: async () => ({
            outcome: 'found',
            pullRequest: {
              number: 9,
              state,
              mergeState: 'clean',
              headSha: COMMIT,
              headRef: 'wt-example-1',
              isCrossRepository: false,
              headRepositoryOwner: 'example-owner',
              baseRef: 'main',
              mergedAtIso: state === 'merged' ? LATER : null,
              closedAtIso: null,
              mergeCommitSha: null,
            },
          }),
        },
      },
    };

    expect(await advance(reading)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved', revision: 1 });

    state = 'merged';
    expect(await advance(reading)).toEqual({ outcome: 'entered', state: 'merged' });
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('merged');
  });
});
