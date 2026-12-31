/**
 * Unit tests for `StartLaneRunUseCase` with the optional `avoidHostsFor`
 * dependency — asked in `reserveAfresh` only, its answer passed down as the
 * request's `avoidHosts`, and left out whole when the dependency is absent,
 * throws or answers empty. The capacity port is a real
 * `LaneRunAdmissionAdapter` over in-memory stores with a recording reserve
 * fake, so the end-to-end host choice is observed. No runner, no subprocess,
 * no network.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { PrepareBriefPackagePort, PrepareBriefPackageRequest } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type {
  PrepareLaneWorktreeRequest,
  ResolveBaseTipRequest,
  ResolveBaseTipResult,
} from '../../ports/out/WorkspacePort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type {
  ReserveExecutionCapacityCandidateHost,
  ReserveExecutionCapacityPort,
  ReserveExecutionCapacityRequest,
  ReserveExecutionCapacityResult,
} from '../../ports/in/ReserveExecutionCapacityPort.in-port.js';
import { CancelPreparedAttemptUseCase } from '../CancelPreparedAttemptUseCase.use-case.js';
import { StartLaneRunUseCase } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunDependencies } from '../StartLaneRunUseCase.use-case.js';
import { LaneRunAdmissionAdapter } from '../../../infrastructure/adapters/LaneRunAdmissionAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT = 'a'.repeat(40);
// SEC-5b-2: the frozen brief the harness serves, and the digest that verifies it.
const BRIEF_PROSE = '# Task\n\nExample lane brief.\n';
const FROZEN_MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const DIGEST = simpleDeterministicHexDigest(BRIEF_PROSE + '\n' + FROZEN_MANIFEST_JSON);

const UNMARKED_HOST = 'lane-unmarked';
const MARKED_HOST = 'lane-marked';
const THIRD_HOST = 'lane-third';
const HOST_NAMES = [UNMARKED_HOST, MARKED_HOST, THIRD_HOST];

const PLATFORM_REPOSITORY = 'git@github.com:martinkrakowski/fleet-waves.git';
const WORKTREE_ROOT = '/tmp/fleet-example/wt';
const WORKTREE_PATH = WORKTREE_ROOT + '/example0000000000000000000000000001';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

function storedWorkOrder(): WorkOrderRecord {
  return {
    id: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: COMMIT,
    ownedPaths: ['packages/example/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function briefFixture(): PrepareBriefPackageRequest {
  return {
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: COMMIT,
    policyRevision: 'policy-example-1',
    modelAssignment: {
      model: 'model-example-1',
      variant: 'default',
      fallbackModel: 'model-example-2',
      seatTool: 'opencode',
    },
    seatPlan: SEAT_PLAN,
    independentReviewer: 'reviewer-model-example-1',
    ownedPaths: ['packages/example/src'],
    permissions: [],
    acceptanceChecks: [],
    allowedPathPrefixes: ['packages/example/src'],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    },
    stepLimit: 40,
    timeLimitSeconds: 2700,
    resourceBounds: {},
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    prNotes: {
      hardToUndo: 'The conductor opens the PR and merges it automatically',
      assumptions: 'The base branch is main and CI passes',
      challengeThis: 'That the merge train is safe without a reviewer on the final diff',
    },
  };
}

function requestFixture() {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2 as const,
    runPolicyRevision: 'policy-example-1',
    brief: briefFixture(),
    nowIso: NOW,
  };
}

const CANDIDATE_HOSTS: ReserveExecutionCapacityCandidateHost[] = HOST_NAMES.map((name) => ({
  name,
  kind: 'opencode' as const,
  transport: 'local' as const,
  sshAlias: null,
  port: 41001,
  maxLanes: 1,
  worktreeRoot: WORKTREE_ROOT,
}));

interface HarnessOptions {
  /** The hosts the seat is reserved away from. */
  readonly avoidHostsFor?: StartLaneRunDependencies['avoidHostsFor'];
  /** Whether a host's tunnel is up; absent means every host is up. */
  readonly isHostUp?: (hostName: string) => boolean;
  /** The reserve's answer per call; the first candidate host is reserved by default. */
  readonly reserveAnswer?: (request: ReserveExecutionCapacityRequest, callIndex: number) => Promise<ReserveExecutionCapacityResult>;
}

