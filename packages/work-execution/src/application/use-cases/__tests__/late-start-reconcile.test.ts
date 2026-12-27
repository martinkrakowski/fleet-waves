/**
 * The late start of an uncertain dispatch: the reconcile use case may read the
 * result of exactly this attempt's dispatch when the dispatch's own answer
 * never arrived. Every test title states what its body asserts. In-memory
 * fakes only; no store, no runner, no network.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  CapacityReservationRecord,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import { AttemptRevisionConflictError } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ReserveCapacityAtomicallyResult } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
  RunnerSessionRef,
  RunnerSessionStatus,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
  StopRunnerSessionResult,
  WorktreeRunRef,
  WorktreeRunState,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { PullStartClientPort, PullStartRead } from '../../ports/out/PullStartClientPort.out-port.js';
import { PullRunnerAdapter, pullStartResultOf } from '../../../infrastructure/adapters/PullRunnerAdapter.adapter.js';
import { PullStartLedgerFileAdapter } from '../../../infrastructure/adapters/PullStartLedgerFileAdapter.adapter.js';
import { ReconcileAttemptUseCase } from '../ReconcileAttemptUseCase.use-case.js';

const NOW = '2026-12-27T09:00:00.000Z';
const ATTEMPT_ID = 'attempt-late';
const WORK_ORDER_ID = 'wo-late';
const BASE_COMMIT = 'c'.repeat(40);

const CAPABILITIES: RunnerIsolationCapabilities = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

const ACTIVE_STATUS: RunnerSessionStatus = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'active',
  completionReceipt: null,
  artifactsCollected: false,
};

/** The runner record a late answer may carry: the lane the late start names. */
const LATE_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: null,
  agent: null,
  model: 'provider/model-1',
  variant: null,
};

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** The attempt records of one reconcile, in memory. */
class AttemptStore {
  readonly records = new Map<string, AttemptRecord>();
  /** Every save that was attempted, including one the store rejected. */
  readonly saves: AttemptRecord[] = [];

  constructor(seed: AttemptRecord) {
    this.records.set(seed.id, seed);
  }

  async saveAttempt(record: AttemptRecord): Promise<void> {
    this.saves.push(record);
    this.records.set(record.id, record);
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    return this.records.get(attemptId) ?? null;
  }

  async listAttemptsByWorkOrder(): Promise<readonly AttemptRecord[]> {
    return [...this.records.values()];
  }

  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    return [...this.records.values()];
  }
}

/** A store whose first save is rejected: another writer moved the attempt on. */
class ConflictingAttemptStore extends AttemptStore {
  conflicts = 0;

  override async saveAttempt(record: AttemptRecord): Promise<void> {
    this.saves.push(record);
    if (this.conflicts === 0) {
      this.conflicts += 1;
      this.records.set(record.id, {
        ...record,
        revision: (record.revision ?? 0) + 1,
        dispatchRevision: 2,
        state: 'dispatching',
        sessionId: null,
      });
      throw new AttemptRevisionConflictError(record.id, record.revision ?? 0, record.revision ?? 0);
    }
    this.records.set(record.id, record);
  }
}

/** A store that rejects every save: the attempt was cancelled in the meantime. */
class CancelledMeanwhileStore extends AttemptStore {
  override async saveAttempt(record: AttemptRecord): Promise<void> {
    this.saves.push(record);
    this.records.set(record.id, lateAttempt({ state: 'cancelled', revision: 9 }));
    throw new AttemptRevisionConflictError(record.id, record.revision ?? 0, 9);
  }
}

/** The action journal and the capacity reservations of one reconcile. */
class JournalStore {
  readonly entries: ActionJournalEntryRecord[] = [];
  readonly released: string[] = [];
  private readonly held = new Set<string>();

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    this.entries.push(entry);
  }

  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }

  async saveCapacityReservation(reservation: CapacityReservationRecord): Promise<void> {
    this.held.add(reservation.attemptId);
  }

  async listActiveReservations(): Promise<readonly CapacityReservationRecord[]> {
    return [];
  }

  async releaseCapacityReservation(attemptId: string, _releasedAtIso: string): Promise<boolean> {
    this.released.push(attemptId);
    return this.held.delete(attemptId);
  }

  async reserveCapacityAtomically(): Promise<ReserveCapacityAtomicallyResult> {
    return { outcome: 'no-free-slot', heldCount: 0, maxSlots: 0 };
  }
}

