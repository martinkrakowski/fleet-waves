/**
 * Unit tests for K4-4b: `AdvanceLaneRunUseCase.gatherFacts` in full. Fact
 * gathering reads the lane's end from the runner through reconcile, the
 * deadline from the frozen time limit (a running lane with no readable limit
 * parks ambiguous stop), the timeout from the run journal, admission from held
 * reservations (admitting a prepared attempt on the decider's wait, never
 * while halted), the cost ceiling from recorded usage, and the implementer
 * seat by selectSeat over the run's attempts with their timeouts. Every store
 * is in-memory; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { ArtifactManifest } from '../../../domain/artifact-manifest.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import type { ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import { collectionFactOf, implementerSeatOf } from '../advance-lane-run/facts.js';
import { laneSeatHistoryOf } from '../gather-seat-selection-facts.js';
import { PreviewSeatSelectionUseCase } from '../PreviewSeatSelectionUseCase.use-case.js';
import type { LaneRunAdmissionResult } from '../../ports/out/LaneRunAdmissionPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { performFixPrepare } from '../advance-lane-run/review-fix.js';
import { appendRunIntent, appendRunResult } from '../advance-lane-run/step-context.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { PrepareFixAttemptRequest } from '../../ports/in/PrepareFixAttemptPort.in-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import { freezingFixPort } from './frozen-fix-request.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const PROSE = '# brief\n';
const DEFAULT_MANIFEST_JSON = JSON.stringify({ timeLimitSeconds: 3600 });
const digestFor = (json: string): string => simpleDeterministicHexDigest(PROSE + '\n' + json);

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

const SEAT_SELECTION_FP2 = {
  role: 'first-pass' as const,
  seatIndex: 1,
  seatId: 'fp-2',
  model: 'model-example-2',
  tool: 'opencode',
  variant: null,
  agent: null,
};

/** The work order the run names, for the preview parity harness (SR4a2). */
const WORK_ORDER = {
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
} as const;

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

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: digestFor(DEFAULT_MANIFEST_JSON),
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

/** A run record via the domain entity, like the decider's fixture. */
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

