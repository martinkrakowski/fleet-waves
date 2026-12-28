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

const AGY_RUNNER: AttemptRunnerRecord = {
  kind: 'agy',
  remotePort: null,
  host: 'lane-alias-example',
  hostName: 'host-a',
  agent: null,
  model: 'old-model',
  variant: null,
};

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

function receipt(overrides: Partial<CommandCompletionReceipt> = {}): CommandCompletionReceipt {
  return {
    attemptId: ATTEMPT_ID,
    sessionId: SESSION_ID,
    endedAtIso: NOW,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
    ...overrides,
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

function endedStatus(settledStart?: unknown): RunnerSessionStatus {
  const base = {
    runnerReachable: 'reachable' as const,
    workspacePreparation: 'prepared' as const,
    workerCommand: 'ended' as const,
    completionReceipt: receipt(),
    artifactsCollected: false,
  };
  if (settledStart === undefined) {
    return base;
  }
  return { ...base, settledStart } as unknown as RunnerSessionStatus;
}

/**
 * An ended worker command without a completion receipt: the shape of a start
 * that settled as failed, so nothing proves that the work ever ended.
 */
function endedStatusWithoutReceipt(settledStart?: unknown): RunnerSessionStatus {
  const base = {
    runnerReachable: 'reachable' as const,
    workspacePreparation: 'prepared' as const,
    workerCommand: 'ended' as const,
    completionReceipt: null,
    artifactsCollected: false,
  };
  if (settledStart === undefined) {
    return base;
  }
  return { ...base, settledStart } as unknown as RunnerSessionStatus;
}

type Event = 'save' | 'release' | 'append';

class AttemptStore {
  readonly saves: AttemptRecord[] = [];
  readonly records: Map<string, AttemptRecord>;
  readonly events: Event[];

  constructor(seed: AttemptRecord, events: Event[] = []) {
    this.records = new Map([[seed.id, seed]]);
    this.events = events;
  }

  async saveAttempt(record: AttemptRecord): Promise<void> {
    this.events.push('save');
    this.saves.push(record);
    this.records.set(record.id, record);
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    return this.records.get(attemptId) ?? null;
  }

  async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
    return [...this.records.values()].filter((record) => record.workOrderId === workOrderId);
  }

  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    return [...this.records.values()];
  }
}

class JournalStore {
  readonly entries: ActionJournalEntryRecord[] = [];
  readonly released: string[] = [];
  readonly events: Event[];
  listCalls = 0;
  private readonly held = new Set<string>();