/** The runner of one reconcile: it answers, it never starts or stops anything. */
class RunnerFake {
  readonly inspectedSessions: string[] = [];
  readonly inspectedWorktrees: string[] = [];

  constructor(
    private readonly options: {
      readonly worktree?: WorktreeRunState;
      readonly session?: RunnerSessionStatus;
    } = {},
  ) {}

  describeCapabilities(): RunnerIsolationCapabilities {
    return CAPABILITIES;
  }

  async startSession(): Promise<StartRunnerSessionResult> {
    throw new Error('the reconcile must not start a session');
  }

  async inspectSession(request: RunnerSessionRef): Promise<RunnerSessionStatus> {
    this.inspectedSessions.push(request.sessionId);
    return this.options.session ?? ACTIVE_STATUS;
  }

  async stopSession(): Promise<StopRunnerSessionResult> {
    throw new Error('the reconcile must not stop a session');
  }

  async inspectWorktreeRun(request: WorktreeRunRef): Promise<WorktreeRunState> {
    this.inspectedWorktrees.push(request.worktreePath);
    return this.options.worktree ?? { state: 'idle' };
  }
}

/**
 * The reader of the late result of one attempt's dispatch. It records every
 * record it was asked with, so a test can see which dispatch it answered for.
 */
class LateReader {
  readonly asked: AttemptRecord[] = [];

  constructor(private readonly answer: (attempt: AttemptRecord) => unknown) {}

  readonly read = async (attempt: AttemptRecord): Promise<StartRunnerSessionResult | null> => {
    this.asked.push(attempt);
    const answer = this.answer(attempt);
    if (answer instanceof Error) throw answer;
    return answer as StartRunnerSessionResult | null;
  };
}

function lateAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: `/lanes/${ATTEMPT_ID}`,
    baseCommit: BASE_COMMIT,
    state: 'reconciling',
    outcome: null,
    briefDigest: 'digest-late',
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    revision: 3,
    dispatchRevision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** The dispatch that ended uncertain: the runner call never answered. */
function uncertainDispatchEntry(): ActionJournalEntryRecord {
  return {
    id: 'entry-dispatch',
    attemptId: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    action: 'dispatch',
    baseCommit: BASE_COMMIT,
    recordedAtIso: NOW,
    status: 'uncertain',
    sessionId: null,
    detail: 'the runner call did not answer',
  };
}