function makeHarness(options: HarnessOptions = {}) {
  const workOrders = new Map<string, WorkOrderRecord>([['wo-example-1', storedWorkOrder()]]);
  const workOrderRepo = {
    findWorkOrderById: async (workOrderId: string) => workOrders.get(workOrderId) ?? null,
  };
  const profileRead = {
    readProjectProfile: async () => ({
      projectId: 'project-example-1',
      status: 'active' as const,
      repository: PLATFORM_REPOSITORY,
      clones: Object.fromEntries(
        HOST_NAMES.map((name) => [name, { path: '/tmp/fleet-example/clone', worktreeRoot: WORKTREE_ROOT }]),
      ),
      gateProcedures: [],
      revision: 1,
    }),
  };

  const attemptRepoStore = new AttemptRepositoryAdapter();
  const attemptRepo: AttemptRepositoryPort = {
    saveAttempt: (record) => attemptRepoStore.saveAttempt(record),
    findAttemptById: (attemptId) => attemptRepoStore.findAttemptById(attemptId),
    listAttemptsByWorkOrder: (workOrderId) => attemptRepoStore.listAttemptsByWorkOrder(workOrderId),
    listAllAttempts: () => attemptRepoStore.listAllAttempts(),
  };

  const executionJournal = new ExecutionJournalAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const runRepoStore = new LaneRunRepositoryAdapter();
  const runRepo = {
    get: (runId: string) => runRepoStore.get(runId),
    list: () => runRepoStore.list(),
    create: (record: LaneRunRecord) => runRepoStore.create(record),
    acquireLease: (runId: string, request: Parameters<LaneRunRepositoryAdapter['acquireLease']>[1]) =>
      runRepoStore.acquireLease(runId, request),
  };

  const reserveCalls: ReserveExecutionCapacityRequest[] = [];
  const reserve: ReserveExecutionCapacityPort = {
    async reserveExecutionCapacity(request) {
      const callIndex = reserveCalls.length;
      reserveCalls.push(request);
      if (options.reserveAnswer !== undefined) {
        return options.reserveAnswer(request, callIndex);
      }
      const first = request.candidateHosts?.[0];
      const reservation = {
        id: request.reservationId,
        attemptId: request.attemptId,
        hostId: first?.name ?? UNMARKED_HOST,
        slotIndex: 0,
        held: true,
        seatTool: request.seatTool,
        hostName: first?.name ?? UNMARKED_HOST,
        hostKind: first?.kind ?? 'opencode',
        transport: 'local' as const,
        sshAlias: null,
        port: 41001,
        worktreePath: WORKTREE_PATH,
        reservedAtIso: request.nowIso ?? NOW,
        releasedAtIso: null,
      };
      await executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved' as const, reservation };
    },
  };

  let reservationCounter = 0;
  const capacity = new LaneRunAdmissionAdapter({
    reserve,
    runRepo,
    runJournal,
    workOrderRepo,
    attemptRepo,
    executionJournal,
    maxActiveRuns: 1,
    candidateHosts: CANDIDATE_HOSTS,
    ...(options.isHostUp === undefined ? {} : { isHostUp: options.isHostUp }),
    profileRead,
    newReservationId: () => {
      reservationCounter += 1;
      return 'res-adm-' + String(reservationCounter);
    },
  });

  const worktreeCalls: PrepareLaneWorktreeRequest[] = [];
  const workspace: Pick<WorkspacePort, 'prepareLaneWorktree' | 'resolveBaseTip'> = {
    prepareLaneWorktree: async (request) => {
      worktreeCalls.push(request);
      return worktreeCalls.length > 1 ? { outcome: 'already-prepared' } : { outcome: 'prepared' };
    },
    resolveBaseTip: async (_request: ResolveBaseTipRequest): Promise<ResolveBaseTipResult> => ({
      outcome: 'resolved',
      tip: COMMIT,
    }),
  };

  const briefCalls: PrepareBriefPackageUseCaseRequest[] = [];
  const prepareBrief: PrepareBriefPackagePort = {
    async prepareBriefPackage(request) {
      briefCalls.push(request);
      const placed = request as PrepareBriefPackageUseCaseRequest;
      return {
        outcome: 'prepared' as const,
        prepared: {
          attemptId: placed.attemptId ?? ATTEMPT_ID,
          briefDigest: DIGEST,
          prosePath: (placed.worktreePath ?? WORKTREE_PATH) + '/.lane/brief.md',
          manifestPath: (placed.worktreePath ?? WORKTREE_PATH) + '/.lane/brief-manifest.json',
          selectedKnowledgeVersions: [],
        },
      };
    },
    async previewBriefPackage() {
      throw new Error('not used in this test');
    },
  };

  const avoidHostsCalls: Array<{ model: string; tool?: string }> = [];
  const avoidHostsFor: StartLaneRunDependencies['avoidHostsFor'] =
    options.avoidHostsFor === undefined
      ? undefined
      : async (seat) => {
          avoidHostsCalls.push(seat);
          return options.avoidHostsFor!(seat);
        };

  const useCase = new StartLaneRunUseCase({
    workOrderRepo,
    profileRead,
    halt: new ConductorHaltAdapter(),
    capacity,
    executionJournal,
    workspace,
    prepareBrief,
    attemptRepo,
    runRepo,
    runJournal,
    newEntryId: () => '01JB0000000000000000000099',
    cancelPreparedAttempt: new CancelPreparedAttemptUseCase({ attemptRepo, journal: executionJournal }),
    computeDigest: (content) => DIGEST.slice(0, 8) + String(content.length).padStart(56, '0'),
    isProxy: types.isProxy,
    ...(avoidHostsFor === undefined ? {} : { avoidHostsFor }),
  });

  return { useCase, executionJournal, reserveCalls, avoidHostsCalls };
}

