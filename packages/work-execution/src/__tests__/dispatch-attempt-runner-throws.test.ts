/**
 * Dispatch keeps the journal entry and the attempt record of a start when a
 * later runner call throws. Fixtures are copied from
 * `dispatch-attempt-session-durability.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../domain/execution-records.js';
import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../application/ports/out/AttemptRepositoryPort.out-port.js';
import type {
  ExecutionJournalPort,
  ReserveCapacityAtomicallyRequest,
  ReserveCapacityAtomicallyResult,
} from '../application/ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  StartRunnerSessionResult,
} from '../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../application/ports/out/ProcessTreeTerminationPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../application/ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../application/ports/out/WorkspacePort.out-port.js';
import { DispatchAttemptUseCase } from '../application/use-cases/DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../application/use-cases/PrepareBriefPackageUseCase.use-case.js';

const FAKE_BRIEF_PROSE = '# Frozen brief prose';

const FAKE_BRIEF_FILE = JSON.stringify({
  modelAssignment: {
    model: 'nvidia/z-ai/glm-5.3',
    agent: 'lane-agent',
    variant: 'default',
  },
  independentReviewer: 'reviewer-model',
});

const FAKE_BRIEF_DIGEST = simpleDeterministicHexDigest(FAKE_BRIEF_PROSE + '\n' + FAKE_BRIEF_FILE);

function makeAttemptRepo(): AttemptRepositoryPort & { attempts: Map<string, AttemptRecord> } {
  const attempts = new Map<string, AttemptRecord>();
  return {
    attempts,
    async saveAttempt(record) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId) {
      return [...attempts.values()].filter((attempt) => attempt.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

function makeJournal() {
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>();
  const journal = {
    entries,
    reservations,
    releaseCount: 0,
    heldFor(attemptId: string): boolean {
      return [...reservations.values()].some((r) => r.attemptId === attemptId && r.held);
    },
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation: CapacityReservationRecord) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations(hostId?: string) {
      return [...reservations.values()].filter(
        (reservation) => reservation.held && (hostId === undefined || reservation.hostId === hostId),
      );
    },
    async releaseCapacityReservation(attemptId: string, releasedAtIso: string) {
      journal.releaseCount += 1;
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically(
      _request: ReserveCapacityAtomicallyRequest,
    ): Promise<ReserveCapacityAtomicallyResult> {
      throw new Error('not used by dispatch of a reserved attempt');
    },
  };
  return journal satisfies ExecutionJournalPort;
}

function storedReservation(): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: '2026-10-15T08:00:00.000Z',
    releasedAtIso: null,
  };
}

function makeWorkOrderRepo(): WorkOrderRepositoryPort & { orders: Map<string, WorkOrderRecord> } {
  const orders = new Map<string, WorkOrderRecord>();
  return {
    orders,
    async saveWorkOrder(record) {
      orders.set(record.id, record);
    },
    async findWorkOrderById(workOrderId) {
      return orders.get(workOrderId) ?? null;
    },
    async listWorkOrdersByProject(projectId) {
      return [...orders.values()].filter((order) => projectId === undefined || order.projectId === projectId);
    },
  };
}

function storedWorkOrder(): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-0',
    laneId: 'lane-prior',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/prior/**'],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: '2026-10-14T08:00:00.000Z',
    updatedAtIso: '2026-10-14T08:00:00.000Z',
  };
}

function makeWorkspace(): WorkspacePort {
  return {
    async inspectWorktree(request) {
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit: request.baseCommit,
        matchesBaseCommit: true,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      };
    },
    async readWorktreeFile(_worktreePath, relativePath) {
      return relativePath === '.lane/brief-manifest.json' ? FAKE_BRIEF_FILE : FAKE_BRIEF_PROSE;
    },
  };
}

function validDispatchRequest() {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/attempt-1',
    briefPackagePath: '.lane/brief.md',
    briefDigest: FAKE_BRIEF_DIGEST,
    baseCommit: 'abc123',
    stepLimit: 40,
    timeLimitSeconds: 3600,
    expectedArtifacts: ['dist/report.json'],
    nowIso: '2026-10-15T08:00:00.000Z',
  };
}

const NOW = '2026-10-15T08:00:00.000Z';
const THROWN_TEXT = 'thrown-by-the-runner-call';
const USAGE = { tokensTotal: 120, wallSeconds: 30 };

function makeRunner(startResult: StartRunnerSessionResult) {
  const calls = { stop: [] as unknown[], inspect: [] as unknown[] };
  const port: ExecutionRunnerPort = {
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    describeRunner: () => ({
      kind: 'opencode',
      remotePort: 4166,
      host: null,
      agent: null,
      model: 'nvidia/z-ai/glm-5.3',
      variant: 'default',
    }),
    async startSession() {
      return startResult;
    },
    async inspectSession() {
      throw new Error('not used by dispatch of a reserved attempt');
    },
    async stopSession(request) {
      calls.stop.push(request);
      throw new Error(THROWN_TEXT);
    },
    async inspectWorktreeRun(ref) {
      calls.inspect.push(ref);
      throw new Error(THROWN_TEXT);
    },
  };
  return { port, calls };
}

function makeSetup(startResult: StartRunnerSessionResult = { outcome: 'started', sessionId: 'session-1' }) {
  const workOrderRepo = makeWorkOrderRepo();
  workOrderRepo.orders.set('wo-1', storedWorkOrder());
  const attemptRepo = makeAttemptRepo();
  const journal = makeJournal();
  journal.reservations.set('res-1', storedReservation());
  const runner = makeRunner(startResult);
  const processCalls: unknown[] = [];
  const processTreeTermination: ProcessTreeTerminationPort = {
    async terminateWorktreeProcesses(request) {
      processCalls.push(request);
      return { outcome: 'terminated', killed: 2 };
    },
  };
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace: makeWorkspace(),
    runner: runner.port,
    processTreeTermination,
  });
  return { attemptRepo, journal, runner, processCalls, useCase };
}

/**
 * Every save of a `running` record conflicts. The first one also leaves
 * `winner` as the stored record, as another writer would.
 */
