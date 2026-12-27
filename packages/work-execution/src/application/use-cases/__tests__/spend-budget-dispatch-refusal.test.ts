/**
 * Dispatch and the provider spend budget: a first pass of a provider over its
 * cap, or with no readable budget answer, is refused before the dispatch intent.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { ProviderBudgetDecision } from '../../../domain/spend-ledger.js';
import type {
  ExecutionJournalPort,
  ReserveCapacityAtomicallyRequest,
  ReserveCapacityAtomicallyResult,
} from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { SpendBudgetCheckInput, SpendBudgetPort } from '../../ports/out/SpendBudgetPort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const PROSE = '# Frozen brief prose';
const MANIFEST = JSON.stringify({ modelAssignment: { model: 'acme/model-one' } });
const NOW = '2026-10-15T08:00:00.000Z';

function makeJournal(): ExecutionJournalPort & {
  entries: ActionJournalEntryRecord[];
  reservations: Map<string, CapacityReservationRecord>;
  releaseCount: number;
  heldFor(attemptId: string): boolean;
} {
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>();
  const journalState: ExecutionJournalPort & {
    entries: ActionJournalEntryRecord[];
    reservations: Map<string, CapacityReservationRecord>;
    releaseCount: number;
    heldFor(attemptId: string): boolean;
  } = {
    entries,
    reservations,
    releaseCount: 0,
    heldFor(attemptId) {
      return [...reservations.values()].some((r) => r.attemptId === attemptId && r.held);
    },
    async appendJournalEntry(entry) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations(hostId) {
      return [...reservations.values()].filter(
        (reservation) => reservation.held && (hostId === undefined || reservation.hostId === hostId),
      );
    },
    async releaseCapacityReservation(attemptId, releasedAtIso) {
      journalState.releaseCount += 1;
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically(
      request: ReserveCapacityAtomicallyRequest,
    ): Promise<ReserveCapacityAtomicallyResult> {
      const held = [...reservations.values()].filter((reservation) => reservation.held);
      if (request.checkBusyWorktree !== undefined) {
        const verdict = await request.checkBusyWorktree(held);
        if (verdict.outcome === 'busy-worktree') {
          return { outcome: 'busy-worktree', blockingAttemptId: verdict.blockingAttemptId };
        }
      }
      const duplicate = held.find((reservation) => reservation.attemptId === request.attemptId);
      if (duplicate !== undefined) {
        return {
          outcome: 'duplicate-attempt',
          attemptId: request.attemptId,
          existingReservationId: duplicate.id,
        };
      }
      const heldOnHost = held.filter((reservation) => reservation.hostId === request.record?.hostId);
      const maxSlots = request.maxSlots ?? 0;
      if (heldOnHost.length >= maxSlots) {
        return { outcome: 'no-free-slot', heldCount: heldOnHost.length, maxSlots };
      }
      const usedSlots = new Set(heldOnHost.map((reservation) => reservation.slotIndex));
      let slotIndex = 0;
      while (usedSlots.has(slotIndex)) {
        slotIndex += 1;
      }
      const reservation: CapacityReservationRecord = { ...request.record!, slotIndex };
      reservations.set(reservation.id, reservation);
      return { outcome: 'reserved', reservation };
    },
  };
  return journalState;
}

function storedReservation(overrides: Partial<CapacityReservationRecord> = {}): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: '2026-10-15T08:00:00.000Z',
    releasedAtIso: null,
    ...overrides,
  };
}

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-1',
  projectId: 'proj-1',
  taskId: 'task-0',
  laneId: 'lane-1',
  repository: 'git@example.org:acme/app.git',
  baseCommit: 'abc123',
  ownedPaths: ['packages/prior/**'],
  policyRevision: 'policy-7',
  prerequisiteWorkOrderIds: [],
  state: 'implementing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

/** A port answering per provider; a provider with no entry has no cap. */
function budgetOf(answers: Record<string, unknown>) {
  const checkProvider = vi.fn(
    async (input: SpendBudgetCheckInput) =>
      (input.provider in answers ? answers[input.provider] : { allowed: true }) as ProviderBudgetDecision,
  );
  return { checkProvider } satisfies SpendBudgetPort;
}

