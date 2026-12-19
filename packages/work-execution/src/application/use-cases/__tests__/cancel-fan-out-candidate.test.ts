/**
 * Unit tests for FANOUT-7a: CancelFanOutCandidateUseCase.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  AttemptRunnerRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { CancelPreparedAttemptPort } from '../../ports/in/CancelPreparedAttemptPort.in-port.js';
import type {
  CancelPreparedAttemptRequest,
  CancelPreparedAttemptResult,
} from '../../ports/in/CancelPreparedAttemptPort.in-port.js';
import type {
  CancelFanOutCandidateRequest,
  CancelFanOutCandidateResult,
} from '../../ports/in/CancelFanOutCandidatePort.in-port.js';
import type { StopAttemptPort } from '../../ports/in/StopAttemptPort.in-port.js';
import type {
  StopAttemptRequest,
  StopAttemptResult,
} from '../../ports/in/StopAttemptPort.in-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import type {
  ProjectProfileReadPort,
  ProjectProfileView,
} from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  DeleteSiblingBranchRequest,
  DeleteSiblingBranchResult,
  RemoveFanOutCandidateWorktreeRequest,
  RemoveFanOutCandidateWorktreeResult,
  WorkspacePort,
} from '../../ports/out/WorkspacePort.out-port.js';
import {
  CancelFanOutCandidateUseCase,
  type CancelFanOutCandidateDependencies,
} from '../CancelFanOutCandidateUseCase.use-case.js';

const FAKE_RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const FAKE_ATTEMPT_ID = 'attempt-1';
const FAKE_WINNER_ATTEMPT_ID = 'attempt-winner';
const NOW_ISO = '2026-10-15T08:00:00.000Z';

interface RunRepositoryFake extends Pick<LaneRunRepositoryPort, 'get'> {
  readonly runs: Map<string, LaneRunRecord>;
  readonly getCalls: string[];
}

interface AttemptRepositoryFake extends Pick<AttemptRepositoryPort, 'findAttemptById'> {
  readonly attempts: Map<string, AttemptRecord>;
  readonly findCalls: string[];
}

interface WorkOrderRepositoryFake extends Pick<WorkOrderRepositoryPort, 'findWorkOrderById'> {
  readonly orders: Map<string, WorkOrderRecord>;
  readonly findCalls: string[];
}

interface JournalFake extends Pick<
  ExecutionJournalPort,
  'listActiveReservations' | 'releaseCapacityReservation'
> {
  readonly reservations: Map<string, CapacityReservationRecord>;
  readonly listCalls: Array<string | undefined>;
  readonly releaseCalls: Array<{ attemptId: string; releasedAtIso: string }>;
}

interface ProfileReadFake extends Pick<ProjectProfileReadPort, 'readProjectProfile'> {
  readonly profiles: Map<string, ProjectProfileView>;
  readonly readCalls: string[];
}

interface StopAttemptFake extends StopAttemptPort {
  readonly calls: StopAttemptRequest[];
}

interface CancelPreparedAttemptFake extends CancelPreparedAttemptPort {
  readonly calls: CancelPreparedAttemptRequest[];
}

interface WorkspaceFake extends Pick<
  WorkspacePort,
  'removeFanOutCandidateWorktree' | 'deleteSiblingBranch'
> {
  readonly removeCalls: RemoveFanOutCandidateWorktreeRequest[];
  readonly deleteCalls: DeleteSiblingBranchRequest[];
}

interface Fixture {
  readonly useCase: CancelFanOutCandidateUseCase;
  readonly runRepo: RunRepositoryFake;
  readonly attemptRepo: AttemptRepositoryFake;
  readonly workOrderRepo: WorkOrderRepositoryFake;
  readonly journal: JournalFake;
  readonly profileRead: ProfileReadFake;
  readonly stopAttempt: StopAttemptFake;
  readonly cancelPreparedAttempt: CancelPreparedAttemptFake;
  readonly workspace: WorkspaceFake;
}

interface FixtureOptions {
  readonly run?: Partial<LaneRunRecord>;
  readonly attempt?: Partial<AttemptRecord>;
  readonly stopResult?: StopAttemptResult;
  readonly cancelResult?: CancelPreparedAttemptResult;
  readonly removeResult?: RemoveFanOutCandidateWorktreeResult;
  readonly deleteResult?: DeleteSiblingBranchResult;
  readonly omitRemoveWorktree?: boolean;
  readonly omitDeleteBranch?: boolean;
  readonly holdCapacity?: boolean;
  readonly releaseSucceeds?: boolean;
}

function storedRunner(overrides: Partial<AttemptRunnerRecord> = {}): AttemptRunnerRecord {
  return {
    kind: 'opencode',
    remotePort: 4166,
    host: null,
    hostName: 'host-1',
    agent: null,
    model: 'nvidia/z-ai/glm-5.3',
    variant: 'default',
    ...overrides,
  };
}

function storedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: FAKE_ATTEMPT_ID,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'running',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    runner: storedRunner(),
    fanOutRole: 'loser',
    fanOutBranch: `fleet/${FAKE_RUN_ID}-c1`,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

function storedLaneRun(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: FAKE_RUN_ID,
    workOrderId: 'wo-1',
    tier: 2,
    seatPlanRef: 'seat-plan-ref',
    cursors: {
      'first-pass': 0,
      fix: null,
      review: null,
    },
    round: 0,
    attemptIds: [FAKE_ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    branchName: `fleet/${FAKE_RUN_ID}`,
    fanOut: 'best-of-n',
    fanOutWinnerAttemptId: FAKE_WINNER_ATTEMPT_ID,
    ...overrides,
  };
}

function storedWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/work-execution/**'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

function storedProfile(overrides: Partial<ProjectProfileView> = {}): ProjectProfileView {
  return {
    projectId: 'proj-1',
    status: 'active',
    repository: 'git@example.org:acme/app.git',
    clones: {
      'host-1': {
        path: '/clones/proj-1',
        worktreeRoot: '/worktrees/proj-1',
      },
    },
    gateProcedures: [],
    revision: 1,
    ...overrides,
  };
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const run = storedLaneRun(options.run);
  const attempt = storedAttempt(options.attempt);

  const runs = new Map<string, LaneRunRecord>([[run.runId, run]]);
  const getCalls: string[] = [];
  const runRepo: RunRepositoryFake = {
    runs,
    getCalls,
    async get(runId) {
      getCalls.push(runId);
      return runs.get(runId) ?? null;
    },
  };

  const attempts = new Map<string, AttemptRecord>([[attempt.id, attempt]]);
  const attemptFindCalls: string[] = [];
  const attemptRepo: AttemptRepositoryFake = {
    attempts,
    findCalls: attemptFindCalls,
    async findAttemptById(attemptId) {
      attemptFindCalls.push(attemptId);
      return attempts.get(attemptId) ?? null;
    },
  };

  const workOrder = storedWorkOrder();
  const orders = new Map<string, WorkOrderRecord>([[workOrder.id, workOrder]]);
  const workOrderFindCalls: string[] = [];
  const workOrderRepo: WorkOrderRepositoryFake = {
    orders,
    findCalls: workOrderFindCalls,
    async findWorkOrderById(workOrderId) {
      workOrderFindCalls.push(workOrderId);
      return orders.get(workOrderId) ?? null;
    },
  };

  const profile = storedProfile();
  const profiles = new Map<string, ProjectProfileView>([[profile.projectId, profile]]);
  const profileReadCalls: string[] = [];
  const profileRead: ProfileReadFake = {
    profiles,
    readCalls: profileReadCalls,
    async readProjectProfile(projectId) {
      profileReadCalls.push(projectId);
      return profiles.get(projectId) ?? null;
    },
  };

  const reservations = new Map<string, CapacityReservationRecord>();
  if (options.holdCapacity !== false) {
    reservations.set('reservation-1', {
      id: 'reservation-1',
      attemptId: FAKE_ATTEMPT_ID,
      hostId: 'host-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: NOW_ISO,
      releasedAtIso: null,
    });
  }
  const journalListCalls: Array<string | undefined> = [];
  const releaseCalls: Array<{ attemptId: string; releasedAtIso: string }> = [];
  const journal: JournalFake = {
    reservations,
    listCalls: journalListCalls,
    releaseCalls,
    async listActiveReservations(hostId) {
      journalListCalls.push(hostId);
      return [...reservations.values()].filter(
        (reservation) =>
          reservation.held && (hostId === undefined || reservation.hostId === hostId),
      );
    },
    async releaseCapacityReservation(attemptId, releasedAtIso) {
      releaseCalls.push({ attemptId, releasedAtIso });
      if (options.releaseSucceeds === false) {
        return false;
      }
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
  };

  const stopCalls: StopAttemptRequest[] = [];
  const stopAttempt: StopAttemptFake = {
    calls: stopCalls,
    async stopAttempt(request) {
      stopCalls.push(request);
      return (
        options.stopResult ?? {
          outcome: 'cancelled',
          attempt,
          capacityReleased: true,
        }
      );
    },
  };

  const cancelCalls: CancelPreparedAttemptRequest[] = [];
  const cancelPreparedAttempt: CancelPreparedAttemptFake = {
    calls: cancelCalls,
    async cancelPreparedAttempt(request) {
      cancelCalls.push(request);
      return (
        options.cancelResult ?? {
          outcome: 'cancelled',
          attempt,
          capacity: 'none-held',
        }
      );
    },
  };

  const removeCalls: RemoveFanOutCandidateWorktreeRequest[] = [];
  const deleteCalls: DeleteSiblingBranchRequest[] = [];
  const workspace: WorkspaceFake = {
    removeCalls,
    deleteCalls,
  };
  if (options.omitRemoveWorktree !== true) {
    workspace.removeFanOutCandidateWorktree = async (request) => {
      removeCalls.push(request);
      return options.removeResult ?? { outcome: 'removed' };
    };
  }
  if (options.omitDeleteBranch !== true) {
    workspace.deleteSiblingBranch = async (request) => {
      deleteCalls.push(request);
      return options.deleteResult ?? { outcome: 'deleted' };
    };
  }

  const dependencies: CancelFanOutCandidateDependencies = {
    runRepo,
    attemptRepo,
    workOrderRepo,
    profileRead,
    executionJournal: journal,
    stopAttempt,
    cancelPreparedAttempt,
    workspace,
    isProxy: types.isProxy,
  };

  return {
    useCase: new CancelFanOutCandidateUseCase(dependencies),
    runRepo,
    attemptRepo,
    workOrderRepo,
    journal,
    profileRead,
    stopAttempt,
    cancelPreparedAttempt,
    workspace,
  };
}

function request(
  overrides: Partial<CancelFanOutCandidateRequest> = {},
): CancelFanOutCandidateRequest {
  return {
    runId: FAKE_RUN_ID,
    attemptId: FAKE_ATTEMPT_ID,
    nowIso: NOW_ISO,
    ...overrides,
  };
}

function totalPortCalls(fixture: Fixture): number {
  return (
    fixture.runRepo.getCalls.length +
    fixture.attemptRepo.findCalls.length +
    fixture.workOrderRepo.findCalls.length +
    fixture.profileRead.readCalls.length +
    fixture.journal.listCalls.length +
    fixture.journal.releaseCalls.length +
    fixture.stopAttempt.calls.length +
    fixture.cancelPreparedAttempt.calls.length +
    fixture.workspace.removeCalls.length +
    fixture.workspace.deleteCalls.length
  );
}

function expectRefused(
  result: CancelFanOutCandidateResult,
  reason:
    | 'invalid-request'
    | 'run-not-found'
    | 'not-fan-out-run'
    | 'attempt-not-in-run'
    | 'attempt-missing'
    | 'cannot-cancel-winner'
    | 'not-fan-out-candidate'
    | 'stop-refused'
    | 'attempt-redispatched'
    | 'no-recorded-host'
    | 'clone-not-found'
    | 'worktree-refused'
    | 'branch-delete-refused'
    | 'journal-refused'
    | 'not-configured',
): void {
  expect(result).toEqual({ outcome: 'refused', reason });
}

describe('CancelFanOutCandidateUseCase', () => {
  it('cancels running loser: stops session, releases slot, removes worktree, deletes sibling branch', async () => {
    const fixture = makeFixture();

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toEqual({
      outcome: 'cancelled',
      attemptId: FAKE_ATTEMPT_ID,
      capacityReleased: true,
      worktreeRemoved: true,
      branchDeleted: true,
      deletedBranch: `fleet/${FAKE_RUN_ID}-c1`,
    });
    expect(fixture.stopAttempt.calls).toHaveLength(1);
    expect(fixture.cancelPreparedAttempt.calls).toHaveLength(0);
    expect(fixture.journal.releaseCalls).toHaveLength(1);
    expect(fixture.workspace.removeCalls).toHaveLength(1);
    expect(fixture.workspace.removeCalls[0]?.expectedBranch).toBe(`fleet/${FAKE_RUN_ID}-c1`);
    expect(fixture.workspace.deleteCalls).toHaveLength(1);
    expect(fixture.workspace.deleteCalls[0]?.branch).toBe(`fleet/${FAKE_RUN_ID}-c1`);
  });

  it('cancels intent-recorded loser via cancelPreparedAttempt and cleans worktree and sibling branch', async () => {
    const fixture = makeFixture();
    fixture.attemptRepo.attempts.set(
      FAKE_ATTEMPT_ID,
      storedAttempt({ state: 'intent-recorded' }),
    );

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result.outcome).toBe('cancelled');
    expect(fixture.cancelPreparedAttempt.calls).toHaveLength(1);
    expect(fixture.stopAttempt.calls).toHaveLength(0);
    expect(fixture.workspace.removeCalls).toHaveLength(1);
    expect(fixture.workspace.deleteCalls).toHaveLength(1);
  });

  it('loser cancellation keeps fleet/<runId> when candidate 0 is the loser', async () => {
    const fixture = makeFixture();
    fixture.attemptRepo.attempts.set(
      FAKE_ATTEMPT_ID,
      storedAttempt({ fanOutBranch: `fleet/${FAKE_RUN_ID}` }),
    );

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result.outcome).toBe('cancelled');
    expect(result).toMatchObject({
      branchDeleted: false,
      deletedBranch: null,
    });
    expect(fixture.workspace.removeCalls[0]?.expectedBranch).toBe(`fleet/${FAKE_RUN_ID}`);
    expect(fixture.workspace.deleteCalls).toHaveLength(0);
  });

  it('still-running or unknown stop leaves slot held, worktree intact, and branch intact', async () => {
    const cases: readonly {
      readonly outcome: 'still-running' | 'unknown';
      readonly reason: string;
    }[] = [
      { outcome: 'still-running', reason: 'grace period elapsed' },
      { outcome: 'unknown', reason: 'runner did not answer' },
    ];

    for (const testCase of cases) {
      const attempt = storedAttempt();
      const fixture = makeFixture({
        stopResult: {
          outcome: testCase.outcome,
          attempt,
          reason: testCase.reason,
        },
      });

      const result = await fixture.useCase.cancelFanOutCandidate(request());

      expect(result).toEqual({
        outcome: testCase.outcome,
        attemptId: FAKE_ATTEMPT_ID,
        reason: testCase.reason,
      });
      expect(fixture.journal.releaseCalls).toHaveLength(0);
      expect(fixture.journal.reservations.get('reservation-1')?.held).toBe(true);
      expect(fixture.workspace.removeCalls).toHaveLength(0);
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
    }
  });

  it('refuses to cancel the winner attempt or a non-fan-out run', async () => {
    const committedWinner = makeFixture({
      run: { fanOutWinnerAttemptId: FAKE_ATTEMPT_ID },
    });
    expectRefused(
      await committedWinner.useCase.cancelFanOutCandidate(request()),
      'cannot-cancel-winner',
    );

    const attemptWinner = makeFixture({ attempt: { fanOutRole: 'winner' } });
    expectRefused(
      await attemptWinner.useCase.cancelFanOutCandidate(request()),
      'cannot-cancel-winner',
    );

    const noCommittedWinner = makeFixture({ run: { fanOutWinnerAttemptId: null } });
    expectRefused(
      await noCommittedWinner.useCase.cancelFanOutCandidate(request()),
      'not-fan-out-candidate',
    );

    const nonFanOut = makeFixture({ run: { fanOut: 'off' } });
    expectRefused(
      await nonFanOut.useCase.cancelFanOutCandidate(request()),
      'not-fan-out-run',
    );

    for (const fixture of [committedWinner, attemptWinner, noCommittedWinner, nonFanOut]) {
      expect(fixture.stopAttempt.calls).toHaveLength(0);
      expect(fixture.cancelPreparedAttempt.calls).toHaveLength(0);
      expect(fixture.journal.releaseCalls).toHaveLength(0);
      expect(fixture.workspace.removeCalls).toHaveLength(0);
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
    }
  });

  it('retry after partial cleanup completes idempotently when worktree is already-removed', async () => {
    const fixture = makeFixture({
      removeResult: { outcome: 'already-removed' },
      deleteResult: { outcome: 'already-deleted' },
    });

    const first = await fixture.useCase.cancelFanOutCandidate(request());
    fixture.attemptRepo.attempts.set(
      FAKE_ATTEMPT_ID,
      storedAttempt({ state: 'cancelled', outcome: 'stopped' }),
    );
    const second = await fixture.useCase.cancelFanOutCandidate(request());

    expect(first.outcome).toBe('cancelled');
    expect(second.outcome).toBe('cancelled');
    expect(fixture.workspace.removeCalls).toHaveLength(2);
    expect(fixture.workspace.deleteCalls).toHaveLength(2);
  });

  it('refuses null, undefined, primitives, Proxy, throwing getters, array holes, lying length, and prototype-polluting keys', async () => {
    const ownKey = (key: string): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      Object.defineProperty(value, key, {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return value;
    };
    const throwingGetter: Record<string, unknown> = {};
    Object.defineProperty(throwingGetter, 'runId', {
      enumerable: true,
      get() {
        throw new Error('getter ran');
      },
    });
    const sparseArray: unknown[] = new Array<unknown>(1);
    const hostileInputs: readonly unknown[] = [
      null,
      undefined,
      'request',
      42,
      true,
      [],
      [1, 2],
      sparseArray,
      new Proxy<Record<string, unknown>>({}, {}),
      throwingGetter,
      { length: 999 },
      ownKey('length'),
      ownKey('__proto__'),
      ownKey('constructor'),
      ownKey('prototype'),
      { [Symbol('key')]: 'value' },
      request({ runId: 'x'.repeat(257) }),
      request({ attemptId: 'invalid attempt id' }),
      request({ nowIso: 'not-a-date' }),
      request({ round: 3 }),
      request({ seatIndex: -1 }),
      request({ gracePeriodSeconds: 0 }),
    ];

    for (const input of hostileInputs) {
      const fixture = makeFixture();
      const result = await fixture.useCase.cancelFanOutCandidate(
        input as unknown as CancelFanOutCandidateRequest,
      );

      expectRefused(result, 'invalid-request');
      expect(totalPortCalls(fixture)).toBe(0);
    }
  });

  it('refuses a missing host, missing clone or malformed candidate branch with no stop, cancel or release call', async () => {
    const missingHost = makeFixture({
      attempt: { runner: storedRunner({ hostName: null }) },
    });
    expectRefused(
      await missingHost.useCase.cancelFanOutCandidate(request()),
      'no-recorded-host',
    );

    const missingClone = makeFixture();
    missingClone.profileRead.profiles.set(
      'proj-1',
      storedProfile({ clones: {} }),
    );
    expectRefused(
      await missingClone.useCase.cancelFanOutCandidate(request()),
      'clone-not-found',
    );

    const malformedBranch = makeFixture({
      attempt: { fanOutBranch: 'fleet/some-other-run-c1' },
    });
    expectRefused(
      await malformedBranch.useCase.cancelFanOutCandidate(request()),
      'not-fan-out-candidate',
    );

    for (const fixture of [missingHost, missingClone, malformedBranch]) {
      expect(fixture.stopAttempt.calls).toHaveLength(0);
      expect(fixture.cancelPreparedAttempt.calls).toHaveLength(0);
      expect(fixture.journal.releaseCalls).toHaveLength(0);
      expect(fixture.workspace.removeCalls).toHaveLength(0);
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
    }
  });

  it('returns unknown capacity-still-held and leaves the worktree and branch', async () => {
    const fixture = makeFixture({ releaseSucceeds: false });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toEqual({
      outcome: 'unknown',
      attemptId: FAKE_ATTEMPT_ID,
      reason: 'capacity-still-held',
    });
    expect(fixture.journal.releaseCalls).toHaveLength(1);
    expect(fixture.workspace.removeCalls).toHaveLength(0);
    expect(fixture.workspace.deleteCalls).toHaveLength(0);
  });

  it('returns not-configured for missing workspace methods and unknown for unexpected cleanup outcomes', async () => {
    const missingWorktreeMethod = makeFixture({ omitRemoveWorktree: true });
    expectRefused(
      await missingWorktreeMethod.useCase.cancelFanOutCandidate(request()),
      'not-configured',
    );
    // Preflight: a missing cleanup method refuses before any stop, cancel or
    // capacity release, so no worktree or branch is left behind.
    expect(missingWorktreeMethod.stopAttempt.calls).toHaveLength(0);
    expect(missingWorktreeMethod.cancelPreparedAttempt.calls).toHaveLength(0);
    expect(missingWorktreeMethod.journal.releaseCalls).toHaveLength(0);
    expect(missingWorktreeMethod.workspace.removeCalls).toHaveLength(0);
    expect(missingWorktreeMethod.workspace.deleteCalls).toHaveLength(0);

    const missingBranchMethod = makeFixture({ omitDeleteBranch: true });
    expectRefused(
      await missingBranchMethod.useCase.cancelFanOutCandidate(request()),
      'not-configured',
    );
    expect(missingBranchMethod.stopAttempt.calls).toHaveLength(0);
    expect(missingBranchMethod.cancelPreparedAttempt.calls).toHaveLength(0);
    expect(missingBranchMethod.journal.releaseCalls).toHaveLength(0);
    expect(missingBranchMethod.workspace.removeCalls).toHaveLength(0);
    expect(missingBranchMethod.workspace.deleteCalls).toHaveLength(0);

    const unexpectedWorktree = makeFixture({
      removeResult: { outcome: 'unexpected' } as unknown as RemoveFanOutCandidateWorktreeResult,
    });
    const worktreeResult = await unexpectedWorktree.useCase.cancelFanOutCandidate(request());
    expect(worktreeResult).toEqual({
      outcome: 'unknown',
      attemptId: FAKE_ATTEMPT_ID,
      reason: 'worktree-removal-unconfirmed',
    });
    expect(unexpectedWorktree.workspace.deleteCalls).toHaveLength(0);

    const unexpectedBranch = makeFixture({
      deleteResult: { outcome: 'unexpected' } as unknown as DeleteSiblingBranchResult,
    });
    const branchResult = await unexpectedBranch.useCase.cancelFanOutCandidate(request());
    expect(branchResult).toEqual({
      outcome: 'unknown',
      attemptId: FAKE_ATTEMPT_ID,
      reason: 'branch-delete-unconfirmed',
    });
  });
});