function endedAnswer(attempt: AttemptRecord, receipt: AttemptRecord['completionReceipt']): ReconcileAttemptResult {
  return {
    outcome: 'ended',
    attempt,
    receipt: receipt ?? {
      attemptId: attempt.id,
      sessionId: attempt.sessionId ?? 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
  };
}

function cancelledAnswer(attempt: AttemptRecord, reason: string): ReconcileAttemptResult {
  return { outcome: 'cancelled', attempt, reason };
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly admissionCalls: unknown[];
  readonly reconcileCalls: unknown[];
  readonly artifactPort: { readonly reads: number };
  readonly deps: AdvanceLaneRunDependencies;
  setManifest(json: string | null): void;
  setReconcileAnswer(answer: ReconcileAttemptResult): void;
  setAdmissionAnswer(answer: LaneRunAdmissionResult): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: { readonly ceiling?: number } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const admissionCalls: unknown[] = [];
  const reconcileCalls: unknown[] = [];
  let manifestJson: string | null = DEFAULT_MANIFEST_JSON;
  const artifactPort = {
    reads: 0,
    readBriefManifest: async () => {
      artifactPort.reads += 1;
      return manifestJson;
    },
    readBriefFile: async () => {
      artifactPort.reads += 1;
      return PROSE;
    },
    verifyArtifactManifest: async () => {
      artifactPort.reads += 1;
      return { outcome: 'missing' } as const;
    },
  };

  let reconcileAnswer: ReconcileAttemptResult = activeAnswer(attempts[attempts.length - 1] ?? attemptFixture());
  let admissionAnswer: LaneRunAdmissionResult = { outcome: 'admitted' };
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
    artifactPort,
    reconcileAttempt: {
      reconcileAttempt: async (request) => {
        reconcileCalls.push(request);
        const answer = reconcileAnswer;
        if (
          answer.outcome === 'active' ||
          answer.outcome === 'ended' ||
          answer.outcome === 'unknown' ||
          answer.outcome === 'cancelled'
        ) {
          const existing = await attemptRepo.findAttemptById(answer.attempt.id);
          await attemptRepo.saveAttempt({ ...answer.attempt, revision: (existing?.revision ?? 0) + 1 });
        }
        return answer;
      },
    },
    admission: {
      admit: async (request) => {
        admissionCalls.push(request);
        return admissionAnswer;
      },
    },
    newUlid: makeUlidMinter(),
    ...(options.ceiling !== undefined ? { perLaneCostCeiling: options.ceiling } : {}),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    admissionCalls,
    reconcileCalls,
    artifactPort,
    deps,
    setManifest: (json) => {
      manifestJson = json;
    },
    setReconcileAnswer: (answer) => {
      reconcileAnswer = answer;
    },
    setAdmissionAnswer: (answer) => {
      admissionAnswer = answer;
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

function stepKey(parts: {
  readonly round: number;
  readonly step: 'dispatch' | 'stop' | 'gate' | 'prepare' | 'collect' | 'code-review';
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
  outcome: 'completed' | 'refused',
  reasonCode: LaneRunResultReasonCode,
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

function dispatchIntentAndResult(harness: Harness, round: number, seatIndex: number, attemptOrdinal: number, at: string): Promise<void> {
  const key = stepKey({ round, step: 'dispatch', seatIndex, attemptOrdinal, head12: null });
  return appendIntent(harness, key, 'attempt-example-' + attemptOrdinal, at).then(() =>
    appendResult(harness, key, 'completed', 'dispatch-started', at),
  );
}

describe('AdvanceLaneRunUseCase facts (K4-4b)', () => {
  it('test 1: a prepared attempt under no-capacity waits and admits once; with a held reservation it dispatches', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    const waited = await advance(harness);
    // The default answer is `admitted`: the step marks that it reserved capacity itself.
    expect(waited).toEqual({ outcome: 'waiting', reason: 'admission', admitted: true });
    expect(harness.admissionCalls).toEqual([
      {
        attemptId: 'attempt-example-1',
        workOrderId: 'wo-example-1',
        seatTool: 'opencode',
        worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
        nowIso: LATER,
      },
    ]);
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
    const dispatched = await advance(harness);
    // K4-5 built the dispatch act; this harness wires no dispatch port, so the
    // reached decision reports not-wired (the old not-built pin is superseded).
    expect(dispatched).toEqual({ outcome: 'not-wired', step: 'dispatch' });
    expect(harness.admissionCalls).toHaveLength(1);
  });

  it('test 2: while halted a prepared attempt waits halted (CB20) and never admits', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    const result = await advance(harness, { halted: true });
    expect(result).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(harness.admissionCalls).toEqual([]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.parkCount).toBe(0);
    expect(await lastJournalState(harness)).toBeNull();
  });

  it('test 3: a running attempt with a session is reconciled; an ended answer enters collecting', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    harness.setReconcileAnswer(endedAnswer(attemptFixture({ state: 'ended', sessionId: 'session-example-1' }), null));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'entered', state: 'collecting' });
    expect(harness.reconcileCalls).toEqual([{ attemptId: 'attempt-example-1', nowIso: LATER }]);
  });

  it('test 4: a cancelled reconcile enters seat-failed; the next prepare pivots past fp-1', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, NOW);
    harness.setReconcileAnswer(
      cancelledAnswer(attemptFixture({ state: 'cancelled', sessionId: null, stopReason: 'rate-limited' }), 'rate-limited'),
    );
    const failed = await advance(harness);
    expect(failed).toEqual({ outcome: 'entered', state: 'seat-failed' });
    const prepared = await advance(harness);
    // K4-5 built the prepare act: the pivot prepares a fresh attempt on fp-2
    // under the r0/prepare/1/a2 key (the old not-built pin is superseded).
    expect(prepared).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: stepKey({ round: 0, step: 'prepare', seatIndex: 1, attemptOrdinal: 2, head12: null }),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.reconcileCalls).toHaveLength(1);
  });

  it('test 5: a running attempt past its time limit decides stop; unwired it is not-wired', async () => {
    // Regression guard (SEC-5a): a matching manifest still yields the deadline
    // and the stop decision.
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      briefDigest: digestFor(JSON.stringify({ timeLimitSeconds: 2700 })),
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(JSON.stringify({ timeLimitSeconds: 2700 }));
    const result = await advance(harness);
    // K4-6 built the stop act; this harness wires no stop port, so the reached
    // decision reports not-wired (the old not-built pin is superseded).
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('test 12: a running attempt whose on-disk manifest changed after dispatch waits for, then stops at, the conductor fallback deadline (SEC-5c)', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    // The on-disk manifest changed after dispatch: its digest no longer
    // matches the attempt's recorded `briefDigest` (SEC-5a), so the manifest
    // is not verified. With no recorded limit the conductor's fallback
    // (3600 s) sets the deadline: at the default LATER (3060 s elapsed) the
    // run waits; at 3601 s the conductor stops the lane instead of parking.
    harness.setManifest(JSON.stringify({ timeLimitSeconds: 360000 }));
    const waiting = await advance(harness);
    expect(waiting).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    const before = await harness.runRepo.get(RUN_ID);
    expect(before?.parked).toBeNull();
    expect(before?.parkCount).toBe(0);
    expect(before?.revision).toBe(1);
    // Extend the lease past the later advance's nowIso (the harness holds it).
    await harness.runRepo.renewLease(RUN_ID, {
      holderId: HOLDER,
      fence: 1,
      leaseUntilIso: '2026-10-27T10:11:00.000Z',
      nowIso: LATER,
    });
    const result = await advance(harness, { nowIso: '2026-10-27T10:10:01.000Z' });
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('test 6: a running attempt with no readable limit waits for, then stops at, the conductor fallback deadline (SEC-5c)', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(JSON.stringify({}));
    const waiting = await advance(harness);
    expect(waiting).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    const before = await harness.runRepo.get(RUN_ID);
    expect(before?.parked).toBeNull();
    expect(before?.parkCount).toBe(0);
    expect(before?.revision).toBe(1);
    // Extend the lease past the later advance's nowIso (the harness holds it).
    await harness.runRepo.renewLease(RUN_ID, {
      holderId: HOLDER,
      fence: 1,
      leaseUntilIso: '2026-10-27T10:11:00.000Z',
      nowIso: LATER,
    });
    const result = await advance(harness, { nowIso: '2026-10-27T10:10:01.000Z' });
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('test 7: a run over the cost ceiling parks cost-ceiling in seat-failed', async () => {
    const usage = (costUsd: number) => ({
      source: 'opencode-db' as const,
      readAtIso: NOW,
      sessionId: null,
      steps: null,
      wallSeconds: null,
      tokensInput: null,
      tokensOutput: null,
      tokensReasoning: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd,
      model: null,
      agent: null,
      reason: null,
    });
    const first = attemptFixture({ id: 'attempt-example-1', state: 'ended', usage: usage(0.6) });
    const second = attemptFixture({ id: 'attempt-example-2', state: 'ended', usage: usage(0.5) });
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-example-2'] }),
      [first, second],
      { ceiling: 1 },
    );
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'cost-ceiling', qualifier: null });
  });

  it('test 8a: a passed gate at the head enters brief-check', async () => {
    const collected = attemptFixture({
      state: 'collected',
      artifacts: {
        headCommit: COMMIT,
        commitsSinceBase: [COMMIT],
        collectedArtifactPaths: [],
        notes: 'present',
      },
    });
    const harness = await makeHarness(runRecord(), [collected]);
    await conduct(harness, 'gating', NOW);
    const gate = stepKey({ round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
    await appendIntent(harness, gate, null, NOW);
    await appendResult(harness, gate, 'completed', 'gate-passed', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'entered', state: 'brief-check' });
  });

  it('test 8b: a failed gate in round 0 enters fixing after its one retry fails (GD1)', async () => {
    const collected = attemptFixture({
      state: 'collected',
      artifacts: {
        headCommit: COMMIT,
        commitsSinceBase: [COMMIT],
        collectedArtifactPaths: [],
        notes: 'present',
      },
    });
    const harness = await makeHarness(runRecord(), [collected]);
    await conduct(harness, 'gating', NOW);
    const gate = stepKey({ round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
    await appendIntent(harness, gate, null, NOW);
    await appendResult(harness, gate, 'completed', 'gate-failed', NOW);
    // GD1: the round's single gate-failed run retries once under /retry1; its
    // own failure is the second gate-failed at (round 0, head), so the retry
    // budget is spent and the next advance enters fixing.
    const retry1 = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: 1,
    });
    expect(retry1.ok).toBe(true);
    if (!retry1.ok) {
      throw new Error('fixture must build a retry gate key');
    }
    await appendIntent(harness, retry1.key, null, NOW);
    await appendResult(harness, retry1.key, 'completed', 'gate-failed', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('test 9: a timed-out fp-1 attempt rotates the implementer seat to fp-2', async () => {
    const first = attemptFixture({
      id: 'attempt-example-1',
      state: 'ended',
      stopReason: 'none',
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    const second = attemptFixture({
      id: 'attempt-example-2',
      state: 'ended',
      stopReason: 'none',
      seatSelection: SEAT_SELECTION_FP2,
      createdAtIso: LATER,
      updatedAtIso: LATER,
    });
    const harness = await makeHarness(
      runRecord({ attemptIds: ['attempt-example-1', 'attempt-example-2'] }),
      [first, second],
    );
    await dispatchIntentAndResult(harness, 0, 0, 1, NOW);
    const stop = stepKey({ round: 0, step: 'stop', seatIndex: 0, attemptOrdinal: null, head12: null });
    await appendIntent(harness, stop, null, NOW);
    await appendResult(harness, stop, 'completed', 'stop-timeout', NOW);
    const secondKey = stepKey({ round: 1, step: 'dispatch', seatIndex: 0, attemptOrdinal: 2, head12: null });
    await appendIntent(harness, secondKey, 'attempt-example-2', LATER);
    await appendResult(harness, secondKey, 'completed', 'dispatch-started', LATER);
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    // K4-5 built the prepare act: the rotated seat (fp-2, index 1) prepares
    // under the r0/prepare/1/a3 key (the old not-built pin is superseded).
    expect(result).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: stepKey({ round: 0, step: 'prepare', seatIndex: 1, attemptOrdinal: 3, head12: null }),
      result: 'completed',
      reasonCode: 'prepared',
    });
  });

  it('test 10: a refused admit parks the run step-refused dispatch so the owner sees it', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'refused', reason: 'run-host-unknown' });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toEqual({
      reason: 'step-refused',
      qualifier: 'dispatch',
      parkedFrom: 'ready',
      questionId: null,
      class: 'step-refused',
    });
    expect(after?.parkCount).toBe(1);
    expect(after?.revision).toBe(2);
    expect(await lastJournalState(harness)).toBe('parked');
  });

  it('CB2b test 10b: a refused admit for a project no host serves records a refused dispatch result the park detail reads', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'refused', reason: 'no-project-host: no lane-runner host serves project example' });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key?.includes('/dispatch'));
    expect(results).toEqual([
      expect.objectContaining({ outcome: 'refused', reasonCode: 'dispatch-refused', detail: 'no-project-host' }),
    ]);
  });

  it('CB2b test 10c: any other refused admit writes no dispatch result', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'refused', reason: 'run-host-unknown' });
    await advance(harness);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'result')).toEqual([]);
  });

  it('test 11: a no-capacity admit keeps waiting admission and never parks', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'no-capacity' });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'admission' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.parkCount).toBe(0);
  });

  it('test 11a: a no-capacity admit forwards blockedBy with overlaps and unreadable on the waiting result', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    const blockedBy = {
      runIds: ['run-blocker-1'],
      attemptIds: ['attempt-blocker-1'],
      unreadable: ['wo-unreadable-1'],
      overlaps: [{ kind: 'run' as const, id: 'run-blocker-1', path: 'packages/a/src' }],
    };
    harness.setAdmissionAnswer({ outcome: 'no-capacity', blockedBy });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'admission', blockedBy });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
  });

  it('test 11b: a bare no-capacity admit omits blockedBy', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'no-capacity' });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'admission' });
    expect(Object.hasOwn(result, 'blockedBy')).toBe(false);
  });

  it('SAMEPASS: admitted true only for an admitted answer; every other admission result is unchanged', async () => {
    const admittedRun = await makeHarness(runRecord(), [attemptFixture()]);
    admittedRun.setAdmissionAnswer({ outcome: 'admitted' });
    expect(await advance(admittedRun)).toEqual({ outcome: 'waiting', reason: 'admission', admitted: true });
    const noCapacity = await makeHarness(runRecord(), [attemptFixture()]);
    noCapacity.setAdmissionAnswer({ outcome: 'no-capacity' });
    expect(Object.hasOwn(await advance(noCapacity), 'admitted')).toBe(false);
    const halted = await makeHarness(runRecord(), [attemptFixture()]);
    expect(await advance(halted, { halted: true })).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(halted.admissionCalls).toEqual([]);
  });

  it('test 11c: an admitted answer never carries blockedBy', async () => {
    const harness = await makeHarness(runRecord(), [attemptFixture()]);
    harness.setAdmissionAnswer({ outcome: 'admitted' });
    const result = await advance(harness);
    expect(Object.hasOwn(result, 'blockedBy')).toBe(false);
  });
});

