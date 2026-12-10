/**
 * Dispatch keeps a recoverable attempt record when the runner start throws or
 * a journal write after the start fails. Fixtures are copied from
 * `dispatch-records-time-limit.test.ts`.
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
import type { ExecutionObservationPort } from '../application/ports/out/ExecutionObservationPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
  StartRunnerSessionResult,
} from '../application/ports/out/ExecutionRunnerPort.out-port.js';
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

const UNKNOWN_START: StartRunnerSessionResult = { outcome: 'unknown', reason: 'no answer from the runner' };
const FAILING_WRITES: readonly ActionJournalEntryRecord['status'][] = ['completed', 'uncertain'];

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

function makeJournal(failingStatuses: readonly ActionJournalEntryRecord['status'][]) {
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
      if (failingStatuses.includes(entry.status)) {
        throw new Error('journal write failed');
      }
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

function makeRunner(options: { startResult?: StartRunnerSessionResult; startThrows?: boolean }) {
  const capabilities: RunnerIsolationCapabilities = {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  };
  const startCalls: Parameters<ExecutionRunnerPort['startSession']>[0][] = [];
  const port: ExecutionRunnerPort = {
    describeCapabilities: () => capabilities,
    describeRunner: () => ({
      kind: 'opencode',
      remotePort: 4166,
      host: null,
      agent: null,
      model: 'nvidia/z-ai/glm-5.3',
      variant: 'default',
    }),
    async startSession(request) {
      startCalls.push(request);
      if (options.startThrows) {
        throw new Error('runner transport failed');
      }
      return options.startResult ?? { outcome: 'started', sessionId: 'session-1' };
    },
    async inspectSession() {
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      };
    },
    async stopSession() {
      return { outcome: 'still-running', reason: 'grace period elapsed' };
    },
  };
  return { port, startCalls };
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

function makeDispatchSetup(
  options: {
    startResult?: StartRunnerSessionResult;
    startThrows?: boolean;
    failingStatuses?: readonly ActionJournalEntryRecord['status'][];
    observation?: ExecutionObservationPort;
  } = {},
) {
  const workOrderRepo = makeWorkOrderRepo();
  workOrderRepo.orders.set('wo-1', storedWorkOrder());
  const attemptRepo = makeAttemptRepo();
  const journal = makeJournal(options.failingStatuses ?? []);
  journal.reservations.set('res-1', storedReservation());
  const runner = makeRunner(options);
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace: makeWorkspace(),
    runner: runner.port,
    ...(options.observation ? { observation: options.observation } : {}),
  });
  return { attemptRepo, journal, runner, useCase };
}

function expectReservationHeld(setup: ReturnType<typeof makeDispatchSetup>): void {
  expect(setup.journal.releaseCount).toBe(0);
  expect(setup.journal.heldFor('attempt-1')).toBe(true);
}

describe('DispatchAttemptUseCase keeps a recoverable record around the runner start', () => {
  it('returns unknown and transitions attempt to reconciling when runner.startSession throws', async () => {
    const setup = makeDispatchSetup({ startThrows: true });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'Runner startSession threw: runner transport failed',
      attempt: { state: 'reconciling', sessionId: null },
    });
    expect(setup.attemptRepo.attempts.get('attempt-1')?.state).toBe('reconciling');
    expect(setup.journal.entries.at(-1)).toMatchObject({
      status: 'uncertain',
      sessionId: null,
      detail: 'Runner startSession threw: runner transport failed',
    });
    expectReservationHeld(setup);
  });

  it('returns unknown and leaves the attempt dispatching when the uncertain journal append also throws after startSession throws', async () => {
    const setup = makeDispatchSetup({ startThrows: true, failingStatuses: FAILING_WRITES });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'Runner startSession threw: runner transport failed',
      attempt: { state: 'dispatching' },
    });
    expect(setup.attemptRepo.attempts.get('attempt-1')?.state).toBe('dispatching');
    expectReservationHeld(setup);
  });

  it('returns unknown and leaves the attempt dispatching when the uncertain journal append throws after startSession returns unknown', async () => {
    const setup = makeDispatchSetup({ startResult: UNKNOWN_START, failingStatuses: FAILING_WRITES });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'no answer from the runner',
      attempt: { state: 'dispatching' },
    });
    expect(setup.attemptRepo.attempts.get('attempt-1')?.state).toBe('dispatching');
    expectReservationHeld(setup);
  });

  it('persists running attempt with sessionId when completed journal append throws after startSession returns started', async () => {
    const setup = makeDispatchSetup({ failingStatuses: FAILING_WRITES });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'started',
      sessionId: 'session-1',
      attempt: { state: 'running', sessionId: 'session-1' },
    });
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({
      state: 'running',
      sessionId: 'session-1',
    });
    expectReservationHeld(setup);
  });

  it('returns unknown when the running save conflicts after the completed journal append throws', async () => {
    const setup = makeDispatchSetup({ failingStatuses: ['completed'] });
    const save = setup.attemptRepo.saveAttempt.bind(setup.attemptRepo);
    setup.attemptRepo.saveAttempt = async (record) => {
      if (record.state === 'running') {
        throw new AttemptRevisionConflictError(record.id, 1, 1);
      }
      await save(record);
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'second revision conflict; started session session-1 stopped (still-running)',
    });
    expect(setup.journal.entries.at(-1)).toMatchObject({ status: 'uncertain', sessionId: 'session-1' });
    expectReservationHeld(setup);
  });

  it('skips observation publish when completed journal append throws after startSession returns started', async () => {
    const published: unknown[] = [];
    const observation: ExecutionObservationPort = {
      async publishExecutionObservation(entry) {
        published.push(entry);
        return { outcome: 'published' };
      },
    };
    const setup = makeDispatchSetup({ failingStatuses: FAILING_WRITES, observation });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(setup.runner.startCalls).toHaveLength(1);
    expect(result.outcome).toBe('started');
    expect(published).toHaveLength(0);
  });
});
