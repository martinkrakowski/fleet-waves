/**
 * Dispatch store and journal errors after `startSession` returned a session:
 * the session is stopped, the dispatch answers unknown, and a journal failure
 * never hides the stop.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type {
  ExecutionJournalPort,
  ReserveCapacityAtomicallyRequest,
  ReserveCapacityAtomicallyResult,
} from '../../ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  StartRunnerSessionResult,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { LaneDiffCheckPort } from '../../ports/out/LaneDiffCheckPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../../ports/out/ProcessTreeTerminationPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const BASE = 'a'.repeat(40);
const DESCENDANT = 'b'.repeat(40);
const NOW = '2026-10-15T08:00:00.000Z';
const PROSE = '# Frozen brief prose';
const MODEL = 'acme/minimax-m3.1-flash';

const SEAT_PLAN = {
  version: 1,
  'first-pass': [{ id: 'fp-1', model: MODEL, tool: 'opencode', agent: 'lane' }],
  fix: [{ id: 'fx-1', model: 'acme/argon-4', tool: 'opencode' }],
  review: [{ id: 'rv-1', model: 'acme/grok-4.7' }],
};

const MANIFEST = JSON.stringify({
  workOrderId: 'wo-1',
  modelAssignment: { model: MODEL, agent: 'lane', seatTool: 'opencode' },
  independentReviewer: 'acme/grok-4.7',
  seatPlan: SEAT_PLAN,
  allowedPathPrefixes: ['packages/example/src'],
  ownerDecisionReferences: [],
});

const MANIFEST_DIGEST = simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST);

type StoredChange = (stored: AttemptRecord) => AttemptRecord;

/** A `running` save meets a store error, or a revision conflict leaving the changed record stored. */
type RunningFault = Error | StoredChange;

function storedWorkOrder(): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-0',
    laneId: 'lane-prior',
    repository: 'git@example.org:acme/app.git',
    baseCommit: BASE,
    ownedPaths: ['packages/example/src/**'],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: '2026-10-14T08:00:00.000Z',
    updatedAtIso: '2026-10-14T08:00:00.000Z',
  };
}

function makeWorkOrderRepo(): WorkOrderRepositoryPort {
  const order = storedWorkOrder();
  return {
    async saveWorkOrder() {},
    async findWorkOrderById(workOrderId) {
      return workOrderId === order.id ? order : null;
    },
    async listWorkOrdersByProject() {
      return [order];
    },
  };
}

function storedReservation(): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

function makeJournal() {
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>();
  reservations.set('res-1', storedReservation());
  const state = {
    entries,
    failAll: false,
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      if (state.failAll) {
        throw new Error('journal unavailable');
      }
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      if (state.failAll) {
        throw new Error('journal unavailable');
      }
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation: CapacityReservationRecord) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations() {
      return [...reservations.values()].filter((reservation) => reservation.held);
    },
    async releaseCapacityReservation() {
      return false;
    },
    async reserveCapacityAtomically(
      _request: ReserveCapacityAtomicallyRequest,
    ): Promise<ReserveCapacityAtomicallyResult> {
      throw new Error('not used by these tests');
    },
  };
  return state satisfies ExecutionJournalPort;
}

function makeLaneDiffCheck(): LaneDiffCheckPort {
  return {
    async checkLaneDiff() {
      return { outcome: 'clean' };
    },
    async checkLaneDiffCommitRange() {
      return { outcome: 'clean' };
    },
  };
}