describe('collectionFactOf headUnchanged (KF-21c)', () => {
  const artifactPort = {
    verifyArtifactManifest: async () => ({ outcome: 'sealed' as const, manifest: {} as ArtifactManifest }),
  };
  const collected = (overrides: Partial<AttemptRecord> = {}): AttemptRecord =>
    attemptFixture({
      state: 'collected',
      artifacts: {
        headCommit: COMMIT,
        commitsSinceBase: [COMMIT],
        collectedArtifactPaths: [],
        notes: 'present',
      },
      ...overrides,
    });

  it('a fix attempt collected at its prior head is headUnchanged', async () => {
    const prior = collected({ id: 'attempt-example-1', kind: 'initial', priorAttemptId: null });
    const latest = collected({ id: 'attempt-example-2', kind: 'fix', priorAttemptId: 'attempt-example-1' });
    expect(await collectionFactOf(latest, prior, artifactPort)).toEqual({
      commits: 1,
      manifest: 'sealed',
      headUnchanged: true,
    });
  });

  it('a fix attempt at a new head is not headUnchanged', async () => {
    const prior = collected({ id: 'attempt-example-1', kind: 'initial', priorAttemptId: null });
    const latest = collected({
      id: 'attempt-example-2',
      kind: 'fix',
      priorAttemptId: 'attempt-example-1',
      artifacts: {
        headCommit: 'b'.repeat(40),
        commitsSinceBase: [COMMIT, 'b'.repeat(40)],
        collectedArtifactPaths: [],
        notes: 'present',
      },
    });
    expect(await collectionFactOf(latest, prior, artifactPort)).toEqual({
      commits: 2,
      manifest: 'sealed',
      headUnchanged: false,
    });
  });

  it('a first-pass attempt is never headUnchanged', async () => {
    const prior = collected({ id: 'attempt-example-0', kind: 'initial', priorAttemptId: null });
    const latest = collected({ id: 'attempt-example-1', kind: 'initial', priorAttemptId: null });
    expect(await collectionFactOf(latest, prior, artifactPort)).toEqual({
      commits: 1,
      manifest: 'sealed',
      headUnchanged: false,
    });
  });

  it('a missing prior is never headUnchanged', async () => {
    const latest = collected({ id: 'attempt-example-2', kind: 'fix', priorAttemptId: 'attempt-example-1' });
    expect(await collectionFactOf(latest, null, artifactPort)).toEqual({
      commits: 1,
      manifest: 'sealed',
      headUnchanged: false,
    });
  });
});

