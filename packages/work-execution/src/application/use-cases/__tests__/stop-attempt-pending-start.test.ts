/** A stop of a dispatching attempt also cancels the start that is still pending for it. */
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { StopAttemptUseCase, type StopAttemptDependencies } from '../StopAttemptUseCase.use-case.js';

const NOW = '2026-10-15T08:00:00.000Z';

function dispatching(over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'dispatching',
    dispatchRevision: 3,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...over,
  };
}

/** One stop on fresh in-memory stores; `events` holds the journal appends, cancels and aborts in the order they ran. */
async function stopOnce(record: AttemptRecord, cancel?: (attempt: AttemptRecord) => Promise<void>) {
  const events: string[] = [];
  const entries: ActionJournalEntryRecord[] = [];
  let saved = record;
  const attemptRepo = {
    findAttemptById: async () => saved,
    saveAttempt: async (next: AttemptRecord) => {
      saved = next;
    },
  } as unknown as AttemptRepositoryPort;
  const journal = {
    appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
      entries.push(entry);
      events.push(`journal:${entry.status}`);
    },
    listJournalEntriesForAttempt: async () => entries,
    releaseCapacityReservation: async () => true,
  } as unknown as ExecutionJournalPort;
  const runner = {
    abortWorktreeRun: async () => {
      events.push('abort');
      return { outcome: 'aborted', endedAtIso: NOW };
    },
    stopSession: async () => ({ outcome: 'still-running', reason: 'running' }),
  } as unknown as ExecutionRunnerPort;
  const deps: StopAttemptDependencies = {
    attemptRepo,
    journal,
    runner,
    ...(cancel === undefined
      ? {}
      : {
          cancelPendingStart: (attempt: AttemptRecord) => {
            events.push(`cancel:${attempt.id}:${String(attempt.dispatchRevision)}`);
            return cancel(attempt);
          },
        }),
  };
  const result = await new StopAttemptUseCase(deps).stopAttempt({ attemptId: record.id, nowIso: NOW });
  return { result, events, entries, saved };
}

const cancelsIn = (events: readonly string[]): string[] => events.filter((event) => event.startsWith('cancel:'));

describe('stopping an attempt whose start is pending', () => {
  it('cancels the pending start of a dispatching attempt before the worktree abort', async () => {
    for (const dispatchRevision of [0, 3]) {
      const { result, events } = await stopOnce(dispatching({ dispatchRevision }), async () => undefined);
      expect(result.outcome).toBe('cancelled');
      expect(events.slice(0, 3)).toEqual(['journal:intent-recorded', `cancel:attempt-1:${dispatchRevision}`, 'abort']);
      expect(cancelsIn(events)).toHaveLength(1);
    }
  });

  it('cancels no start for other states or without a dispatch revision', async () => {
    const records = [
      dispatching({ state: 'blocked' }),
      dispatching({ state: 'reconciling' }),
      dispatching({ state: 'running', sessionId: 'session-1' }),
      dispatching({ sessionId: 'session-1' }),
      dispatching({ dispatchRevision: undefined }),
      ...['3', 1.5, -1, null, Number.MAX_SAFE_INTEGER + 1].map((value) => dispatching({ dispatchRevision: value as unknown as number })),
    ];
    for (const record of records) {
      const { events } = await stopOnce(record, async () => undefined);
      expect(events.length, record.state).toBeGreaterThan(0);
      expect(cancelsIn(events), `${record.state} ${String(record.dispatchRevision)}`).toEqual([]);
    }
  });

  it('cancels no start for a stored record that the full attempt reader refuses', async () => {
    const records = [
      // Only what the repository itself checks, plus the two fields the cancel branches on.
      { id: 'attempt-1', workOrderId: 'wo-1', state: 'dispatching', dispatchRevision: 3 } as unknown as AttemptRecord,
      dispatching({ kind: 'unknown' as AttemptRecord['kind'] }),
      dispatching({ createdAtIso: undefined as unknown as string }),
    ];
    for (const record of records) {
      const { events } = await stopOnce(record, async () => undefined);
      expect(events).toContain('abort');
      expect(cancelsIn(events)).toEqual([]);
    }
  });

  it('answers the same stop when the cancel fails', async () => {
    const without = await stopOnce(dispatching());
    const failures = [
      async (): Promise<void> => Promise.reject(new Error('unreachable')),
      (): Promise<void> => {
        throw new Error('unreachable');
      },
    ];
    for (const failure of failures) {
      const failed = await stopOnce(dispatching(), failure);
      expect(cancelsIn(failed.events)).toHaveLength(1);
      expect(failed.result).toEqual(without.result);
      expect(failed.entries).toEqual(without.entries);
      expect(failed.saved).toEqual(without.saved);
      expect(failed.saved.state).toBe('cancelled');
    }
  });
});
