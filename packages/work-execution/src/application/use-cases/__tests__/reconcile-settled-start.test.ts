/**
 * The outcome of a start that settled after it returned, and the adoption of
 * the agy job id that belongs to the attempt. Stores and runners are in-memory
 * fakes; no file, process or network is touched.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import type { AgyGuardCheckRecord } from '../../../domain/agy-guard-check.js';
import { AGY_LANE_JOB_REASON_MAX, agyLaneJobId } from '../../../domain/agy-lane-job.js';
import { AttemptRevisionConflictError } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type {
  RunnerSessionStatus,
  WorktreeRunState,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { ReconcileAttemptUseCase, type ReconcileAttemptDependencies } from '../ReconcileAttemptUseCase.use-case.js';

const NOW = '2026-12-27T10:00:00.000Z';
const ATTEMPT_ID = 'attempt-settled';
const SESSION_ID = 'session-settled';

const STORED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'host-a',
  agent: null,
  model: 'old-model',
  variant: null,
  useFreeSeats: true,
};

const AGY_RUNNER: AttemptRunnerRecord = { ...STORED_RUNNER, kind: 'agy', remotePort: null };

function seedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: 'wo-settled',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: `/worktrees/${ATTEMPT_ID}`,
    baseCommit: 'a'.repeat(40),
    state: 'running',
    outcome: null,
    revision: 3,
    dispatchRevision: 2,
    briefDigest: 'digest-settled',
    briefPackagePath: '.lane/brief.md',
    sessionId: SESSION_ID,
    completionReceipt: null,
    artifacts: null,
    runner: STORED_RUNNER,
    createdAtIso: '2026-12-27T08:00:00.000Z',
    updatedAtIso: '2026-12-27T08:00:00.000Z',
    ...overrides,
  };
}

function receipt(): CommandCompletionReceipt {
  return {
    attemptId: ATTEMPT_ID,
    sessionId: SESSION_ID,
    endedAtIso: NOW,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  };
}

function guardCheck(overrides: Partial<AgyGuardCheckRecord> = {}): AgyGuardCheckRecord {
  return {
    checkedAtIso: '2026-12-27T09:59:00.000Z',
    durationMs: 12,
    exitCode: 0,
    checks: [],
    callPoint: 'before-run',
    outcome: 'clean',
    hostName: null,
    ...overrides,
  };
}

/** An ended worker command; a start that settled as failed comes with `completionReceipt: null`. */
function endedStatus(
  settledStart?: unknown,
  completionReceipt: CommandCompletionReceipt | null = receipt(),
): RunnerSessionStatus {
  const base = {
    runnerReachable: 'reachable' as const,
    workspacePreparation: 'prepared' as const,
    workerCommand: 'ended' as const,
    completionReceipt,
    artifactsCollected: false,
  };
  return settledStart === undefined ? base : ({ ...base, settledStart } as unknown as RunnerSessionStatus);
}

function failedStatus(result: Record<string, unknown>, guardChecks?: unknown): RunnerSessionStatus {
  return endedStatus({ result, guardChecks }, null);
}

type Event = 'save' | 'release' | 'append';

class AttemptStore {
  readonly saves: AttemptRecord[] = [];
  readonly records: Map<string, AttemptRecord>;

  constructor(seed: AttemptRecord, private readonly events: Event[]) {
    this.records = new Map([[seed.id, seed]]);
  }

  async saveAttempt(record: AttemptRecord): Promise<void> {
    this.events.push('save');
    this.saves.push(record);
    this.records.set(record.id, record);
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    return this.records.get(attemptId) ?? null;
  }
}

class JournalStore {
  readonly entries: ActionJournalEntryRecord[];
  readonly released: string[] = [];
  listCalls = 0;
  private readonly held = new Set([ATTEMPT_ID]);

  constructor(readonly events: Event[], initialEntries: readonly ActionJournalEntryRecord[] = []) {
    this.entries = [...initialEntries];
  }

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    this.events.push('append');
    this.entries.push(entry);
  }

  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    this.listCalls += 1;
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }

  async releaseCapacityReservation(attemptId: string, _releasedAtIso: string): Promise<boolean> {
    this.events.push('release');
    this.released.push(attemptId);
    return this.held.delete(attemptId);
  }

  holds(attemptId: string): boolean {
    return this.held.has(attemptId);
  }
}