describe('AdvanceLaneRunUseCase conductor deadline (SEC-5c-2)', () => {
  it('a: an edited manifest cannot extend the deadline; the recorded limit wins and no brief read is made', async () => {
    // The attempt keeps the fixture's default `briefDigest`, so the on-disk
    // 360000 s manifest does not verify — and with the recorded 2700 s limit
    // the manifest is not read at all (`artifactPort.reads` stays zero).
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      dispatchedTimeLimitSeconds: 2700,
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(JSON.stringify({ timeLimitSeconds: 360000 }));
    // 3060 s elapsed: past the recorded 2700 s limit, far below the edited one.
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
    expect(harness.artifactPort.reads).toBe(0);
  });

  it('b: the recorded limit wins over a verified, different manifest', async () => {
    // The digest matches the on-disk 360000 s manifest, so it verifies — the
    // recorded 2700 s still sets the deadline (3060 s elapsed at LATER).
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      briefDigest: digestFor(JSON.stringify({ timeLimitSeconds: 360000 })),
      dispatchedTimeLimitSeconds: 2700,
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(JSON.stringify({ timeLimitSeconds: 360000 }));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('c: an unreadable manifest with no recorded limit waits for, then stops at, the conductor fallback deadline', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(null);
    // 3060 s elapsed, fallback 3600 s: the run waits, no park.
    const waiting = await advance(harness);
    expect(waiting).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    const before = await harness.runRepo.get(RUN_ID);
    expect(before?.parked).toBeNull();
    expect(before?.parkCount).toBe(0);
    expect(before?.revision).toBe(1);
    // Extend the lease past the later advance's nowIso (the harness holds it).
    await harness.runRepo.renewLease(RUN_ID, {
      holderId: HOLDER,
      fence: 1,
      leaseUntilIso: '2026-10-27T10:11:00.000Z',
      nowIso: LATER,
    });
    // 3601 s elapsed: the conductor stops the lane.
    const result = await advance(harness, { nowIso: '2026-10-27T10:10:01.000Z' });
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('d: regression guard — a legacy attempt with a verified 2700 s manifest still stops at 2700 s', async () => {
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      briefDigest: digestFor(JSON.stringify({ timeLimitSeconds: 2700 })),
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    harness.setManifest(JSON.stringify({ timeLimitSeconds: 2700 }));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
    // One `readBriefFile` and one `readBriefManifest`: the legacy path reads.
    expect(harness.artifactPort.reads).toBe(2);
  });

  it('e: RM-D1 — with no dispatch intent the attempt creation time anchors the deadline and the run waits before it', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    harness.setReconcileAnswer(activeAnswer(running));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('f: RM-D2 — with no dispatch intent the run stops once the creation-time deadline has passed', async () => {
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      createdAtIso: '2026-10-27T08:59:00.000Z',
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    harness.setReconcileAnswer(activeAnswer(running));
    // createdAtIso 08:59 + 3600 s fallback = 09:59, already past at LATER (10:01).
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it.each(['not-a-date', ''])('g: RM-D3 — an unusable creation time (%j) still parks ambiguous stop', async (bad) => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1', createdAtIso: bad });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    harness.setReconcileAnswer(activeAnswer(running));
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'stop' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toEqual({
      reason: 'ambiguous',
      qualifier: 'stop',
      parkedFrom: 'running',
      questionId: null,
      class: 'other',
    });
  });

  it('h: RM-D4 — a recorded dispatch intent wins over the creation time', async () => {
    const running = attemptFixture({
      state: 'running',
      sessionId: 'session-example-1',
      dispatchedTimeLimitSeconds: 2700,
    });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, '2026-10-27T09:10:00.000Z');
    harness.setReconcileAnswer(activeAnswer(running));
    // Intent 09:10 + 2700 s = 09:55 is past; createdAtIso 10:00 + 2700 s would not be.
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
  });

  it('i: RM-D5 — replaying the same facts never re-parks the run', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    harness.setReconcileAnswer(activeAnswer(running));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.parkCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// SR4a2: the extracted implementer seat fact (gather-seat-selection-facts.ts)
// keeps G11a, the journal timeout override and the review-seat family guard,
// and the preview derives the same seat from the same records.
// ---------------------------------------------------------------------------

describe('SR4a2 — implementerSeatOf over the shared seat gathering', () => {
  const ENTRY_MINT = makeUlidMinter();

  it('keeps G11a: a recorded advance for the round IS the next seat', () => {
    const attempt = attemptFixture();
    const advanceKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const entries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, advanceKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, advanceKey, 'refused', 'runner-refused', NOW, 'next-seat-rate-limited-1'),
    ];
    const record = runRecord();
    expect(implementerSeatOf(record, 'seat-failed', entries, [attempt], (l, r) => l === r)).toEqual({
      ok: true,
      seatIndex: 1,
    });
    // An exhausted advance reads no seat: the run parks, never re-derives.
    const exhaustedEntries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, advanceKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, advanceKey, 'refused', 'runner-refused', NOW, 'next-seat-rate-limited-none'),
    ];
    expect(implementerSeatOf(record, 'seat-failed', exhaustedEntries, [attempt], (l, r) => l === r)).toEqual({
      ok: false,
    });
  });

  it('gives a run journalled as escalated no seat: the park names the escalation seat', () => {
    const attempt = attemptFixture();
    const entries = [laneRunConductEntry(ENTRY_MINT(), RUN_ID, 'fixing', NOW, 'escalation-seat')];
    const record = runRecord();
    expect(implementerSeatOf(record, 'fixing', entries, [attempt], (l, r) => l === r)).toEqual({ ok: false, escalation: true });
    // A failed escalation attempt (seat-failed) stays final, with no escalation marker.
    expect(implementerSeatOf(record, 'seat-failed', entries, [attempt], (l, r) => l === r)).toEqual({ ok: false });
  });

  it('keeps the journal timeout override and the review-seat family guard', () => {
    // Both first-pass seats share a model: a timed-out turn refuses that model
    // for the rest of the lane, so the next seat is none. The override comes
    // from the journal (stop-timeout at round 0, seat 0), not the record.
    const twoSeatsPlan = {
      version: 1 as const,
      'first-pass': [
        { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
        { id: 'fp-2', model: 'model-example-1', tool: 'opencode' },
      ],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const attempt = attemptFixture({ seatPlan: twoSeatsPlan, stopReason: 'none' });
    const stopKey = stepKey({ round: 0, step: 'stop', seatIndex: 0, attemptOrdinal: null, head12: null });
    const dispatchKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const timedOut = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, dispatchKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', NOW),
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, stopKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, stopKey, 'completed', 'stop-timeout', NOW),
    ];
    expect(implementerSeatOf(runRecord(), 'running', timedOut, [attempt], (l, r) => l === r)).toEqual({ ok: false });
    // Without the journal the recorded stop reason is `none`: seat 1 is next.
    expect(implementerSeatOf(runRecord(), 'running', [], [attempt], (l, r) => l === r)).toEqual({
      ok: true,
      seatIndex: 1,
    });
    // A plan with review seats fails closed without a family comparator (transient: resumable once wired).
    const withReview = {
      ...twoSeatsPlan,
      review: [{ id: 'rv-1', model: 'review-model-1', tool: 'review-cli' }],
    };
    const reviewing = attemptFixture({ seatPlan: withReview });
    expect(implementerSeatOf(runRecord(), 'running', [], [reviewing])).toEqual({ ok: false, transient: true });
    expect(implementerSeatOf(runRecord(), 'running', [], [reviewing], (l, r) => l === r)).toEqual({
      ok: true,
      seatIndex: 1,
    });
  });

  it('the shared history helper applies the timeout override exactly once per attempt', () => {
    const attempt = attemptFixture();
    const stopKey = stepKey({ round: 0, step: 'stop', seatIndex: 0, attemptOrdinal: null, head12: null });
    const dispatchKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const timedOut = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, dispatchKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', NOW),
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, stopKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, stopKey, 'completed', 'stop-timeout', NOW),
    ];
    expect(laneSeatHistoryOf([attempt], timedOut, RUN_ID)).toEqual([
      { role: 'first-pass', seatIndex: 0, model: 'model-example-1', stopReason: 'timeout' },
    ]);
    expect(laneSeatHistoryOf([attempt], [], RUN_ID)).toEqual([
      { role: 'first-pass', seatIndex: 0, model: 'model-example-1', stopReason: 'none' },
    ]);
  });

  it('the preview and the implementer seat fact name the same seat at the same instant', async () => {
    const attempt = attemptFixture({ state: 'collected', stopReason: 'none' });
    const record = runRecord();
    const entries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null }), attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null }), 'completed', 'dispatch-started', NOW),
    ];
    const seatFact = implementerSeatOf(record, 'running', entries, [attempt], (l, r) => l === r);
    expect(seatFact).toEqual({ ok: true, seatIndex: 1 });

    // The same records, read back through the preview: the work order's
    // attempts, the run journal, the catalogue plan. Rotation is off
    // (policy.seats.rotate: []), nothing cools, nothing is unhealthy or busy,
    // and there is no cross-lane seat fact to differ on.
    const preview = new PreviewSeatSelectionUseCase({
      seatCatalog: {
        readSeatCatalog: () => ({ outcome: 'ok', catalog: {} }),
        readSeatPlan: () => ({ plan: SEAT_PLAN }),
      },
      workOrderRepo: {
        findWorkOrderById: async (id) => (id === 'wo-example-1' ? WORK_ORDER : null),
        listWorkOrdersByProject: async () => [WORK_ORDER],
      },
      attemptRepo: {
        listAttemptsByWorkOrder: async () => [attempt],
        listAllAttempts: async () => [attempt],
      },
      hosts: [],
      nowIso: () => NOW,
      laneRunJournal: { listForRun: async () => entries },
      runId: RUN_ID,
      sameModelFamily: (left, right) => left === right,
    });
    const result = await preview.execute({
      projectId: 'project-example-1',
      role: 'first-pass',
      workOrderId: 'wo-example-1',
      nowIso: NOW,
    });
    expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1 });
    expect(result.outcome === 'selected' && result.seat.id).toBe('fp-2');
    // Same instant, same seat: the preview's seat index is the fact's.
    expect(result.outcome === 'selected' && result.seatIndex).toBe(seatFact.ok ? seatFact.seatIndex : -1);
  });

  it('the derived seat passes over a spent budget and keeps a recorded advance', () => {
    const attempt = attemptFixture({ state: 'collected', stopReason: 'none' });
    const record = runRecord();
    const dispatchKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const historyEntries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, dispatchKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', NOW),
    ];
    expect(implementerSeatOf(record, 'running', historyEntries, [attempt], (l, r) => l === r, [], [], ['fp-2'])).toEqual({
      ok: true,
      seatIndex: 0,
    });
    const advanceKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const advanceEntries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, advanceKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, advanceKey, 'refused', 'runner-refused', NOW, 'next-seat-rate-limited-1'),
    ];
    expect(implementerSeatOf(record, 'seat-failed', advanceEntries, [attempt], (l, r) => l === r, [], [], ['fp-2'])).toEqual({
      ok: true,
      seatIndex: 1,
    });
  });

  it('the derived seat is used when every seat is over budget', () => {
    const attempt = attemptFixture({ state: 'collected', stopReason: 'none' });
    const dispatchKey = stepKey({ round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null });
    const entries = [
      laneRunIntentEntry(ENTRY_MINT(), RUN_ID, dispatchKey, attempt.id, NOW),
      laneRunResultEntry(ENTRY_MINT(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', NOW),
    ];
    const withoutBudget = implementerSeatOf(runRecord(), 'running', entries, [attempt], (l, r) => l === r);
    expect(withoutBudget).toEqual({ ok: true, seatIndex: 1 });
    expect(implementerSeatOf(runRecord(), 'running', entries, [attempt], (l, r) => l === r, [], [], ['fp-1', 'fp-2'])).toEqual(
      withoutBudget,
    );
  });

  it('an unreadable budget leaves the derived seat as it was', async () => {
    const running = attemptFixture({ state: 'running', sessionId: 'session-example-1' });
    const harness = await makeHarness(runRecord(), [running]);
    await conduct(harness, 'running', NOW);
    await dispatchIntentAndResult(harness, 0, 0, 1, NOW);
    harness.setReconcileAnswer(
      cancelledAnswer(attemptFixture({ state: 'cancelled', sessionId: null, stopReason: 'rate-limited' }), 'rate-limited'),
    );
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    const useCase = new AdvanceLaneRunUseCase({
      ...harness.deps,
      budgetResting: async () => {
        throw new Error('example budget read failure');
      },
    });
    const prepared = await useCase.advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(prepared).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: stepKey({ round: 0, step: 'prepare', seatIndex: 1, attemptOrdinal: 2, head12: null }),
      result: 'completed',
      reasonCode: 'prepared',
    });
  });
});

