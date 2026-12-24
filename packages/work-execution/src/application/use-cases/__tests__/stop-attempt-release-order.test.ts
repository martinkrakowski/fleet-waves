/** A stop ends the worktree's processes while the attempt's reservation is still held. */
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../../ports/out/ProcessTreeTerminationPort.out-port.js';
import { StopAttemptUseCase } from '../StopAttemptUseCase.use-case.js';

const NOW = '2026-10-15T08:00:00.000Z';

/** The stop by session, and the stop by worktree of an attempt that has none. */
const PATHS = [
  { path: 'session', state: 'running', sessionId: 'session-1', outcome: 'terminated' },
  { path: 'worktree', state: 'dispatching', sessionId: null, outcome: 'cancelled' },
] as const;

type Failure = 'none' | 'port' | 'journal';

/** One stop on in-memory stores; `events` holds the process end and the release in the order they ran. */
async function stopOnce(path: (typeof PATHS)[number], failure: Failure = 'none') {
  const events: string[] = [];
  const entries: ActionJournalEntryRecord[] = [];
  let saved = {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: path.state,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: path.sessionId,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  } as AttemptRecord;
  const attemptRepo = {
    findAttemptById: async () => saved,
    saveAttempt: async (next: AttemptRecord) => {
      saved = next;
    },
  } as unknown as AttemptRepositoryPort;
  const journal = {
    appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
      if (failure === 'journal' && entry.detail?.startsWith('Process tree')) {
        throw new Error('journal unwritable');
      }
      entries.push(entry);
    },
    listJournalEntriesForAttempt: async () => entries,
    releaseCapacityReservation: async () => {
      events.push('release');
      return true;
    },
  } as unknown as ExecutionJournalPort;
  const runner = {
    abortWorktreeRun: async () => ({ outcome: 'aborted', endedAtIso: NOW }),
    stopSession: async () => ({
      outcome: 'terminated',
      receipt: {
        attemptId: 'attempt-1',
        sessionId: 'session-1',
        endedAtIso: NOW,
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      },
    }),
  } as unknown as ExecutionRunnerPort;
  const processTreeTermination = {
    terminateWorktreeProcesses: async () => {
      events.push('processes');
      if (failure === 'port') throw new Error('unreachable');
      return { outcome: 'terminated', killed: 0 };
    },
  } as unknown as ProcessTreeTerminationPort;
  const useCase = new StopAttemptUseCase({ attemptRepo, journal, runner, processTreeTermination });
  const stopped = useCase.stopAttempt({ attemptId: 'attempt-1', nowIso: NOW });
  return { stopped, events };
}

describe('the order of a stop', () => {
  it("ends the worktree's processes before it releases the reservation, by session and by worktree", async () => {
    for (const path of PATHS) {
      const { stopped, events } = await stopOnce(path);
      expect(await stopped, path.path).toMatchObject({ outcome: path.outcome, capacityReleased: true });
      expect(events, path.path).toEqual(['processes', 'release']);
    }
  });

  it('releases the reservation when ending the processes fails', async () => {
    for (const path of PATHS) {
      const port = await stopOnce(path, 'port');
      expect(await port.stopped, path.path).toMatchObject({ outcome: path.outcome, capacityReleased: true });
      expect(port.events, path.path).toEqual(['processes', 'release']);

      const journal = await stopOnce(path, 'journal');
      await expect(journal.stopped, path.path).rejects.toThrow('journal unwritable');
      expect(journal.events, path.path).toEqual(['processes', 'release']);
    }
  });
});