function setup(spendBudget: SpendBudgetPort, stored: readonly AttemptRecord[] = []) {
  const attempts = new Map<string, AttemptRecord>(stored.map((record) => [record.id, record]));
  const journal = makeJournal();
  journal.reservations.set('res-1', storedReservation());
  const startSession = vi.fn(async () => ({ outcome: 'started' as const, sessionId: 'session-1' }));
  const runner: ExecutionRunnerPort = {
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
      model: 'acme/model-one',
      variant: null,
    }),
    startSession,
    inspectSession: async () => {
      throw new Error('not used');
    },
    stopSession: async () => ({ outcome: 'still-running', reason: 'not used' }),
  };
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo: {
      saveWorkOrder: async () => {},
      findWorkOrderById: async () => WORK_ORDER,
      listWorkOrdersByProject: async () => [WORK_ORDER],
    },
    attemptRepo: {
      saveAttempt: async (record) => {
        attempts.set(record.id, record);
      },
      findAttemptById: async (id) => attempts.get(id) ?? null,
      listAttemptsByWorkOrder: async () => [...attempts.values()],
      listAllAttempts: async () => [...attempts.values()],
    },
    journal,
    workspace: {
      inspectWorktree: async (request) => ({
        worktreePath: request.worktreePath,
        checkedOutCommit: request.baseCommit,
        matchesBaseCommit: true,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      }),
      readWorktreeFile: async (_worktree, relativePath) =>
        relativePath === '.lane/brief-manifest.json' ? MANIFEST : PROSE,
    },
    runner,
    spendBudget,
  });
  const dispatch = () =>
    useCase.dispatchAttempt({
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      worktreePath: '/lanes/attempt-1',
      briefPackagePath: '.lane/brief.md',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
      baseCommit: 'abc123',
      stepLimit: 40,
      timeLimitSeconds: 3600,
      nowIso: NOW,
    });
  return { attempts, journal, startSession, dispatch };
}

describe('DispatchAttemptUseCase provider spend budget', () => {
  it('an exhausted provider refuses the first pass before the intent', async () => {
    const budget = budgetOf({ acme: { allowed: false, reason: 'budget-exhausted' } });
    const lane = setup(budget);

    const result = await lane.dispatch();

    expect(result).toEqual({ outcome: 'refused', reason: 'budget-exhausted' });
    expect(budget.checkProvider.mock.calls).toEqual([[{ provider: 'acme', nowIso: NOW }]]);
    expect(lane.journal.entries.map((entry) => entry.status)).toEqual(['refused']);
    expect(lane.journal.entries[0]?.detail).toContain('budget-exhausted');
    expect(lane.attempts.size).toBe(0);
    expect(lane.startSession).not.toHaveBeenCalled();
    expect(lane.journal.releaseCount).toBe(0);
  });

  it('an unreadable budget answer refuses budget-unknown', async () => {
    const thrown: SpendBudgetPort = {
      checkProvider: async () => {
        throw new Error('ledger down');
      },
    };
    for (const budget of [thrown, budgetOf({ acme: null }), budgetOf({ acme: { allowed: 'yes' } })]) {
      const lane = setup(budget);

      expect(await lane.dispatch()).toEqual({ outcome: 'refused', reason: 'budget-unknown' });
      expect(lane.journal.entries.map((entry) => entry.status)).toEqual(['refused']);
      expect(lane.startSession).not.toHaveBeenCalled();
    }
  });

  it('a fix round is not asked about budget', async () => {
    const budget = budgetOf({ acme: { allowed: false, reason: 'budget-exhausted' } });
    const prior: AttemptRecord = {
      id: 'attempt-0',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/lanes/attempt-1',
      baseCommit: 'abc123',
      state: 'collected',
      outcome: null,
      briefDigest: 'digest-0',
      briefPackagePath: '.lane/brief.md',
      sessionId: 'session-0',
      completionReceipt: null,
      artifacts: { headCommit: 'abc123' } as AttemptRecord['artifacts'],
      createdAtIso: NOW,
      updatedAtIso: NOW,
    };
    const fix: AttemptRecord = {
      ...prior,
      id: 'attempt-1',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-0',
      state: 'intent-recorded',
      briefDigest: 'digest-1',
      sessionId: null,
      artifacts: null,
    };
    const lane = setup(budget, [prior, fix]);

    const result = await lane.dispatch();

    expect(result.outcome).toBe('started');
    expect(budget.checkProvider).not.toHaveBeenCalled();
  });

  it('a provider with no configured budget is dispatched', async () => {
    const budget = budgetOf({ other: { allowed: false, reason: 'budget-exhausted' } });
    const lane = setup(budget);

    const result = await lane.dispatch();

    expect(result.outcome).toBe('started');
    expect(budget.checkProvider.mock.calls).toEqual([[{ provider: 'acme', nowIso: NOW }]]);
    expect(lane.startSession).toHaveBeenCalledTimes(1);
  });
});