describe('normalized fix-round collect refusal and refused fix prepare (CDR1a)', () => {
  const FIX_ATTEMPT = attemptFixture({
    id: 'attempt-example-2',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: 'attempt-example-1',
    state: 'ended',
    sessionId: 'session-example-1',
  });
  const CLEAN = { uncommittedPaths: [], untrackedPaths: [] };
  type Inspect = (request: unknown) => Promise<unknown>;

  async function refusedCollectHarness(
    state: 'collecting' | 'fixing',
    reasonCode: LaneRunResultReasonCode,
    round = 1,
    options: {
      readonly round0?: Partial<AttemptRecord>;
      readonly beforeFixRound?: (harness: Harness) => Promise<void>;
    } = {},
  ): Promise<Harness> {
    // The latest attempt is the one of `round`: attempt `round + 1`, each fix attempt chained to its prior.
    const ordinal = round + 1;
    const attempts = [attemptFixture({ state: 'ended', ...options.round0 })];
    for (let next = 2; next <= ordinal; next += 1) {
      attempts.push({ ...FIX_ATTEMPT, id: 'attempt-example-' + next, fixNumber: next - 1, priorAttemptId: 'attempt-example-' + (next - 1) });
    }
    const attemptIds = attempts.map((attempt) => attempt.id);
    const harness = await makeHarness(runRecord({ round, attemptIds }), attempts);
    await conduct(harness, state, NOW);
    await options.beforeFixRound?.(harness);
    await dispatchIntentAndResult(harness, round, 0, ordinal, NOW);
    const key = stepKey({ round, step: 'collect', seatIndex: 0, attemptOrdinal: ordinal, head12: null });
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'refused', reasonCode, NOW);
    return harness;
  }

  function advanceWithInspect(harness: Harness, inspect: Inspect | null) {
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      ...(inspect === null ? {} : { worktreeInspect: { inspectWorktree: inspect as never } }),
    };
    return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
  }

  const PARKED_COLLECT = { outcome: 'parked', reason: 'step-refused', qualifier: 'collect' } as const;

  it.each(['edit-only-diff-findings', 'edits-outside-owned-paths', 'staged-content-findings'] as const)(
    'a normalized %s refusal with a clean worktree enters fixing',
    async (reasonCode) => {
      const harness = await refusedCollectHarness('collecting', reasonCode);
      const requests: unknown[] = [];
      const result = await advanceWithInspect(harness, async (request) => {
        requests.push(request);
        return CLEAN;
      });
      expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
      expect(requests).toEqual([
        {
          worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
          baseCommit: COMMIT,
          expectedArtifactPaths: [],
          recordedHost: CONDUCTED_RUNNER,
        },
      ]);
    },
  );

  it('a normalized refusal with an uncommitted or untracked path parks step-refused collect', async () => {
    for (const dirty of [
      { uncommittedPaths: ['a.ts'], untrackedPaths: [] },
      { uncommittedPaths: [], untrackedPaths: ['b.ts'] },
    ]) {
      const harness = await refusedCollectHarness('collecting', 'edit-only-diff-findings');
      expect(await advanceWithInspect(harness, async () => dirty)).toEqual(PARKED_COLLECT);
    }
  });

  it('a normalized refusal never reads clean from a missing, throwing or malformed worktreeInspect', async () => {
    const answers: Array<Inspect | null> = [
      null,
      async () => {
        throw new Error('boom');
      },
      async () => null,
      async () => 'clean',
      async () => ({ uncommittedPaths: 'none', untrackedPaths: [] }),
      async () => ({ uncommittedPaths: [] }),
    ];
    for (const inspect of answers) {
      const harness = await refusedCollectHarness('collecting', 'edit-only-diff-findings');
      expect(await advanceWithInspect(harness, inspect)).toEqual(PARKED_COLLECT);
    }
  });

  it('a normalized refusal never reads clean when the response property reads throw', async () => {
    // A throwing getter on the response properties, and a hostile proxy whose
    // own `length` access throws: both must fail closed, not reject.
    const throwingGetter: Record<string, unknown> = {};
    Object.defineProperty(throwingGetter, 'uncommittedPaths', {
      get() {
        throw new Error('uncommittedPaths getter');
      },
      enumerable: true,
    });
    const throwingLength = {
      get uncommittedPaths(): unknown {
        return new Proxy([], { get: (_target, key) => { if (key === 'length') throw new Error('length getter'); return 0; } });
      },
      untrackedPaths: [],
    };
    const hostileProxy = new Proxy({}, {
      get: () => {
        throw new Error('hostile get trap');
      },
    });
    // A proxy over a non-empty list whose `get` trap reports `length` 0: the
    // dirty path must still be seen.
    const lyingGet = { get: (_target: unknown, key: PropertyKey): unknown => (key === 'length' ? 0 : undefined) };
    const lyingUncommitted = {
      uncommittedPaths: new Proxy(['leftover.ts'], lyingGet),
      untrackedPaths: [],
    };
    const lyingUntracked = {
      uncommittedPaths: [],
      untrackedPaths: new Proxy(['leftover.ts'], lyingGet),
    };
    const answers = [
      async () => throwingGetter,
      async () => throwingLength,
      async () => hostileProxy,
      async () => lyingUncommitted,
      async () => lyingUntracked,
    ];
    for (const inspect of answers) {
      const harness = await refusedCollectHarness('collecting', 'edit-only-diff-findings');
      expect(await advanceWithInspect(harness, inspect)).toEqual(PARKED_COLLECT);
    }
  });

  it('a normalized refusal whose attempt records no host never reads clean', async () => {
    const harness = await refusedCollectHarness('collecting', 'edit-only-diff-findings');
    await harness.attemptRepo.saveAttempt({ ...FIX_ATTEMPT, runner: null, revision: 1 });
    let reads = 0;
    const result = await advanceWithInspect(harness, async () => {
      reads += 1;
      return CLEAN;
    });
    expect(result).toEqual(PARKED_COLLECT);
    expect(reads).toBe(0);
  });

  it('a non-normalized collect refusal parks without reading the worktree', async () => {
    for (const reasonCode of ['collect-refused', 'edit-only-refused', 'no-completion-receipt'] as const) {
      const harness = await refusedCollectHarness('collecting', reasonCode);
      let reads = 0;
      const result = await advanceWithInspect(harness, async () => {
        reads += 1;
        return CLEAN;
      });
      expect(result).toEqual(PARKED_COLLECT);
      expect(reads).toBe(0);
    }
  });

  it('a normalized refusal at round 2 parks blocker-after-round-2 and at round 0 with a clean worktree enters fixing', async () => {
    const round2 = await refusedCollectHarness('collecting', 'edit-only-diff-findings', 2);
    expect(await advanceWithInspect(round2, async () => CLEAN)).toEqual({
      outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null,
    });
    const round0 = await refusedCollectHarness('collecting', 'edit-only-diff-findings', 0);
    let reads = 0;
    expect(await advanceWithInspect(round0, async () => {
      reads += 1;
      return CLEAN;
    })).not.toEqual(PARKED_COLLECT);
    expect(reads).toBe(1);
  });

  it('after the normalized refusal entered fixing, the ended round-1 attempt no longer waits prior-not-ended', async () => {
    const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings');
    const result = await advanceWithInspect(harness, async () => CLEAN);
    expect(result).not.toEqual({ outcome: 'waiting', reason: 'prior-not-ended' });
    expect(result.outcome).not.toBe('parked');
  });

  it('an ended round-1 attempt without a normalized refusal still waits prior-not-ended in fixing', async () => {
    const harness = await refusedCollectHarness('fixing', 'collect-refused');
    expect(await advanceWithInspect(harness, async () => CLEAN)).toEqual({
      outcome: 'waiting', reason: 'prior-not-ended',
    });
  });

  it('a refused round-2 prepare parks step-refused prepare instead of waiting prior-not-ended', async () => {
    const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings');
    const key = stepKey({ round: 2, step: 'prepare', seatIndex: 0, attemptOrdinal: 3, head12: null });
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'refused', 'prepare-refused', NOW);
    expect(await advanceWithInspect(harness, async () => CLEAN)).toEqual({
      outcome: 'parked', reason: 'step-refused', qualifier: 'prepare',
    });
  });

  describe('round-2 fix preparation from a normalized collect refusal (CDR1b2)', () => {
    const FULL_MANIFEST_JSON = JSON.stringify({
      workOrderId: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'example/repo',
      baseCommit: COMMIT,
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
    const COLLECTED_ROUND0: Partial<AttemptRecord> = {
      state: 'collected',
      briefDigest: digestFor(FULL_MANIFEST_JSON),
      briefPackagePath: '.lane/brief-package',
      artifacts: { headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present' },
    };
    const NORMALIZED_REASONS = ['edit-only-diff-findings', 'edits-outside-owned-paths', 'staged-content-findings'] as const;

    interface FixWiring {
      readonly deps: AdvanceLaneRunDependencies;
      readonly fixRequests: PrepareFixAttemptRequest[];
      readonly briefRequests: PrepareBriefPackageUseCaseRequest[];
    }

    function wireFixPrepare(
      harness: Harness,
      omit: ReadonlyArray<'prepareFixAttempt' | 'reviewRequest' | 'prepareBrief'> = [],
    ): FixWiring {
      const fixRequests: PrepareFixAttemptRequest[] = [];
      const briefRequests: PrepareBriefPackageUseCaseRequest[] = [];
      const wired: AdvanceLaneRunDependencies = {
        ...harness.deps,
        artifactPort: {
          ...harness.deps.artifactPort,
          readBriefManifest: async () => FULL_MANIFEST_JSON,
          readBriefFile: async () => PROSE,
        },
        worktreeInspect: { inspectWorktree: (async () => CLEAN) as never },
        reviewRequest: {
          requestReview: (async () => ({ outcome: 'unavailable', reason: 'unused' })) as never,
          findReviewReceipt: (async () => ({ outcome: 'not-found' })) as never,
          findLatestReceiptOfKind: (async () => ({ outcome: 'not-found' })) as never,
        },
        prepareFixAttempt: freezingFixPort(async (request) => {
          fixRequests.push(request);
          const attempt = attemptFixture({
            id: request.fixAttemptId,
            kind: 'fix',
            fixNumber: 2,
            priorAttemptId: request.priorAttemptId,
            briefDigest: request.briefDigest ?? null,
            briefPackagePath: request.briefPackagePath ?? null,
          });
          await harness.attemptRepo.saveAttempt(attempt);
          return { outcome: 'prepared', attempt };
        }),
        prepareBrief: {
          prepareBriefPackage: async (request) => {
            briefRequests.push(request);
            return {
              outcome: 'prepared',
              prepared: {
                attemptId: (request as PrepareBriefPackageUseCaseRequest).attemptId ?? '',
                briefDigest: simpleDeterministicHexDigest(request.proseMarkdown + '\n' + FULL_MANIFEST_JSON),
                prosePath: '.lane/brief.md',
                manifestPath: '.lane/brief-manifest.json',
                selectedKnowledgeVersions: [],
              },
            };
          },
          previewBriefPackage: async () => {
            throw new Error('previewBriefPackage is not used by a fix round');
          },
        },
      };
      const { prepareFixAttempt, reviewRequest, prepareBrief, ...rest } = wired;
      const deps: AdvanceLaneRunDependencies = {
        ...rest,
        ...(omit.includes('prepareFixAttempt') ? {} : { prepareFixAttempt }),
        ...(omit.includes('reviewRequest') ? {} : { reviewRequest }),
        ...(omit.includes('prepareBrief') ? {} : { prepareBrief }),
      };
      return { deps, fixRequests, briefRequests };
    }

    function advanceWith(deps: AdvanceLaneRunDependencies) {
      return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso: LATER,
      });
    }

    it.each(NORMALIZED_REASONS)(
      'a normalized %s refusal prepares the round-2 fix attempt with a gate handover',
      async (reasonCode) => {
        const harness = await refusedCollectHarness('fixing', reasonCode, 1, { round0: COLLECTED_ROUND0 });
        const wiring = wireFixPrepare(harness);
        const result = await advanceWith(wiring.deps);
        expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
        expect(wiring.briefRequests).toHaveLength(1);
        expect(wiring.briefRequests[0]?.proseMarkdown).toContain('[gate] ' + reasonCode);
        expect(wiring.fixRequests).toHaveLength(1);
        expect(wiring.fixRequests[0]).toMatchObject({ priorAttemptId: 'attempt-example-1' });
        const record = await harness.runRepo.get(RUN_ID);
        expect(record?.attemptIds).toEqual([
          'attempt-example-1',
          'attempt-example-2',
          wiring.fixRequests[0]?.fixAttemptId,
        ]);
      },
    );

    it('round-0 edit-only-diff-findings advances into fixing and prepares round 1 with findings in the handover', async () => {
      const harness = await refusedCollectHarness('collecting', 'edit-only-diff-findings', 0, {
        round0: { briefDigest: digestFor(FULL_MANIFEST_JSON), briefPackagePath: '.lane/brief-package' },
      });
      const wiring = wireFixPrepare(harness, ['prepareFixAttempt']);
      const useCase = new PrepareFixAttemptUseCase({
        attemptRepo: harness.attemptRepo,
        runRepo: harness.runRepo,
        runJournal: harness.runJournal,
      });
      const deps: AdvanceLaneRunDependencies = {
        ...wiring.deps,
        prepareFixAttempt: freezingFixPort(async (request) => {
          wiring.fixRequests.push(request);
          return useCase.prepareFixAttempt(request);
        }),
      };
      expect(await advanceWith(deps)).toEqual({ outcome: 'entered', state: 'fixing' });
      const result = await advanceWith(deps);
      expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      expect(wiring.briefRequests).toHaveLength(1);
      expect(wiring.briefRequests[0]?.proseMarkdown).toContain('[gate] edit-only-diff-findings');
      expect(wiring.briefRequests[0]?.proseMarkdown).toContain('at ' + COMMIT.slice(0, 12) + ' holds the previous attempt');
      expect(wiring.fixRequests).toHaveLength(1);
      expect(wiring.fixRequests[0]).toMatchObject({ priorAttemptId: 'attempt-example-1' });
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.attemptIds).toEqual(['attempt-example-1', wiring.fixRequests[0]?.fixAttemptId]);
    });

    it('r0 and r1 both refused -> round-2 priorAttemptId is the round-1 fix', async () => {
      // The round-1 fix attempt itself ended with a normalized collect
      // refusal: no artifacts, and its on-disk handover is what round 2
      // prepares from, so its recorded digest names the handover prose.
      const handoverProse =
        '# a handover\n\n<!-- fleet:original-brief -->\n\n' +
        '## Original brief (task reference; the numbered items above take priority)\n\n# Task\n\nDo it.\n';
      const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings', 1, {
        beforeFixRound: async (h) => {
          await h.attemptRepo.saveAttempt({
            ...attemptFixture({
              id: 'attempt-example-2',
              kind: 'fix',
              fixNumber: 1,
              priorAttemptId: 'attempt-example-1',
              state: 'ended',
              sessionId: 'session-example-1',
            }),
            briefDigest: simpleDeterministicHexDigest(handoverProse + '\n' + FULL_MANIFEST_JSON),
            revision: 1,
          });
          const round0Key = stepKey({ round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 1, head12: null });
          await appendIntent(h, round0Key, null, NOW);
          await appendResult(h, round0Key, 'refused', 'edit-only-diff-findings', NOW);
        },
      });
      const wiring = wireFixPrepare(harness);
      const deps: AdvanceLaneRunDependencies = {
        ...wiring.deps,
        artifactPort: {
          ...wiring.deps.artifactPort,
          readBriefFile: (async () => handoverProse) as never,
        },
      };
      const result = await advanceWith(deps);
      expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      expect(wiring.fixRequests).toHaveLength(1);
      expect(wiring.fixRequests[0]).toMatchObject({ priorAttemptId: 'attempt-example-2' });
    });

    it('round-0 ended prior without normalized collect refusal is refused by PrepareFixAttemptUseCase', async () => {
      const harness = await refusedCollectHarness('collecting', 'collect-refused', 0);
      const useCase = new PrepareFixAttemptUseCase({
        attemptRepo: harness.attemptRepo,
        runRepo: harness.runRepo,
        runJournal: harness.runJournal,
      });
      expect(await useCase.prepareFixAttempt({
        fixAttemptId: 'attempt-example-2',
        workOrderId: 'wo-example-1',
        priorAttemptId: 'attempt-example-1',
        numberedFixes: ['fix-example-1'],
        nowIso: LATER,
      })).toEqual({
        outcome: 'refused',
        reason: 'Prior attempt attempt-example-1 is ended; a fix attempt starts only after it is collected or cancelled',
      });
    });

    it('performFixPrepare refuses when round-0 attempt has no normalized collect refusal', async () => {
      const harness = await refusedCollectHarness('fixing', 'collect-refused', 0, {
        round0: { briefDigest: digestFor(FULL_MANIFEST_JSON), briefPackagePath: '.lane/brief-package' },
      });
      const wiring = wireFixPrepare(harness);
      const ctx: AdvanceStepContext = { deps: wiring.deps };
      const request: AdvanceLaneRunRequest = {
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso: LATER,
      };
      const key = stepKey({ round: 2, step: 'prepare', seatIndex: 0, attemptOrdinal: 3, head12: null });
      const decision = { kind: 'act' as const, step: 'prepare' as const, key, round: 2, seatIndex: 0, head12: null, retry: null };
      const refuse = async (code: LaneRunResultReasonCode, detail: string | null = null) => {
        expect(await appendRunIntent(ctx, request, key, null)).toBeNull();
        expect(await appendRunResult(ctx, request, key, 'refused', code, detail)).toBeNull();
        return {
          outcome: 'acted' as const,
          step: decision.step,
          key,
          result: 'refused' as const,
          reasonCode: code,
          ...(detail === null ? {} : { detail }),
        };
      };
      const record = await harness.runRepo.get(RUN_ID);
      const attemptRecords = await Promise.all(
        (record?.attemptIds ?? []).map((id) => harness.attemptRepo.findAttemptById(id)),
      );
      const gathered = {
        facts: { state: 'fixing' },
        attemptRecords,
        latestAttempt: attemptRecords[attemptRecords.length - 1] ?? null,
      } as unknown as GatheredLaneRunFacts;
      expect(await performFixPrepare(ctx, record!, gathered, decision, request, refuse)).toEqual({
        outcome: 'acted',
        step: 'prepare',
        key,
        result: 'refused',
        reasonCode: 'no-frozen-brief',
      });
      expect(wiring.briefRequests).toEqual([]);
      expect(wiring.fixRequests).toEqual([]);
    });

    it('a round-1 normalized collect refusal is the source even after a stale round-0 review-failed', async () => {
      const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings', 1, {
        round0: COLLECTED_ROUND0,
        beforeFixRound: async (seeded) => {
          const key = stepKey({ round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
          await appendIntent(seeded, key, 'review-stale', NOW);
          await appendResult(seeded, key, 'refused', 'review-failed', NOW);
        },
      });
      const wiring = wireFixPrepare(harness);
      const result = await advanceWith(wiring.deps);
      expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      expect(wiring.briefRequests).toHaveLength(1);
      expect(wiring.briefRequests[0]?.proseMarkdown).toContain('[gate] edit-only-diff-findings');
    });

    it('wires the real PrepareFixAttemptUseCase end to end for the round-2 fix prepare', async () => {
      const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings', 1, { round0: COLLECTED_ROUND0 });
      // The seeded round-1 fix attempt stays `ended`: the real use case excuses
      // it through the normalized-refusal journal path (CDR1b1), no hand-saved state.
      const wiring = wireFixPrepare(harness);
      const deps: AdvanceLaneRunDependencies = {
        ...wiring.deps,
        prepareFixAttempt: new PrepareFixAttemptUseCase({
          attemptRepo: harness.attemptRepo,
          runRepo: harness.runRepo,
          runJournal: harness.runJournal,
        }),
      };
      const result = await advanceWith(deps);
      expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
      expect(wiring.briefRequests).toHaveLength(1);
      expect(wiring.briefRequests[0]?.proseMarkdown).toContain('[gate] edit-only-diff-findings');
      const record = await harness.runRepo.get(RUN_ID);
      const fixAttemptId = record?.attemptIds[2];
      expect(typeof fixAttemptId).toBe('string');
      expect(record?.attemptIds).toHaveLength(3);
      // The real use case persists the fix attempt itself: chained to the
      // collected round-0 prior (the refused round-1 attempt carries no
      // artifacts), with the digest the brief placement froze.
      const saved = await harness.attemptRepo.findAttemptById(fixAttemptId!);
      expect(saved).toMatchObject({
        id: fixAttemptId,
        kind: 'fix',
        priorAttemptId: 'attempt-example-1',
        workOrderId: 'wo-example-1',
        state: 'intent-recorded',
        briefDigest: simpleDeterministicHexDigest(
          wiring.briefRequests[0]!.proseMarkdown + '\n' + FULL_MANIFEST_JSON,
        ),
        briefPackagePath: '.lane/brief.md',
      });
      // Round 2 receives fixNumber 2: the use case computes it as 1 + the highest
      // fixNumber among the run's existing attempts (1 from the refused round-1
      // attempt), even though the chained prior is the round-0 attempt (fixNumber 0).
      expect(saved?.fixNumber).toBe(2);
      expect(wiring.fixRequests).toEqual([]);
    });

    it.each(['collect-refused', 'edit-only-refused', 'no-completion-receipt'] as const)(
      'a non-normalized %s collect refusal is no fix source and refuses prepare-no-failure-source',
      async (reasonCode) => {
        const harness = await refusedCollectHarness('fixing', reasonCode, 1, { round0: COLLECTED_ROUND0 });
        const wiring = wireFixPrepare(harness);
        const ctx: AdvanceStepContext = { deps: wiring.deps };
        const request: AdvanceLaneRunRequest = {
          runId: RUN_ID,
          lease: { holderId: HOLDER, fence: 1 },
          halted: false,
          nowIso: LATER,
        };
        const key = stepKey({ round: 2, step: 'prepare', seatIndex: 0, attemptOrdinal: 3, head12: null });
        const decision = { kind: 'act' as const, step: 'prepare' as const, key, round: 2, seatIndex: 0, head12: null, retry: null };
        const refuse = async (code: LaneRunResultReasonCode, detail: string | null = null) => {
          expect(await appendRunIntent(ctx, request, key, null)).toBeNull();
          expect(await appendRunResult(ctx, request, key, 'refused', code, detail)).toBeNull();
          return {
            outcome: 'acted' as const,
            step: decision.step,
            key,
            result: 'refused' as const,
            reasonCode: code,
            ...(detail === null ? {} : { detail }),
          };
        };
        const record = await harness.runRepo.get(RUN_ID);
        const attemptRecords = await Promise.all(
          (record?.attemptIds ?? []).map((id) => harness.attemptRepo.findAttemptById(id)),
        );
        const gathered = {
          facts: { state: 'fixing' },
          attemptRecords,
          latestAttempt: attemptRecords[attemptRecords.length - 1] ?? null,
        } as unknown as GatheredLaneRunFacts;
        const result = await performFixPrepare(ctx, record!, gathered, decision, request, refuse);
        expect(result).toEqual({
          outcome: 'acted',
          step: 'prepare',
          key,
          result: 'refused',
          reasonCode: 'prepare-refused',
          detail: 'prepare-no-failure-source',
        });
        expect(wiring.briefRequests).toEqual([]);
        expect(wiring.fixRequests).toEqual([]);
      },
    );

    it('a fix attempt whose own collect was normalized-refused becomes the prior and refuses on digest mismatch', async () => {
      // With no kind filter, the ended round-1 fix attempt whose own collect
      // was normalized-refused is the fallback prior even when no attempt
      // carries artifacts; here its recorded digest names a different prose
      // than the on-disk brief, so the prepare refuses at digest trust.
      const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings');
      const wiring = wireFixPrepare(harness);
      const result = await advanceWith(wiring.deps);
      expect(result).toMatchObject({
        outcome: 'acted',
        step: 'prepare',
        result: 'refused',
        reasonCode: 'prepare-refused',
        detail: 'prepare-brief-digest-mismatch',
      });
      expect(wiring.fixRequests).toEqual([]);
    });

    it.each(['prepareFixAttempt', 'reviewRequest', 'prepareBrief'] as const)(
      'an unwired %s port returns not-wired before anything is journalled',
      async (port) => {
        const harness = await refusedCollectHarness('fixing', 'edit-only-diff-findings', 1, { round0: COLLECTED_ROUND0 });
        const before = (await harness.runJournal.listForRun(RUN_ID)).length;
        const wiring = wireFixPrepare(harness, [port]);
        expect(await advanceWith(wiring.deps)).toEqual({ outcome: 'not-wired', step: 'prepare' });
        expect((await harness.runJournal.listForRun(RUN_ID)).length).toBe(before);
      },
    );
  });
});
