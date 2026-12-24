/** A stop that finds its attempt already finished by another writer looks before ending the worktree's processes. */
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRevisionConflictError, type AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../../ports/out/ProcessTreeTerminationPort.out-port.js';
import { StopAttemptUseCase } from '../StopAttemptUseCase.use-case.js';

const NOW = '2026-10-15T08:00:00.000Z';
const WORKTREE = '/lanes/lane-1';
const LEFT_ALONE = 'Process tree left alone: the worktree is not shown to be free';

const RECEIPT = {
  attemptId: 'attempt-1',
  sessionId: 'session-1',
  endedAtIso: NOW,
  authoritative: true,
  exitStatus: 0,
  stoppedByRequest: true,
};

function record(over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: 'abc123',
    state: 'running',
    dispatchRevision: 3,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...over,
  };
}

const later = (over: Partial<AttemptRecord> = {}): AttemptRecord =>
  record({ id: 'attempt-2', sessionId: 'session-2', ...over });

/** The two ways a stop ends an attempt: by its session, or by its worktree when it has none. */
const STOP_PATHS = [
  { path: 'by session', stopped: record(), outcome: 'terminated' },
  { path: 'by worktree', stopped: record({ state: 'dispatching', sessionId: null }), outcome: 'cancelled' },
] as const;

interface Scenario {
  /** The record the first save conflicts with; absent means the save goes in. */
  readonly fresh?: AttemptRecord;
  readonly others?: readonly AttemptRecord[];
  readonly listFails?: boolean;
}

/** One stop on fake ports. `ended` lists the worktree of each process tree call. */
async function stopOnce(stopped: AttemptRecord, { fresh, others = [], listFails }: Scenario) {
  const ended: string[] = [];
  const reads: string[] = [];
  const released: string[] = [];
  const entries: ActionJournalEntryRecord[] = [];
  let stored = stopped;
  let conflict = fresh;
  const attemptRepo = {
    findAttemptById: async () => stored,
    saveAttempt: async (next: AttemptRecord) => {
      if (conflict) {
        stored = conflict;
        conflict = undefined;
        throw new AttemptRevisionConflictError(next.id, 1, 1);
      }
      stored = next;
    },
    listAttemptsByWorkOrder: async (workOrderId: string) => {
      reads.push(workOrderId);
      if (listFails) {
        throw new Error('unreadable');
      }
      return [stored, ...others];
    },
  } as unknown as AttemptRepositoryPort;
  const journal = {
    appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
      entries.push(entry);
    },
    listJournalEntriesForAttempt: async () => entries,
    releaseCapacityReservation: async (attemptId: string) => {
      released.push(attemptId);
      return true;
    },
  } as unknown as ExecutionJournalPort;
  const runner = {
    abortWorktreeRun: async () => ({ outcome: 'aborted', endedAtIso: NOW }),
    stopSession: async () => ({ outcome: 'terminated', receipt: RECEIPT }),
  } as unknown as ExecutionRunnerPort;
  const processTreeTermination: ProcessTreeTerminationPort = {
    terminateWorktreeProcesses: async ({ worktreePath }) => {
      ended.push(worktreePath);
      return { outcome: 'terminated', killed: 1 };
    },
  };
  const result = await new StopAttemptUseCase({
    attemptRepo,
    journal,
    runner,
    processTreeTermination,
  }).stopAttempt({ attemptId: stopped.id, nowIso: NOW });
  const ambiguous = entries.filter((entry) => entry.status === 'ambiguous').map((entry) => entry.detail);
  return { result, ended, reads, released, ambiguous, entries };
}

/** The stopped attempt as another writer left it. */
const finished = (stopped: AttemptRecord): AttemptRecord => ({ ...stopped, state: 'cancelled', revision: 1 });

describe.each(STOP_PATHS)('a late stop $path', ({ stopped, outcome }) => {
  it('leaves the processes of a later attempt in the same worktree alone', async () => {
    const unfinished = [
      later({ state: 'intent-recorded', sessionId: null }),
      later({ state: 'running' }),
      later({ state: 'ended', completionReceipt: { ...RECEIPT, authoritative: false } }),
    ];
    for (const other of unfinished) {
      const run = await stopOnce(stopped, { fresh: finished(stopped), others: [other] });
      expect(run.ended, other.state).toEqual([]);
      expect(run.released).toEqual(['attempt-1']);
      expect(run.ambiguous).toEqual([LEFT_ALONE]);
      expect(run.result).toMatchObject({ outcome, capacityReleased: true });
      expect(run.entries.at(-1)?.status).toBe('completed');
    }
  });

  it('leaves the processes alone when the later attempts cannot be read', async () => {
    const run = await stopOnce(stopped, { fresh: finished(stopped), listFails: true });
    expect(run.reads).toEqual(['wo-1']);
    expect(run.ended).toEqual([]);
    expect(run.released).toEqual(['attempt-1']);
    expect(run.ambiguous).toEqual([LEFT_ALONE]);
    expect(run.result).toMatchObject({ outcome, capacityReleased: true });
  });

  it('still ends the processes when no other attempt uses the worktree', async () => {
    const others = [
      later({ state: 'cancelled' }),
      later({ state: 'collected' }),
      later({ state: 'ended', completionReceipt: RECEIPT }),
      later({ state: 'running', worktreePath: '/lanes/lane-2' }),
    ];
    const run = await stopOnce(stopped, { fresh: finished(stopped), others });
    expect(run.reads).toEqual(['wo-1']);
    expect(run.ended).toEqual([WORKTREE]);
    expect(run.released).toEqual(['attempt-1']);
    expect(run.ambiguous).toEqual([]);
    expect(run.result).toMatchObject({ outcome, capacityReleased: true });
  });

  it('a stop without a conflict makes no extra read', async () => {
    // Neither a save that goes in nor one rebuilt on an unfinished record reads the other attempts.
    for (const fresh of [undefined, { ...stopped, revision: 1 }]) {
      const run = await stopOnce(stopped, { fresh, others: [later()] });
      expect(run.reads).toEqual([]);
      expect(run.ended).toEqual([WORKTREE]);
      expect(run.released).toEqual(['attempt-1']);
      expect(run.result).toMatchObject({ outcome, capacityReleased: true });
    }
  });
});