interface ScenarioOptions {
  readonly attempt?: Partial<AttemptRecord>;
  readonly status?: RunnerSessionStatus;
  readonly worktree?: WorktreeRunState;
  readonly journalEntries?: readonly ActionJournalEntryRecord[];
}

function scenario(options: ScenarioOptions = {}) {
  const events: Event[] = [];
  const attempts = new AttemptStore(seedAttempt(options.attempt), events);
  const journal = new JournalStore(events, options.journalEntries);
  const runner = {
    inspectSession: async () => options.status,
    inspectWorktreeRun: async () => options.worktree ?? { state: 'idle' },
  };
  const deps = { attemptRepo: attempts, journal, runner } as unknown as ReconcileAttemptDependencies;
  return { attempts, journal, useCase: new ReconcileAttemptUseCase(deps) };
}

async function reconciled(options: ScenarioOptions = {}) {
  const made = scenario(options);
  const result = await made.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
  return { ...made, result, stored: made.attempts.records.get(ATTEMPT_ID) };
}

function expectHeld(journal: JournalStore, label?: string): void {
  expect(journal.released, label).toEqual([]);
  expect(journal.holds(ATTEMPT_ID), label).toBe(true);
}

function expectFreed(journal: JournalStore): void {
  expect(journal.released).toEqual([ATTEMPT_ID]);
  expect(journal.holds(ATTEMPT_ID)).toBe(false);
}

function startedSettlement(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'started',
    sessionId: SESSION_ID,
    usage: { tokensTotal: 1200, wallSeconds: 45 },
    runner: { ...AGY_RUNNER, agent: 'lane-agent', model: 'new-model', variant: 'v2' },
    ...overrides,
  };
}