  constructor(events: Event[] = [], initialEntries: readonly ActionJournalEntryRecord[] = []) {
    this.events = events;
    this.entries.push(...initialEntries);
    this.held.add(ATTEMPT_ID);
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

class RunnerFake {
  readonly inspectedSessions: string[] = [];

  constructor(
    private readonly status: RunnerSessionStatus | undefined,
    private readonly worktree: WorktreeRunState = { state: 'idle' },
  ) {}

  async inspectSession(request: { sessionId: string }): Promise<RunnerSessionStatus> {
    this.inspectedSessions.push(request.sessionId);
    if (this.status === undefined) {
      throw new Error('inspectSession must not be called');
    }
    return this.status;
  }

  async inspectWorktreeRun(): Promise<WorktreeRunState> {
    return this.worktree;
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
  const runner = new RunnerFake(options.status, options.worktree);
  const deps = {
    attemptRepo: attempts,
    journal,
    runner,
  } as unknown as ReconcileAttemptDependencies;
  const useCase = new ReconcileAttemptUseCase(deps);
  return { attempts, journal, runner, useCase };
}

async function reconciled(options: ScenarioOptions = {}) {
  const made = scenario(options);
  const result = await made.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
  return { ...made, result };
}

function startedSettlement(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'started',
    sessionId: SESSION_ID,
    usage: { tokensTotal: 1200, wallSeconds: 45 },
    runner: {
      kind: 'agy',
      remotePort: null,
      host: null,
      hostName: 'host-a',
      agent: 'lane-agent',
      model: 'new-model',
      variant: 'v2',
    },
    ...overrides,
  };
}

describe('the settled outcome of a start', () => {
  it('records the usage, the guard checks and the end of a start that settled as started', async () => {
    const check = guardCheck({ hostName: 'wrong-host' });
    const started = startedSettlement();
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({ result: started, guardChecks: [check] }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('ended');
    expect(stored?.completionReceipt).toEqual(receipt());
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expect(stored?.runner).toEqual({
      kind: 'agy',
      remotePort: null,
      host: null,
      hostName: 'host-a',
      agent: 'lane-agent',
      model: 'new-model',
      variant: 'v2',
      useFreeSeats: true,
    });
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.holds(ATTEMPT_ID)).toBe(false);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'reconcile',
      status: 'completed',
      sessionId: SESSION_ID,
    });
  });

  it('cancels the attempt with its stop reason and frees the host when the start settled as refused', async () => {
    const check = guardCheck({ callPoint: 'after-run', outcome: 'failed', exitCode: 1, checks: ['process-left'] });
    const { attempts, journal, result } = await reconciled({
      status: endedStatusWithoutReceipt({
        result: { outcome: 'refused', reason: '429 rate limited' },
        guardChecks: [check],
      }),
    });

    expect(result.outcome).toBe('cancelled');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.stopReason).toBe('rate-limited');
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.holds(ATTEMPT_ID)).toBe(false);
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
    const { attempts, journal, result } = await reconciled({
      status: endedStatusWithoutReceipt({
        result: { outcome: 'refused', reason: 'provider said no', reasonClass: 'payment' },
      }),
    });

    expect(result.outcome).toBe('cancelled');
    expect(attempts.records.get(ATTEMPT_ID)?.stopReason).toBe('payment');
    expect(journal.entries.at(-1)?.stopReason).toBe('payment');
  });

  it('cancels the attempt as unavailable when the runner was unavailable', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatusWithoutReceipt({
        result: { outcome: 'runner-unavailable', reason: 'ssh refused' },
      }),
    });

    expect(result.outcome).toBe('cancelled');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.stopReason).toBe('runner-unavailable');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.holds(ATTEMPT_ID)).toBe(false);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'dispatch',
      status: 'refused',
      sessionId: SESSION_ID,
      stopReason: 'runner-unavailable',
      detail: 'ssh refused',
    });
  });

  it('keeps the completed work when a matching receipt contradicts a stale refusal', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: { outcome: 'refused', reason: '429 rate limited' },
      }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('ended');
    expect(stored?.sessionId).toBe(SESSION_ID);
    expect(stored?.completionReceipt).toEqual(receipt());
    expect(stored?.stopReason).toBeUndefined();
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'reconcile',
      status: 'completed',
      sessionId: SESSION_ID,
    });
  });

  it('keeps the recorded runner when a settled start names another host', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: startedSettlement({
          runner: {
            kind: 'agy',
            remotePort: null,
            host: null,
            hostName: 'host-b',
            agent: 'other-agent',
            model: 'other-model',
            variant: null,
          },
        }),
        guardChecks: [guardCheck()],
      }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.runner).toEqual(STORED_RUNNER);
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(journal.entries.at(-1)?.status).toBe('completed');
  });

  it('keeps the recorded runner when a settled start names another ssh alias', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: startedSettlement({
          runner: {
            kind: 'agy',
            remotePort: null,
            host: 'lane-other-example',
            hostName: 'host-a',
            agent: 'other-agent',
            model: 'other-model',
            variant: null,
          },
        }),
        guardChecks: [guardCheck()],
      }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.runner).toEqual(STORED_RUNNER);
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(journal.entries.at(-1)?.status).toBe('completed');
  });

  it('refuses a settled reason that is longer than the bound', async () => {
    const hugeReason = 'r'.repeat(AGY_LANE_JOB_REASON_MAX + 1);
    for (const outcome of ['refused', 'runner-unavailable', 'blocked'] as const) {
      const { attempts, journal, result } = await reconciled({
        status: endedStatusWithoutReceipt({
          result: { outcome, reason: hugeReason },
        }),
      });

      expect(result.outcome, outcome).toBe('unknown');
      const stored = attempts.records.get(ATTEMPT_ID);
      expect(stored?.state, outcome).toBe('reconciling');
      expect(stored?.stopReason, outcome).toBeUndefined();
      expect(journal.released, outcome).toEqual([]);
      expect(journal.holds(ATTEMPT_ID), outcome).toBe(true);
      expect(JSON.stringify(stored), outcome).not.toContain(hugeReason.slice(0, 64));
      expect(JSON.stringify(journal.entries), outcome).not.toContain(hugeReason.slice(0, 64));
    }
  });

  it('saves the attempt before it releases the capacity of a settled start', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({ result: startedSettlement(), guardChecks: [guardCheck()] }),
    });

    expect(result.outcome).toBe('ended');
    expect(attempts.saves).toHaveLength(1);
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
    expect(made.journal.released).toEqual([]);
    expect(made.journal.holds(ATTEMPT_ID)).toBe(true);
    expect(made.journal.events).toEqual([]);
  });

  it('keeps the reservation when the start ended blocked', async () => {
    const check = guardCheck();
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: {
          outcome: 'blocked',
          reason: 'a lane may still run in the worktree',
          runner: {
            kind: 'agy',
            remotePort: null,
            host: null,
            agent: null,
            model: 'lane-model',
            variant: null,
          },
        },
        guardChecks: [check],
      }),
    });

    expect(result.outcome).toBe('unknown');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('blocked');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.runner?.model).toBe('lane-model');
    expect(stored?.agyGuardChecks).toEqual([{ ...check, hostName: 'host-a' }]);
    expect(journal.released).toEqual([]);
    expect(journal.holds(ATTEMPT_ID)).toBe(true);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'dispatch',
      status: 'ambiguous',
      sessionId: null,
    });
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
    const { attempts, journal, result } = await reconciled({
      journalEntries: [startEntry],
      status: endedStatusWithoutReceipt({
        result: { outcome: 'refused', reason: '429 rate limited' },
      }),
    });

    expect(result.outcome).toBe('cancelled');
    expect(attempts.records.get(ATTEMPT_ID)?.sessionId).toBeNull();
    expect(journal.entries).toContainEqual(startEntry);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'dispatch',
      status: 'refused',
      sessionId: SESSION_ID,
    });
  });

  it('writes the same records as before when no outcome is reported', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus(),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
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
    expect(journal.entries[0]).toMatchObject({
      action: 'reconcile',
      status: 'completed',
      sessionId: SESSION_ID,
    });
  });

  it('stays unknown when a started outcome names another session', async () => {
    const foreignRunner = {
      kind: 'agy',
      remotePort: null,
      host: null,
      agent: 'foreign-agent',
      model: 'foreign-model',
      variant: null,
    };
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: startedSettlement({
          sessionId: 'session-foreign',
          usage: { tokensTotal: 999, wallSeconds: 99 },
          runner: foreignRunner,
        }),
        guardChecks: [guardCheck()],
      }),
    });

    expect(result.outcome).toBe('unknown');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('reconciling');
    expect(stored?.sessionId).toBe(SESSION_ID);
    expect(stored?.agyRunUsage).toBeUndefined();
    expect(stored?.agyGuardChecks).toBeUndefined();
    expect(stored?.runner).toEqual(STORED_RUNNER);
    expect(journal.released).toEqual([]);
    expect(journal.holds(ATTEMPT_ID)).toBe(true);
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
      const { attempts, journal, result } = await reconciled({
        status: endedStatus(settledStart),
      });

      expect(result.outcome, name).toBe('unknown');
      const stored = attempts.records.get(ATTEMPT_ID);
      expect(stored?.state, name).toBe('reconciling');
      expect(stored?.completionReceipt, name).toBeNull();
      expect(journal.released, name).toEqual([]);
      expect(journal.holds(ATTEMPT_ID), name).toBe(true);
      expect(journal.entries.at(-1), name).toMatchObject({
        action: 'reconcile',
        status: 'ambiguous',
      });
    }
  });

  it('ignores an unknown key of the settled start and saves only the declared fields', async () => {
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        extraAtStart: 'ignored',
        result: { ...startedSettlement(), extraAtResult: { deep: true } },
        guardChecks: [guardCheck()],
      }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('ended');
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(JSON.stringify(stored)).not.toContain('extraAtStart');
    expect(JSON.stringify(stored)).not.toContain('extraAtResult');
    expect(journal.entries.at(-1)?.status).toBe('completed');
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
    const { attempts, journal, result } = await reconciled({
      status: endedStatus(withReservedKeys),
    });

    expect(result.outcome).toBe('ended');
    expect(attempts.records.get(ATTEMPT_ID)?.state).toBe('ended');
    expect(attempts.records.get(ATTEMPT_ID)?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(journal.entries.at(-1)?.status).toBe('completed');
  });

  it('leaves guard checks out when they are not a real array', async () => {
    const arrayLike = { length: 1, 0: guardCheck() };
    const { attempts, journal, result } = await reconciled({
      status: endedStatus({
        result: startedSettlement(),
        guardChecks: arrayLike,
      }),
    });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('ended');
    expect(stored?.agyGuardChecks).toBeUndefined();
    expect(stored?.agyRunUsage).toEqual({ tokensTotal: 1200, wallSeconds: 45 });
    expect(journal.entries.at(-1)?.status).toBe('completed');
  });

  it('adds no journal history read while settling a started outcome', async () => {
    const { journal, result } = await reconciled({
      status: endedStatus({ result: startedSettlement(), guardChecks: [guardCheck()] }),
    });

    expect(result.outcome).toBe('ended');
    expect(journal.listCalls).toBe(1);
  });
});