function heldReservation(): CapacityReservationRecord {
  return {
    id: 'res-late',
    attemptId: ATTEMPT_ID,
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

interface Scenario {
  readonly attempts: AttemptStore;
  readonly journal: JournalStore;
  readonly runner: RunnerFake;
  readonly reader: LateReader;
  readonly useCase: ReconcileAttemptUseCase;
}

async function scenario(options: {
  readonly attempt?: Partial<AttemptRecord>;
  readonly worktree?: WorktreeRunState;
  readonly session?: RunnerSessionStatus;
  readonly answer?: (attempt: AttemptRecord) => unknown;
  readonly reader?: boolean;
  readonly uncertainDispatch?: boolean;
  readonly store?: AttemptStore;
}): Promise<Scenario> {
  const attempts = options.store ?? new AttemptStore(lateAttempt(options.attempt));
  const journal = new JournalStore();
  await journal.saveCapacityReservation(heldReservation());
  if (options.uncertainDispatch !== false) {
    journal.entries.push(uncertainDispatchEntry());
  }
  const runner = new RunnerFake({ worktree: options.worktree, session: options.session });
  const reader = new LateReader(options.answer ?? (() => null));
  const useCase = new ReconcileAttemptUseCase({
    attemptRepo: attempts,
    journal,
    runner: runner as unknown as ExecutionRunnerPort,
    ...(options.reader === false ? {} : { readLateStart: reader.read }),
  });
  return { attempts, journal, runner, reader, useCase };
}

// ---------------------------------------------------------------------------
// The late start
// ---------------------------------------------------------------------------

describe('the late start of an uncertain dispatch', () => {
  it('writes nothing when the worktree runs another session than the late start names', async () => {
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
      worktree: { state: 'running', sessionId: 'ses-other' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('unknown');
    // Nothing was written: no record was saved, no entry was journalled and
    // the reservation stays held.
    expect(attempts.saves).toHaveLength(0);
    expect(journal.entries).toHaveLength(1);
    expect(journal.released).toHaveLength(0);
    expect(attempts.records.get(ATTEMPT_ID)?.sessionId).toBeNull();
    expect(attempts.records.get(ATTEMPT_ID)?.state).toBe('reconciling');
  });

  it('does not cancel after a late refusal while a session runs in the worktree', async () => {
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'refused', reason: 'the runner refused the lane' }),
      worktree: { state: 'running', sessionId: 'ses-observed' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    // The session running in the worktree is adopted; the attempt is not
    // cancelled and its slot stays held.
    expect(result.outcome).toBe('active');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe('ses-observed');
    expect(stored?.outcome).toBeNull();
    expect(journal.released).toHaveLength(0);
  });

  it('writes nothing after a late refusal while the worktree cannot be read', async () => {
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'refused', reason: 'the runner refused the lane' }),
      worktree: { state: 'unknown', reason: 'the worktree could not be read' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('unknown');
    expect(attempts.saves).toHaveLength(0);
    expect(journal.entries).toHaveLength(1);
    expect(journal.released).toHaveLength(0);
    expect(attempts.records.get(ATTEMPT_ID)?.state).toBe('reconciling');
  });

  it('answers as without a reader when the reader throws or has no result', async () => {
    const plain = await scenario({ reader: false });
    const withoutReader = await plain.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    const readers: ReadonlyArray<readonly [string, () => unknown]> = [
      ['a reader that throws', () => new Error('the reader failed')],
      ['a reader with no result', () => null],
      ['a reader with a start without a session id', () => ({ outcome: 'started' })],
      ['a reader with a null session id', () => ({ outcome: 'started', sessionId: null })],
      ['a reader with a reason of another type', () => ({ outcome: 'refused', reason: 7 })],
      ['a reader with an outcome of another type', () => ({ outcome: 'not-an-outcome' })],
      ['a reader with an array-like answer', () => ({ length: 0 })],
    ];

    for (const [name, answer] of readers) {
      const withReader = await scenario({ answer });
      const result = await withReader.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

      expect(result.outcome, name).toBe(withoutReader.outcome);
      expect(result.outcome === 'unknown' ? result.reason : '', name).toBe(
        withoutReader.outcome === 'unknown' ? withoutReader.reason : '',
      );
      expect(withReader.attempts.saves.length, name).toBe(plain.attempts.saves.length);
      expect(withReader.journal.entries.length, name).toBe(plain.journal.entries.length);
      expect(withReader.journal.released, name).toEqual(plain.journal.released);
      expect(withReader.attempts.records.get(ATTEMPT_ID), name).toEqual(
        plain.attempts.records.get(ATTEMPT_ID),
      );
    }
  });

  it('answers as without a reader when the late start carries a runner record that is not one', async () => {
    const plain = await scenario({ reader: false });
    const withoutReader = await plain.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    const malformed: ReadonlyArray<readonly [string, unknown]> = [
      ['an array', []],
      ['an unknown kind', { kind: 'invalid' }],
      ['a missing kind', { remotePort: null, host: null, agent: null, model: null, variant: null }],
      ['a port of another type', { ...LATE_RUNNER, remotePort: '4166' }],
      ['a port out of range', { ...LATE_RUNNER, remotePort: 70000 }],
      ['a host of another type', { ...LATE_RUNNER, host: 7 }],
      ['a host that is no ssh destination', { ...LATE_RUNNER, host: 'host with spaces' }],
      ['a model of another type', { ...LATE_RUNNER, model: {} }],
      ['a host name of another type', { ...LATE_RUNNER, hostName: 7 }],
      ['a host name that is not one', { ...LATE_RUNNER, hostName: 'not a host name' }],
      ['a free-seat flag of another type', { ...LATE_RUNNER, useFreeSeats: 'yes' }],
    ];

    for (const [name, runner] of malformed) {
      const withReader = await scenario({
        answer: () => ({ outcome: 'started', sessionId: 'ses-late', runner }),
        worktree: { state: 'idle' },
      });

      const result = await withReader.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

      // The malformed answer counts as no result: the attempt stays open and
      // no runner record is ever written on it.
      expect(result.outcome, name).toBe(withoutReader.outcome);
      expect(result.outcome === 'unknown' ? result.reason : '', name).toBe(
        withoutReader.outcome === 'unknown' ? withoutReader.reason : '',
      );
      expect(withReader.attempts.saves, name).toHaveLength(0);
      expect(withReader.journal.entries.length, name).toBe(plain.journal.entries.length);
      expect(withReader.journal.released, name).toEqual(plain.journal.released);
      const stored = withReader.attempts.records.get(ATTEMPT_ID);
      expect(stored?.state, name).toBe('reconciling');
      expect(stored?.sessionId, name).toBeNull();
      expect(stored?.runner, name).toBeUndefined();
    }
  });

  it('keeps the runner record of a late start that names the lane host', async () => {
    const laneRunner: AttemptRunnerRecord = {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lanehost',
      hostName: 'lane-host',
      agent: 'lane',
      model: 'provider/model-1',
      variant: null,
      useFreeSeats: true,
    };
    const { attempts, useCase } = await scenario({
      answer: () => ({ outcome: 'started', sessionId: 'ses-late', runner: laneRunner }),
      worktree: { state: 'idle' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('active');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe('ses-late');
    // The runner record of the answer is the one the attempt carries.
    expect(stored?.runner).toEqual(laneRunner);
  });

  it('records the session of a late start and goes on with it as running', async () => {
    const { attempts, journal, runner, useCase } = await scenario({
      answer: () => ({ outcome: 'started', sessionId: 'ses-late', runner: LATE_RUNNER }),
      worktree: { state: 'idle' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('active');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe('ses-late');
    // The runner record of the answer is the one the attempt carries.
    expect(stored?.runner).toEqual(LATE_RUNNER);
    // The session was recorded before the reconcile went on with it.
    const reconcileEntries = journal.entries.filter((entry) => entry.action === 'reconcile');
    expect(reconcileEntries[0]?.status).toBe('completed');
    expect(reconcileEntries[0]?.sessionId).toBe('ses-late');
    expect(reconcileEntries[0]?.detail).toContain('ses-late');
    expect(runner.inspectedSessions).toEqual(['ses-late']);
  });

  it('ends an attempt whose late session has already ended', async () => {
    const receipt: CommandCompletionReceipt = {
      attemptId: ATTEMPT_ID,
      sessionId: 'ses-late',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    };
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
      worktree: { state: 'idle' },
      session: {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'ended',
        completionReceipt: receipt,
        artifactsCollected: false,
      },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('ended');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('ended');
    expect(stored?.sessionId).toBe('ses-late');
    expect(stored?.completionReceipt).toEqual(receipt);
    // The ended attempt gave its slot back.
    expect(journal.released).toEqual([ATTEMPT_ID]);
  });

  it('cancels after a late refusal on an idle worktree and frees the slot', async () => {
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'refused', reason: 'model provider/model-1 not found' }),
      worktree: { state: 'idle' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('cancelled');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('cancelled');
    expect(stored?.outcome).toBe('stopped');
    expect(stored?.stopReason).toBe('model-missing');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    const reconcileEntries = journal.entries.filter((entry) => entry.action === 'reconcile');
    expect(reconcileEntries).toHaveLength(1);
    expect(reconcileEntries[0]?.status).toBe('completed');
  });

  it('settles a dispatching attempt from its late result', async () => {
    const { attempts, reader, useCase } = await scenario({
      attempt: { state: 'dispatching' },
      // A dispatching attempt holds no uncertain dispatch entry; the reader is
      // asked for it all the same.
      uncertainDispatch: false,
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
      worktree: { state: 'idle' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(reader.asked).toHaveLength(1);
    expect(reader.asked[0]?.state).toBe('dispatching');
    expect(result.outcome).toBe('active');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.state).toBe('running');
    expect(stored?.sessionId).toBe('ses-late');
  });

  it('answers as without a reader when the late start names another host than the recorded one', async () => {
    const recorded: AttemptRunnerRecord = { ...LATE_RUNNER, host: 'lanehost', hostName: 'lane-host' };
    const plain = await scenario({ reader: false, attempt: { runner: recorded } });
    const withoutReader = await plain.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    const others: ReadonlyArray<Partial<AttemptRunnerRecord>> = [
      { kind: 'agy' },
      { remotePort: 4167 },
      { host: 'otherhost' },
      { hostName: 'other-host' },
      { hostName: null },
    ];
    for (const other of others) {
      const name = JSON.stringify(other);
      const { attempts, journal, reader, useCase } = await scenario({
        attempt: { runner: recorded },
        answer: () => ({ outcome: 'started', sessionId: 'ses-late', runner: { ...recorded, ...other } }),
      });

      const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

      expect(reader.asked, name).toHaveLength(1);
      expect(result, name).toEqual(withoutReader);
      expect(attempts.saves, name).toHaveLength(0);
      expect(journal.entries, name).toHaveLength(1);
      expect(journal.released, name).toHaveLength(0);
    }
  });

  it('takes the seat of the late start and keeps the free-seat policy of the dispatch', async () => {
    const recorded: AttemptRunnerRecord = { ...LATE_RUNNER, hostName: null, useFreeSeats: false };
    const { attempts, useCase } = await scenario({
      attempt: { runner: recorded },
      answer: () => ({ outcome: 'started', sessionId: 'ses-late', runner: { ...LATE_RUNNER, agent: 'lane' } }),
    });

    await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(attempts.records.get(ATTEMPT_ID)?.runner).toEqual({
      ...LATE_RUNNER,
      agent: 'lane',
      useFreeSeats: false,
    });
  });

  it('writes nothing after a late start while the worktree cannot be read', async () => {
    const { attempts, journal, useCase } = await scenario({
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
      worktree: { state: 'unknown', reason: 'the worktree could not be read' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result).toEqual({
      outcome: 'unknown',
      attempt: lateAttempt(),
      reason: 'the worktree could not be read',
    });
    expect(attempts.saves).toHaveLength(0);
    expect(journal.entries).toHaveLength(1);
    expect(journal.released).toHaveLength(0);
  });

  it('cancels with the stop reason of an unavailable runner, once, also when asked again', async () => {
    const { attempts, journal, reader, useCase } = await scenario({
      answer: () => ({ outcome: 'runner-unavailable', reason: 'model provider/model-1 not found' }),
    });

    const first = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
    const settled = attempts.records.get(ATTEMPT_ID);
    const entries = journal.entries.length;
    const second = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(first.outcome).toBe('cancelled');
    expect(settled?.stopReason).toBe('runner-unavailable');
    // The repeated reconcile asks nobody and changes nothing.
    expect(second.outcome).toBe('refused');
    expect(reader.asked).toHaveLength(1);
    expect(attempts.saves).toHaveLength(1);
    expect(attempts.records.get(ATTEMPT_ID)).toBe(settled);
    expect(journal.entries).toHaveLength(entries);
  });

  it('leaves an attempt alone that was cancelled while its late start was read', async () => {
    const store = new CancelledMeanwhileStore(lateAttempt());
    const { journal, reader, runner, useCase } = await scenario({
      store,
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    expect(result.outcome).toBe('refused');
    expect(reader.asked).toHaveLength(1);
    expect(store.records.get(ATTEMPT_ID)?.state).toBe('cancelled');
    expect(store.records.get(ATTEMPT_ID)?.sessionId).toBeNull();
    expect(journal.entries).toHaveLength(1);
    expect(runner.inspectedSessions).toHaveLength(0);
  });

  it('never asks for an attempt that is over or whose dispatch did not end uncertain', async () => {
    for (const state of ['cancelled', 'ended', 'collected', 'reconciling'] as const) {
      const { reader, attempts, useCase } = await scenario({
        attempt: { state },
        uncertainDispatch: false,
        answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
      });

      await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

      expect(reader.asked, state).toHaveLength(0);
      expect(attempts.records.get(ATTEMPT_ID)?.sessionId, state).toBeNull();
    }
  });

  it('never uses a result on a newer dispatch after a conflict', async () => {
    const store = new ConflictingAttemptStore(lateAttempt());
    const { attempts, journal, reader, useCase } = await scenario({
      store,
      answer: (attempt) =>
        attempt.dispatchRevision === 1 ? { outcome: 'started', sessionId: 'ses-late' } : null,
      worktree: { state: 'idle' },
    });

    const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });

    // The reader was asked again for the fresh record, so the answer of the
    // older dispatch never lands on the newer one.
    expect(reader.asked).toHaveLength(2);
    expect(reader.asked[0]?.dispatchRevision).toBe(1);
    expect(reader.asked[1]?.dispatchRevision).toBe(2);
    expect(result.outcome).toBe('unknown');
    const stored = attempts.records.get(ATTEMPT_ID);
    expect(stored?.sessionId).toBeNull();
    expect(stored?.state).toBe('dispatching');
    expect(journal.entries.some((entry) => entry.sessionId === 'ses-late')).toBe(false);
  });

  it('never asks for a blocked attempt or one with a session', async () => {
    const blocked = await scenario({
      attempt: { state: 'blocked' },
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
    });
    await blocked.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
    expect(blocked.reader.asked).toHaveLength(0);

    const withSession = await scenario({
      attempt: { state: 'running', sessionId: 'ses-known' },
      answer: () => ({ outcome: 'started', sessionId: 'ses-late' }),
    });
    await withSession.useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
    expect(withSession.reader.asked).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The pull runner's own answers
// ---------------------------------------------------------------------------

const PULL_REQUEST: StartRunnerSessionRequest = {
  attemptId: 'attempt-pull',
  dispatchRevision: 1,
  worktreePath: '/worktrees/pull',
  briefPackagePath: '/worktrees/pull/.lane/brief.md',
  baseCommit: BASE_COMMIT,
  stepLimit: 1,
  timeLimitSeconds: 600,
  model: 'provider/model-1',
  agent: 'lane',
  requiredCapabilities: CAPABILITIES,
};

const PULL_ENDS: ReadonlyArray<
  readonly [Extract<PullStartRead, { state: 'ended' | 'failed' }>, StartRunnerSessionResult]
> = [
  [
    { state: 'ended', outcome: 'started', sessionId: 'ses-pull', reason: null },
    { outcome: 'started', sessionId: 'ses-pull' },
  ],
  [
    { state: 'ended', outcome: 'started', sessionId: null, reason: null },
    { outcome: 'unknown', reason: 'pull-start-no-reason' },
  ],
  [
    { state: 'ended', outcome: 'refused', sessionId: null, reason: 'the lane was refused' },
    { outcome: 'refused', reason: 'the lane was refused' },
  ],
  [
    { state: 'ended', outcome: 'refused', sessionId: 'ses-other', reason: 'the lane was refused' },
    { outcome: 'unknown', reason: 'the lane was refused' },
  ],
  [
    { state: 'ended', outcome: 'refused', sessionId: null, reason: 'shadow-mode-not-launched' },
    { outcome: 'runner-unavailable', reason: 'shadow-mode-not-launched' },
  ],
  [
    { state: 'ended', outcome: 'blocked', sessionId: null, reason: 'the worktree holds a lane' },
    { outcome: 'blocked', reason: 'the worktree holds a lane' },
  ],
  [
    { state: 'ended', outcome: 'runner-unavailable', sessionId: null, reason: 'the runner is not set up' },
    { outcome: 'runner-unavailable', reason: 'the runner is not set up' },
  ],
  [
    { state: 'ended', outcome: 'unknown', sessionId: null, reason: null },
    { outcome: 'unknown', reason: 'pull-start-no-reason' },
  ],
  [
    { state: 'failed', code: 'path-refused' },
    { outcome: 'runner-unavailable', reason: 'pull-start-path-refused' },
  ],
  [
    { state: 'failed', code: 'not-registered' },
    { outcome: 'runner-unavailable', reason: 'pull-start-not-registered' },
  ],
  [
    { state: 'failed', code: 'lease-lost' },
    { outcome: 'unknown', reason: 'pull-start-lease-lost' },
  ],
];

/** The answer of a start without the runner record of the lane. */
function comparable(result: StartRunnerSessionResult): Record<string, unknown> {
  return result.outcome === 'started'
    ? { outcome: result.outcome, sessionId: result.sessionId }
    : { outcome: result.outcome, reason: result.reason };
}

describe('the pull runner answers', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-late-start-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('maps every end of a pull start as the runner does', async () => {
    for (const [index, [read, expected]] of PULL_ENDS.entries()) {
      expect(pullStartResultOf(read), JSON.stringify(read)).toEqual(expected);

      const client = {
        admitStart: async () => ({ admitted: true }),
        submitStart: async () => ({ outcome: 'submitted' }),
        readStart: async () => read,
        cancelStart: async () => undefined,
      };
      const inner = {
        describeCapabilities: () => CAPABILITIES,
        describeRunner: () => ({
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: null,
          variant: null,
        }),
        startSession: async () => {
          throw new Error('the pull runner must not fall back to ssh');
        },
        stopSession: async () => ({ outcome: 'unknown', reason: 'not used' }),
        inspectSession: async () => ACTIVE_STATUS,
      };
      const adapter = new PullRunnerAdapter({
        inner: inner as unknown as ExecutionRunnerPort,
        client: client as unknown as PullStartClientPort,
        ledger: new PullStartLedgerFileAdapter({ stateDir: dir }),
        runnerId: 'runner-pull',
        repository: async () => 'org/repo',
        now: () => Date.parse(NOW),
        sleep: async () => undefined,
      });

      const answer = await adapter.startSession({
        ...PULL_REQUEST,
        dispatchRevision: index + 1,
      });

      expect(comparable(answer), JSON.stringify(read)).toEqual(comparable(expected));
    }
  });
});