function makeSetup(
  options: {
    readonly conflicts?: readonly RunningFault[];
    readonly adoptedHead?: boolean;
    readonly failJournalAfterStart?: boolean;
    readonly usage?: AttemptRecord['agyRunUsage'];
  } = {},
) {
  const attempts = new Map<string, AttemptRecord>();
  const saved: AttemptRecord[] = [];
  const faults: RunningFault[] = [...(options.conflicts ?? [])];
  const attemptRepo: AttemptRepositoryPort & {
    attempts: Map<string, AttemptRecord>;
    saved: AttemptRecord[];
  } = {
    attempts,
    saved,
    async saveAttempt(record) {
      const fault = record.state === 'running' || record.sessionId !== null ? faults.shift() : undefined;
      if (fault instanceof Error) {
        throw fault;
      }
      if (typeof fault === 'function') {
        attempts.set(record.id, fault(attempts.get(record.id)!));
        throw new AttemptRevisionConflictError(record.id, 0, 1);
      }
      saved.push(record);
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

  const journal = makeJournal();
  const stopped: string[] = [];
  const processCalls: unknown[] = [];
  const startResult: StartRunnerSessionResult = {
    outcome: 'started',
    sessionId: 'session-1',
    ...(options.usage ? { usage: options.usage } : {}),
  };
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
      model: MODEL,
      variant: null,
    }),
    async startSession() {
      if (options.failJournalAfterStart === true) {
        journal.failAll = true;
      }
      return startResult;
    },
    async inspectSession() {
      throw new Error('not used by these tests');
    },
    async stopSession(request) {
      stopped.push(request.sessionId);
      return {
        outcome: 'terminated',
        receipt: {
          attemptId: request.attemptId,
          sessionId: request.sessionId,
          endedAtIso: NOW,
          authoritative: true,
          exitStatus: null,
          stoppedByRequest: true,
        },
      };
    },
  };

  const processTreeTermination: ProcessTreeTerminationPort = {
    async terminateWorktreeProcesses(request) {
      processCalls.push(request);
      return { outcome: 'terminated', killed: 1 };
    },
  };

  const checkedOutCommit = options.adoptedHead === true ? DESCENDANT : BASE;
  const workspace: WorkspacePort = {
    async inspectWorktree(request) {
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit,
        matchesBaseCommit: checkedOutCommit === BASE,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      };
    },
    async readWorktreeFile(_worktreePath, relativePath) {
      return relativePath === '.lane/brief-manifest.json' ? MANIFEST : PROSE;
    },
    async isStrictDescendant() {
      return { outcome: 'strict-descendant' };
    },
  };

  const useCase = new DispatchAttemptUseCase({
    workOrderRepo: makeWorkOrderRepo(),
    attemptRepo,
    journal,
    workspace,
    runner,
    processTreeTermination,
    laneDiffCheck: makeLaneDiffCheck(),
  });
  return { attemptRepo, journal, stopped, processCalls, useCase };
}

function validDispatchRequest(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/attempt-1',
    briefPackagePath: '.lane/brief.md',
    briefDigest: MANIFEST_DIGEST,
    baseCommit: BASE,
    stepLimit: 40,
    timeLimitSeconds: 3600,
    nowIso: NOW,
    ...overrides,
  };
}

