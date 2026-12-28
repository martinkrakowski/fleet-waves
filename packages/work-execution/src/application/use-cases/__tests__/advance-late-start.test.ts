/**
 * A waiting run and the late result of its start: the fact gathering asks an
 * optional reader about a `reconciling` attempt without a session, and
 * reconciles it only when the result is definite. The reconcile and the decider
 * are the real ones; the stores are in memory and the runner is a fake.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { ReconcileAttemptRequest } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import type {
  ExecutionRunnerPort,
  RunnerSessionStatus,
  WorktreeRunState,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ReconcileAttemptUseCase } from '../ReconcileAttemptUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const WORK_ORDER_ID = 'wo-example-1';
const COMMIT = 'a'.repeat(40);
const NOW = '2026-10-27T10:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const PASSES = 3;

const LANE_RUNNING = { outcome: 'waiting', reason: 'lane-running' };
const STARTED = { outcome: 'started', sessionId: 'session-late' };

/** The runner record the attempt stored at its dispatch: the lane the answer must name. */
const RECORDED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: 'model-example-1',
  variant: null,
};

type LateStartReader = NonNullable<AdvanceLaneRunDependencies['readLateStart']>;

const ACTIVE: RunnerSessionStatus = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'active',
  completionReceipt: null,
  artifactsCollected: false,
};

/** An attempt whose start ended uncertain: `reconciling`, no session. */
function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'reconciling',
    outcome: null,
    briefDigest: 'digest-example',
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: null,
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [],
      review: [],
    },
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
    dispatchedTimeLimitSeconds: 3600,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

interface HarnessOptions {
  readonly attempt?: Partial<AttemptRecord>;
  /** What the reader answers; an `Error` is thrown. Left out: no reader is wired. */
  readonly late?: { readonly answer: unknown };
  readonly worktree?: WorktreeRunState;
  /** Whether the attempt's journal holds the uncertain dispatch entry (default: it does). */
  readonly uncertainDispatch?: boolean;
}

async function makeHarness(options: HarnessOptions) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();

  const run = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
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
  });
  if (!run.success) {
    throw new Error('fixture must be a valid run record');
  }
  expect((await runRepo.create(run.value.toRecord())).outcome).toBe('saved');
  const leased = await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(attemptFixture(options.attempt));
  if (options.uncertainDispatch !== false) {
    await executionJournal.appendJournalEntry({
      id: 'entry-dispatch',
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      action: 'dispatch',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'uncertain',
      sessionId: null,
      detail: 'the runner call did not answer',
    });
  }
  await executionJournal.saveCapacityReservation({
    id: 'reservation-example-1',
    attemptId: ATTEMPT_ID,
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });

  const readerOf = (asked: AttemptRecord[]): LateStartReader => async (attempt) => {
    asked.push(attempt);
    const answer = options.late?.answer;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer as Awaited<ReturnType<LateStartReader>>;
  };
  // The reconcile has a reader of its own, so `asked` counts the fact gathering alone.
  const asked: AttemptRecord[] = [];
  const reconcile = new ReconcileAttemptUseCase({
    attemptRepo,
    journal: executionJournal,
    runner: {
      inspectSession: async () => ACTIVE,
      inspectWorktreeRun: async () => options.worktree ?? { state: 'idle' },
    } as unknown as ExecutionRunnerPort,
    ...(options.late === undefined ? {} : { readLateStart: readerOf([]) }),
  });
  const reconcileCalls: ReconcileAttemptRequest[] = [];
  let ulids = 0;
  const newUlid = (): string => '01JB00000000000000000000' + String(ulids++).padStart(2, '0');
  const useCase = new AdvanceLaneRunUseCase({
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => null,
      readBriefFile: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
    },
    reconcileAttempt: {
      reconcileAttempt: async (request) => {
        reconcileCalls.push(request);
        return reconcile.reconcileAttempt(request);
      },
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid,
    ...(options.late === undefined ? {} : { readLateStart: readerOf(asked) }),
  });
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, 'running', NOW));

  return {
    asked,
    reconcileCalls,
    /** The reconcile use case of the harness, for a test that calls it directly. */
    reconcile,
    /** One pass of the run, `minute` minutes after its start. */
    pass: (minute: number) =>
      useCase.advanceLaneRun({
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso: minuteIso(minute),
      }),
    /** Everything a pass could have written. */
    stored: async () => ({
      run: await runRepo.get(RUN_ID),
      runEntries: await runJournal.listForRun(RUN_ID),
      attempt: await attemptRepo.findAttemptById(ATTEMPT_ID),
      attemptEntries: await executionJournal.listJournalEntriesForAttempt(ATTEMPT_ID),
      reservations: await executionJournal.listActiveReservations(),
    }),
  };
}

