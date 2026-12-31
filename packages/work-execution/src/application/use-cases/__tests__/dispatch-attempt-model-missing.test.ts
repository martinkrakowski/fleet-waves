/**
 * Unit tests for the failed-start stop reason of a dispatch: a start the
 * runner refuses with `model-missing` is recorded as that stop reason, which
 * bars the model from the rest of the lane, while every other
 * runner-unavailable reason keeps the generic stop reason. Fixtures are
 * copied from `dispatch-agy-runner.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { historyEntryOf, selectSeat } from '../../../domain/seat-selection.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type {
  ExecutionJournalPort,
} from '../../ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
  StartRunnerSessionResult,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort, WorktreeInspection } from '../../ports/out/WorkspacePort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const FAKE_BRIEF_PROSE = '# Frozen brief prose';
const MODEL = 'provider-a/model-1';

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

function makeJournal(): ExecutionJournalPort & {
  entries: ActionJournalEntryRecord[];
  reservations: Map<string, CapacityReservationRecord>;
} {
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>();
  return {
    entries,
    reservations,
    async appendJournalEntry(entry) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations() {
      return [...reservations.values()].filter((reservation) => reservation.held);
    },
    async releaseCapacityReservation(attemptId, releasedAtIso) {
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically() {
      throw new Error('reserveCapacityAtomically must not be called');
    },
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

/** The runner fake: every start answers the one configured result. */
function makeRunner(startResult: StartRunnerSessionResult): ExecutionRunnerPort {
  const capabilities: RunnerIsolationCapabilities = {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  };
  const described: AttemptRunnerRecord = {
    kind: 'opencode',
    remotePort: 4166,
    host: null,
    agent: null,
    model: MODEL,
    variant: null,
  };
  return {
    describeCapabilities: () => capabilities,
    describeRunner: () => described,
    async startSession() {
      return startResult;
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
}

function makeWorkspace(manifestRaw: string): WorkspacePort {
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
      } satisfies WorktreeInspection;
    },
    readWorktreeFile: async (_worktreePath, relativePath) =>
      relativePath === '.lane/brief-manifest.json' ? manifestRaw : FAKE_BRIEF_PROSE,
  };
}

/** One dispatch setup whose runner start fails with the given result. */
async function dispatchWithFailedStart(startResult: StartRunnerSessionResult) {
  const manifestRaw = JSON.stringify({ modelAssignment: { model: MODEL, seatTool: 'opencode' } });
  const digest = simpleDeterministicHexDigest(FAKE_BRIEF_PROSE + '\n' + manifestRaw);
  const workOrderRepo = makeWorkOrderRepo();
  workOrderRepo.orders.set('wo-1', storedWorkOrder());
  const attemptRepo = makeAttemptRepo();
  const journal = makeJournal();
  journal.reservations.set('res-1', {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: '2026-10-15T08:00:00.000Z',
    releasedAtIso: null,
  });
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace: makeWorkspace(manifestRaw),
    runner: makeRunner(startResult),
  });
  const request = {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/attempt-1',
    briefPackagePath: '.lane/brief.md',
    briefDigest: digest,
    baseCommit: 'abc123',
    stepLimit: 40,
    timeLimitSeconds: 3600,
    expectedArtifacts: ['dist/report.json'],
    nowIso: '2026-10-15T08:00:00.000Z',
  };
  const result = await useCase.dispatchAttempt(request);
  const cancelled = attemptRepo.attempts.get('attempt-1') ?? null;
  const refusedEntry = journal.entries.find((entry) => entry.status === 'refused') ?? null;
  const reservation = [...journal.reservations.values()][0] ?? null;
  return { result, cancelled, refusedEntry, reservation };
}

/** A two-seat first-pass plan whose first seat is the model that stopped. */
function twoSeatPlan() {
  const created = SeatPlan.create({
    version: 1,
    'first-pass': [
      { id: 'seat-a', model: MODEL, tool: 'opencode' },
      { id: 'seat-b', model: 'provider-b/other-1', tool: 'opencode' },
    ],
    fix: [{ id: 'fix-a', model: 'provider-b/other-1', tool: 'opencode' }],
    review: [],
  });
  if (!created.success || created.value === undefined) {
    throw new Error('seat plan fixture is invalid');
  }
  return created.value;
}

describe('DispatchAttemptUseCase: the stop reason of a failed start', () => {
  it('records stopReason model-missing and bars the model when a start refuses with model-missing', async () => {
    const { result, cancelled, refusedEntry, reservation } = await dispatchWithFailedStart({
      outcome: 'runner-unavailable',
      reason: 'model-missing',
    });

    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'model-missing' });
    expect(cancelled).not.toBeNull();
    expect(cancelled?.state).toBe('cancelled');
    expect(cancelled?.stopReason).toBe('model-missing');
    expect(refusedEntry?.stopReason).toBe('model-missing');
    expect(refusedEntry?.detail).toBe('model-missing');
    expect(reservation?.held).toBe(false);

    const selection = selectSeat({
      plan: twoSeatPlan(),
      role: 'first-pass',
      history: [historyEntryOf(cancelled!)],
    });
    expect(selection.ok).toBe(true);
    if (selection.ok) {
      expect(selection.seat.id).toBe('seat-b');
    }
  });

  it('keeps stopReason runner-unavailable for other runner-unavailable reasons including provider codes and extra text', async () => {
    for (const reason of ['provider-billing', 'step1-nonzero-exit', 'model-missing extra', 'Model-Missing']) {
      const { result, cancelled, refusedEntry } = await dispatchWithFailedStart({
        outcome: 'runner-unavailable',
        reason,
      });

      expect(result).toEqual({ outcome: 'runner-unavailable', reason });
      expect(cancelled?.stopReason).toBe('runner-unavailable');
      expect(refusedEntry?.stopReason).toBe('runner-unavailable');
    }
  });
});