describe('the settled outcome of a start', () => {
  it('records the usage, the guard checks and the end of a start that settled as started', async () => {
    const check = guardCheck({ hostName: 'wrong-host' });
    const started = startedSettlement();
    const { journal, result, stored } = await reconciled({
      status: endedStatus({ result: started, guardChecks: [check] }),
    });

    expect(result.outcome).toBe('ended');
    expect(stored?.state).toBe('ended');
    expect(stored?.completionReceipt).toEqual(receipt());
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expect(stored?.runner).toEqual({ ...STORED_RUNNER, agent: 'lane-agent', variant: 'v2' });
    expectFreed(journal);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'reconcile', status: 'completed', sessionId: SESSION_ID });
  });

  it('records a settled start whose job id is longer than a late answer may name', async () => {
    const longId = agyLaneJobId('a'.repeat(125), 2) ?? '';
    expect(longId.length).toBeGreaterThan(128);
    const settled = endedStatus({ result: startedSettlement({ sessionId: longId }) });
    const { journal, result, stored } = await reconciled({
      attempt: { sessionId: longId },
      status: { ...settled, completionReceipt: { ...receipt(), sessionId: longId } } as RunnerSessionStatus,
    });

    expect(result.outcome).toBe('ended');
    expect(stored).toMatchObject({ state: 'ended', sessionId: longId, agyRunUsage: { tokensTotal: 1200, wallSeconds: 45 } });
    expectFreed(journal);
  });

  it('cancels the attempt with its stop reason and frees the host when the start settled as refused', async () => {
    const check = guardCheck({ callPoint: 'after-run', outcome: 'failed', exitCode: 1, checks: ['process-left'] });
    const { journal, result, stored } = await reconciled({
      status: failedStatus({ outcome: 'refused', reason: '429 rate limited' }, [check]),
    });

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.stopReason).toBe('rate-limited');
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expectFreed(journal);
    expect(journal.events).toEqual(['save', 'release', 'append']);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'dispatch',
      status: 'refused',
      sessionId: SESSION_ID,
      detail: '429 rate limited',
      stopReason: 'rate-limited',
      agyGuardChecks: [{ ...check, hostName: 'host-a' }],
    });
  });

  it('uses an explicit refusal class over the refusal text', async () => {
    const { journal, result, stored } = await reconciled({
      status: failedStatus({ outcome: 'refused', reason: 'provider said no', reasonClass: 'payment' }),
    });

    expect(result.outcome).toBe('cancelled');
    expect(stored?.stopReason).toBe('payment');
    expect(journal.entries.at(-1)?.stopReason).toBe('payment');
  });

  it('cancels the attempt as unavailable when the runner was unavailable', async () => {
    const { journal, result, stored } = await reconciled({
      status: failedStatus({ outcome: 'runner-unavailable', reason: 'ssh refused' }),
    });

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.stopReason).toBe('runner-unavailable');
    expectFreed(journal);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'dispatch',
      status: 'refused',
      sessionId: SESSION_ID,
      stopReason: 'runner-unavailable',
      detail: 'ssh refused',
    });
  });

  it('still ends the completed work, as before, when a matching receipt contradicts a refusal', async () => {
    const { journal, result, stored } = await reconciled({
      status: endedStatus({ result: { outcome: 'refused', reason: '429 rate limited' } }),
    });

    expect(result.outcome).toBe('ended');
    expect(stored).toMatchObject({ state: 'ended', sessionId: SESSION_ID, completionReceipt: receipt() });
    expect(stored?.stopReason).toBeUndefined();
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'reconcile', status: 'completed', sessionId: SESSION_ID });
  });

  it('ends the completed work when a matching receipt contradicts a blocked start, and never cancels it later', async () => {
    const { attempts, journal, result, stored, useCase } = await reconciled({
      status: endedStatus({ result: { outcome: 'blocked', reason: 'a lane may still run' } }),
      worktree: { state: 'idle' },
    });

    expect(result.outcome).toBe('ended');
    expect(stored).toMatchObject({ state: 'ended', sessionId: SESSION_ID, completionReceipt: receipt() });
    expectFreed(journal);

    const second = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
    expect(second.outcome).toBe('refused');
    expect(attempts.records.get(ATTEMPT_ID)).toEqual(stored);
  });

  describe('the runner record stored at dispatch', () => {
    const outcomes = [
      ['started', endedStatus, 'ended'],
      ['blocked', (settled: unknown) => endedStatus(settled, null), 'blocked'],
    ] as const;
    const routing: readonly (readonly [string, Partial<AttemptRunnerRecord>, Partial<AttemptRunnerRecord>])[] = [
      ['kind', {}, { kind: 'agy' }],
      ['remotePort', {}, { remotePort: 4999 }],
      ['remotePort, none stored', { remotePort: null }, { remotePort: 4999 }],
      ['host', {}, { host: 'lane-other-example' }],
      ['host, none stored', { host: null }, { host: 'lane-other-example' }],
      ['hostName', {}, { hostName: 'host-b' }],
      ['hostName, null stored', { hostName: null }, { hostName: 'host-b' }],
      ['hostName, none stored', { hostName: undefined }, { hostName: 'host-b' }],
    ];
    const cases = outcomes.flatMap(([outcome, statusOf, state]) =>
      routing.map(([field, stored, late]) => ({ outcome, statusOf, state, field, stored, late })),
    );

    function lateResult(outcome: string, runner: AttemptRunnerRecord) {
      return { result: { outcome, sessionId: SESSION_ID, reason: 'settled late', runner } };
    }

    it.each(cases)('is saved unchanged when a $outcome start reports another $field', async (row) => {
      const recorded: AttemptRunnerRecord = { ...STORED_RUNNER, ...row.stored };
      const { stored } = await reconciled({
        attempt: { runner: recorded },
        status: row.statusOf(lateResult(row.outcome, { ...recorded, ...row.late })),
      });

      expect(stored?.state).toBe(row.state);
      expect(stored?.runner).toEqual(recorded);
    });

    it.each(outcomes)('stays empty after a %s start when none was stored', async (outcome, statusOf, state) => {
      const { stored } = await reconciled({
        attempt: { runner: null },
        status: statusOf(lateResult(outcome, STORED_RUNNER)),
      });

      expect(stored?.state).toBe(state);
      expect(stored?.runner).toBeNull();
    });

    it.each(outcomes)('takes from a %s start only the seat details it lacks', async (outcome, statusOf) => {
      const late = { ...STORED_RUNNER, agent: 'late-agent', model: 'late-model', variant: 'late', useFreeSeats: false };
      const bare = { ...STORED_RUNNER, model: null, useFreeSeats: undefined };
      const full = { ...STORED_RUNNER, agent: 'lane-agent', variant: 'v1' };
      for (const [recorded, expected] of [
        [bare, late],
        [full, full],
      ] as const) {
        const { stored } = await reconciled({
          attempt: { runner: recorded },
          status: statusOf(lateResult(outcome, late)),
        });
        expect(stored?.runner).toEqual(expected);
      }
    });
  });

  it('refuses a settled reason that is longer than the bound', async () => {
    const hugeReason = 'r'.repeat(AGY_LANE_JOB_REASON_MAX + 1);
    for (const outcome of ['refused', 'runner-unavailable', 'blocked'] as const) {
      const { journal, result, stored } = await reconciled({ status: failedStatus({ outcome, reason: hugeReason }) });

      expect(result.outcome, outcome).toBe('unknown');
      expect(stored?.state, outcome).toBe('reconciling');
      expect(stored?.stopReason, outcome).toBeUndefined();
      expectHeld(journal, outcome);
      expect(JSON.stringify(stored), outcome).not.toContain(hugeReason.slice(0, 64));
      expect(JSON.stringify(journal.entries), outcome).not.toContain(hugeReason.slice(0, 64));
    }
  });

  it('saves a settled start before it releases the capacity and reads the history once', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({ result: startedSettlement(), guardChecks: [guardCheck()] }),
    });

    expect(result.outcome).toBe('ended');
    expect(attempts.saves).toHaveLength(1);
    expect(journal.listCalls).toBe(1);
    expect(journal.events).toEqual(['save', 'release', 'append']);
  });

  it('releases no capacity when the save of the settled end conflicts', async () => {
    const made = scenario({ status: endedStatus({ result: startedSettlement() }) });
    made.attempts.saveAttempt = async () => {
      throw new AttemptRevisionConflictError(ATTEMPT_ID, 3, 9);
    };

    await expect(
      made.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW }),
    ).rejects.toBeInstanceOf(AttemptRevisionConflictError);
    expectHeld(made.journal);
    expect(made.journal.events).toEqual([]);
  });

  it('keeps the reservation when the start ended blocked', async () => {
    const check = guardCheck();
    const { journal, result, stored } = await reconciled({
      status: failedStatus({ outcome: 'blocked', reason: 'a lane may still run' }, [check]),
    });

    expect(result.outcome).toBe('unknown');
    expect(stored?.state).toBe('blocked');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.runner).toEqual(STORED_RUNNER);
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expectHeld(journal);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'dispatch', status: 'ambiguous', sessionId: null });
  });

  it('clears the session id when a late refusal cancels and keeps it in the journal', async () => {
    const startEntry: ActionJournalEntryRecord = {
      id: `${ATTEMPT_ID}:dispatch:1`,
      attemptId: ATTEMPT_ID,
      workOrderId: 'wo-settled',
      action: 'dispatch',
      baseCommit: 'a'.repeat(40),
      recordedAtIso: '2026-12-27T08:01:00.000Z',
      status: 'completed',
      sessionId: SESSION_ID,
      detail: `Session started: ${SESSION_ID}`,
    };
    const { journal, result, stored } = await reconciled({
      journalEntries: [startEntry],
      status: failedStatus({ outcome: 'refused', reason: '429 rate limited' }),
    });

    expect(result.outcome).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(journal.entries).toContainEqual(startEntry);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'dispatch', status: 'refused', sessionId: SESSION_ID });
  });

  it('writes the same records as before when no outcome is reported', async () => {
    const { journal, result, stored } = await reconciled({ status: endedStatus() });

    expect(result.outcome).toBe('ended');
    expect(stored).toEqual({
      ...seedAttempt(),
      revision: 4,
      state: 'ended',
      completionReceipt: receipt(),
      updatedAtIso: NOW,
    });
    expect(stored?.agyRunUsage).toBeUndefined();
    expect(stored?.agyGuardChecks).toBeUndefined();
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.entries).toHaveLength(1);
    expect(journal.entries[0]).toMatchObject({ action: 'reconcile', status: 'completed', sessionId: SESSION_ID });
  });

  it('neither records nor answers an outcome reported while the session is active', async () => {
    const active = { ...endedStatus({ result: startedSettlement() }), workerCommand: 'active' as const };
    const { result, stored } = await reconciled({ status: active });

    expect(result).toEqual({ outcome: 'active', attempt: stored, status: { ...endedStatus(), workerCommand: 'active' } });
    expect(stored).toEqual({ ...seedAttempt(), revision: 4, updatedAtIso: NOW });
  });

  it('stays unknown when a started outcome names another session', async () => {
    const { journal, result, stored } = await reconciled({
      status: endedStatus({ result: startedSettlement({ sessionId: 'session-foreign' }), guardChecks: [guardCheck()] }),
    });

    expect(result.outcome).toBe('unknown');
    expect(stored?.state).toBe('reconciling');
    expect(stored?.sessionId).toBe(SESSION_ID);
    expect(stored?.agyRunUsage).toBeUndefined();
    expect(stored?.agyGuardChecks).toBeUndefined();
    expect(stored?.runner).toEqual(STORED_RUNNER);
    expectHeld(journal);
  });

  it('stays unknown when the settled outcome cannot be read', async () => {
    const badValues: readonly (readonly [string, unknown])[] = [
      ['null settled start', null],
      ['array settled start', []],
      ['string settled start', 'started'],
      ['missing result', {}],
      ['null result', { result: null }],
      ['array result', { result: [] }],
      ['unknown outcome', { result: { outcome: 'unknown', reason: 'x' } }],
      ['other outcome', { result: { outcome: 'finished' } }],
      ['null outcome', { result: { outcome: null } }],
      ['numeric outcome', { result: { outcome: 7 } }],
      ['started without session', { result: { outcome: 'started' } }],
      ['started with numeric session', { result: { outcome: 'started', sessionId: 7 } }],
      ['started with blank session', { result: { outcome: 'started', sessionId: '' } }],
      ['refused without reason', { result: { outcome: 'refused' } }],
      ['refused with numeric reason', { result: { outcome: 'refused', reason: 7 } }],
      ['refused with unknown class', { result: { outcome: 'refused', reason: 'no', reasonClass: 'other' } }],
      ['unavailable without reason', { result: { outcome: 'runner-unavailable' } }],
      ['blocked with numeric reason', { result: { outcome: 'blocked', reason: 7 } }],
      ['started with malformed runner', { result: { outcome: 'started', sessionId: SESSION_ID, runner: [] } }],
    ];
    for (const [name, settledStart] of badValues) {
      const { journal, result, stored } = await reconciled({ status: endedStatus(settledStart) });

      expect(result.outcome, name).toBe('unknown');
      expect(stored?.state, name).toBe('reconciling');
      expect(stored?.completionReceipt, name).toBeNull();
      expectHeld(journal, name);
      expect(journal.entries.at(-1), name).toMatchObject({ action: 'reconcile', status: 'ambiguous' });
    }
  });

  it('ignores an unknown key of the settled start and saves only the declared fields', async () => {
    const { result, stored } = await reconciled({
      status: endedStatus({
        extraAtStart: 'ignored',
        result: { ...startedSettlement(), extraAtResult: { deep: true } },
        guardChecks: [guardCheck()],
      }),
    });

    expect(result.outcome).toBe('ended');
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(JSON.stringify(stored)).not.toContain('extraAtStart');
    expect(JSON.stringify(stored)).not.toContain('extraAtResult');
  });

  it('ignores reserved keys of the settled start without polluting prototypes', async () => {
    // JSON.parse keeps an own `__proto__` key as data instead of setting a prototype.
    const protoKey = JSON.parse('{"__proto__":{"polluted":"yes"}}') as Record<string, unknown>;
    const withReservedKeys = {
      ...protoKey,
      constructor: { prototype: { polluted: 'yes' } },
      prototype: 'kept-out',
      result: {
        ...protoKey,
        outcome: 'started',
        sessionId: SESSION_ID,
        usage: { tokensTotal: 1200, wallSeconds: 45 },
        constructor: 'kept-out',
        prototype: 'kept-out',
      },
    };
    const { result, stored } = await reconciled({ status: endedStatus(withReservedKeys) });

    expect(result.outcome).toBe('ended');
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('leaves guard checks out when they are not a real array', async () => {
    const arrayLike = { length: 1, 0: guardCheck() };
    const { result, stored } = await reconciled({
      status: endedStatus({ result: startedSettlement(), guardChecks: arrayLike }),
    });

    expect(result.outcome).toBe('ended');
    expect(stored?.agyGuardChecks).toBeUndefined();
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
  });
});