function minuteIso(minute: number): string {
  return new Date(Date.parse(NOW) + minute * 60_000).toISOString();
}

/** An answer whose own `outcome` is an enumerable getter that throws. */
function answerWithThrowingGetter(): unknown {
  return Object.defineProperty({}, 'outcome', {
    enumerable: true,
    get() {
      throw new Error('the outcome getter failed');
    },
  });
}

/** A valid start behind a proxy whose descriptor trap throws. */
function proxyWhoseDescriptorsThrow(): unknown {
  return new Proxy(
    { ...STARTED },
    {
      getOwnPropertyDescriptor(): never {
        throw new Error('the descriptor trap refused');
      },
    },
  );
}

/** An array with a hole: length 1, no element at index 0. */
function sparseAnswer(): unknown {
  return new Array(1);
}

/** Several passes that each wait on the running lane, reconcile nothing and write nothing. */
async function expectUntouchedWait(harness: Awaited<ReturnType<typeof makeHarness>>, name: string): Promise<void> {
  const before = await harness.stored();
  for (let minute = 1; minute <= PASSES; minute += 1) {
    expect(await harness.pass(minute), name).toEqual(LANE_RUNNING);
  }
  expect(harness.reconcileCalls, name).toEqual([]);
  expect(await harness.stored(), name).toEqual(before);
}