function conflictRunningSaves(
  setup: ReturnType<typeof makeSetup>,
  winner: (stored: AttemptRecord) => AttemptRecord = (stored) => stored,
): void {
  const { attempts } = setup.attemptRepo;
  const save = setup.attemptRepo.saveAttempt.bind(setup.attemptRepo);
  let conflicts = 0;
  setup.attemptRepo.saveAttempt = async (record) => {
    if (record.state !== 'running') {
      return save(record);
    }
    if (conflicts === 0) {
      attempts.set(record.id, winner(attempts.get(record.id)!));
    }
    conflicts += 1;
    throw new AttemptRevisionConflictError(record.id, 1, 1);
  };
}

const uncertainEntry = (detail: string): ActionJournalEntryRecord =>
  expect.objectContaining({
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'abc123',
    recordedAtIso: NOW,
    status: 'uncertain',
    sessionId: 'session-1',
    detail,
  });

const STOP_CALL = expect.objectContaining({
  attemptId: 'attempt-1',
  sessionId: 'session-1',
  gracePeriodSeconds: 10,
  worktreePath: '/lanes/attempt-1',
});

const PROCESS_CALL = expect.objectContaining({
  attemptId: 'attempt-1',
  worktreePath: '/lanes/attempt-1',
  gracePeriodSeconds: 10,
});

function expectNoThrownText(setup: ReturnType<typeof makeSetup>, result: unknown): void {
  const seen = JSON.stringify([result, setup.journal.entries, [...setup.attemptRepo.attempts.values()]]);
  expect(seen).not.toContain(THROWN_TEXT);
}

function expectReservationHeld(setup: ReturnType<typeof makeSetup>): void {
  expect(setup.journal.releaseCount).toBe(0);
  expect(setup.journal.heldFor('attempt-1')).toBe(true);
}

