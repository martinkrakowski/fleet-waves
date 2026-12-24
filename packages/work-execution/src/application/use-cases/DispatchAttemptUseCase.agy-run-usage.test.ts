import { describe, expect, it } from 'vitest';

import type {
  DispatchAttemptRequest,
  DispatchAttemptResult,
} from '../ports/in/DispatchAttemptPort.in-port.js';
import type { StartRunnerSessionResult } from '../ports/out/ExecutionRunnerPort.out-port.js';
import { AttemptRevisionConflictError } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { AttemptRecord } from '../../domain/execution-records.js';
import {
  DispatchAttemptUseCase,
  type DispatchAttemptDependencies,
} from './DispatchAttemptUseCase.use-case.js';

const BASE_COMMIT = 'a'.repeat(40);
const NOW_ISO = '2026-12-19T00:00:00.000Z';
const BRIEF_DIGEST = 'brief-digest';
const USAGE = { tokensTotal: 42, wallSeconds: 1.5 } as const;
const EARLIER_USAGE = { tokensTotal: 99, wallSeconds: 9 } as const;

type SeatKind = 'agy' | 'opencode';

const MODELS: Record<SeatKind, string> = {
  agy: 'gemini-3.1-pro',
  opencode: 'opencode/example-model',
};

function manifestFor(kind: SeatKind): string {
  const model = MODELS[kind];
  return JSON.stringify({
    modelAssignment: { model, seatTool: kind },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'first-1', model, tool: kind }],
      fix: [{ id: 'fix-1', model, tool: kind }],
      review: [],
    },
  });
}

const REQUEST: DispatchAttemptRequest = {
  attemptId: 'att-1',
  workOrderId: 'wo-1',
  worktreePath: '/lanes/att-1',
  briefPackagePath: '.lane/brief.md',
  briefDigest: BRIEF_DIGEST,
  baseCommit: BASE_COMMIT,
  stepLimit: 40,
  timeLimitSeconds: 60,
  nowIso: NOW_ISO,
};

function runnerRecord(kind: SeatKind) {
  const remotePort = kind === 'agy' ? null : 4096;
  return { kind, remotePort, host: null, agent: null, model: MODELS[kind], variant: null };
}

/** An attempt that was started before and is dispatched again. */
function earlierAttempt(agyRunUsage: AttemptRecord['agyRunUsage']): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/att-1',
    baseCommit: BASE_COMMIT,
    state: 'intent-recorded',
    revision: 0,
    outcome: null,
    briefDigest: BRIEF_DIGEST,
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: runnerRecord('agy'),
    agyRunUsage,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
  };
}

type StoreChange = (stored: AttemptRecord) => AttemptRecord | null;

interface Scenario {
  readonly start: () => StartRunnerSessionResult;
  readonly kind?: SeatKind;
  readonly existing?: AttemptRecord | null;
  /** Each entry makes one `running` save meet a conflict and says what the store holds then. */
  readonly conflicts?: readonly StoreChange[];
}

interface Dispatched {
  readonly result: DispatchAttemptResult;
  readonly saved: readonly AttemptRecord[];
  readonly journal: readonly unknown[];
  readonly stopped: readonly string[];
}

async function dispatch(scenario: Scenario): Promise<Dispatched> {
  const kind = scenario.kind ?? 'agy';
  const saved: AttemptRecord[] = [];
  const journal: unknown[] = [];
  const stopped: string[] = [];
  let stored: AttemptRecord | null = scenario.existing ?? null;
  const conflicts = [...(scenario.conflicts ?? [])];

  const runner = {
    describeRunner: () => runnerRecord(kind),
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    startSession: async () => scenario.start(),
    stopSession: async (request: { sessionId: string }) => {
      stopped.push(request.sessionId);
      return { outcome: 'stopped' };
    },
  };

  const deps = {
    workOrderRepo: {
      findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'project-1', state: 'ready' }),
    },
    attemptRepo: {
      findAttemptById: async () => stored,
      saveAttempt: async (attempt: AttemptRecord) => {
        const change = attempt.state === 'running' ? conflicts.shift() : undefined;
        if (change !== undefined) {
          stored = change(stored!);
          throw new AttemptRevisionConflictError(attempt.id, 0, 1);
        }
        saved.push(attempt);
        stored = attempt;
      },
    },
    journal: {
      listActiveReservations: async () => [
        {
          id: 'res-1',
          attemptId: 'att-1',
          hostId: 'host-1',
          slotIndex: 0,
          held: true,
          seatTool: kind,
          hostName: null,
          worktreePath: '/lanes/att-1',
          createdAtIso: NOW_ISO,
          releasedAtIso: null,
        },
      ],
      listJournalEntriesForAttempt: async () => [],
      appendJournalEntry: async (entry: unknown) => {
        journal.push(entry);
      },
      releaseCapacityReservation: async () => true,
    },
    workspace: {
      inspectWorktree: async () => ({
        matchesBaseCommit: true,
        checkedOutCommit: BASE_COMMIT,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
      }),
      readWorktreeFile: async (_worktreePath: string, relativePath: string) =>
        relativePath.endsWith('.json') ? manifestFor(kind) : 'frozen brief prose',
    },
    runner,
    agyRunner: runner,
    computeDigest: () => BRIEF_DIGEST,
  } as unknown as DispatchAttemptDependencies;

  const result = await new DispatchAttemptUseCase(deps).dispatchAttempt(REQUEST);
  return { result, saved, journal, stopped };
}