function reservationOn(hostName: string, request: ReserveExecutionCapacityRequest): ReserveExecutionCapacityResult {
  const reservation = {
    id: request.reservationId,
    attemptId: request.attemptId,
    hostId: hostName,
    slotIndex: 0,
    held: true,
    seatTool: request.seatTool,
    hostName,
    hostKind: 'opencode' as const,
    transport: 'local' as const,
    sshAlias: null,
    port: 41001,
    worktreePath: WORKTREE_PATH,
    reservedAtIso: request.nowIso ?? NOW,
    releasedAtIso: null,
  };
  return { outcome: 'reserved' as const, reservation };
}

describe('StartLaneRunUseCase avoidHostsFor', () => {
  it('prefers an unmarked host among those that pass the rules', async () => {
    const harness = makeHarness({ avoidHostsFor: async () => [MARKED_HOST] });
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toMatchObject({ outcome: 'started', hostName: UNMARKED_HOST });
    expect(harness.avoidHostsCalls).toEqual([{ model: 'model-example-1', tool: 'opencode' }]);
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual([UNMARKED_HOST, THIRD_HOST]);
  });

  it('chooses as today when every passing host is marked', async () => {
    const harness = makeHarness({ avoidHostsFor: async () => HOST_NAMES });
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toMatchObject({ outcome: 'started', hostName: UNMARKED_HOST });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual(HOST_NAMES);
  });

  it('never admits a host the placement rules refuse', async () => {
    const harness = makeHarness({
      avoidHostsFor: async () => [UNMARKED_HOST, MARKED_HOST],
      isHostUp: (hostName) => hostName !== THIRD_HOST,
    });
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toMatchObject({ outcome: 'started', hostName: UNMARKED_HOST });
    for (const call of harness.reserveCalls) {
      expect(call.candidateHosts?.map((host) => host.name)).not.toContain(THIRD_HOST);
    }
  });

  it('falls through to a marked host when the preferred one cannot be reserved', async () => {
    const harness = makeHarness({
      avoidHostsFor: async () => [MARKED_HOST],
      reserveAnswer: async (request, callIndex) =>
        callIndex === 0 ? { outcome: 'no-capacity' as const } : reservationOn(MARKED_HOST, request),
    });
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toMatchObject({ outcome: 'started', hostName: MARKED_HOST });
    expect(harness.reserveCalls).toHaveLength(2);
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual([UNMARKED_HOST, THIRD_HOST]);
    expect(harness.reserveCalls[1]?.candidateHosts?.map((host) => host.name)).toEqual([MARKED_HOST]);
  });

  it('does not call avoidHostsFor when a reservation is already held', async () => {
    const harness = makeHarness({ avoidHostsFor: async () => [MARKED_HOST] });
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-held-1',
      attemptId: ATTEMPT_ID,
      hostId: MARKED_HOST,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: MARKED_HOST,
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: 41001,
      worktreePath: WORKTREE_PATH,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });

    const result = await harness.useCase.startLaneRun(requestFixture());

    // The held reservation is reused, so no host is chosen afresh: the
    // dependency that names the avoided hosts is never asked.
    expect(result).toMatchObject({
      outcome: 'started',
      hostName: MARKED_HOST,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.avoidHostsCalls).toEqual([]);
    expect(harness.reserveCalls).toEqual([]);
  });

  it('chooses as today when avoidHosts is absent, malformed or unreadable', async () => {
    const answers: Array<StartLaneRunDependencies['avoidHostsFor']> = [
      undefined,
      async () => {
        throw new Error('avoid list unreadable');
      },
      async () => [],
      async () => 'lane-marked' as unknown as readonly string[],
    ];
    for (const avoidHostsFor of answers) {
      const harness = makeHarness({ avoidHostsFor });
      const result = await harness.useCase.startLaneRun(requestFixture());

      expect(result).toMatchObject({ outcome: 'started', hostName: UNMARKED_HOST });
      expect(harness.reserveCalls).toHaveLength(1);
      expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual(HOST_NAMES);
    }
  });
});