describe('DispatchAttemptUseCase keeps the record of a start when a runner call throws', () => {
  it('keeps a blocked start when the look at the worktree throws', async () => {
    const setup = makeSetup({ outcome: 'blocked', reason: 'worktree is busy' });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(result).toMatchObject({ outcome: 'blocked', reason: 'worktree is busy' });
    expect(setup.journal.entries.at(-1)).toStrictEqual({
      id: expect.any(String),
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      action: 'dispatch',
      baseCommit: 'abc123',
      recordedAtIso: NOW,
      status: 'ambiguous',
      sessionId: null,
      detail:
        "Blocked: worktree is busy; reservation kept until 'attempt reconcile' or 'attempt stop' resolves the worktree",
    });
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({ state: 'blocked', sessionId: null });
    expect(setup.runner.calls.inspect).toHaveLength(1);
    expect(setup.processCalls).toStrictEqual([]);
    expectReservationHeld(setup);
    expectNoThrownText(setup, result);
  });

  it('records the started session when its stop throws after a second conflict', async () => {
    const setup = makeSetup();
    conflictRunningSaves(setup);

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason = 'second revision conflict; started session session-1 stopped (unknown)';
    expect(result).toMatchObject({ outcome: 'unknown', reason });
    expect(setup.journal.entries.at(-1)).toEqual(uncertainEntry(reason));
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({ state: 'dispatching', sessionId: null });
    expect(setup.runner.calls.stop).toEqual([STOP_CALL]);
    expect(setup.processCalls).toEqual([PROCESS_CALL]);
    expectReservationHeld(setup);
    expectNoThrownText(setup, result);
  });

  it('records the started session when its stop throws for an attempt that has ended', async () => {
    const setup = makeSetup();
    conflictRunningSaves(setup, (stored) => ({ ...stored, state: 'cancelled' }));

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason =
      'Attempt attempt-1 is in state cancelled; started session session-1 was not recorded and its stop was unknown';
    expect(result).toMatchObject({ outcome: 'unknown', reason });
    expect(setup.journal.entries.at(-1)).toEqual(uncertainEntry(reason));
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({ state: 'cancelled', sessionId: null });
    expect(setup.runner.calls.stop).toEqual([STOP_CALL]);
    expect(setup.processCalls).toEqual([PROCESS_CALL]);
    expectNoThrownText(setup, result);
  });

  it('records the started session when its stop throws after the record moved to another session', async () => {
    const setup = makeSetup({ outcome: 'started', sessionId: 'session-1', usage: USAGE });
    conflictRunningSaves(setup, (stored) => ({ ...stored, state: 'running', sessionId: 'session-1' }));
    const save = setup.attemptRepo.saveAttempt;
    let runningSaves = 0;
    setup.attemptRepo.saveAttempt = async (record) => {
      try {
        await save(record);
      } catch (error) {
        runningSaves += 1;
        // The second conflict is the save of the usage numbers.
        if (runningSaves === 2) {
          const stored = setup.attemptRepo.attempts.get(record.id)!;
          setup.attemptRepo.attempts.set(record.id, { ...stored, sessionId: 'session-2' });
        }
        throw error;
      }
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason = 'second revision conflict; started session session-1 stopped (unknown)';
    expect(result).toMatchObject({ outcome: 'unknown', reason });
    expect(setup.journal.entries.at(-1)).toEqual(uncertainEntry(reason));
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({ sessionId: 'session-2' });
    expect(setup.runner.calls.stop).toEqual([STOP_CALL]);
    expect(setup.processCalls).toStrictEqual([]);
    expectNoThrownText(setup, result);
  });

  it('stops and records the started session when the store cannot be read after a second conflict', async () => {
    const setup = makeSetup();
    conflictRunningSaves(setup);
    const find = setup.attemptRepo.findAttemptById.bind(setup.attemptRepo);
    let conflicted = false;
    const save = setup.attemptRepo.saveAttempt;
    let runningSaves = 0;
    setup.attemptRepo.saveAttempt = async (record) => {
      runningSaves += record.state === 'running' ? 1 : 0;
      conflicted = runningSaves >= 2;
      await save(record);
    };
    setup.attemptRepo.findAttemptById = async (attemptId) => {
      if (conflicted) {
        throw new Error(THROWN_TEXT);
      }
      return find(attemptId);
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason = 'second revision conflict; started session session-1 stopped (unknown)';
    expect(result).toMatchObject({ outcome: 'unknown', reason, attempt: { sessionId: 'session-1' } });
    expect(setup.journal.entries.at(-1)).toEqual(uncertainEntry(reason));
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({ state: 'dispatching', sessionId: null });
    expect(setup.runner.calls.stop).toEqual([STOP_CALL]);
    // Whose processes run in the worktree cannot be told, so none are ended.
    expect(setup.processCalls).toStrictEqual([]);
    expectReservationHeld(setup);
    expectNoThrownText(setup, result);
  });
});