const started = (usage?: AttemptRecord['agyRunUsage']): StartRunnerSessionResult => ({
  outcome: 'started',
  sessionId: 'session-1',
  ...(usage ? { usage } : {}),
});

const carriesUsage = (attempt: AttemptRecord): boolean => Object.hasOwn(attempt, 'agyRunUsage');

describe('DispatchAttemptUseCase agy-run usage', () => {
  it('a started agy dispatch stores agyRunUsage on the running attempt', async () => {
    for (const usage of [USAGE, { tokensTotal: null, wallSeconds: null }, { tokensTotal: 0, wallSeconds: null }]) {
      const { result, saved, journal } = await dispatch({ start: () => started(usage) });

      expect(result.outcome).toBe('started');
      expect(saved.map((attempt) => [attempt.state, attempt.agyRunUsage])).toStrictEqual([
        ['dispatching', undefined],
        ['running', usage],
      ]);
      // The journal names the session only.
      expect(journal.at(-1)).toMatchObject({ status: 'completed', detail: 'Session started: session-1' });
      expect(JSON.stringify(journal)).not.toMatch(/usage|tokensTotal|wallSeconds/i);
    }
  });

  it('a non-started agy result does not store agyRunUsage', async () => {
    const starts: readonly (readonly [string, () => StartRunnerSessionResult])[] = [
      ['cancelled', () => ({ outcome: 'refused', reason: 'no' })],
      ['cancelled', () => ({ outcome: 'runner-unavailable', reason: 'no' })],
      ['blocked', () => ({ outcome: 'blocked', reason: 'no' })],
      ['reconciling', () => ({ outcome: 'unknown', reason: 'no' })],
      [
        'reconciling',
        () => {
          throw new Error('no');
        },
      ],
    ];
    const earlier = [null, earlierAttempt(EARLIER_USAGE), earlierAttempt(null)];

    for (const [finalState, start] of starts) {
      for (const existing of earlier) {
        const { saved } = await dispatch({ start, existing });
        expect(saved.map((attempt) => attempt.state)).toEqual(['dispatching', finalState]);
        expect(saved.filter(carriesUsage)).toEqual([]);
      }
    }
  });

  it('a re-dispatch stores the numbers of its own start only', async () => {
    const replaced = await dispatch({
      start: () => started(USAGE),
      existing: earlierAttempt(EARLIER_USAGE),
    });
    expect(replaced.saved.map((attempt) => attempt.agyRunUsage)).toEqual([undefined, USAGE]);

    const without = await dispatch({ start: () => started(), existing: earlierAttempt(EARLIER_USAGE) });
    expect(without.result.outcome).toBe('started');
    expect(without.saved.map((attempt) => attempt.state)).toEqual(['dispatching', 'running']);
    expect(without.saved.filter(carriesUsage)).toEqual([]);
  });

  it('a running save rebuilt after a conflict holds the numbers of this start only', async () => {
    const changes: readonly StoreChange[] = [
      (dispatching) => ({ ...dispatching, revision: 5 }),
      (dispatching) => ({ ...dispatching, state: 'reconciling', agyRunUsage: EARLIER_USAGE }),
      () => null,
    ];
    for (const change of changes) {
      const { result, saved } = await dispatch({ start: () => started(USAGE), conflicts: [change] });
      expect(result.outcome).toBe('started');
      expect(saved.at(-1)).toMatchObject({ state: 'running', sessionId: 'session-1' });
      expect(saved.at(-1)?.agyRunUsage).toEqual(USAGE);

      const without = await dispatch({ start: () => started(), conflicts: [change] });
      expect(without.saved.at(-1)?.state).toBe('running');
      expect(without.saved.filter(carriesUsage)).toEqual([]);
    }
  });

  it('a session recorded on a record another writer moved holds the numbers of this start only', async () => {
    const conflicts: readonly StoreChange[] = [
      (dispatching) => ({ ...dispatching, state: 'blocked', agyRunUsage: EARLIER_USAGE }),
    ];
    const { result, saved } = await dispatch({ start: () => started(USAGE), conflicts });
    expect(result.outcome).toBe('unknown');
    expect(saved.at(-1)).toMatchObject({ state: 'blocked', sessionId: 'session-1' });
    expect(saved.at(-1)?.agyRunUsage).toEqual(USAGE);

    const without = await dispatch({ start: () => started(), conflicts });
    expect(without.saved.at(-1)).toMatchObject({ state: 'blocked', sessionId: 'session-1' });
    expect(without.saved.filter(carriesUsage)).toEqual([]);
  });

  it('a record that already holds this session gets the numbers of this start', async () => {
    const adopted: StoreChange = (stored) => ({
      ...stored,
      state: 'running',
      sessionId: 'session-1',
      revision: 7,
    });
    const sameDispatch: StoreChange = (stored) => ({ ...stored, revision: 5 });

    for (const conflicts of [[adopted], [sameDispatch, adopted]]) {
      const { result, saved } = await dispatch({ start: () => started(USAGE), conflicts });
      expect(result).toMatchObject({ outcome: 'started', attempt: { agyRunUsage: USAGE } });
      expect(saved.map((attempt) => attempt.state)).toEqual(['dispatching', 'running']);
      expect(saved.at(-1)).toMatchObject({ sessionId: 'session-1', revision: 8, agyRunUsage: USAGE });

      // Without numbers there is nothing to add, so the record is not saved again.
      const without = await dispatch({ start: () => started(), conflicts });
      expect(without.result).toMatchObject({ outcome: 'started', attempt: { revision: 7 } });
      expect(without.saved.map((attempt) => attempt.state)).toEqual(['dispatching']);
    }
  });

  it('a conflict while the numbers are added is retried once and never costs the start', async () => {
    const adopted: StoreChange = (stored) => ({ ...stored, state: 'running', sessionId: 'session-1', revision: 7 });
    const updated: StoreChange = (stored) => ({ ...stored, revision: (stored.revision ?? 0) + 1 });

    const retried = await dispatch({ start: () => started(USAGE), conflicts: [adopted, updated] });
    expect(retried.result).toMatchObject({ outcome: 'started', attempt: { agyRunUsage: USAGE } });
    expect(retried.saved.map((attempt) => attempt.state)).toEqual(['dispatching', 'running']);
    expect(retried.saved.at(-1)).toMatchObject({ sessionId: 'session-1', revision: 9, agyRunUsage: USAGE });

    // A second conflict ends the attempt to add them: the other writer's record is reported as it is.
    const givenUp = await dispatch({ start: () => started(USAGE), conflicts: [adopted, updated, updated] });
    expect(givenUp.result).toMatchObject({ outcome: 'started', attempt: { revision: 9 } });
    expect(givenUp.saved.map((attempt) => attempt.state)).toEqual(['dispatching']);

    // A record that moved to another session never gets these numbers.
    const moved: StoreChange = (stored) => ({ ...stored, sessionId: 'session-2', revision: 8 });
    const foreign = await dispatch({ start: () => started(USAGE), conflicts: [adopted, moved] });
    expect(foreign.saved.filter(carriesUsage)).toEqual([]);
  });

  it('a record that moved on while the numbers were added is never reported as started', async () => {
    const adopted: StoreChange = (stored) => ({ ...stored, state: 'running', sessionId: 'session-1', revision: 7 });
    const updated: StoreChange = (stored) => ({ ...stored, revision: (stored.revision ?? 0) + 1 });
    const moves: readonly StoreChange[] = [
      (stored) => ({ ...stored, sessionId: 'session-2', revision: 9 }),
      (stored) => ({ ...stored, state: 'cancelled', sessionId: null, revision: 9 }),
      () => null,
    ];

    for (const move of moves) {
      // On the first addition of the numbers, and on its retry.
      for (const conflicts of [[adopted, move], [adopted, updated, move]]) {
        const { result, saved, journal, stopped } = await dispatch({ start: () => started(USAGE), conflicts });
        expect(result.outcome).toBe('unknown');
        expect(stopped).toEqual(['session-1']);
        expect(journal.at(-1)).toMatchObject({ status: 'uncertain', sessionId: 'session-1' });
        expect(saved.map((attempt) => attempt.state)).toEqual(['dispatching']);
      }
    }
  });

  it('a finished record that holds this session is not saved again for the numbers', async () => {
    const adopted: StoreChange = (stored) => ({ ...stored, state: 'running', sessionId: 'session-1' });
    const ended: StoreChange = (stored) => ({ ...stored, state: 'ended', sessionId: 'session-1' });

    // The record is finished at once, or finishes while the numbers are being added.
    for (const conflicts of [[ended], [adopted, ended]]) {
      const { result, saved } = await dispatch({ start: () => started(USAGE), conflicts });
      expect(result).toMatchObject({ outcome: 'unknown', attempt: { state: 'ended' } });
      expect(saved.map((attempt) => attempt.state)).toEqual(['dispatching']);
    }
  });

  it('an opencode start saves a running attempt without the agyRunUsage key', async () => {
    const { result, saved } = await dispatch({ kind: 'opencode', start: () => started() });

    expect(result).toMatchObject({ outcome: 'started' });
    const [dispatching, running] = saved;
    expect(JSON.stringify(running)).toBe(
      JSON.stringify({ ...dispatching, revision: 1, state: 'running', sessionId: 'session-1' }),
    );
    expect(saved.filter(carriesUsage)).toEqual([]);
  });
});
