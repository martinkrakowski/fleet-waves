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
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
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
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import type {
  ProjectProfileReadPort,
  ProjectProfileView,
} from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  ArchiveWorktreeHeadRequest,
  ArchiveWorktreeHeadResult,
  DeleteSiblingBranchRequest,
  DeleteSiblingBranchResult,
  InspectWorktreeForRemovalRequest,
  InspectWorktreeForRemovalResult,
  RemoveFanOutCandidateWorktreeRequest,
  RemoveFanOutCandidateWorktreeResult,
  WorkspacePort,
  WorktreeInspection,
  WorktreeInspectionRequest,
  WorktreeRemovalFacts,
} from '../../ports/out/WorkspacePort.out-port.js';
import {
  CancelFanOutCandidateUseCase,
  type CancelFanOutCandidateDependencies,
} from '../CancelFanOutCandidateUseCase.use-case.js';

const FAKE_RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const FAKE_ATTEMPT_ID = 'attempt-1';
const FAKE_WINNER_ATTEMPT_ID = 'attempt-winner';
const NOW_ISO = '2026-10-15T08:00:00.000Z';
const STOP_KEY = `${FAKE_RUN_ID}/r0/stop/0`;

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

interface RunJournalFake extends Pick<LaneRunJournalPort, 'append' | 'listForKey'> {
  readonly entries: LaneRunJournalEntryRecord[];
  readonly listCalls: string[];
  readonly appendCalls: LaneRunJournalEntryRecord[];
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
  | 'removeFanOutCandidateWorktree'
  | 'deleteSiblingBranch'
  | 'inspectWorktree'
  | 'inspectWorktreeForRemoval'
  | 'archiveWorktreeHead'
> {
  readonly inspectCalls: WorktreeInspectionRequest[];
  readonly inspectForRemovalCalls: InspectWorktreeForRemovalRequest[];
  readonly archiveCalls: ArchiveWorktreeHeadRequest[];
  readonly removeCalls: RemoveFanOutCandidateWorktreeRequest[];
  readonly deleteCalls: DeleteSiblingBranchRequest[];
}

interface Fixture {
  readonly useCase: CancelFanOutCandidateUseCase;
  readonly runRepo: RunRepositoryFake;
  readonly attemptRepo: AttemptRepositoryFake;
  readonly workOrderRepo: WorkOrderRepositoryFake;
  readonly journal: JournalFake;
  readonly runJournal: RunJournalFake | null;
  readonly profileRead: ProfileReadFake;
  readonly stopAttempt: StopAttemptFake;
  readonly cancelPreparedAttempt: CancelPreparedAttemptFake;
  readonly workspace: WorkspaceFake;
  readonly events: string[];
}

interface FixtureOptions {
  readonly run?: Partial<LaneRunRecord>;
  readonly attempt?: Partial<AttemptRecord>;
  readonly winner?: Partial<AttemptRecord> | null;
  readonly inspection?: Partial<WorktreeInspection> | 'throws' | 'unwired';
  readonly removalInspection?: InspectWorktreeForRemovalResult | 'throws';
  readonly archiveResult?: ArchiveWorktreeHeadResult | 'throws';
  readonly clone?: { readonly path: string; readonly worktreeRoot: string };
  readonly stopResult?: StopAttemptResult;
  readonly cancelResult?: CancelPreparedAttemptResult;
  readonly removeResult?: RemoveFanOutCandidateWorktreeResult;
  readonly deleteResult?: DeleteSiblingBranchResult;
  readonly omitRemoveWorktree?: boolean;
  readonly omitDeleteBranch?: boolean;
  readonly omitInspectForRemoval?: boolean;
  readonly omitArchiveHead?: boolean;
  readonly holdCapacity?: boolean;
  readonly releaseSucceeds?: boolean;
  readonly omitRunJournal?: boolean;
  readonly omitNewUlid?: boolean;
  readonly journalEntries?: readonly LaneRunJournalEntryRecord[];
  readonly listForKeyThrows?: boolean;
  readonly intentAppendRefused?: boolean;
  readonly resultAppendRefused?: boolean;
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
    attemptIds: [FAKE_ATTEMPT_ID, FAKE_WINNER_ATTEMPT_ID],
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

function storedRemovalFacts(
  overrides: Partial<WorktreeRemovalFacts> = {},
): WorktreeRemovalFacts {
  return {
    path: '/lanes/attempt-1',
    head: 'a'.repeat(40),
    branch: `fleet/${FAKE_RUN_ID}-c1`,
    detached: false,
    headOnDefault: false,
    status: { tracked: 0, untracked: 0, unmerged: 0 },
    locked: false,
    inProgressOperations: [],
    lastActivity: { iso: NOW_ISO, unknown: false },
    sizeBytes: 1,
    ...overrides,
  };
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const events: string[] = [];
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
  if (options.winner !== null) {
    attempts.set(
      FAKE_WINNER_ATTEMPT_ID,
      storedAttempt({
        id: FAKE_WINNER_ATTEMPT_ID,
        worktreePath: '/lanes/attempt-winner',
        fanOutRole: 'winner',
        fanOutBranch: `fleet/${FAKE_RUN_ID}`,
        ...options.winner,
      }),
    );
  }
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

  const profile = storedProfile(
    options.clone === undefined ? {} : { clones: { 'host-1': options.clone } },
  );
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

  const runJournalEntries: LaneRunJournalEntryRecord[] = [...(options.journalEntries ?? [])];
  const runJournalListCalls: string[] = [];
  const runJournalAppendCalls: LaneRunJournalEntryRecord[] = [];
  const runJournal: RunJournalFake = {
    entries: runJournalEntries,
    listCalls: runJournalListCalls,
    appendCalls: runJournalAppendCalls,
    async listForKey(key) {
      runJournalListCalls.push(key);
      if (options.listForKeyThrows) {
        throw new Error('journal read failed');
      }
      return runJournalEntries.filter((entry) => entry.key === key);
    },
    async append(entry) {
      runJournalAppendCalls.push(entry);
      const refused =
        (entry.kind === 'intent' && options.intentAppendRefused) ||
        (entry.kind === 'result' && options.resultAppendRefused);
      if (refused) {
        return { outcome: 'refused', reason: 'invalid-entry', detail: null };
      }
      runJournalEntries.push(entry);
      events.push(`journal:${entry.kind}`);
      return { outcome: 'appended', entry };
    },
  };

  const stopCalls: StopAttemptRequest[] = [];
  const stopAttempt: StopAttemptFake = {
    calls: stopCalls,
    async stopAttempt(request) {
      stopCalls.push(request);
      events.push('stop');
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
      events.push('cancel');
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
  const inspectCalls: WorktreeInspectionRequest[] = [];
  const inspectForRemovalCalls: InspectWorktreeForRemovalRequest[] = [];
  const archiveCalls: ArchiveWorktreeHeadRequest[] = [];
  const workspace = {
    inspectCalls,
    inspectForRemovalCalls,
    archiveCalls,
    removeCalls,
    deleteCalls,
  } as unknown as WorkspaceFake;
  if (options.inspection !== 'unwired') {
    workspace.inspectWorktree = async (request) => {
      inspectCalls.push(request);
      if (options.inspection === 'throws') {
        throw new Error('inspection failed');
      }
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit: 'abc123',
        matchesBaseCommit: true,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
        ...(typeof options.inspection === 'object' ? options.inspection : {}),
      };
    };
  }
  if (options.omitInspectForRemoval !== true) {
    workspace.inspectWorktreeForRemoval = async (request) => {
      inspectForRemovalCalls.push(request);
      events.push('inspect-head');
      if (options.removalInspection === 'throws') {
        throw new Error('removal inspection failed');
      }
      return (
        options.removalInspection ?? {
          outcome: 'inspected',
          facts: {
            path: request.worktreePath,
            head: 'a'.repeat(40),
            branch: attempt.fanOutBranch ?? null,
            detached: false,
            headOnDefault: false,
            status: { tracked: 0, untracked: 0, unmerged: 0 },
            locked: false,
            inProgressOperations: [],
            lastActivity: { iso: NOW_ISO, unknown: false },
            sizeBytes: 1,
          },
        }
      );
    };
  }
  if (options.omitArchiveHead !== true) {
    workspace.archiveWorktreeHead = async (request) => {
      archiveCalls.push(request);
      events.push('archive-head');
      if (options.archiveResult === 'throws') {
        throw new Error('archive failed');
      }
      return (
        options.archiveResult ?? {
          outcome: 'archived',
          ref: `refs/archive/${request.runId}`,
        }
      );
    };
  }
  if (options.omitRemoveWorktree !== true) {
    workspace.removeFanOutCandidateWorktree = async (request) => {
      removeCalls.push(request);
      events.push('remove-worktree');
      return options.removeResult ?? { outcome: 'removed' };
    };
  }
  if (options.omitDeleteBranch !== true) {
    workspace.deleteSiblingBranch = async (request) => {
      deleteCalls.push(request);
      events.push('delete-branch');
      return options.deleteResult ?? { outcome: 'deleted' };
    };
  }

  let ulidCounter = 0;
  const newUlid = (): string => {
    ulidCounter += 1;
    return `01JC${String(ulidCounter).padStart(22, '0')}`;
  };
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
    ...(options.omitRunJournal ? {} : { runJournal }),
    ...(options.omitNewUlid ? {} : { newUlid }),
  };

  return {
    useCase: new CancelFanOutCandidateUseCase(dependencies),
    runRepo,
    attemptRepo,
    workOrderRepo,
    journal,
    runJournal: options.omitRunJournal ? null : runJournal,
    profileRead,
    stopAttempt,
    cancelPreparedAttempt,
    workspace,
    events,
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
    (fixture.runJournal?.listCalls.length ?? 0) +
    (fixture.runJournal?.appendCalls.length ?? 0) +
    fixture.stopAttempt.calls.length +
    fixture.cancelPreparedAttempt.calls.length +
    fixture.workspace.removeCalls.length +
    fixture.workspace.deleteCalls.length +
    fixture.workspace.inspectCalls.length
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
    | 'winner-unreadable'
    | 'candidate-branch-unrecorded'
    | 'candidate-path-unrecorded'
    | 'candidate-shares-winner-or-primary'
    | 'worktree-has-unsaved-work'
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

function expectNothingTouched(fixture: Fixture): void {
  expect(fixture.stopAttempt.calls).toHaveLength(0);
  expect(fixture.cancelPreparedAttempt.calls).toHaveLength(0);
  expect(fixture.journal.releaseCalls).toHaveLength(0);
  expect(fixture.runJournal?.appendCalls ?? []).toHaveLength(0);
  expect(fixture.workspace.removeCalls).toHaveLength(0);
  expect(fixture.workspace.deleteCalls).toHaveLength(0);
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

  describe('candidate 0 (its recorded branch is the primary branch)', () => {
    const asLoser = (extra: Partial<FixtureOptions> = {}): Fixture =>
      makeFixture({
        attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}` },
        winner: { fanOutBranch: `fleet/${FAKE_RUN_ID}-c2` },
        ...extra,
      });

    it('loser cancellation keeps fleet/<runId> when candidate 0 is the loser', async () => {
      const fixture = asLoser();

      const result = await fixture.useCase.cancelFanOutCandidate(request());

      expect(result).toEqual({
        outcome: 'cancelled',
        attemptId: FAKE_ATTEMPT_ID,
        capacityReleased: true,
        worktreeRemoved: true,
        branchDeleted: false,
        deletedBranch: null,
      });
      expect(fixture.stopAttempt.calls).toHaveLength(1);
      expect(fixture.journal.releaseCalls).toHaveLength(1);
      expect(fixture.workspace.removeCalls).toHaveLength(1);
      expect(fixture.workspace.removeCalls[0]).toMatchObject({
        expectedBranch: `fleet/${FAKE_RUN_ID}`,
        worktreePath: '/lanes/attempt-1',
      });
      // The primary branch and its commits stay: the branch deletion is never called.
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
    });

    it('does not read an unrecorded branch as candidate 0', async () => {
      const fixture = makeFixture({ attempt: { fanOutBranch: undefined }, winner: { fanOutBranch: `fleet/${FAKE_RUN_ID}-c2` } });
      expectRefused(await fixture.useCase.cancelFanOutCandidate(request()), 'candidate-branch-unrecorded');
      expectNothingTouched(fixture);
    });

    it('touches nothing of candidate 0 when it is the winner, by the run or by its own role', async () => {
      const byRun = makeFixture({
        run: { fanOutWinnerAttemptId: FAKE_ATTEMPT_ID },
        attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}` },
      });
      expectRefused(await byRun.useCase.cancelFanOutCandidate(request()), 'cannot-cancel-winner');
      const byRole = makeFixture({ attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}`, fanOutRole: 'winner' } });
      expectRefused(await byRole.useCase.cancelFanOutCandidate(request()), 'cannot-cancel-winner');
      expectNothingTouched(byRun);
      expectNothingTouched(byRole);
    });

    it('refuses candidate 0 when the winner is on the same branch, shares its path, or the winner records no branch', async () => {
      const sameBranch = makeFixture({ attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}` } });
      expectRefused(await sameBranch.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
      const samePath = asLoser({ attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}`, worktreePath: '/lanes/attempt-winner' } });
      expectRefused(await samePath.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
      for (const fanOutBranch of [undefined, null, '', 'fleet/other-run', `fleet/${FAKE_RUN_ID}-c3`]) {
        const unrecorded = makeFixture({
          attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}` },
          winner: { fanOutBranch: fanOutBranch as unknown as string },
        });
        expectRefused(await unrecorded.useCase.cancelFanOutCandidate(request()), 'winner-unreadable');
        expectNothingTouched(unrecorded);
      }
      expectNothingTouched(sameBranch);
      expectNothingTouched(samePath);
    });

    it('keeps the worktree and answers a typed refusal when it holds uncommitted or untracked work', async () => {
      // The workspace removal is forced and has no dirty check (see workspace-fan-out-cleanup.test.ts), so the
      // use case reads the worktree first: work that exists nowhere else must not vanish without a word.
      for (const inspection of [{ uncommittedPaths: ['src/a.ts'] }, { untrackedPaths: ['notes.md'] }]) {
        const fixture = asLoser({ inspection });
        expectRefused(await fixture.useCase.cancelFanOutCandidate(request()), 'worktree-has-unsaved-work');
        expect(fixture.workspace.inspectCalls).toEqual([
          { worktreePath: '/lanes/attempt-1', baseCommit: 'abc123', expectedArtifactPaths: [], recordedHost: storedRunner() },
        ]);
        expect(fixture.workspace.removeCalls).toHaveLength(0);
        expect(fixture.workspace.deleteCalls).toHaveLength(0);
      }
      const unreadable = asLoser({ inspection: 'throws' });
      expect(await unreadable.useCase.cancelFanOutCandidate(request())).toEqual({
        outcome: 'unknown',
        attemptId: FAKE_ATTEMPT_ID,
        reason: 'worktree-state-unreadable',
      });
      expect(unreadable.workspace.removeCalls).toHaveLength(0);
      const unwired = asLoser({ inspection: 'unwired' });
      expectRefused(await unwired.useCase.cancelFanOutCandidate(request()), 'not-configured');
      expect(unwired.workspace.removeCalls).toHaveLength(0);
    });

    it('does not read the worktree of a sibling candidate, whose branch goes with it', async () => {
      const fixture = makeFixture();
      expect((await fixture.useCase.cancelFanOutCandidate(request())).outcome).toBe('cancelled');
      expect(fixture.workspace.inspectCalls).toHaveLength(0);
    });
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
  it('refuses a record that names no fan-out branch instead of reading it as the primary branch', async () => {
    for (const fanOutBranch of [undefined, null, '', 42]) {
      const fixture = makeFixture({ attempt: { fanOutBranch: fanOutBranch as unknown as string } });
      expectRefused(await fixture.useCase.cancelFanOutCandidate(request()), 'candidate-branch-unrecorded');
      expectNothingTouched(fixture);
    }
  });

  it('refuses a candidate whose path is the winner path, the primary clone, or not recorded', async () => {
    const sameAsWinner = makeFixture({ attempt: { worktreePath: '/lanes/attempt-winner' } });
    expectRefused(await sameAsWinner.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
    const sameWithSlash = makeFixture({ attempt: { worktreePath: '/lanes/attempt-winner/' } });
    expectRefused(await sameWithSlash.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
    const primaryClone = makeFixture({ attempt: { worktreePath: '/clones/proj-1' } });
    expectRefused(await primaryClone.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
    for (const worktreePath of ['', undefined, null, 7]) {
      const unrecorded = makeFixture({ attempt: { worktreePath: worktreePath as unknown as string } });
      expectRefused(await unrecorded.useCase.cancelFanOutCandidate(request()), 'candidate-path-unrecorded');
      expectNothingTouched(unrecorded);
    }
    for (const fixture of [sameAsWinner, sameWithSlash, primaryClone]) {
      expectNothingTouched(fixture);
    }
  });

  it('refuses a candidate that shares the winner branch or sits on a branch that is not its own sibling', async () => {
    const sharesWinner = makeFixture({ winner: { fanOutBranch: `fleet/${FAKE_RUN_ID}-c1` } });
    expectRefused(await sharesWinner.useCase.cancelFanOutCandidate(request()), 'candidate-shares-winner-or-primary');
    const outsideSiblings = makeFixture({ attempt: { fanOutBranch: `fleet/${FAKE_RUN_ID}-c3` } });
    expectRefused(await outsideSiblings.useCase.cancelFanOutCandidate(request()), 'not-fan-out-candidate');
    expectNothingTouched(sharesWinner);
    expectNothingTouched(outsideSiblings);
  });

  it('refuses when the winner cannot be read, is not in the run, or records no path', async () => {
    const missingWinner = makeFixture({ winner: null });
    expectRefused(await missingWinner.useCase.cancelFanOutCandidate(request()), 'winner-unreadable');
    const notInRun = makeFixture({ run: { attemptIds: [FAKE_ATTEMPT_ID] } });
    expectRefused(await notInRun.useCase.cancelFanOutCandidate(request()), 'winner-unreadable');
    const noPath = makeFixture({ winner: { worktreePath: '' } });
    expectRefused(await noPath.useCase.cancelFanOutCandidate(request()), 'winner-unreadable');
    for (const fixture of [missingWinner, notInRun, noPath]) {
      expectNothingTouched(fixture);
    }
  });

  it('passes the candidate own branch to the removal and refuses, leaving the branch, when the worktree on disk is on another branch', async () => {
    const fixture = makeFixture({ removeResult: { outcome: 'refused', reason: 'branch-mismatch' } });
    const result = await fixture.useCase.cancelFanOutCandidate(request());
    expectRefused(result, 'worktree-refused');
    expect(fixture.workspace.removeCalls).toHaveLength(1);
    expect(fixture.workspace.removeCalls[0]).toMatchObject({
      expectedBranch: `fleet/${FAKE_RUN_ID}-c1`,
      worktreePath: '/lanes/attempt-1',
    });
    expect(fixture.workspace.deleteCalls).toHaveLength(0);
    for (const reason of ['detached', 'locked', 'not-a-worktree', 'git-refused', 'invalid-request'] as const) {
      const other = makeFixture({ removeResult: { outcome: 'refused', reason } });
      expectRefused(await other.useCase.cancelFanOutCandidate(request()), 'worktree-refused');
      expect(other.workspace.deleteCalls).toHaveLength(0);
    }
  });

  it('refuses an unknown run and an attempt that is not in the run, with nothing touched', async () => {
    const noRun = makeFixture();
    expectRefused(
      await noRun.useCase.cancelFanOutCandidate(request({ runId: 'run-01ARZ3NDEKTSV4RRFFQ69G5FAW' })),
      'run-not-found',
    );
    expectNothingTouched(noRun);
    const foreign = makeFixture();
    expectRefused(
      await foreign.useCase.cancelFanOutCandidate(request({ attemptId: 'attempt-foreign' })),
      'attempt-not-in-run',
    );
    expectNothingTouched(foreign);
    const missing = makeFixture();
    missing.attemptRepo.attempts.delete(FAKE_ATTEMPT_ID);
    expectRefused(await missing.useCase.cancelFanOutCandidate(request()), 'attempt-missing');
    expectNothingTouched(missing);
  });

  it('answers stop-refused for a refused stop on a live attempt and cleans nothing', async () => {
    const stopRefused = makeFixture({ stopResult: { outcome: 'refused', reason: 'attempt-terminal' } as unknown as StopAttemptResult });
    expectRefused(await stopRefused.useCase.cancelFanOutCandidate(request()), 'stop-refused');
    expect(stopRefused.stopAttempt.calls).toHaveLength(1);
    expect(stopRefused.journal.releaseCalls).toHaveLength(0);
    expect(stopRefused.workspace.removeCalls).toHaveLength(0);
    expect(stopRefused.workspace.deleteCalls).toHaveLength(0);

    const cancelRefused = makeFixture({ cancelResult: { outcome: 'refused', reason: 'attempt-started' } as unknown as CancelPreparedAttemptResult });
    cancelRefused.attemptRepo.attempts.set(FAKE_ATTEMPT_ID, storedAttempt({ state: 'intent-recorded' }));
    expectRefused(await cancelRefused.useCase.cancelFanOutCandidate(request()), 'stop-refused');
    expect(cancelRefused.workspace.removeCalls).toHaveLength(0);
  });

  it('answers unknown, keeps the branch and completes on retry after a partial cleanup', async () => {
    const partial = makeFixture({ removeResult: { outcome: 'partial', detail: 'directory-present' } });
    expect(await partial.useCase.cancelFanOutCandidate(request())).toEqual({
      outcome: 'unknown',
      attemptId: FAKE_ATTEMPT_ID,
      reason: 'worktree-removal-unconfirmed',
    });
    expect(partial.workspace.deleteCalls).toHaveLength(0);
    // The retry: the worktree is gone, the branch deletion is still owed.
    const retry = makeFixture({
      attempt: { state: 'cancelled' },
      removeResult: { outcome: 'already-removed' },
      holdCapacity: false,
    });
    expect(await retry.useCase.cancelFanOutCandidate(request())).toMatchObject({ outcome: 'cancelled', branchDeleted: true });
    expect(retry.stopAttempt.calls).toHaveLength(0);
    const branchUnknown = makeFixture({ deleteResult: { outcome: 'unknown', reason: 'host unreachable' } });
    expect(await branchUnknown.useCase.cancelFanOutCandidate(request())).toMatchObject({
      outcome: 'unknown',
      reason: 'branch-delete-unconfirmed',
    });
  });

  it('records the stop intent before the first stop and a final completed row after a full cleanup', async () => {
    const fixture = makeFixture();

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toMatchObject({ outcome: 'cancelled', branchDeleted: true });
    const entries = fixture.runJournal?.entries ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: 'intent',
      key: STOP_KEY,
      runId: FAKE_RUN_ID,
      mintedId: FAKE_ATTEMPT_ID,
    });
    expect(entries[1]).toMatchObject({
      kind: 'result',
      key: STOP_KEY,
      outcome: 'completed',
      reasonCode: 'stop-confirmed',
    });
    expect(fixture.events.indexOf('journal:intent')).toBeLessThan(fixture.events.indexOf('stop'));
    expect(fixture.events.indexOf('journal:result')).toBeGreaterThan(
      fixture.events.indexOf('delete-branch'),
    );
  });

  it('records a non-final ambiguous row when the stop is still-running or unknown', async () => {
    for (const outcome of ['still-running', 'unknown'] as const) {
      const fixture = makeFixture({
        stopResult: {
          outcome,
          attempt: storedAttempt(),
          reason: 'runner did not answer',
        },
      });

      const result = await fixture.useCase.cancelFanOutCandidate(request());

      expect(result.outcome).toBe(outcome);
      expect(fixture.runJournal?.entries).toEqual([
        expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
        expect.objectContaining({
          kind: 'result',
          key: STOP_KEY,
          outcome: 'ambiguous',
          reasonCode: 'stop-unconfirmed',
        }),
      ]);
      expect(fixture.workspace.removeCalls).toHaveLength(0);
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
    }
  });

  it('records a final refused row when the stop is refused on a live attempt', async () => {
    const fixture = makeFixture({
      stopResult: { outcome: 'refused', reason: 'attempt-terminal' } as unknown as StopAttemptResult,
    });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expectRefused(result, 'stop-refused');
    expect(fixture.runJournal?.entries[1]).toMatchObject({
      kind: 'result',
      key: STOP_KEY,
      outcome: 'refused',
      reasonCode: 'cancel-refused',
    });
  });

  it('leaves the intent open when the worktree removal is unknown', async () => {
    const fixture = makeFixture({
      removeResult: { outcome: 'partial', detail: 'directory-present' },
    });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toMatchObject({
      outcome: 'unknown',
      reason: 'worktree-removal-unconfirmed',
    });
    expect(fixture.runJournal?.entries).toEqual([
      expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
    ]);
  });

  it('a repeat cancel after a final row appends no second row', async () => {
    const fixture = makeFixture();

    const first = await fixture.useCase.cancelFanOutCandidate(request());
    fixture.attemptRepo.attempts.set(
      FAKE_ATTEMPT_ID,
      storedAttempt({ state: 'cancelled', outcome: 'stopped' }),
    );
    const second = await fixture.useCase.cancelFanOutCandidate(request());

    expect(first.outcome).toBe('cancelled');
    expect(second.outcome).toBe('cancelled');
    expect(fixture.runJournal?.entries.filter((entry) => entry.kind === 'result')).toHaveLength(1);
    expect(fixture.runJournal?.appendCalls).toHaveLength(2);
    expect(fixture.workspace.removeCalls).toHaveLength(2);
    expect(fixture.workspace.deleteCalls).toHaveLength(2);
  });

  it('appends a missing intent when the key already has a final result', async () => {
    const fixture = makeFixture({
      journalEntries: [
        laneRunResultEntry(
          'existing-result',
          FAKE_RUN_ID,
          STOP_KEY,
          'completed',
          'stop-confirmed',
          NOW_ISO,
        ),
      ],
    });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toMatchObject({ outcome: 'cancelled', branchDeleted: true });
    expect(fixture.runJournal?.appendCalls).toHaveLength(1);
    expect(fixture.runJournal?.appendCalls[0]).toMatchObject({
      kind: 'intent',
      key: STOP_KEY,
    });
    expect(
      fixture.runJournal?.entries.filter((entry) => entry.kind === 'result'),
    ).toHaveLength(1);
    expect(fixture.events.indexOf('journal:intent')).toBeLessThan(
      fixture.events.indexOf('stop'),
    );
  });

  it('keeps a losing sibling\'s head before its branch is deleted', async () => {
    const fixture = makeFixture({
      archiveResult: {
        outcome: 'archived',
        ref: `refs/archive/${FAKE_RUN_ID}-c1`,
      },
    });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toMatchObject({ outcome: 'cancelled', branchDeleted: true });
    expect(fixture.workspace.inspectForRemovalCalls).toEqual([
      {
        repositoryRoot: '/clones/proj-1',
        worktreePath: '/lanes/attempt-1',
        defaultRef: 'refs/remotes/origin/main',
        recordedHost: storedRunner(),
      },
    ]);
    expect(fixture.workspace.archiveCalls).toEqual([
      {
        repositoryRoot: '/clones/proj-1',
        runId: `${FAKE_RUN_ID}-c1`,
        head: 'a'.repeat(40),
        defaultRef: 'refs/remotes/origin/main',
        writeRef: true,
        recordedHost: storedRunner(),
      },
    ]);
    expect(fixture.events.indexOf('inspect-head')).toBeLessThan(
      fixture.events.indexOf('archive-head'),
    );
    expect(fixture.events.indexOf('archive-head')).toBeLessThan(
      fixture.events.indexOf('remove-worktree'),
    );
    expect(fixture.events.indexOf('remove-worktree')).toBeLessThan(
      fixture.events.indexOf('delete-branch'),
    );
    expect(fixture.runJournal?.entries[1]).toMatchObject({
      kind: 'result',
      outcome: 'completed',
      reasonCode: 'stop-confirmed',
      detail: `head-${'a'.repeat(12)}-refs-archive-${FAKE_RUN_ID.toLowerCase()}-c1`,
    });
  });

  it('does not delete the branch when the head could not be kept', async () => {
    for (const archiveResult of [
      { outcome: 'refused', reason: 'unknown-commit' },
      { outcome: 'unknown', reason: 'host unreachable' },
    ] as const) {
      const fixture = makeFixture({ archiveResult });

      const result = await fixture.useCase.cancelFanOutCandidate(request());

      expect(result).toEqual({
        outcome: 'unknown',
        attemptId: FAKE_ATTEMPT_ID,
        reason: 'head-not-kept',
      });
      expect(fixture.workspace.removeCalls).toHaveLength(0);
      expect(fixture.workspace.deleteCalls).toHaveLength(0);
      expect(fixture.runJournal?.entries).toEqual([
        expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
      ]);
    }

    const missingMethod = makeFixture({ omitArchiveHead: true });
    expectRefused(
      await missingMethod.useCase.cancelFanOutCandidate(request()),
      'not-configured',
    );
    expect(missingMethod.stopAttempt.calls).toHaveLength(0);
    expect(missingMethod.runJournal?.appendCalls).toHaveLength(0);
  });

  it('leaves a dirty or unreadable sibling in place with no final row', async () => {
    const dirty = makeFixture({
      removalInspection: {
        outcome: 'inspected',
        facts: storedRemovalFacts({
          status: { tracked: 1, untracked: 0, unmerged: 0 },
        }),
      },
    });
    expectRefused(await dirty.useCase.cancelFanOutCandidate(request()), 'worktree-has-unsaved-work');
    expect(dirty.workspace.archiveCalls).toHaveLength(0);
    expect(dirty.workspace.removeCalls).toHaveLength(0);
    expect(dirty.workspace.deleteCalls).toHaveLength(0);
    expect(dirty.runJournal?.entries).toEqual([
      expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
    ]);

    const unreadable = makeFixture({ removalInspection: 'throws' });
    expect(await unreadable.useCase.cancelFanOutCandidate(request())).toEqual({
      outcome: 'unknown',
      attemptId: FAKE_ATTEMPT_ID,
      reason: 'worktree-state-unreadable',
    });
    expect(unreadable.workspace.archiveCalls).toHaveLength(0);
    expect(unreadable.workspace.removeCalls).toHaveLength(0);
    expect(unreadable.workspace.deleteCalls).toHaveLength(0);
    expect(unreadable.runJournal?.entries).toEqual([
      expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
    ]);
  });

  it('a refused intent append returns journal-refused before any stop, and an invalid step key is invalid-request before any write', async () => {
    const refusedIntent = makeFixture({ intentAppendRefused: true });
    expectRefused(
      await refusedIntent.useCase.cancelFanOutCandidate(request()),
      'journal-refused',
    );
    expect(refusedIntent.stopAttempt.calls).toHaveLength(0);
    expect(refusedIntent.cancelPreparedAttempt.calls).toHaveLength(0);
    expect(refusedIntent.journal.releaseCalls).toHaveLength(0);
    expect(refusedIntent.workspace.removeCalls).toHaveLength(0);
    expect(refusedIntent.workspace.deleteCalls).toHaveLength(0);
    expect(refusedIntent.runJournal?.entries).toHaveLength(0);

    const invalidKey = makeFixture({
      attempt: {
        seatSelection: {
          seatIndex: 1000,
        } as unknown as NonNullable<AttemptRecord['seatSelection']>,
      },
    });
    expectRefused(
      await invalidKey.useCase.cancelFanOutCandidate(request()),
      'invalid-request',
    );
    expect(invalidKey.runJournal?.listCalls).toHaveLength(0);
    expect(invalidKey.runJournal?.appendCalls).toHaveLength(0);
    expect(invalidKey.stopAttempt.calls).toHaveLength(0);
  });

  it('keeps the cleanup answer when a result append fails', async () => {
    const fixture = makeFixture({ resultAppendRefused: true });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result).toMatchObject({ outcome: 'cancelled', branchDeleted: true });
    expect(fixture.runJournal?.entries).toEqual([
      expect.objectContaining({ kind: 'intent', key: STOP_KEY }),
    ]);
  });

  it('records capacity-released when the candidate was already terminal', async () => {
    const fixture = makeFixture({
      attempt: { state: 'cancelled', outcome: 'stopped' },
    });

    const result = await fixture.useCase.cancelFanOutCandidate(request());

    expect(result.outcome).toBe('cancelled');
    expect(fixture.stopAttempt.calls).toHaveLength(0);
    expect(fixture.runJournal?.entries[1]).toMatchObject({
      kind: 'result',
      outcome: 'completed',
      reasonCode: 'capacity-released',
    });
  });

  it('refuses a journal read before any stop and keeps the old behaviour when the journal is not wired', async () => {
    const unreadable = makeFixture({ listForKeyThrows: true });
    expectRefused(
      await unreadable.useCase.cancelFanOutCandidate(request()),
      'journal-refused',
    );
    expect(unreadable.stopAttempt.calls).toHaveLength(0);

    const unwired = makeFixture({ omitRunJournal: true });
    expect(await unwired.useCase.cancelFanOutCandidate(request())).toMatchObject({
      outcome: 'cancelled',
      branchDeleted: true,
    });
    expect(unwired.runJournal).toBeNull();
  });
});