describe('a waiting run and the late result of its start', () => {
  it('does not reconcile while there is no definite result', async () => {
    const answers: ReadonlyArray<readonly [string, unknown]> = [
      ['a reader that throws', new Error('the reader failed')],
      ['no result', null],
      ['an undefined result', undefined],
      ['an unknown start', { outcome: 'unknown', reason: 'no answer in time' }],
      ['a blocked start', { outcome: 'blocked', reason: 'the worktree holds a lane' }],
      ['a missing outcome', { sessionId: 'session-late', reason: 'none' }],
      ['a null outcome', { outcome: null, sessionId: 'session-late' }],
      ['an outcome of another type', { outcome: ['started'], sessionId: 'session-late' }],
      ['an outcome named like a reserved key', { outcome: 'constructor', reason: 'none' }],
      ['an array-like object', { length: 1, 0: STARTED }],
      ['a start without a session id', { outcome: 'started' }],
      ['a start with an empty session id', { outcome: 'started', sessionId: '' }],
      ['a refusal without a reason', { outcome: 'refused' }],
      ['an unavailable runner with a reason of another type', { outcome: 'runner-unavailable', reason: 7 }],
      ['a hostile answer with a throwing getter', answerWithThrowingGetter()],
      ['a hostile answer behind a throwing proxy', proxyWhoseDescriptorsThrow()],
      ['a sparse array answer', sparseAnswer()],
    ];
    for (const [name, answer] of answers) {
      // A reconcile of an unreadable worktree journals an entry, so a needless one would show in the stores too.
      const harness = await makeHarness({
        late: { answer },
        worktree: { state: 'unknown', reason: 'the worktree could not be read' },
      });
      await expectUntouchedWait(harness, name);
      expect(harness.asked, name).toHaveLength(PASSES);
    }
  });

  it('never asks for a dispatching attempt or one with a session', async () => {
    const attempts: ReadonlyArray<Partial<AttemptRecord>> = [
      { state: 'dispatching' },
      { state: 'running', sessionId: 'session-example-1' },
      { state: 'reconciling', sessionId: 'session-example-1' },
    ];
    for (const attempt of attempts) {
      const harness = await makeHarness({ attempt, late: { answer: STARTED } });
      await harness.pass(1);
      expect(harness.asked, JSON.stringify(attempt)).toEqual([]);
      expect(harness.reconcileCalls, JSON.stringify(attempt)).toHaveLength(attempt.sessionId === undefined ? 0 : 1);
    }
  });

  it('never asks for a running attempt without a session and leaves it waiting', async () => {
    const harness = await makeHarness({ attempt: { state: 'running' }, late: { answer: STARTED } });
    await expectUntouchedWait(harness, 'running without a session');
    expect(harness.asked).toEqual([]);
  });

  it('reconciles once when the late result says started and the run goes on', async () => {
    // A further field of the answer is ignored.
    const harness = await makeHarness({ late: { answer: { ...STARTED, further: 'ignored' } } });
    const { attempt: waiting } = await harness.stored();

    expect(await harness.pass(1)).toEqual(LANE_RUNNING);
    expect(harness.asked).toEqual([waiting]);
    expect(harness.reconcileCalls).toEqual([{ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) }]);
    const { attempt, run, runEntries, reservations } = await harness.stored();
    expect(attempt).toMatchObject({ state: 'running', sessionId: 'session-late' });
    expect(run?.parked).toBeNull();
    expect(runEntries).toHaveLength(1);
    expect(reservations).toHaveLength(1);

    // From here on it is an attempt with a session: the reader is not asked again.
    expect(await harness.pass(2)).toEqual(LANE_RUNNING);
    expect(harness.asked).toHaveLength(1);
  });

  it('enters seat-failed after a late refusal', async () => {
    for (const outcome of ['refused', 'runner-unavailable']) {
      const harness = await makeHarness({ late: { answer: { outcome, reason: 'the lane never started' } } });

      expect(await harness.pass(1), outcome).toEqual({ outcome: 'entered', state: 'seat-failed' });
      expect(harness.reconcileCalls, outcome).toHaveLength(1);
      const { attempt, reservations } = await harness.stored();
      expect(attempt, outcome).toMatchObject({ state: 'cancelled', sessionId: null });
      expect(reservations, outcome).toEqual([]);
    }
  });

  it('changes nothing without a reader', async () => {
    const harness = await makeHarness({
      worktree: { state: 'unknown', reason: 'the worktree could not be read' },
    });
    await expectUntouchedWait(harness, 'no reader');
  });

  it('still reconciles an attempt with a session on every pass', async () => {
    for (const state of ['running', 'reconciling'] as const) {
      for (const late of [undefined, { answer: null }]) {
        const harness = await makeHarness({
          attempt: { state, sessionId: 'session-example-1' },
          ...(late === undefined ? {} : { late }),
        });
        for (let minute = 1; minute <= PASSES; minute += 1) {
          expect(await harness.pass(minute), state).toEqual(LANE_RUNNING);
        }
        expect(harness.reconcileCalls, state).toEqual(
          [1, 2, 3].map((minute) => ({ attemptId: ATTEMPT_ID, nowIso: minuteIso(minute) })),
        );
      }
    }
  });

  it('rejects a late-start answer naming another host in both facts and reconcile', async () => {
    const harness = await makeHarness({
      attempt: { runner: RECORDED_RUNNER },
      late: { answer: { ...STARTED, runner: { ...RECORDED_RUNNER, host: 'other-host' } } },
    });

    // The worktree is idle, so an accepted answer would settle the attempt.
    await expectUntouchedWait(harness, 'facts');
    const result = await harness.reconcile.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) });
    expect(result.outcome, 'reconcile').toBe('unknown');
    const { attempt } = await harness.stored();
    expect(attempt, 'reconcile').toMatchObject({ state: 'reconciling', sessionId: null });
  });

  it('rejects a late-start answer with a bad runner record in both facts and reconcile', async () => {
    const harness = await makeHarness({
      attempt: { runner: RECORDED_RUNNER },
      late: { answer: { ...STARTED, runner: { kind: 'invalid' } } },
    });

    await expectUntouchedWait(harness, 'facts');
    const result = await harness.reconcile.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) });
    expect(result.outcome, 'reconcile').toBe('unknown');
    const { attempt } = await harness.stored();
    expect(attempt, 'reconcile').toMatchObject({ state: 'reconciling', sessionId: null });
  });

  it('rejects a late-start answer with an undeclared reasonClass in both facts and reconcile', async () => {
    const harness = await makeHarness({
      late: { answer: { outcome: 'refused', reason: 'no', reasonClass: 'not-a-class' } },
    });

    await expectUntouchedWait(harness, 'facts');
    const result = await harness.reconcile.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) });
    expect(result.outcome, 'reconcile').toBe('unknown');
    const { attempt } = await harness.stored();
    expect(attempt, 'reconcile').toMatchObject({ state: 'reconciling', sessionId: null });
  });

  it('does not treat a late start as definite when the attempt has no uncertain dispatch entry', async () => {
    const harness = await makeHarness({
      late: { answer: STARTED },
      uncertainDispatch: false,
    });

    // The journal gate comes before the reader: no pass asks it or reconciles.
    await expectUntouchedWait(harness, 'no uncertain dispatch entry');
    expect(harness.asked).toEqual([]);
    // The reconcile does not ask the reader either and ends exactly as one without a reader does.
    const result = await harness.reconcile.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) });
    const plain = await makeHarness({ uncertainDispatch: false });
    const plainResult = await plain.reconcile.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: minuteIso(1) });
    expect(harness.asked, 'reconcile').toEqual([]);
    expect(result, 'reconcile').toEqual(plainResult);
    const { attempt, attemptEntries } = await harness.stored();
    const expected = await plain.stored();
    expect(attempt, 'reconcile').toEqual(expected.attempt);
    expect(attempt, 'reconcile').toMatchObject({ sessionId: null });
    expect(attemptEntries, 'reconcile').toEqual(expected.attemptEntries);
  });
});