describe('adopting the agy job that belongs to the attempt', () => {
  function jobAttempt(dispatchRevision: number): Partial<AttemptRecord> {
    return { state: 'dispatching', sessionId: null, dispatchRevision, runner: AGY_RUNNER };
  }

  function observing(attempt: Partial<AttemptRecord>, sessionId: string | null) {
    return reconciled({ attempt, worktree: { state: 'running', sessionId: sessionId as string } });
  }

  it('adopts the job of its own dispatch after a crash before the save', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 2);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r2`);
    const { journal, result, stored } = await observing(jobAttempt(2), ownJob);

    expect(result.outcome).toBe('active');
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe(ownJob);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'reconcile', status: 'completed', sessionId: ownJob });
    expect(journal.listCalls).toBe(1);
  });

  it('adopts the job of the first dispatch, which has number zero', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 0);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r0`);
    const { journal, result, stored } = await observing(jobAttempt(0), ownJob);

    expect(result.outcome).toBe('active');
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe(ownJob);
    expect(journal.entries.at(-1)?.sessionId).toBe(ownJob);
  });

  it('does not adopt the job of another attempt or an earlier dispatch', async () => {
    const seed = seedAttempt(jobAttempt(2));
    const foreignIds = [
      agyLaneJobId('attempt-other', 2) as string,
      agyLaneJobId(ATTEMPT_ID, 1) as string,
      agyLaneJobId(ATTEMPT_ID, 3) as string,
    ];
    for (const observedId of foreignIds) {
      const { attempts, journal, result, stored } = await observing(jobAttempt(2), observedId);

      expect(result.outcome, observedId).toBe('unknown');
      expect(attempts.saves, observedId).toEqual([]);
      expect(stored, observedId).toEqual(seed);
      expectHeld(journal, observedId);
      expect(journal.entries.at(-1), observedId).toMatchObject({ action: 'reconcile', status: 'ambiguous', sessionId: null });
    }
  });

  it('still refuses the synthetic agy id, as before', async () => {
    const { attempts, journal, result, stored } = await observing(jobAttempt(2), `agy-${ATTEMPT_ID}`);

    expect(result.outcome).toBe('unknown');
    expect(attempts.saves).toEqual([]);
    expect(stored?.state).toBe('dispatching');
    expect(journal.holds(ATTEMPT_ID)).toBe(true);
  });

  it('does not adopt the derived job id of an attempt that did not run on agy', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 2);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r2`);
    const { attempts, journal, result, stored } = await observing({ state: 'dispatching', sessionId: null, dispatchRevision: 2 }, ownJob);

    expect(result.outcome).toBe('unknown');
    expect(attempts.saves).toEqual([]);
    expect(stored?.state).toBe('dispatching');
    expect(stored?.sessionId).toBeNull();
    expectHeld(journal);
    expect(journal.entries.at(-1)).toMatchObject({ action: 'reconcile', status: 'ambiguous', sessionId: null });
  });
});