describe('adopting the agy job that belongs to the attempt', () => {
  function jobAttempt(dispatchRevision: number): Partial<AttemptRecord> {
    return { state: 'dispatching', sessionId: null, dispatchRevision, runner: AGY_RUNNER };
  }

  it('adopts the job of its own dispatch after a crash before the save', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 2);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r2`);
    const { attempts, journal, result } = await reconciled({
      attempt: jobAttempt(2),
      worktree: { state: 'running', sessionId: ownJob as string },
    });

    expect(result.outcome).toBe('active');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe(ownJob);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'reconcile',
      status: 'completed',
      sessionId: ownJob,
    });
    expect(journal.listCalls).toBe(1);
  });

  it('adopts the job of the first dispatch, which has number zero', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 0);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r0`);
    const { attempts, journal, result } = await reconciled({
      attempt: jobAttempt(0),
      worktree: { state: 'running', sessionId: ownJob as string },
    });

    expect(result.outcome).toBe('active');
    expect(attempts.records.get(ATTEMPT_ID)?.state).toBe('running');
    expect(attempts.records.get(ATTEMPT_ID)?.sessionId).toBe(ownJob);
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
      const { attempts, journal, result } = await reconciled({
        attempt: jobAttempt(2),
        worktree: { state: 'running', sessionId: observedId },
      });

      expect(result.outcome, observedId).toBe('unknown');
      expect(attempts.saves, observedId).toEqual([]);
      expect(attempts.records.get(ATTEMPT_ID), observedId).toEqual(seed);
      expect(journal.released, observedId).toEqual([]);
      expect(journal.holds(ATTEMPT_ID), observedId).toBe(true);
      expect(journal.entries.at(-1), observedId).toMatchObject({
        action: 'reconcile',
        status: 'ambiguous',
        sessionId: null,
      });
    }
  });

  it('refuses the synthetic agy id instead of adopting it', async () => {
    const syntheticId = `agy-${ATTEMPT_ID}`;
    const { attempts, journal, result } = await reconciled({
      attempt: jobAttempt(2),
      worktree: { state: 'running', sessionId: syntheticId },
    });

    expect(result.outcome).toBe('unknown');
    expect(attempts.saves).toEqual([]);
    expect(attempts.records.get(ATTEMPT_ID)?.state).toBe('dispatching');
    expect(journal.holds(ATTEMPT_ID)).toBe(true);
  });

  it('does not adopt the derived job id of an attempt that did not run on agy', async () => {
    const ownJob = agyLaneJobId(ATTEMPT_ID, 2);
    expect(ownJob).toBe(`agy-job-${ATTEMPT_ID}-r2`);
    const { attempts, journal, result } = await reconciled({
      attempt: { state: 'dispatching', sessionId: null, dispatchRevision: 2 },
      worktree: { state: 'running', sessionId: ownJob as string },
    });

    expect(result.outcome).toBe('unknown');
    expect(attempts.saves).toEqual([]);
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('dispatching');
    expect(stored?.sessionId).toBeNull();
    expect(journal.released).toEqual([]);
    expect(journal.holds(ATTEMPT_ID)).toBe(true);
    expect(journal.entries.at(-1)).toMatchObject({
      action: 'reconcile',
      status: 'ambiguous',
      sessionId: null,
    });
  });
});