describe('DispatchAttemptUseCase stops an unrecorded session on store and journal errors', () => {
  it('stops the started session when the store cannot be read after a conflict', async () => {
    let conflicted = false;
    const setup = makeSetup({
      conflicts: [
        (stored) => {
          conflicted = true;
          return { ...stored, revision: 5 };
        },
      ],
    });
    const find = setup.attemptRepo.findAttemptById.bind(setup.attemptRepo);
    setup.attemptRepo.findAttemptById = async (attemptId) => {
      if (conflicted) {
        throw new Error('the store cannot be read');
      }
      return find(attemptId);
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason = 'the started session could not be recorded; session session-1 stopped (terminated)';
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason,
      attempt: { state: 'dispatching', sessionId: null },
    });
    expect(setup.stopped).toEqual(['session-1']);
    expect(setup.processCalls).toStrictEqual([]);
    expect(setup.journal.entries.at(-1)).toMatchObject({
      status: 'uncertain',
      sessionId: 'session-1',
      detail: reason,
    });
  });

  it('stops the started session when a save throws', async () => {
    const sameDispatch: StoredChange = (stored) => ({ ...stored, revision: 5 });
    const blocked: StoredChange = (stored) => ({ ...stored, state: 'blocked' });
    const failure = new Error('the store is full');
    const faultsList: readonly (readonly RunningFault[])[] = [
      [failure],
      [sameDispatch, failure],
      [blocked, failure],
    ];
    const reason = 'the started session could not be recorded; session session-1 stopped (terminated)';

    for (const conflicts of faultsList) {
      const setup = makeSetup({ conflicts });
      const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

      expect(result).toMatchObject({ outcome: 'unknown', reason, attempt: { sessionId: null } });
      expect(setup.stopped).toEqual(['session-1']);
      expect(setup.processCalls).toHaveLength(1);
      expect(setup.journal.entries.at(-1)).toMatchObject({
        status: 'uncertain',
        sessionId: 'session-1',
        detail: reason,
      });
    }
  });

  it('does not stop a session that the failed save still persisted', async () => {
    const setup = makeSetup();
    const save = setup.attemptRepo.saveAttempt.bind(setup.attemptRepo);
    let failedRunning = false;
    setup.attemptRepo.saveAttempt = async (record) => {
      if (record.state === 'running' && !failedRunning) {
        failedRunning = true;
        setup.attemptRepo.attempts.set(record.id, record);
        setup.attemptRepo.saved.push(record);
        throw new Error('the store is full');
      }
      return save(record);
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(result).toMatchObject({
      outcome: 'started',
      attempt: { state: 'running', sessionId: 'session-1' },
    });
    expect(setup.stopped).toEqual([]);
    expect(setup.processCalls).toStrictEqual([]);
  });

  it('answers unknown with the pre-start record when the store cannot be read after the numbers conflict', async () => {
    const usage: NonNullable<AttemptRecord['agyRunUsage']> = { tokensTotal: 42, wallSeconds: 1.5 };
    const adopted: StoredChange = (stored) => ({
      ...stored,
      state: 'running',
      sessionId: 'session-1',
      revision: 5,
    });
    const moved: StoredChange = (stored) => ({ ...stored, revision: 6 });
    const setup = makeSetup({ usage, conflicts: [adopted, moved] });
    const save = setup.attemptRepo.saveAttempt.bind(setup.attemptRepo);
    let conflicts = 0;
    setup.attemptRepo.saveAttempt = async (record) => {
      try {
        await save(record);
      } catch (error) {
        conflicts += 1;
        throw error;
      }
    };
    const find = setup.attemptRepo.findAttemptById.bind(setup.attemptRepo);
    setup.attemptRepo.findAttemptById = async (attemptId) => {
      if (conflicts >= 2) {
        throw new Error('the store cannot be read');
      }
      return find(attemptId);
    };

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    // The record that cannot be read is stale, so the pre-start record is
    // reported and never one that claims a running session.
    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'Attempt attempt-1 could not be read after a conflict; session session-1 was not stopped',
      attempt: { state: 'dispatching', sessionId: null },
    });
    expect(setup.stopped).toEqual([]);
    expect(setup.processCalls).toStrictEqual([]);
  });

  it('still stops and answers unknown when every journal write fails', async () => {
    const setup = makeSetup({
      conflicts: [new Error('the store is full')],
      failJournalAfterStart: true,
    });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    const reason = 'the started session could not be recorded; session session-1 stopped (terminated)';
    expect(result).toMatchObject({ outcome: 'unknown', reason, attempt: { sessionId: null } });
    expect(setup.stopped).toEqual(['session-1']);
    expect(setup.processCalls).toHaveLength(1);
  });

  it('still records the session on a preserved record when every journal write fails', async () => {
    const moved: StoredChange = (stored) => ({ ...stored, state: 'blocked' });
    const setup = makeSetup({
      conflicts: [moved],
      failJournalAfterStart: true,
    });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest());

    expect(result).toMatchObject({
      outcome: 'unknown',
      attempt: { state: 'blocked', sessionId: 'session-1' },
    });
    expect(setup.stopped).toEqual([]);
    expect(setup.attemptRepo.attempts.get('attempt-1')).toMatchObject({
      state: 'blocked',
      sessionId: 'session-1',
    });
  });

  it('keeps this dispatch seat fields on a preserved record', async () => {
    const stalePlan: NonNullable<AttemptRecord['seatPlan']> = {
      version: 1,
      'first-pass': [{ id: 'stale-fp', model: 'stale/model', tool: 'opencode' }],
      fix: [],
      review: [],
    };
    const staleSelection: NonNullable<AttemptRecord['seatSelection']> = {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'stale-fp',
      model: 'stale/model',
      tool: 'opencode',
      variant: null,
      agent: null,
    };
    const staleOverride: NonNullable<AttemptRecord['seatOverride']> = {
      model: 'stale/model',
      setBy: 'stale',
      reason: 'stale',
      expiresAtIso: '2027-01-01T00:00:00.000Z',
    };
    const moved: StoredChange = (stored) => ({
      ...stored,
      state: 'blocked',
      seatPlan: stalePlan,
      seatSelection: staleSelection,
      seatOverride: staleOverride,
    });
    const setup = makeSetup({ conflicts: [moved] });

    const result = await setup.useCase.dispatchAttempt(
      validDispatchRequest({
        seatOverride: {
          model: 'other/override-model',
          setBy: 'operator',
          reason: 'benchmark',
          expiresAtIso: '2027-01-01T00:00:00.000Z',
        },
      }),
    );

    expect(result).toMatchObject({
      outcome: 'unknown',
      attempt: {
        state: 'blocked',
        sessionId: 'session-1',
        seatPlan: {
          version: 1,
          'first-pass': [expect.objectContaining({ id: 'fp-1', model: MODEL, tool: 'opencode' })],
        },
        seatSelection: expect.objectContaining({
          role: 'first-pass',
          seatIndex: 0,
          seatId: 'fp-1',
          model: MODEL,
          tool: 'opencode',
          agent: 'lane',
        }),
        seatOverride: expect.objectContaining({
          model: 'other/override-model',
          setBy: 'operator',
          reason: 'benchmark',
        }),
      },
    });
    expect(setup.stopped).toEqual([]);
  });

  it('keeps the time limit, adopted head and seat fields when rebuilding a record', async () => {
    const stalePlan: NonNullable<AttemptRecord['seatPlan']> = {
      version: 1,
      'first-pass': [{ id: 'stale-fp', model: 'stale/model', tool: 'opencode' }],
      fix: [],
      review: [],
    };
    const staleSelection: NonNullable<AttemptRecord['seatSelection']> = {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'stale-fp',
      model: 'stale/model',
      tool: 'opencode',
      variant: null,
      agent: null,
    };
    const staleOverride: NonNullable<AttemptRecord['seatOverride']> = {
      model: 'stale/model',
      setBy: 'stale',
      reason: 'stale',
      expiresAtIso: '2027-01-01T00:00:00.000Z',
    };
    const setup = makeSetup({
      adoptedHead: true,
      conflicts: [
        (stored) => ({
          ...stored,
          revision: 5,
          dispatchedTimeLimitSeconds: 999,
          adoptedHeadCommit: 'f'.repeat(40),
          seatPlan: stalePlan,
          seatSelection: staleSelection,
          seatOverride: staleOverride,
        }),
      ],
    });

    const result = await setup.useCase.dispatchAttempt(
      validDispatchRequest({
        timeLimitSeconds: 2700,
        seatOverride: {
          model: 'other/override-model',
          setBy: 'operator',
          reason: 'benchmark',
          expiresAtIso: '2027-01-01T00:00:00.000Z',
        },
      }),
    );

    expect(result).toMatchObject({
      outcome: 'started',
      attempt: {
        revision: 6,
        state: 'running',
        sessionId: 'session-1',
        dispatchedTimeLimitSeconds: 2700,
        adoptedHeadCommit: DESCENDANT,
        seatPlan: {
          version: 1,
          'first-pass': [expect.objectContaining({ id: 'fp-1', model: MODEL, tool: 'opencode' })],
        },
        seatSelection: expect.objectContaining({
          role: 'first-pass',
          seatIndex: 0,
          seatId: 'fp-1',
          model: MODEL,
          tool: 'opencode',
          agent: 'lane',
        }),
        seatOverride: expect.objectContaining({
          model: 'other/override-model',
          setBy: 'operator',
          reason: 'benchmark',
        }),
      },
    });
    expect(setup.stopped).toEqual([]);
  });
});
