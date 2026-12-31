import { describe, expect, it, vi } from 'vitest';

import type { PeriodicForgeSyncHaltState } from '../../../domain/periodic-forge-sync.js';
import type {
  ForgeRepositorySync,
  RecordForgeObservationResult,
} from '../../ports/in/RecordForgeObservationPort.in-port.js';
import {
  RunPeriodicForgeSyncUseCase,
  type RunPeriodicForgeSyncDependencies,
  type RunPeriodicForgeSyncJournalEntry,
} from '../RunPeriodicForgeSyncUseCase.use-case.js';

const NOW = '2026-12-30T10:00:00.000Z';
const ELEVEN_MINUTES_AGO = '2026-12-30T09:49:00.000Z';

function repository(projectId: string, problems: ForgeRepositorySync['problems'] = []): ForgeRepositorySync {
  return {
    projectId,
    repository: `example-org/${projectId}`,
    pullRequests: 2,
    mergeRecords: 1,
    ownerItems: 0,
    problems,
  };
}

interface HarnessOptions {
  readonly now?: string | (() => string);
  readonly haltState?: PeriodicForgeSyncHaltState;
  readonly lastRunAtIso?: string | null;
  /** The forge's answer, or `throws` for a forge that fails. */
  readonly result?: RecordForgeObservationResult | 'throws';
  readonly journalThrows?: boolean;
  readonly haltStateThrows?: boolean;
  readonly lastRunThrows?: boolean;
  readonly onHaltStateRead?: () => void;
  readonly onLastRunRead?: () => void;
}

interface Harness {
  readonly useCase: RunPeriodicForgeSyncUseCase;
  /** Every request the tick sent to the forge. */
  readonly calls: unknown[];
  /** Every journal entry the tick wrote. */
  readonly journal: RunPeriodicForgeSyncJournalEntry[];
}

function harness(options: HarnessOptions = {}): Harness {
  const calls: unknown[] = [];
  const journal: RunPeriodicForgeSyncJournalEntry[] = [];
  const result: RecordForgeObservationResult | 'throws' = options.result ?? {
    outcome: 'recorded',
    repositories: [repository('project-a')],
  };
  const dependencies: RunPeriodicForgeSyncDependencies = {
    forgeSync: {
      recordForgeObservation: async (request) => {
        calls.push(request);
        if (result === 'throws') throw new Error('the forge could not be read');
        return result;
      },
    },
    readHaltState: async () => {
      if (options.haltStateThrows) throw new Error('the halt marker could not be read');
      options.onHaltStateRead?.();
      return options.haltState ?? 'clear';
    },
    readLastRunAtIso: async () => {
      if (options.lastRunThrows) throw new Error('the sync journal could not be read');
      options.onLastRunRead?.();
      return options.lastRunAtIso ?? null;
    },
    recordSyncJournal: async (entry) => {
      journal.push(entry);
      if (options.journalThrows) throw new Error('the sync journal could not be written');
    },
    nowIso: () => (typeof options.now === 'function' ? options.now() : (options.now ?? NOW)),
  };
  return { useCase: new RunPeriodicForgeSyncUseCase(dependencies), calls, journal };
}

