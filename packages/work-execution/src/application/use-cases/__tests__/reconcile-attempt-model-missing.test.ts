/**
 * A `runner-unavailable` start whose reason is `model-missing` keeps that stop
 * reason when reconciliation settles it, whether from the settled start of an
 * ended worker command or from the late answer of its own dispatch. Every
 * other `runner-unavailable` reason keeps the generic stop reason. Stores and
 * runners are in-memory fakes; no file, process or network is touched.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
} from '../../../domain/execution-records.js';
import type {
  RunnerSessionStatus,
  StartRunnerSessionResult,
  WorktreeRunState,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { ReconcileAttemptUseCase, type ReconcileAttemptDependencies } from '../ReconcileAttemptUseCase.use-case.js';

const NOW = '2026-12-31T10:00:00.000Z';
const ATTEMPT_ID = 'attempt-model-missing';
const SESSION_ID = 'session-model-missing';
const WORK_ORDER_ID = 'wo-model-missing';
const BASE_COMMIT = 'a'.repeat(40);

const STORED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'host-a',
  agent: null,
  model: 'provider-a/model-1',
  variant: null,
  useFreeSeats: true,
};

function seedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: `/lanes/${ATTEMPT_ID}`,
    baseCommit: BASE_COMMIT,
    state: 'running',
    outcome: null,
    revision: 3,
    dispatchRevision: 2,
    briefDigest: 'digest-model-missing',
    briefPackagePath: '.lane/brief.md',
    sessionId: SESSION_ID,
    completionReceipt: null,
    artifacts: null,
    runner: STORED_RUNNER,
    createdAtIso: '2026-12-31T08:00:00.000Z',
    updatedAtIso: '2026-12-31T08:00:00.000Z',
    ...overrides,
  };
}

class AttemptStore {
  readonly saves: AttemptRecord[] = [];
  readonly records: Map<string, AttemptRecord>;

  constructor(seed: AttemptRecord) {
    this.records = new Map([[seed.id, seed]]);
  }

  async saveAttempt(record: AttemptRecord): Promise<void> {
    this.saves.push(record);
    this.records.set(record.id, record);
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    return this.records.get(attemptId) ?? null;
  }
}

class JournalStore {
  readonly entries: ActionJournalEntryRecord[] = [];
  readonly released: string[] = [];
  private readonly held = new Set([ATTEMPT_ID]);

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    this.entries.push(entry);
  }

  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }

  async releaseCapacityReservation(attemptId: string, _releasedAtIso: string): Promise<boolean> {
    this.released.push(attemptId);
    return this.held.delete(attemptId);
  }

  holds(attemptId: string): boolean {
    return this.held.has(attemptId);
  }
}

function settledStartStatus(reason: string): RunnerSessionStatus {
  return {
    runnerReachable: 'reachable',
    workspacePreparation: 'prepared',
    workerCommand: 'ended',
    completionReceipt: null,
    artifactsCollected: false,
    settledStart: {
      result: { outcome: 'runner-unavailable', reason },
    },
  } as unknown as RunnerSessionStatus;
}

async function settleDetachedStart(reason: string) {
  const attempts = new AttemptStore(seedAttempt());
  const journal = new JournalStore();
  const runner = {
    inspectSession: async () => settledStartStatus(reason),
    inspectWorktreeRun: async () => ({ state: 'idle' } as WorktreeRunState),
  };
  const deps = { attemptRepo: attempts, journal, runner } as unknown as ReconcileAttemptDependencies;
  const useCase = new ReconcileAttemptUseCase(deps);
  const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
  return { result, stored: attempts.records.get(ATTEMPT_ID), journal };
}

async function cancelAfterLateRefusal(reason: string) {
  const attempts = new AttemptStore(seedAttempt({ state: 'reconciling', sessionId: null }));
  const journal = new JournalStore();
  journal.entries.push({
    id: 'entry-dispatch',
    attemptId: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    action: 'dispatch',
    baseCommit: BASE_COMMIT,
    recordedAtIso: NOW,
    status: 'uncertain',
    sessionId: null,
    detail: 'the runner call did not answer',
  });
  const runner = {
    inspectWorktreeRun: async () => ({ state: 'idle' } as WorktreeRunState),
  };
  const readLateStart = async (): Promise<StartRunnerSessionResult> => ({ outcome: 'runner-unavailable', reason });
  const deps = { attemptRepo: attempts, journal, runner, readLateStart } as unknown as ReconcileAttemptDependencies;
  const useCase = new ReconcileAttemptUseCase(deps);
  const result = await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW });
  return { result, stored: attempts.records.get(ATTEMPT_ID), journal };
}

describe('ReconcileAttemptUseCase: the stop reason of a runner-unavailable start', () => {
  it('records stopReason model-missing and frees capacity when a settled start is unavailable with model-missing', async () => {
    const { result, stored, journal } = await settleDetachedStart('model-missing');

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.sessionId).toBeNull();
    expect(stored?.stopReason).toBe('model-missing');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.holds(ATTEMPT_ID)).toBe(false);
    expect(journal.entries.at(-1)?.stopReason).toBe('model-missing');
  });

  it('keeps stopReason runner-unavailable when a settled start is unavailable for another reason', async () => {
    const { result, stored, journal } = await settleDetachedStart('runner-offline');

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.stopReason).toBe('runner-unavailable');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.entries.at(-1)?.stopReason).toBe('runner-unavailable');
  });

  it('records stopReason model-missing and frees capacity after a late refusal with model-missing', async () => {
    const { result, stored, journal } = await cancelAfterLateRefusal('model-missing');

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.outcome).toBe('stopped');
    expect(stored?.stopReason).toBe('model-missing');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.holds(ATTEMPT_ID)).toBe(false);
    expect(journal.entries.at(-1)?.stopReason).toBe('model-missing');
  });

  it('keeps stopReason runner-unavailable after a late refusal for another reason', async () => {
    const { result, stored, journal } = await cancelAfterLateRefusal('runner-offline');

    expect(result.outcome).toBe('cancelled');
    expect(stored?.state).toBe('cancelled');
    expect(stored?.stopReason).toBe('runner-unavailable');
    expect(journal.released).toEqual([ATTEMPT_ID]);
    expect(journal.entries.at(-1)?.stopReason).toBe('runner-unavailable');
  });
});