describe('RunPeriodicForgeSyncUseCase', () => {
  it('runs forge sync when due, journals the outcome, and skips while halted without calling the forge', async () => {
    const due = harness();
    const ran = await due.useCase.execute({});
    expect(ran).toEqual({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    expect(due.calls).toEqual([{}]);
    expect(due.journal).toEqual([
      { atIso: NOW, outcome: 'recorded', repositoryCount: 1, problemCount: 0 },
    ]);

    const halted = harness({ haltState: 'halted' });
    const skipped = await halted.useCase.execute({});
    expect(skipped).toEqual({
      outcome: 'skipped',
      reason: 'halted',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(halted.calls).toHaveLength(0);
    expect(halted.journal).toHaveLength(0);
  });

  it('records unavailable and thrown forge sync outcomes without throwing', async () => {
    const unavailable = harness({
      result: {
        outcome: 'unavailable',
        reason: 'sync-incomplete',
        repositories: [repository('project-a', ['forge-read-unavailable']), repository('project-b')],
      },
    });
    const reported = await unavailable.useCase.execute({});
    expect(reported).toEqual({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'unavailable',
      repositoryCount: 2,
      problemCount: 1,
    });
    expect(unavailable.journal).toEqual([
      { atIso: NOW, outcome: 'unavailable', repositoryCount: 2, problemCount: 1 },
    ]);

    const refused = harness({
      result: { outcome: 'refused', reason: 'profiles-unreadable' },
    });
    const notRead = await refused.useCase.execute({});
    expect(notRead).toEqual({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'refused',
      repositoryCount: 0,
      problemCount: 1,
    });

    const thrown = harness({ result: 'throws' });
    const failed = await thrown.useCase.execute({});
    expect(failed).toEqual({
      outcome: 'ran',
      reason: null,
      syncOutcome: 'threw',
      repositoryCount: 0,
      problemCount: 1,
    });
    expect(thrown.journal).toEqual([
      { atIso: NOW, outcome: 'threw', repositoryCount: 0, problemCount: 1 },
    ]);
  });

  it('waits for the interval after a sync whose journal entry could not be written', async () => {
    const tick = harness({ journalThrows: true });
    const first = await tick.useCase.execute({ intervalMinutes: 10 });
    expect(first).toEqual({
      outcome: 'refused',
      reason: 'journal-write-failed',
      syncOutcome: 'recorded',
      repositoryCount: 1,
      problemCount: 0,
    });
    expect(tick.calls).toHaveLength(1);

    const second = await tick.useCase.execute({ intervalMinutes: 10 });
    expect(second).toEqual({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(tick.calls).toHaveLength(1);
  });

  it('waits for the interval since its own last attempt when the journal holds an older time', async () => {
    const tick = harness({ lastRunAtIso: '2026-12-30T09:00:00.000Z' });
    const first = await tick.useCase.execute({ intervalMinutes: 10 });
    expect(first.outcome).toBe('ran');
    expect(tick.calls).toHaveLength(1);

    const second = await tick.useCase.execute({ intervalMinutes: 10 });
    expect(second).toEqual({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(tick.calls).toHaveLength(1);
  });

  it('skips while the halt state is unknown', async () => {
    const unknown = harness({ haltState: 'unknown' });
    const skipped = await unknown.useCase.execute({});
    expect(skipped).toEqual({
      outcome: 'skipped',
      reason: 'halt-unknown',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(unknown.calls).toHaveLength(0);
  });

  it('treats a halt state it cannot read as unknown', async () => {
    const unreadable = harness({ haltStateThrows: true });
    const skipped = await unreadable.useCase.execute({});
    expect(skipped).toEqual({
      outcome: 'skipped',
      reason: 'halt-unknown',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(unreadable.calls).toHaveLength(0);
  });

  it('refuses the tick when the journal of the last run cannot be read', async () => {
    const unreadable = harness({ lastRunThrows: true });
    const refused = await unreadable.useCase.execute({});
    expect(refused).toEqual({
      outcome: 'refused',
      reason: 'journal-unreadable',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(unreadable.calls).toHaveLength(0);
    expect(unreadable.journal).toHaveLength(0);
  });

  it('timestamps the sync after delayed preflight reads', async () => {
    let clock = '2026-12-30T10:00:00.000Z';
    let preflights = 0;
    const delayed = harness({
      now: () => clock,
      onHaltStateRead: () => {
        preflights += 1;
        if (preflights === 1) clock = '2026-12-30T10:05:00.000Z';
      },
      onLastRunRead: () => {
        if (preflights === 1) clock = '2026-12-30T10:11:00.000Z';
      },
    });
    const first = await delayed.useCase.execute({ intervalMinutes: 10 });
    expect(first.outcome).toBe('ran');
    expect(delayed.journal).toEqual([
      {
        atIso: '2026-12-30T10:11:00.000Z',
        outcome: 'recorded',
        repositoryCount: 1,
        problemCount: 0,
      },
    ]);

    clock = '2026-12-30T10:12:00.000Z';
    const second = await delayed.useCase.execute({ intervalMinutes: 10 });
    expect(second).toEqual({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(delayed.calls).toHaveLength(1);
  });

  it('reads once per interval when the clock was set back and the journal cannot be written', async () => {
    let clock = '2026-12-30T08:00:00.000Z';
    const tick = harness({ now: () => clock, lastRunAtIso: NOW, journalThrows: true });
    expect((await tick.useCase.execute({ intervalMinutes: 10 })).reason).toBe('journal-write-failed');
    clock = '2026-12-30T08:01:00.000Z';
    expect((await tick.useCase.execute({ intervalMinutes: 10 })).reason).toBe('not-due');
    expect(tick.calls).toHaveLength(1);
    clock = '2026-12-30T08:10:00.000Z';
    expect((await tick.useCase.execute({ intervalMinutes: 10 })).reason).toBe('journal-write-failed');
    expect(tick.calls).toHaveLength(2);
  });

  it('skips a tick while the one before still reads the forge, and runs again afterwards', async () => {
    const journal: string[] = [];
    let clock = '2026-12-30T10:00:00.000Z';
    let answer: (result: RecordForgeObservationResult) => void = () => undefined;
    let calls = 0;
    const useCase = new RunPeriodicForgeSyncUseCase({
      forgeSync: {
        recordForgeObservation: () => {
          calls += 1;
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      },
      readHaltState: async () => 'clear',
      readLastRunAtIso: async () => journal.at(-1) ?? null,
      recordSyncJournal: async (entry) => {
        journal.push(entry.atIso);
      },
      nowIso: () => clock,
    });

    const slow = useCase.execute({ intervalMinutes: 10 });
    await vi.waitFor(() => expect(calls).toBe(1));
    clock = '2026-12-30T10:15:00.000Z';
    expect(await useCase.execute({ intervalMinutes: 10 })).toEqual({
      outcome: 'skipped',
      reason: 'still-running',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(calls).toBe(1);

    answer({ outcome: 'recorded', repositories: [] });
    expect((await slow).outcome).toBe('ran');
    const next = useCase.execute({ intervalMinutes: 10 });
    await vi.waitFor(() => expect(calls).toBe(2));
    answer({ outcome: 'recorded', repositories: [] });
    expect((await next).outcome).toBe('ran');
    expect(journal).toEqual(['2026-12-30T10:00:00.000Z', '2026-12-30T10:15:00.000Z']);
  });

  it('runs again once the interval has passed since the journaled run', async () => {
    const tick = harness({ lastRunAtIso: ELEVEN_MINUTES_AGO });
    const ran = await tick.useCase.execute({ intervalMinutes: 10 });
    expect(ran.outcome).toBe('ran');
    expect(tick.calls).toHaveLength(1);

    const notDue = harness({ lastRunAtIso: ELEVEN_MINUTES_AGO });
    const skipped = await notDue.useCase.execute({ intervalMinutes: 30 });
    expect(skipped).toEqual({
      outcome: 'skipped',
      reason: 'not-due',
      syncOutcome: null,
      repositoryCount: 0,
      problemCount: 0,
    });
    expect(notDue.calls).toHaveLength(0);
  });
});
