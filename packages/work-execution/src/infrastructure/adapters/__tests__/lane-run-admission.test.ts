/**
 * Unit tests for K7-5b: `LaneRunAdmissionAdapter` — `reserveFirst` (the
 * global cap and package-busy checks first, then the reserve chooses host
 * and worktree path) and `admit` (a later attempt of a run, pinned to the
 * run's own host and worktree, with the fail-closed `worktree-mismatch`
 * guard), plus the pure `laneRunPackageKeys`. The post-reserve re-check
 * releases the attempt's reservation when it throws (KF-34c2). Every store
 * is in-memory; a
 * recording `ReserveExecutionCapacityPort` fake; no runner, no subprocess,
 * no network.
 */

import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, CapacityReservationRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalState } from '../../../domain/lane-run-journal.js';
import { laneRunPackageKeys, laneRunOwnedPathsOverlap, laneRunPackagesOverlap } from '../../../domain/lane-run-packages.js';
import type { ReserveExecutionCapacityCandidateHost, ReserveExecutionCapacityPort, ReserveExecutionCapacityRequest, ReserveExecutionCapacityResult } from '../../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import type { LaneRunAdmissionRequest } from '../../../application/ports/out/LaneRunAdmissionPort.out-port.js';
import { LaneRunAdmissionAdapter } from '../LaneRunAdmissionAdapter.adapter.js';
import { createAdmissionSerializer, type AdmissionSerializer } from '../admission-lock.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AdvanceLaneRunDependencies } from '../../../application/use-cases/AdvanceLaneRunUseCase.use-case.js';
import { ReapOrphanReservationsUseCase } from '../../../application/use-cases/ReapOrphanReservationsUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../../../application/use-cases/ResumeLaneRunUseCase.use-case.js';
import { performPark } from '../../../application/use-cases/advance-lane-run/step-context.js';
import { ReserveExecutionCapacityUseCase } from '../../../application/use-cases/ReserveExecutionCapacityUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const WORKTREE_ROOT = '/tmp/fleet-example/wt';
const WORKTREE_PATH = WORKTREE_ROOT + '/example0000000000000000000000000001';
const HOST_NAME = 'lane-example';
const RUN_A_ID = 'run-01JB0000000000000000000000';
const RUN_B_ID = 'run-01JB0000000000000000000001';

const PLATFORM_REPOSITORY = 'git@github.com:martinkrakowski/fleet-waves.git';
const OTHER_REPOSITORY = 'git@github.com:martinkrakowski/fleet.git';
const PLATFORM_SCOPE = { projectId: 'project-example-1', platform: true, cloneHosts: ['lane-example'] };

const CANDIDATE_HOSTS = [
  {
    name: HOST_NAME,
    kind: 'opencode' as const,
    transport: 'local' as const,
    sshAlias: null,
    port: null,
    maxLanes: 1,
    worktreeRoot: WORKTREE_ROOT,
  },
];

/** An ssh lane-runner host that declares no `runner.authFile` (KF-14b). */
const SSH_NO_AUTH_HOST = {
  name: 'lane-ssh-no-auth',
  kind: 'opencode' as const,
  transport: 'ssh' as const,
  sshAlias: 'lane-ssh',
  port: 46000,
  maxLanes: 1,
  worktreeRoot: WORKTREE_ROOT,
  reviewRoute: 'no-auth-file' as const,
};

function workOrderFixture(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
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
    ...overrides,
  };
}

function runRecord(
  runId: string,
  attemptIds: readonly string[],
  workOrderId = 'wo-example-1',
  overrides: Partial<LaneRunRecord> = {},
): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [...attemptIds],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    ...overrides,
  };
}

function attemptFixture(attemptId: string, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: attemptId,
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE_PATH,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: WORKTREE_PATH + '/.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'opencode',
      remotePort: null,
      host: null,
      hostName: HOST_NAME,
      agent: null,
      model: null,
      variant: null,
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function reservationFixture(attemptId: string, overrides: Partial<CapacityReservationRecord> = {}): CapacityReservationRecord {
  return {
    id: 'res-example-' + attemptId,
    attemptId,
    hostId: HOST_NAME,
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    hostName: HOST_NAME,
    hostKind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: null,
    worktreePath: WORKTREE_PATH,
    reservedAtIso: NOW,
    releasedAtIso: null,
    ...overrides,
  };
}

interface AdmissionHarnessOptions {
  readonly maxActiveRuns?: number;
  readonly candidateHosts?: readonly ReserveExecutionCapacityCandidateHost[] | undefined;
  /** AD-1: a profile read answering with this lane cap (absent = no cap). */
  readonly profileRead?: { readonly maxConcurrentLanes?: number };
  /** CB2b: the project profile the admission reads (repository and clone hosts); absent = platform repo, clone on every host. */
  readonly profile?: { readonly repository?: string; readonly clones?: Record<string, { path: string; worktreeRoot: string }> | null };
  /** CB2b: no profile read wired at all (fail closed). */
  readonly noProfileRead?: boolean;
  /** B3: serialize the check, reserve and re-check sequence of each admission. */
  readonly admissionSerializer?: AdmissionSerializer;
  /** CB39: persist the run record, run journal and execution journal here, so a second harness over it is a restart. */
  readonly stateDir?: string;
  /** C4: the preflight's quarantine, by (host, kind) pair. */
  readonly isPairQuarantined?: (pair: { readonly host: string; readonly kind: 'opencode' | 'agy' }, nowIso: string) => boolean | Promise<boolean>;
  /** Whether the named runner tunnel is up (IH1b); absent means every host is up. */
  readonly isHostUp?: (hostName: string) => boolean;
  /** F4: the number of review seats; `0` or absent disables the review queue cap. */
  readonly reviewSeatCount?: number;
  /** F4: an explicit review queue threshold, read only with a non-zero seat count. */
  readonly reviewQueueDepthOverride?: number;
}

function makeHarness(options: AdmissionHarnessOptions = {}) {
  const stateOption = options.stateDir === undefined ? {} : { stateDir: options.stateDir };
  const runRepo = new LaneRunRepositoryAdapter(stateOption);
  const runJournal = new LaneRunJournalAdapter({ ...stateOption, verifyFence: async () => null });
  const executionJournal = new ExecutionJournalAdapter(stateOption);
  const workOrders = new Map<string, WorkOrderRecord>([
    ['wo-example-1', workOrderFixture()],
  ]);
  const workOrderRepo = {
    findWorkOrderById: async (workOrderId: string) => workOrders.get(workOrderId) ?? null,
  };
  const attempts = new Map<string, AttemptRecord>();
  const attemptRepo = {
    findAttemptById: async (attemptId: string) => attempts.get(attemptId) ?? null,
  };

  const reserveCalls: ReserveExecutionCapacityRequest[] = [];
  let reserveAnswer: (request: ReserveExecutionCapacityRequest) => Promise<ReserveExecutionCapacityResult> = async (request) => {
    const reservation = reservationFixture(request.attemptId, {
      hostName: request.candidateHosts?.[0]?.name ?? request.hostId ?? HOST_NAME,
      hostKind: request.candidateHosts?.[0]?.kind ?? 'opencode',
      worktreePath: request.worktreePath ?? WORKTREE_PATH,
    });
    await executionJournal.saveCapacityReservation(reservation);
    return { outcome: 'reserved', reservation };
  };
  const reserve: ReserveExecutionCapacityPort = {
    async reserveExecutionCapacity(request) {
      reserveCalls.push(request);
      return reserveAnswer(request);
    },
  };

  let reservationCounter = 0;
  const adapter = new LaneRunAdmissionAdapter({
    reserve,
    runRepo,
    runJournal,
    workOrderRepo,
    attemptRepo,
    executionJournal,
    maxActiveRuns: options.maxActiveRuns ?? 1,
    ...(options.candidateHosts === undefined ? { candidateHosts: CANDIDATE_HOSTS } : { candidateHosts: options.candidateHosts }),
    ...(options.admissionSerializer === undefined ? {} : { admissionSerializer: options.admissionSerializer }),
    ...(options.isPairQuarantined === undefined ? {} : { isPairQuarantined: options.isPairQuarantined }),
    ...(options.isHostUp === undefined ? {} : { isHostUp: options.isHostUp }),
    ...(options.reviewSeatCount === undefined ? {} : { reviewSeatCount: options.reviewSeatCount }),
    ...(options.reviewQueueDepthOverride === undefined
      ? {}
      : { reviewQueueDepthOverride: options.reviewQueueDepthOverride }),
    ...(options.noProfileRead
      ? {}
      : {
          profileRead: {
            readProjectProfile: async () => ({
              projectId: 'project-example-1',
              status: 'active' as const,
              repository: options.profile?.repository ?? PLATFORM_REPOSITORY,
              clones: options.profile?.clones ?? {
                [HOST_NAME]: { path: '/tmp/fleet-example/clone', worktreeRoot: WORKTREE_ROOT },
                'lane-other': { path: '/tmp/fleet-example/clone', worktreeRoot: WORKTREE_ROOT },
              },
              gateProcedures: [],
              revision: 1,
              ...(options.profileRead?.maxConcurrentLanes !== undefined
                ? { maxConcurrentLanes: options.profileRead.maxConcurrentLanes }
                : {}),
            }),
          },
        }),
    newReservationId: () => {
      reservationCounter += 1;
      return 'res-adm-' + String(reservationCounter);
    },
  });

  const createRun = async (record: LaneRunRecord) => {
    const created = await runRepo.create(record);
    expect(created.outcome).toBe('saved');
  };
  const holdReservation = async (attemptId: string, overrides: Partial<CapacityReservationRecord> = {}) => {
    await executionJournal.saveCapacityReservation(reservationFixture(attemptId, overrides));
  };
  const stopRun = async (runId: string) => {
    const appended = await runJournal.append(
      laneRunConductEntry('01JB0000000000000000000002', runId, 'stopped', NOW),
    );
    expect(appended.outcome).toBe('appended');
  };
  const parkRun = async (runId: string) => {
    const appended = await runJournal.append(
      laneRunConductEntry('01JB0000000000000000000002', runId, 'parked', NOW),
    );
    expect(appended.outcome).toBe('appended');
  };

  return {
    adapter,
    runRepo,
    runJournal,
    executionJournal,
    workOrders,
    attempts,
    attemptRepo,
    reserveCalls,
    setReserveAnswer: (answer: typeof reserveAnswer) => {
      reserveAnswer = answer;
    },
    createRun,
    holdReservation,
    stopRun,
    parkRun,
  };
}

function firstReservationRequest(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    seatTool: 'opencode' as const,
    project: PLATFORM_SCOPE,
    nowIso: NOW,
    ...overrides,
  };
}

function groupReservationRequest(overrides: Record<string, unknown> = {}) {
  return {
    attemptIds: ['attempt-group-1', 'attempt-group-2'],
    workOrderId: 'wo-example-1',
    seatTool: 'opencode' as const,
    project: PLATFORM_SCOPE,
    nowIso: NOW,
    ...overrides,
  };
}

async function reserveFirstGroup(
  adapter: LaneRunAdmissionAdapter,
  request: unknown,
): Promise<
  | { readonly outcome: 'reserved' }
  | { readonly outcome: 'no-capacity' }
  | { readonly outcome: 'refused' }
> {
  return adapter.reserveFirstGroup(request as never);
}

function admitRequest(overrides: Partial<LaneRunAdmissionRequest> = {}): LaneRunAdmissionRequest {
  return {
    attemptId: 'attempt-example-2',
    workOrderId: 'wo-example-1',
    seatTool: 'opencode',
    worktreePath: WORKTREE_PATH,
    nowIso: NOW,
    ...overrides,
  };
}

async function heldFor(journal: ExecutionJournalAdapter, attemptId: string): Promise<boolean> {
  return (await journal.listActiveReservations()).some(
    (reservation) => reservation.attemptId === attemptId && reservation.held,
  );
}

describe('LaneRunAdmissionAdapter reserveFirst (K7-D7)', () => {
  it('test 8: with no active run the reserve gets the candidates and no worktree path, and answers reserved', async () => {
    const harness = makeHarness();
    const result = await harness.adapter.reserveFirst(firstReservationRequest());

    expect(result).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
    const request = harness.reserveCalls[0];
    expect(request.attemptId).toBe('attempt-example-1');
    expect(request.candidateHosts).toEqual(CANDIDATE_HOSTS);
    expect(request.worktreePath).toBeUndefined();
    expect(request.hostId).toBeUndefined();
  });

  it('test 8c (KF-8): the reserved result carries the record\'s transport, sshAlias and port', async () => {
    const harness = makeHarness();
    harness.setReserveAnswer(async (request) => {
      const reservation = reservationFixture(request.attemptId, {
        transport: 'ssh',
        sshAlias: 'lane-ssh-example',
        port: 41002,
      });
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'ssh',
      sshAlias: 'lane-ssh-example',
      port: 41002,
    });

    // A legacy record persisted before `transport` existed derives its
    // transport from the alias it carries.
    const legacy = makeHarness();
    legacy.setReserveAnswer(async (request) => {
      const reservation = reservationFixture(request.attemptId, {
        transport: undefined,
        sshAlias: 'legacy-alias',
        port: null,
      });
      await legacy.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await legacy.adapter.reserveFirst(firstReservationRequest())).toMatchObject({
      transport: 'ssh',
      sshAlias: 'legacy-alias',
      port: null,
    });
  });

  it('test 9: the cap blocks while another active run holds a reservation, and clears once it is stopped', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-2');

    const blocked = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(blocked).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: ['run-01JB0000000000000000000001'], attemptIds: [] },
    });
    expect(harness.reserveCalls).toHaveLength(0);

    await harness.stopRun('run-01JB0000000000000000000001');
    const cleared = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(cleared).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('test 9b: an in-flight held reservation without a run counts against the cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await harness.holdReservation('attempt-example-9');

    const blocked = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(blocked).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new (test 9\'s shape): the named blockers of the cap name an active run and an in-flight reservation', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-2');
    harness.attempts.set('attempt-example-9', attemptFixture('attempt-example-9', { workOrderId: 'wo-example-3' }));
    await harness.holdReservation('attempt-example-9');
    harness.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/another/src'] }));

    const blocked = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(blocked).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: ['attempt-example-9'],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test 10: file-level keys admit disjoint files of one package', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }),
    );
    await harness.holdReservation('attempt-example-2');

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/test'] }),
    );
    const distinct = await harness.adapter.reserveFirst(
      firstReservationRequest({ workOrderId: 'wo-example-1' }),
    );
    expect(distinct).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('new: overlapping files of one package block and name the run', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }),
    );
    await harness.holdReservation('attempt-example-2');

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/src/adapters'] }),
    );
    const shared = await harness.adapter.reserveFirst(
      firstReservationRequest({ workOrderId: 'wo-example-1' }),
    );
    expect(shared).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: 'packages/work-execution/src/adapters' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new: a trailing glob owns its tree', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/**'] }),
    );
    await harness.holdReservation('attempt-example-2');

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/src/x.ts'] }),
    );
    const blocked = await harness.adapter.reserveFirst(
      firstReservationRequest({ workOrderId: 'wo-example-1' }),
    );
    expect(blocked).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: 'packages/work-execution/src/x.ts' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new: a brief naming no usable file root fails closed when either side has no package key', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-example-2'));
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }),
    );
    await harness.holdReservation('attempt-example-2');

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['..'] }),
    );
    const realPath = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(realPath).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);

    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['..'] }),
    );
    const bothDotDot = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(bothDotDot).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test 10b: an in-flight held reservation without a run blocks a shared package, not a distinct one', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.attempts.set(
      'attempt-example-9',
      attemptFixture('attempt-example-9', { workOrderId: 'wo-example-2' }),
    );
    await harness.holdReservation('attempt-example-9');
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }),
    );

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/src/adapters'] }),
    );
    const shared = await harness.adapter.reserveFirst(
      firstReservationRequest({ workOrderId: 'wo-example-1' }),
    );
    expect(shared).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [],
        attemptIds: ['attempt-example-9'],
        unreadable: [],
        overlaps: [{ kind: 'attempt', id: 'attempt-example-9', path: 'packages/work-execution/src/adapters' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);

    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['apps/cli/src'] }),
    );
    const distinct = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(distinct).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('test 9c: the checks are re-run after the reservation is written; a concurrent start makes this attempt release and refuse no-capacity', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    // While this start is reserving, another start reserves concurrently for
    // another attempt (an in-flight held reservation with no run).
    harness.setReserveAnswer(async (request) => {
      await harness.executionJournal.saveCapacityReservation(
        reservationFixture('attempt-example-9'),
      );
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());

    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-1', NOW);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(false);
    // The concurrent racer keeps its reservation; the caller retries.
    expect(await heldFor(harness.executionJournal, 'attempt-example-9')).toBe(true);
  });

  it('test 9d: a re-check that throws releases this attempt\'s reservation and rethrows (KF-34c2)', async () => {
    const harness = makeHarness();
    const originalList = harness.executionJournal.listActiveReservations.bind(harness.executionJournal);
    let reads = 0;
    vi.spyOn(harness.executionJournal, 'listActiveReservations').mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 2) {
        throw new Error('journal read failed');
      }
      return originalList(...args);
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');

    await expect(harness.adapter.reserveFirst(firstReservationRequest())).rejects.toThrow('journal read failed');
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-1', NOW);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(false);
  });

  it('test 8b: no candidate hosts refuses no-host; an incomplete reservation is released and refused', async () => {
    const noHost = makeHarness({ candidateHosts: [] });
    expect(await noHost.adapter.reserveFirst(firstReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'no-host',
    });
    expect(noHost.reserveCalls).toHaveLength(0);

    const incomplete = makeHarness();
    // Actually save the bad reservation first: `held === false` must not pass
    // without the release.
    await incomplete.holdReservation('attempt-example-1', {
      hostName: null,
      hostKind: null,
      worktreePath: null,
    });
    const releaseSpy = vi.spyOn(incomplete.executionJournal, 'releaseCapacityReservation');
    incomplete.setReserveAnswer(async (request) => ({
      outcome: 'reserved',
      reservation: reservationFixture(request.attemptId, { hostName: null, hostKind: null, worktreePath: null }),
    }));
    const refused = await incomplete.adapter.reserveFirst(firstReservationRequest());
    expect(refused).toEqual({ outcome: 'refused', reason: 'reservation-incomplete' });
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-1', NOW);
    expect(await heldFor(incomplete.executionJournal, 'attempt-example-1')).toBe(false);
  });

  it('test 8c: an ssh host without a review route is never offered to the reserve; alone it refuses no-review-route (KF-14b)', async () => {
    const harness = makeHarness({ candidateHosts: [SSH_NO_AUTH_HOST] });
    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'no-review-route' });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test 8d: mixed candidates — the reserve sees only the available host (KF-14b)', async () => {
    const harness = makeHarness({ candidateHosts: [SSH_NO_AUTH_HOST, ...CANDIDATE_HOSTS] });
    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(harness.reserveCalls[0]?.candidateHosts).toEqual(CANDIDATE_HOSTS);
  });
});

describe('LaneRunAdmissionAdapter reserveFirst, quarantined pairs (C4)', () => {
  const AGY_HOST = { ...CANDIDATE_HOSTS[0]!, name: 'lane-agy', kind: 'agy' as const };
  const quarantinedAgy = (pair: { readonly host: string; readonly kind: string }) => pair.host === 'lane-agy' && pair.kind === 'agy';

  it('a quarantined agy pair is not offered while the opencode runner on the same machine still admits', async () => {
    const harness = makeHarness({ candidateHosts: [...CANDIDATE_HOSTS, AGY_HOST], isPairQuarantined: quarantinedAgy });
    const opencode = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(opencode).toMatchObject({ outcome: 'reserved', hostName: HOST_NAME });
    expect(harness.reserveCalls[0]?.candidateHosts).toEqual(CANDIDATE_HOSTS);
  });

  it('an agy start is offered no agy host while the pair is quarantined (the reserve then refuses by kind)', async () => {
    const harness = makeHarness({ candidateHosts: [...CANDIDATE_HOSTS, AGY_HOST], isPairQuarantined: quarantinedAgy });
    await harness.adapter.reserveFirst(firstReservationRequest({ seatTool: 'agy' }));
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.kind)).toEqual(['opencode']);
  });

  it('every candidate quarantined waits no-capacity and the reserve is never called', async () => {
    const harness = makeHarness({ candidateHosts: [AGY_HOST], isPairQuarantined: quarantinedAgy });
    expect(await harness.adapter.reserveFirst(firstReservationRequest({ seatTool: 'agy' }))).toEqual({ outcome: 'no-capacity' });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('offers the pair again once it is no longer quarantined', async () => {
    let quarantined = true;
    const harness = makeHarness({ candidateHosts: [...CANDIDATE_HOSTS, AGY_HOST], isPairQuarantined: (pair) => quarantined && quarantinedAgy(pair) });
    harness.setReserveAnswer(async () => ({ outcome: 'no-capacity' }));
    await harness.adapter.reserveFirst(firstReservationRequest({ seatTool: 'agy' }));
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual([HOST_NAME]);
    quarantined = false;
    await harness.adapter.reserveFirst(firstReservationRequest({ seatTool: 'agy' }));
    expect(harness.reserveCalls[1]?.candidateHosts?.map((host) => host.name)).toEqual([HOST_NAME, 'lane-agy']);
  });
});

describe('LaneRunAdmissionAdapter admit (a later attempt of a run)', () => {
  it('test 11: a pivot attempt of a start-created run is admitted on the run\'s own host and worktree', async () => {
    const harness = makeHarness();
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');

    const result = await harness.adapter.admit(admitRequest());

    expect(result).toEqual({ outcome: 'admitted' });
    expect(harness.reserveCalls).toHaveLength(1);
    const request = harness.reserveCalls[0];
    expect(request.hostId).toBe(HOST_NAME);
    expect(request.worktreePath).toBe(WORKTREE_PATH);
    expect(request.maxSlots).toBe(1);
    expect(request.candidateHosts).toBeUndefined();
    expect(request.host).toMatchObject({ hostName: HOST_NAME, hostKind: 'opencode', transport: 'local' });
  });

  it.each(['draining', 'absent'] as const)(
    'test 11b (%s): a run pinned to a host later marked %s waits no-capacity instead of reserving (AB-TP3B fix round 1)',
    async (availability) => {
      const harness = makeHarness({
        candidateHosts: [{ ...CANDIDATE_HOSTS[0], availability }],
      });
      await harness.createRun(
        runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
      );
      harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
      await harness.holdReservation('attempt-example-1');

      const result = await harness.adapter.admit(admitRequest());

      expect(result).toStrictEqual({ outcome: 'no-capacity' });
      // Nothing reserved through the legacy path: no reserve call, and the
      // run's first attempt's held reservation stays untouched.
      expect(harness.reserveCalls).toHaveLength(0);
      expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(true);
      expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
    },
  );

  it('test 11d: a concurrent start during admit makes this attempt release and refuse no-capacity (KF-34c1)', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    // While this admit is reserving, another start reserves concurrently for
    // another attempt (an in-flight held reservation with no run), so the
    // post-reservation re-check of the cap blocks and this attempt releases
    // its own reservation and refuses `no-capacity`.
    harness.setReserveAnswer(async (request) => {
      await harness.executionJournal.saveCapacityReservation(
        reservationFixture('attempt-example-9'),
      );
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');

    const result = await harness.adapter.admit(admitRequest());

    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-2', NOW);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
    // The concurrent racer keeps its reservation; the caller retries.
    expect(await heldFor(harness.executionJournal, 'attempt-example-9')).toBe(true);
  });

  it('test 11e: two admits racing for different runs with maxActiveRuns 1 admit at most one (KF-34c1)', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    // Disjoint owned paths: only the cap can refuse (a run without a reservation owns its paths since C1).
    harness.workOrders.set('wo-example-b', workOrderFixture({ id: 'wo-example-b', ownedPaths: ['packages/other-b/src'] }));
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
    );
    await harness.createRun(
      runRecord(RUN_B_ID, ['attempt-example-3', 'attempt-example-4'], 'wo-example-b'),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    harness.attempts.set('attempt-example-3', attemptFixture('attempt-example-3'));
    // Hold no prior reservations, so each initial check passes. The reserve
    // answers only after both reserve calls have arrived, so both
    // reservations exist before either re-check runs.
    let resolveBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    let reserveArrivals = 0;
    harness.setReserveAnswer(async (request) => {
      reserveArrivals += 1;
      if (reserveArrivals === 2) {
        resolveBarrier();
      }
      await barrier;
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    const [first, second] = await Promise.all([
      harness.adapter.admit(admitRequest()),
      harness.adapter.admit(admitRequest({ attemptId: 'attempt-example-4', workOrderId: 'wo-example-b' })),
    ]);

    expect([first, second].filter((outcome) => outcome.outcome === 'admitted')).toHaveLength(0);
    expect(first).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_B_ID], attemptIds: [] },
    });
    expect(second).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
    expect(await heldFor(harness.executionJournal, 'attempt-example-4')).toBe(false);
    // Both refusing is the safe outcome: each released its own reservation and
    // the runs retry on their next pass.
  });

  it('test 11f: with maxActiveRuns 2 the same race admits both (KF-34c1)', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2'], 'wo-example-1'),
    );
    await harness.createRun(
      runRecord(RUN_B_ID, ['attempt-example-3', 'attempt-example-4'], 'wo-example-2'),
    );
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    harness.attempts.set('attempt-example-3', attemptFixture('attempt-example-3'));
    let resolveBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    let reserveArrivals = 0;
    harness.setReserveAnswer(async (request) => {
      reserveArrivals += 1;
      if (reserveArrivals === 2) {
        resolveBarrier();
      }
      await barrier;
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    const [first, second] = await Promise.all([
      harness.adapter.admit(admitRequest()),
      harness.adapter.admit(
        admitRequest({ attemptId: 'attempt-example-4', workOrderId: 'wo-example-2' }),
      ),
    ]);

    expect(first).toEqual({ outcome: 'admitted' });
    expect(second).toEqual({ outcome: 'admitted' });
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(true);
    expect(await heldFor(harness.executionJournal, 'attempt-example-4')).toBe(true);
  });

  it('test 11g: a re-check that passes keeps admitted and does not release (KF-34c1)', async () => {
    const harness = makeHarness();
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');

    const result = await harness.adapter.admit(admitRequest());

    expect(result).toEqual({ outcome: 'admitted' });
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(true);
  });

  it('test 11h: two admits racing over an overlapping package admit at most one (KF-34c1)', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2'], 'wo-example-1'),
    );
    await harness.createRun(
      runRecord(RUN_B_ID, ['attempt-example-3', 'attempt-example-4'], 'wo-example-2'),
    );
    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/src'] }),
    );
    harness.workOrders.set(
      'wo-example-2',
      workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src/adapters'] }),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    harness.attempts.set('attempt-example-3', attemptFixture('attempt-example-3'));
    let resolveBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    let reserveArrivals = 0;
    harness.setReserveAnswer(async (request) => {
      reserveArrivals += 1;
      if (reserveArrivals === 2) {
        resolveBarrier();
      }
      await barrier;
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    const [first, second] = await Promise.all([
      harness.adapter.admit(admitRequest()),
      harness.adapter.admit(
        admitRequest({ attemptId: 'attempt-example-4', workOrderId: 'wo-example-2' }),
      ),
    ]);

    expect([first, second].filter((outcome) => outcome.outcome === 'admitted')).toHaveLength(0);
    expect(first).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [RUN_B_ID],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: RUN_B_ID, path: 'packages/work-execution/src' }],
      },
    });
    expect(second).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [RUN_A_ID],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: RUN_A_ID, path: 'packages/work-execution/src/adapters' }],
      },
    });
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
    expect(await heldFor(harness.executionJournal, 'attempt-example-4')).toBe(false);
    // Both refusing is the safe outcome: each released its own reservation and
    // the runs retry on their next pass.
  });

  it('test 11i: a reserveFirst and an admit racing with maxActiveRuns 1 admit at most one (KF-34c1)', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    // The run owns disjoint paths from the start: only the cap can refuse (a run without a reservation owns its paths since C1).
    harness.workOrders.set('wo-example-b', workOrderFixture({ id: 'wo-example-b', ownedPaths: ['packages/other-b/src'] }));
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2'], 'wo-example-b'),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    let resolveBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    let reserveArrivals = 0;
    harness.setReserveAnswer(async (request) => {
      reserveArrivals += 1;
      if (reserveArrivals === 2) {
        resolveBarrier();
      }
      await barrier;
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    const [startResult, admitResult] = await Promise.all([
      harness.adapter.reserveFirst(
        firstReservationRequest({ attemptId: 'attempt-example-9' }),
      ),
      harness.adapter.admit(admitRequest({ workOrderId: 'wo-example-b' })),
    ]);

    expect(startResult).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(admitResult).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(await heldFor(harness.executionJournal, 'attempt-example-9')).toBe(false);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
    // Both refusing is the safe outcome: each released its own reservation and
    // the callers retry on their next pass.
  });

  it('test 11k: an admit re-check that throws releases this attempt\'s reservation and rethrows (KF-34c2)', async () => {
    const harness = makeHarness();
    await harness.createRun(
      runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    const originalList = harness.executionJournal.listActiveReservations.bind(harness.executionJournal);
    let reads = 0;
    vi.spyOn(harness.executionJournal, 'listActiveReservations').mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 2) {
        throw new Error('journal read failed');
      }
      return originalList(...args);
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');

    await expect(harness.adapter.admit(admitRequest())).rejects.toThrow('journal read failed');
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-2', NOW);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
  });

  it('test 11c: a later attempt whose request path differs from the first attempt\'s is refused before the reserve', async () => {
    const harness = makeHarness();
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');

    const wrongPath = await harness.adapter.admit(
      admitRequest({ worktreePath: WORKTREE_ROOT + '/other00000000000000000000000002' }),
    );
    expect(wrongPath).toEqual({ outcome: 'refused', reason: 'worktree-mismatch' });
    expect(harness.reserveCalls).toHaveLength(0);

    const fresh = makeHarness();
    await fresh.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    await fresh.holdReservation('attempt-example-1');
    const unreadable = await fresh.adapter.admit(admitRequest());
    expect(unreadable).toEqual({ outcome: 'refused', reason: 'worktree-mismatch' });
    expect(fresh.reserveCalls).toHaveLength(0);
  });

  it('test 12: a reservation at another path is released and refused worktree-mismatch', async () => {
    const harness = makeHarness();
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    // Actually save the bad reservation first: `held === false` must not pass
    // without the release.
    const badPath = WORKTREE_ROOT + '/other00000000000000000000000000002';
    await harness.holdReservation('attempt-example-2', { worktreePath: badPath });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    harness.setReserveAnswer(async (request) => ({
      outcome: 'reserved',
      reservation: reservationFixture(request.attemptId, {
        worktreePath: badPath,
      }),
    }));

    const result = await harness.adapter.admit(admitRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'worktree-mismatch' });
    expect(releaseSpy).toHaveBeenCalledWith('attempt-example-2', NOW);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
  });

  it('test 13: a seat tool other than the pinned host\'s kind is refused before the reserve', async () => {
    const harness = makeHarness();
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');

    const result = await harness.adapter.admit(admitRequest({ seatTool: 'agy' }));
    expect(result).toEqual({ outcome: 'refused', reason: 'host-kind-differs' });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test 14: busy-worktree reads no-capacity and a reserve refusal reads reserve-refused', async () => {
    const busy = makeHarness();
    await busy.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    busy.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await busy.holdReservation('attempt-example-1');
    busy.setReserveAnswer(async () => ({ outcome: 'busy-worktree', blockingAttemptId: 'attempt-example-1' }));
    expect(await busy.adapter.admit(admitRequest())).toEqual({ outcome: 'no-capacity' });

    const refused = makeHarness();
    await refused.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    refused.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await refused.holdReservation('attempt-example-1');
    refused.setReserveAnswer(async () => ({ outcome: 'refused', reason: 'example reserve refusal' }));
    expect(await refused.adapter.admit(admitRequest())).toEqual({ outcome: 'refused', reason: 'reserve-refused' });
  });

  it('test 11b: an attempt no run lists is refused run-missing; a run without a known host is refused run-host-unknown', async () => {
    const harness = makeHarness();
    expect(await harness.adapter.admit(admitRequest())).toEqual({ outcome: 'refused', reason: 'run-missing' });

    await harness.createRun(runRecord(RUN_B_ID, ['attempt-example-2']));
    expect(await harness.adapter.admit(admitRequest())).toEqual({
      outcome: 'refused',
      reason: 'run-host-unknown',
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });
});

describe('LaneRunAdmissionAdapter parked run without a lane slot (CB39)', () => {
  const HOLDER = 'driver-example-1';
  const LEASE_UNTIL = '2026-10-27T10:10:00.000Z';
  const PARKED_WO = 'wo-example-2';
  type Harness = ReturnType<typeof makeHarness>;
  /** A start of another run: its attempt is not one the parked run lists. */
  const otherStart = () => firstReservationRequest({ attemptId: 'attempt-example-9' });
  let counter = 20;
  const ulid = (): string => '01JB0000000000000000000' + String(counter++).padStart(3, '0');

  /** The parked run's work order owns a tree; the start under test owns a subtree of it. */
  function seedOrders(harness: Harness, parkedPaths = ['packages/work-execution/src']): void {
    harness.workOrders.set(PARKED_WO, workOrderFixture({ id: PARKED_WO, ownedPaths: parkedPaths }));
    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/work-execution/src/adapters'] }),
    );
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1', { state: 'collected', workOrderId: PARKED_WO }));
  }

  /** A run holding a lease, its first attempt collected and still holding its slot. */
  async function startRun(harness: Harness): Promise<LaneRunRecord> {
    const base = runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2'], PARKED_WO);
    await harness.createRun(base);
    expect(
      await harness.runRepo.acquireLease(RUN_A_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW }),
    ).toMatchObject({ outcome: 'saved' });
    const leased: LaneRunRecord = { ...base, revision: 2, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL } };
    expect(await harness.runRepo.save(leased, { holderId: HOLDER, fence: 1, nowIso: NOW })).toMatchObject({ outcome: 'saved' });
    await harness.holdReservation('attempt-example-1');
    return leased;
  }

  /** The real park: the record and the journal both say parked. */
  async function park(harness: Harness, record: LaneRunRecord): Promise<void> {
    const deps = {
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      attemptRepo: {
        findAttemptById: harness.attemptRepo.findAttemptById,
        saveAttempt: async () => {},
        listAttemptsByWorkOrder: async () => [],
        listAllAttempts: async () => [],
      },
      executionJournal: {
        listActiveReservations: () => harness.executionJournal.listActiveReservations(),
        listJournalEntriesForAttempt: async () => [],
      },
      artifactPort: {
        readBriefManifest: async () => null,
        verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      },
      reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'not-found', attemptId: '' }) },
      admission: { admit: async () => ({ outcome: 'admitted' }) },
      newUlid: ulid,
    } as unknown as AdvanceLaneRunDependencies;
    const parked = await performPark({ deps }, record, 'halted', null, 'gating', {
      runId: RUN_A_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: NOW,
    });
    expect(parked).toEqual({ outcome: 'parked', reason: 'halted', qualifier: null });
  }

  async function reap(harness: Harness) {
    const result = await new ReapOrphanReservationsUseCase({
      executionJournal: harness.executionJournal,
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      attemptRepo: harness.attemptRepo,
      newUlid: ulid,
    }).reapOrphanReservations({ dryRun: false, nowIso: NOW });
    expect(result.outcome).toBe('reaped');
    return result as Extract<typeof result, { outcome: 'reaped' }>;
  }

  function resumeCase(harness: Harness, checkPaths = false) {
    const base = new ResumeLaneRunUseCase({ runRepo: harness.runRepo, runJournal: harness.runJournal, newUlid: ulid });
    const useCase = checkPaths ? base.withResumePaths(harness.adapter) : base;
    return {
      request: () => useCase.requestResume({ runId: RUN_A_ID, via: 'cli', entryId: ulid(), nowIso: NOW }),
      apply: (lease: { holderId: string; fence: number } = { holderId: HOLDER, fence: 1 }) =>
        useCase.applyPendingResume({ runId: RUN_A_ID, lease, nowIso: NOW }),
    };
  }

  async function parkedAndReaped(harness: Harness): Promise<void> {
    seedOrders(harness);
    const record = await startRun(harness);
    await park(harness, record);
    // The park alone leaves the slot held; the reaper's next pass frees it.
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(true);
    const reaped = await reap(harness);
    expect(reaped.released.map((entry) => entry.reason)).toEqual(['parked-run']);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(false);
  }

  it('C1: a real park frees the slot and every owned-path hold: an overlapping start is admitted', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    await parkedAndReaped(harness);
    expect((await harness.runRepo.get(RUN_A_ID))?.parked).not.toBeNull();

    expect(await harness.adapter.reserveFirst(otherStart())).toMatchObject({ outcome: 'reserved' });
  });

  it('C1: the 12-15 replay shape: a parked run holding manifest.yaml blocks none of eight queued units', async () => {
    const harness = makeHarness({ maxActiveRuns: 20 });
    await parkedAndReaped(harness);
    harness.workOrders.set(PARKED_WO, workOrderFixture({ id: PARKED_WO, ownedPaths: ['.architecture/manifest.yaml'] }));
    harness.workOrders.set('wo-example-1', workOrderFixture({ id: 'wo-example-1', ownedPaths: ['.architecture/manifest.yaml'] }));
    const results = [];
    for (let unit = 0; unit < 8; unit += 1) {
      results.push(await harness.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-' + (20 + unit) })));
    }
    // The first unit starts; the other seven wait on that start (an in-flight attempt), never on the parked run.
    expect(results[0]).toMatchObject({ outcome: 'reserved' });
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({ outcome: 'no-capacity', blockedBy: { runIds: [], attemptIds: ['attempt-example-20'] } });
    }
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('C1: a resume whose path another active run now owns waits, stays parked and journals nothing', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    await parkedAndReaped(harness);
    harness.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/work-execution/src/adapters'] }));
    await harness.createRun(runRecord(RUN_B_ID, ['attempt-example-3'], 'wo-example-3'));
    await harness.holdReservation('attempt-example-3', { slotIndex: 1 });
    const resume = resumeCase(harness, true);
    const before = (await harness.runJournal.listForRun(RUN_A_ID)).length;

    expect(await resume.request()).toMatchObject({ outcome: 'resume-recorded' });
    expect(await resume.apply()).toMatchObject({ outcome: 'refused', reason: 'resume-path-busy' });
    expect((await harness.runRepo.get(RUN_A_ID))?.parked).not.toBeNull();
    expect((await harness.runJournal.listForRun(RUN_A_ID)).length).toBe(before + 1);

    await harness.stopRun(RUN_B_ID);
    expect(await resume.apply()).toMatchObject({ outcome: 'resumed', to: 'gating' });
    expect((await harness.runRepo.get(RUN_A_ID))?.parked).toBeNull();
  });

  it('C1: a resume with free paths re-admits', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    await parkedAndReaped(harness);
    const resume = resumeCase(harness, true);
    expect(await harness.adapter.resumePathsBusy(RUN_A_ID)).toMatchObject({ busy: false });

    await resume.request();
    expect(await resume.apply()).toMatchObject({ outcome: 'resumed', to: 'gating' });
    expect(await harness.adapter.admit(admitRequest({ workOrderId: PARKED_WO }))).toEqual({ outcome: 'admitted' });
  });

  it('C1: a resumed run with no reservation still owns its paths: it blocks a second parked run and a new start', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    await parkedAndReaped(harness);
    harness.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/work-execution/src/adapters'] }));
    await harness.createRun(runRecord(RUN_B_ID, ['attempt-example-3'], 'wo-example-3', {
      parked: { reason: 'halted', qualifier: null, parkedFrom: 'running', questionId: null, class: 'other' },
      parkCount: 1,
    }));
    await harness.parkRun(RUN_B_ID);
    const resume = resumeCase(harness, true);
    await resume.request();
    expect(await resume.apply()).toMatchObject({ outcome: 'resumed' });
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(false);

    expect(await harness.adapter.resumePathsBusy(RUN_B_ID)).toMatchObject({ busy: true, blockers: { runIds: [RUN_A_ID] } });
    expect(await harness.adapter.reserveFirst(otherStart())).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID] },
    });
  });

  it('C1 race: a resume and an overlapping start queued in either order under the admission serializer never both win', async () => {
    for (const startFirst of [false, true]) {
      // A gated serializer: every caller queues at the gate; the test releases them in the order they arrived.
      const inner = createAdmissionSerializer();
      let requested = 0;
      let openGate: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const gated: AdmissionSerializer = async (run) => {
        requested += 1;
        await gate;
        return inner(run);
      };
      const harness = makeHarness({ maxActiveRuns: 4, admissionSerializer: gated });
      await parkedAndReaped(harness);
      harness.setReserveAnswer(async (request) => {
        const reservation = reservationFixture(request.attemptId, {
          slotIndex: 3,
          workOrderId: request.workOrderId,
          worktreePath: WORKTREE_ROOT + '/' + request.attemptId,
        });
        await harness.executionJournal.saveCapacityReservation(reservation);
        return { outcome: 'reserved', reservation };
      });
      const resume = resumeCase(harness, true);
      await resume.request();
      const waitForRequests = async (count: number): Promise<void> => {
        while (requested < count) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      };
      requested = 0;
      let resumeDone: ReturnType<typeof resume.apply>;
      let startDone: ReturnType<typeof harness.adapter.reserveFirst>;
      if (startFirst) {
        startDone = harness.adapter.reserveFirst(otherStart());
        await waitForRequests(1);
        resumeDone = resume.apply();
        await waitForRequests(2);
      } else {
        resumeDone = resume.apply();
        await waitForRequests(1);
        startDone = harness.adapter.reserveFirst(otherStart());
        await waitForRequests(2);
      }
      openGate();
      const [resumed, started] = [await resumeDone, await startDone];

      if (startFirst) {
        // The start owns the path first: the resume waits, stays parked and journals nothing.
        expect(started).toMatchObject({ outcome: 'reserved' });
        expect(resumed).toMatchObject({ outcome: 'refused', reason: 'resume-path-busy' });
        expect((await harness.runRepo.get(RUN_A_ID))?.parked).not.toBeNull();
      } else {
        // The resume unparks first: it owns the path again, so the start waits on it.
        expect(resumed).toMatchObject({ outcome: 'resumed' });
        expect(started).toMatchObject({ outcome: 'no-capacity', blockedBy: { runIds: [RUN_A_ID] } });
        expect((await harness.runRepo.get(RUN_A_ID))?.parked).toBeNull();
      }
    }
  });

  it('C1: a busy resume survives a restart and resumes once the path is free', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'c1-'));
    try {
      const first = makeHarness({ maxActiveRuns: 4, stateDir: dir });
      seedOrders(first);
      await park(first, await startRun(first));
      await reap(first);
      first.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/work-execution/src'] }));
      await first.createRun(runRecord(RUN_B_ID, ['attempt-example-3'], 'wo-example-3'));
      await first.holdReservation('attempt-example-3', { slotIndex: 1 });
      await resumeCase(first, true).request();
      expect(await resumeCase(first, true).apply()).toMatchObject({ reason: 'resume-path-busy' });

      const second = makeHarness({ maxActiveRuns: 4, stateDir: dir });
      seedOrders(second);
      second.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/work-execution/src'] }));
      expect(await resumeCase(second, true).apply()).toMatchObject({ reason: 'resume-path-busy' });
      await second.stopRun(RUN_B_ID);
      expect(await resumeCase(second, true).apply()).toMatchObject({ outcome: 'resumed' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a parked run with no slot counts against no cap: a disjoint start is admitted at maxActiveRuns 1', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await parkedAndReaped(harness);
    harness.workOrders.set('wo-example-1', workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/other/src'] }));

    expect(await harness.adapter.reserveFirst(otherStart())).toMatchObject({ outcome: 'reserved' });
  });

  it('a possibly live attempt keeps the slot through a park', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    seedOrders(harness);
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1', { state: 'running', workOrderId: PARKED_WO }));
    await park(harness, await startRun(harness));

    const reaped = await reap(harness);

    expect(reaped.released).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(true);
  });

  it('a resume through the real resume path re-reserves under the normal rules', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await parkedAndReaped(harness);
    const resume = resumeCase(harness);

    expect(await resume.request()).toMatchObject({ outcome: 'resume-recorded', to: 'gating' });
    expect(await resume.apply()).toMatchObject({ outcome: 'resumed', to: 'gating' });
    expect((await harness.runRepo.get(RUN_A_ID))?.parked).toBeNull();

    expect(await harness.adapter.admit(admitRequest({ workOrderId: PARKED_WO }))).toEqual({ outcome: 'admitted' });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(true);
  });

  it('a resumed run waits while no capacity is free, then is admitted', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await parkedAndReaped(harness);
    const resume = resumeCase(harness);
    await resume.request();
    expect(await resume.apply()).toMatchObject({ outcome: 'resumed' });
    harness.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/other/src'] }));
    await harness.createRun(runRecord(RUN_B_ID, ['attempt-example-3'], 'wo-example-3'));
    await harness.holdReservation('attempt-example-3', { slotIndex: 1 });

    expect(await harness.adapter.admit(admitRequest({ workOrderId: PARKED_WO }))).toMatchObject({ outcome: 'no-capacity' });
    expect(harness.reserveCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);

    await harness.stopRun(RUN_B_ID);
    expect(await harness.adapter.admit(admitRequest({ workOrderId: PARKED_WO }))).toEqual({ outcome: 'admitted' });
  });

  it('a resume that crashes after its journal step but before unparking keeps the hold until it finishes', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    await parkedAndReaped(harness);
    const resume = resumeCase(harness);
    await resume.request();
    // A stale lease: the conduct entry lands, the record save is refused, the record stays parked.
    expect(await resume.apply({ holderId: 'driver-example-2', fence: 99 })).toMatchObject({ outcome: 'refused', reason: 'save-refused' });
    expect((await harness.runRepo.get(RUN_A_ID))?.parked).not.toBeNull();
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_A_ID), RUN_A_ID)).toBe('gating');

    expect(await harness.adapter.reserveFirst(otherStart())).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID] },
    });

    expect(await resume.apply()).toMatchObject({ outcome: 'resumed' });
    expect(await harness.adapter.admit(admitRequest({ workOrderId: PARKED_WO }))).toEqual({ outcome: 'admitted' });
  });

  it('a record park of a terminal run holds nothing', async () => {
    const harness = makeHarness({ maxActiveRuns: 4 });
    seedOrders(harness);
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], PARKED_WO, { parked: {
      reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'dispatching', questionId: null, class: 'other',
    }, parkCount: 1 }));
    await harness.stopRun(RUN_A_ID);

    expect(await harness.adapter.reserveFirst(otherStart())).toMatchObject({ outcome: 'reserved' });
  });

  it('a restart between the park and the release, and another after it, are safe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cb39-'));
    try {
      const first = makeHarness({ maxActiveRuns: 4, stateDir: dir });
      seedOrders(first);
      await park(first, await startRun(first));

      // Restart 1: a new process over the same state directory frees the slot once.
      const second = makeHarness({ maxActiveRuns: 4, stateDir: dir });
      seedOrders(second);
      expect(await heldFor(second.executionJournal, 'attempt-example-1')).toBe(true);
      expect((await reap(second)).released.map((entry) => entry.reason)).toEqual(['parked-run']);

      // Restart 2: nothing is left to release, the hold is intact, and the resume is admitted.
      const third = makeHarness({ maxActiveRuns: 4, stateDir: dir });
      seedOrders(third);
      const again = await reap(third);
      expect(again.released).toHaveLength(0);
      expect(again.orphans).toHaveLength(0);
      expect(await heldFor(third.executionJournal, 'attempt-example-1')).toBe(false);
      expect(await third.adapter.reserveFirst(otherStart())).toMatchObject({ outcome: 'reserved' });
      const resume = resumeCase(third);
      await resume.request();
      expect(await resume.apply()).toMatchObject({ outcome: 'resumed' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('LaneRunAdmissionAdapter project host rule (CB2b)', () => {
  const OTHER_HOST = { ...CANDIDATE_HOSTS[0], name: 'lane-other' };
  const OTHER_SCOPE = { projectId: 'project-example-1', platform: false, cloneHosts: ['lane-example', 'lane-other'] };

  it('test CB2b-1: the platform project with undeclared hosts reserves exactly as before', async () => {
    const harness = makeHarness();
    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result.outcome).toBe('reserved');
    expect(harness.reserveCalls[0].candidateHosts).toEqual(CANDIDATE_HOSTS);
  });

  it('test CB2b-2: a non-platform project with no declaring host is refused no-project-host and never reserves', async () => {
    const harness = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], OTHER_HOST] });
    const result = await harness.adapter.reserveFirst(firstReservationRequest({ project: OTHER_SCOPE }));
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });
    expect((result as { detail?: string }).detail).toContain("project 'project-example-1'");
    expect((result as { detail?: string }).detail).toContain('hosts.<name>.runner.projects');
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test CB2b-3: only the host declaring the project is offered, and only with a clone entry', async () => {
    const declared = { ...OTHER_HOST, projects: ['project-example-1'] };
    const harness = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], declared] });
    await harness.adapter.reserveFirst(firstReservationRequest({ project: OTHER_SCOPE }));
    expect(harness.reserveCalls[0].candidateHosts?.map((host) => host.name)).toEqual(['lane-other']);
    const noClone = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], declared] });
    const refused = await noClone.adapter.reserveFirst(
      firstReservationRequest({ project: { ...OTHER_SCOPE, cloneHosts: ['lane-example'] } }),
    );
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });
    expect(noClone.reserveCalls).toHaveLength(0);
  });

  it('test CB2b-4: a host declaring other projects is not offered the platform project', async () => {
    const other = { ...OTHER_HOST, projects: ['another-project'] };
    const harness = makeHarness({ candidateHosts: [other] });
    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test CB2b-5: hostServesProject answers for a held reservation, failing closed on an unknown host', () => {
    const declared = { ...OTHER_HOST, projects: ['project-example-1'] };
    const harness = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], declared] });
    expect(harness.adapter.hostServesProject('lane-other', OTHER_SCOPE)).toEqual({ serves: true });
    expect(harness.adapter.hostServesProject('lane-example', OTHER_SCOPE)).toMatchObject({ serves: false });
    expect(harness.adapter.hostServesProject('gone', PLATFORM_SCOPE)).toMatchObject({ serves: false });
  });

  it.each(['draining', 'absent'] as const)('test CB33-1 (%s): a listed host marked %s does not serve a held reservation', (availability) => {
    const harness = makeHarness({ candidateHosts: [{ ...CANDIDATE_HOSTS[0], availability }] });
    expect(harness.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE)).toMatchObject({ serves: false });
  });

  it('test CB33-2: a held slot at or past the host lane budget does not serve; one inside it does', () => {
    const harness = makeHarness({ candidateHosts: [{ ...CANDIDATE_HOSTS[0], maxLanes: 2 }] });
    expect(harness.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE, 1)).toEqual({ serves: true });
    expect(harness.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE, 2)).toMatchObject({ serves: false });
    expect(harness.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE)).toEqual({ serves: true });
    const reduced = makeHarness({ candidateHosts: [{ ...CANDIDATE_HOSTS[0], maxLanes: 1 }] });
    expect(reduced.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE, 1)).toMatchObject({ serves: false });
  });

  it('test CB2b-6: admit refuses a run pinned to a host that does not serve a non-platform project', async () => {
    const harness = makeHarness({ profile: { repository: OTHER_REPOSITORY }, candidateHosts: [CANDIDATE_HOSTS[0], OTHER_HOST] });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    const result = await harness.adapter.admit(admitRequest());
    expect(result).toMatchObject({ outcome: 'refused' });
    expect((result as { reason: string }).reason).toContain('no-project-host');
    expect((result as { reason: string }).reason).toContain('hosts.<name>.runner.projects');
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('test CB2b-7: admit admits a non-platform run on a host that declares it, and a platform run on an undeclared host', async () => {
    const declared = { ...CANDIDATE_HOSTS[0], projects: ['project-example-1'] };
    const harness = makeHarness({ candidateHosts: [declared], profile: { repository: OTHER_REPOSITORY } });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    expect(await harness.adapter.admit(admitRequest())).toEqual({ outcome: 'admitted' });
  });

  it('test CB2b-7b: a platform run pinned to an undeclared host is admitted', async () => {
    const harness = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], OTHER_HOST] });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    expect(await harness.adapter.admit(admitRequest())).toEqual({ outcome: 'admitted' });
  });

  it('test CB2b-10: with one opencode host and one agy host, a non-platform project is allowed on the opencode host only', async () => {
    const agy = { ...OTHER_HOST, name: 'lane-agy', kind: 'agy' as const };
    const harness = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], agy] });
    expect(harness.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE)).toEqual({ serves: true });
    expect(harness.adapter.hostServesProject('lane-agy', OTHER_SCOPE)).toMatchObject({ serves: false });
    const agyOnly = makeHarness({ candidateHosts: [agy] });
    const refused = await agyOnly.adapter.reserveFirst(firstReservationRequest({ project: OTHER_SCOPE, seatTool: 'agy' }));
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });
  });

  it('test CB2b-9: with exactly one opencode host an undeclared host serves every project, and a second opencode host ends that', async () => {
    const sole = makeHarness();
    const served = await sole.adapter.reserveFirst(firstReservationRequest({ project: OTHER_SCOPE }));
    expect(served.outcome).toBe('reserved');
    expect(sole.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE)).toEqual({ serves: true });
    const two = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], OTHER_HOST] });
    expect(two.adapter.hostServesProject(HOST_NAME, OTHER_SCOPE)).toMatchObject({ serves: false });
  });

  it('test CB2b-8: admit with no profile read fails closed', async () => {
    const harness = makeHarness({ noProfileRead: true });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    const result = await harness.adapter.admit(admitRequest());
    expect(result).toMatchObject({ outcome: 'refused' });
    expect(harness.reserveCalls).toHaveLength(0);
  });
});

describe('LaneRunAdmissionAdapter prerequisiteWorkOrderIds (DEP1)', () => {
  const PREREQ_ID = 'wo-prereq-1';
  const RESERVED = {
    outcome: 'reserved',
    hostName: HOST_NAME,
    hostKind: 'opencode',
    worktreePath: WORKTREE_PATH,
    transport: 'local',
    sshAlias: null,
    port: null,
  };

  /** A harness whose work order declares `prerequisiteIds`, with an admit-ready run. */
  async function prerequisiteHarness(
    prerequisiteIds: readonly string[],
    prerequisite: WorkOrderRecord | null = workOrderFixture({
      id: PREREQ_ID,
      ownedPaths: ['packages/other/src'],
      state: 'implementing',
    }),
  ) {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ prerequisiteWorkOrderIds: prerequisiteIds }),
    );
    if (prerequisite !== null) {
      harness.workOrders.set(prerequisite.id, prerequisite);
    }
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-1', 'attempt-example-2']));
    harness.attempts.set('attempt-example-1', attemptFixture('attempt-example-1'));
    await harness.holdReservation('attempt-example-1');
    return harness;
  }

  function pendingResult(...ids: string[]) {
    return {
      outcome: 'no-capacity',
      reason: 'dependency-pending',
      blockedBy: { runIds: [], attemptIds: [], pendingDependencies: ids },
    };
  }

  it('waits with dependency-pending while a declared prerequisite work order is open', async () => {
    const harness = await prerequisiteHarness([PREREQ_ID]);

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult(PREREQ_ID),
    );
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult(PREREQ_ID));
    expect(harness.reserveCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(true);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
  });

  it('names every pending prerequisite once, sorted, and skips the merged ones', async () => {
    const harness = await prerequisiteHarness([PREREQ_ID, 'wo-prereq-3', 'wo-prereq-2', PREREQ_ID]);
    harness.workOrders.set('wo-prereq-2', workOrderFixture({ id: 'wo-prereq-2', state: 'merged' }));
    harness.workOrders.set('wo-prereq-3', workOrderFixture({ id: 'wo-prereq-3', state: 'approved' }));

    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(
      pendingResult(PREREQ_ID, 'wo-prereq-3'),
    );
  });

  it('admits on a later pass once all declared prerequisite work orders are merged', async () => {
    const harness = await prerequisiteHarness([PREREQ_ID]);

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult(PREREQ_ID),
    );
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult(PREREQ_ID));
    expect(harness.reserveCalls).toHaveLength(0);

    harness.workOrders.set(
      PREREQ_ID,
      workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'merged' }),
    );

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toEqual(RESERVED);
    expect(await harness.adapter.admit(admitRequest())).toEqual({ outcome: 'admitted' });
    expect(harness.reserveCalls).toHaveLength(2);
  });

  it('waits with dependency-pending when a prerequisite work order is stopped without merge', async () => {
    const harness = await prerequisiteHarness(
      [PREREQ_ID],
      workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'stopped' }),
    );

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult(PREREQ_ID),
    );
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult(PREREQ_ID));
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('waits with dependency-pending when a prerequisite work-order id is unknown', async () => {
    const harness = await prerequisiteHarness(['wo-unknown-1'], null);

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult('wo-unknown-1'),
    );
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult('wo-unknown-1'));
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('waits with dependency-pending when reading a prerequisite work order throws', async () => {
    const harness = await prerequisiteHarness([PREREQ_ID]);
    harness.workOrders.set(
      PREREQ_ID,
      workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'merged' }),
    );
    const originalGet = harness.workOrders.get.bind(harness.workOrders);
    vi.spyOn(harness.workOrders, 'get').mockImplementation((id: string) => {
      if (id === PREREQ_ID) {
        throw new Error('work order read failed');
      }
      return originalGet(id);
    });

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult(PREREQ_ID),
    );
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult(PREREQ_ID));
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('releases the admit reservation when the post-reserve re-check finds a prerequisite pending', async () => {
    const harness = await prerequisiteHarness([PREREQ_ID]);
    harness.workOrders.set(
      PREREQ_ID,
      workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'merged' }),
    );
    harness.setReserveAnswer(async (request) => {
      harness.workOrders.set(
        PREREQ_ID,
        workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'stopped' }),
      );
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(pendingResult(PREREQ_ID));
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);

  });

  it('releases the first reservation when the post-reserve re-check finds a prerequisite pending', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set('wo-example-1', workOrderFixture({ prerequisiteWorkOrderIds: [PREREQ_ID] }));
    harness.workOrders.set(
      PREREQ_ID,
      workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'merged' }),
    );
    harness.setReserveAnswer(async (request) => {
      harness.workOrders.set(
        PREREQ_ID,
        workOrderFixture({ id: PREREQ_ID, ownedPaths: ['packages/other/src'], state: 'stopped' }),
      );
      const reservation = reservationFixture(request.attemptId);
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(
      pendingResult(PREREQ_ID),
    );
    expect(harness.reserveCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, 'attempt-example-1')).toBe(false);
  });

  it('admits normally when prerequisiteWorkOrderIds is empty', async () => {
    const harness = await prerequisiteHarness([]);

    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toEqual(RESERVED);
    expect(await harness.adapter.admit(admitRequest())).toEqual({ outcome: 'admitted' });
  });

  it('fails closed without throwing when a stored work order lacks prerequisiteWorkOrderIds', async () => {
    const harness = await prerequisiteHarness([]);
    const minimal = { ...workOrderFixture() } as Record<string, unknown>;
    delete minimal['prerequisiteWorkOrderIds'];
    harness.workOrders.set('wo-example-1', minimal as unknown as WorkOrderRecord);

    const blocked = { outcome: 'no-capacity', blockedBy: { runIds: [], attemptIds: [] } };
    expect(await harness.adapter.reserveFirst(firstReservationRequest())).toStrictEqual(blocked);
    expect(await harness.adapter.admit(admitRequest())).toStrictEqual(blocked);
    expect(harness.reserveCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, 'attempt-example-2')).toBe(false);
  });
});

describe('laneRunPackageKeys (K7-D5)', () => {
  it('test 15: packages/<x> and apps/<x prefixes name their package, others their first segment', () => {
    expect(
      laneRunPackageKeys(['packages/a/src/x.ts', 'packages/a/test', 'apps/cli', 'docs/x.md']),
    ).toEqual(['apps/cli', 'docs', 'packages/a']);
  });

  it('test 15b: blank and .. segments are skipped, duplicates collapse, and never throws', () => {
    expect(laneRunPackageKeys(['packages/a/src', 'packages/a/test', 'apps/cli/src', 'apps/cli/test', '', '..'])).toEqual([
      'apps/cli',
      'packages/a',
    ]);
    expect(laneRunPackageKeys([])).toEqual([]);
    expect(laneRunPackageKeys([undefined as unknown as string])).toEqual([]);
  });

  it('test 15c: bare packages and apps own their whole tree; other paths keep their behaviour', () => {
    expect(laneRunPackageKeys(['packages'])).toEqual(['packages']);
    expect(laneRunPackageKeys(['apps'])).toEqual(['apps']);
    expect(laneRunPackageKeys(['apps/'])).toEqual(['apps']);

    const sameRepo = { repository: 'repo-example-1' };
    // A bare tree overlaps every key under that tree.
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['packages'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { ...sameRepo, ownedPaths: ['packages'] })).toBe(true);
    // A bare tree of one kind does not overlap the other tree.
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['apps'] }, { ...sameRepo, ownedPaths: ['packages/a'] })).toBe(false);
    // Unchanged behaviour: equal keys overlap, sibling keys do not, other
    // repositories never overlap, and non-tree paths keep first-segment keys.
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['packages/a'] }, { ...sameRepo, ownedPaths: ['packages/a/test'] })).toBe(true);
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['packages/a'] }, { ...sameRepo, ownedPaths: ['packages/b'] })).toBe(false);
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['packages'] }, { repository: 'repo-other-1', ownedPaths: ['packages/a'] })).toBe(false);
    expect(laneRunPackagesOverlap({ ...sameRepo, ownedPaths: ['docs'] }, { ...sameRepo, ownedPaths: ['docs/x.md'] })).toBe(true);
  });

  it('only exactly packages or apps (a trailing slash allowed) is a whole-tree key; packages/.. and packages//x stay skipped', () => {
    expect(laneRunPackageKeys(['packages', 'apps/'])).toEqual(['apps', 'packages']);
    expect(laneRunPackageKeys(['packages/..', 'packages//nested', 'apps/..'])).toEqual([]);
  });
});

describe('laneRunOwnedPathsOverlap (KS5)', () => {
  const sameRepo = { repository: 'repo-example-1' };

  it('overlaps equal roots and one root nested under the other', () => {
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { ...sameRepo, ownedPaths: ['packages/a/src/adapters'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src/adapters'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
  });

  it('does not overlap sibling files, sibling tree roots or different repositories', () => {
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src/x.ts'] }, { ...sameRepo, ownedPaths: ['packages/a/src/y.ts'] })).toBe(false);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { ...sameRepo, ownedPaths: ['packages/a/test'] })).toBe(false);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { repository: 'repo-other-1', ownedPaths: ['packages/a/src'] })).toBe(false);
  });

  it('a trailing glob owns its whole tree and a bare tree root overlaps every root under it', () => {
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/**'] }, { ...sameRepo, ownedPaths: ['packages/a/src/x.ts'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/*'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['packages/a/src'] }, { ...sameRepo, ownedPaths: ['packages'] })).toBe(true);
  });

  it('fails closed when either side has no usable root and no package key', () => {
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['..'] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['..'] }, { ...sameRepo, ownedPaths: ['..'] })).toBe(true);
    for (const dotted of ['packages/..', './packages/b', 'packages/../apps', 'packages/.']) {
      expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: [dotted] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
      expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: ['apps/z', dotted] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
    }
    expect(laneRunOwnedPathsOverlap({ ...sameRepo, ownedPaths: [] }, { ...sameRepo, ownedPaths: ['packages/a/src'] })).toBe(true);
  });
});

describe('LaneRunAdmissionAdapter parked exclusion (KS5)', () => {
  // The parked run holds a reservation for its own attempt; the new start uses
  // a distinct attempt id so the run counts as active (the request's own
  // attempt is always excluded from admission).
  const PARKED_ATTEMPT = 'attempt-example-2';
  const NEW_START_ATTEMPT = 'attempt-example-9';

  function parkedMergedRun(): LaneRunRecord {
    return runRecord(RUN_A_ID, [PARKED_ATTEMPT], 'wo-example-2', {
      prNumber: 7,
      parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'running', questionId: null },
      parkCount: 1,
    });
  }

  const overlappingNewOrder = (id = 'wo-example-1') =>
    workOrderFixture({ id, ownedPaths: ['packages/work-execution/src/adapters'] });

  it('new: a parked run whose PR has merged does not hold admission', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(parkedMergedRun());
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }));
    harness.workOrders.set('wo-example-1', overlappingNewOrder());
    await harness.parkRun(RUN_A_ID);
    await harness.holdReservation(PARKED_ATTEMPT);

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: NEW_START_ATTEMPT }),
    );
    expect(result).toEqual({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('new: a parked run holds no path whatever its PR state (C1)', async () => {
    for (const options of [{ maxActiveRuns: 2 }, { maxActiveRuns: 2 }] as AdmissionHarnessOptions[]) {
      const harness = makeHarness(options);
      await harness.createRun(parkedMergedRun());
      harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }));
      harness.workOrders.set('wo-example-1', overlappingNewOrder());
      await harness.parkRun(RUN_A_ID);
      await harness.holdReservation(PARKED_ATTEMPT);
      const result = await harness.adapter.reserveFirst(firstReservationRequest({ attemptId: NEW_START_ATTEMPT }));
      expect(result).toMatchObject({ outcome: 'reserved' });
    }
  });

  it('new: a parked run does not count against the global cap, with its PR merged or open', async () => {
    for (const prState of ['merged', 'open'] as const) {
      const harness = makeHarness({ maxActiveRuns: 1 });
      await harness.createRun(parkedMergedRun());
      harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }));
      // The new order's files are disjoint; only the cap could block.
      harness.workOrders.set('wo-example-1', workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/other'] }));
      await harness.parkRun(RUN_A_ID);
      await harness.holdReservation(PARKED_ATTEMPT);

      const result = await harness.adapter.reserveFirst(
        firstReservationRequest({ attemptId: NEW_START_ATTEMPT }),
      );
      expect(result.outcome, prState).toBe('reserved');
      expect(harness.reserveCalls, prState).toHaveLength(1);
    }
  });

  it('new: a running run still counts against the global cap while a parked one does not', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    await harness.createRun(parkedMergedRun());
    await harness.createRun(runRecord(RUN_B_ID, ['attempt-example-3'], 'wo-example-3'));
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }));
    harness.workOrders.set('wo-example-3', workOrderFixture({ id: 'wo-example-3', ownedPaths: ['packages/third'] }));
    harness.workOrders.set('wo-example-1', workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/other'] }));
    await harness.parkRun(RUN_A_ID);
    await harness.holdReservation(PARKED_ATTEMPT);
    await harness.holdReservation('attempt-example-3');

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: NEW_START_ATTEMPT }),
    );
    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_B_ID], attemptIds: [] },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new: a parked run does not count against the project lane cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 1 } });
    await harness.createRun(parkedMergedRun());
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/work-execution/src'] }));
    harness.workOrders.set('wo-example-1', workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/other'] }));
    await harness.parkRun(RUN_A_ID);
    await harness.holdReservation(PARKED_ATTEMPT);

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: NEW_START_ATTEMPT }),
    );
    expect(result.outcome).toBe('reserved');
  });
});

describe('LaneRunAdmissionAdapter project lane cap (AD-1)', () => {
  it('new: a start is refused when the project\'s lanes reach the profile\'s cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 1 } });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-example-1'));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: 'attempt-example-9' }),
    );
    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new: a start is allowed while the project is below its cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 2 } });
    harness.workOrders.set('wo-other', workOrderFixture({ id: 'wo-other', projectId: 'project-example-1', ownedPaths: ['packages/other/src'] }));
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-other'));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: 'attempt-example-9' }),
    );
    expect(result).toMatchObject({ outcome: 'reserved' });
  });

  it('new: another project\'s lanes do not count toward the cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 1 } });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-other'));
    harness.workOrders.set('wo-other', workOrderFixture({ id: 'wo-other', projectId: 'project-example-2', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: 'attempt-example-9' }),
    );
    expect(result).toMatchObject({ outcome: 'reserved' });
  });

  it('new: an in-flight reservation of the project counts toward the cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 1 } });
    harness.workOrders.set('wo-same', workOrderFixture({ id: 'wo-same', projectId: 'project-example-1', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-same' });

    const result = await harness.adapter.reserveFirst(
      firstReservationRequest({ attemptId: 'attempt-example-1' }),
    );
    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('new: a profile without a lane cap caps nothing', async () => {
    const harness = makeHarness({ maxActiveRuns: 1, profileRead: {} });

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toMatchObject({ outcome: 'reserved' });
  });

  it('new: a run\'s own later attempt does not count against its cap', async () => {
    const harness = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 1 } });
    await harness.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-example-1'));
    await harness.holdReservation('attempt-example-2');
    harness.attempts.set('attempt-example-2', attemptFixture('attempt-example-2'));

    const result = await harness.adapter.admit(admitRequest({ attemptId: 'attempt-example-2' }));
    expect(result).toEqual({ outcome: 'admitted' });
  });
});

describe('LaneRunAdmissionAdapter slot-weighted counts (FANOUT-5a)', () => {
  const FAN_RUN_ID = 'run-01JB0000000000000000000002';
  const FAN_ATTEMPTS = ['attempt-fan-1', 'attempt-fan-2', 'attempt-fan-3'];
  const OTHER_HOST = { ...CANDIDATE_HOSTS[0]!, name: 'lane-other' };
  const OTHER_SCOPE = { projectId: 'project-example-1', platform: false, cloneHosts: ['lane-example', 'lane-other'] };

  /**
   * A fan-out run on its own work order (a disjoint package, so only the
   * caps can block). The run lists `attemptIds`; the reservations are held
   * for `heldAttemptIds` only, so a listed attempt may stay unheld (a later
   * attempt of the run that has not reserved yet).
   */
  async function seedFanOutRun(
    harness: ReturnType<typeof makeHarness>,
    attemptIds: readonly string[] = FAN_ATTEMPTS,
    heldAttemptIds: readonly string[] = attemptIds,
  ): Promise<void> {
    await harness.createRun(runRecord(FAN_RUN_ID, attemptIds, 'wo-example-2'));
    harness.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    for (const attemptId of heldAttemptIds) {
      await harness.holdReservation(attemptId);
    }
  }

  it('an active multi-slot fan-out run counts all held slots against both maxActiveRuns and maxConcurrentLanes', async () => {
    // The global cap: three held slots fill a cap of three.
    const capped = makeHarness({ maxActiveRuns: 3 });
    await seedFanOutRun(capped);
    const blocked = await capped.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }));
    expect(blocked).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [FAN_RUN_ID], attemptIds: [] },
    });
    expect(capped.reserveCalls).toHaveLength(0);

    const roomier = makeHarness({ maxActiveRuns: 4 });
    await seedFanOutRun(roomier);
    const admitted = await roomier.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }));
    expect(admitted).toMatchObject({ outcome: 'reserved' });
    expect(roomier.reserveCalls).toHaveLength(1);

    // The project lane cap: the same pair of answers.
    const projectCapped = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 3 } });
    await seedFanOutRun(projectCapped);
    const blockedByProject = await projectCapped.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }));
    expect(blockedByProject).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [FAN_RUN_ID], attemptIds: [] },
    });
    expect(projectCapped.reserveCalls).toHaveLength(0);

    const projectRoomier = makeHarness({ maxActiveRuns: 5, profileRead: { maxConcurrentLanes: 4 } });
    await seedFanOutRun(projectRoomier);
    const admittedByProject = await projectRoomier.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }));
    expect(admittedByProject).toMatchObject({ outcome: 'reserved' });
    expect(projectRoomier.reserveCalls).toHaveLength(1);
  });

  it('reserveFirst single-attempt behaviour and no-host/no-project-host/no-review-route refusals stay unchanged', async () => {
    // A run holding one slot counts one.
    const singleCapped = makeHarness({ maxActiveRuns: 1 });
    await singleCapped.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-example-2'));
    singleCapped.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    await singleCapped.holdReservation('attempt-example-2');
    expect(await singleCapped.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }))).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(singleCapped.reserveCalls).toHaveLength(0);

    const singleRoomier = makeHarness({ maxActiveRuns: 2 });
    await singleRoomier.createRun(runRecord(RUN_A_ID, ['attempt-example-2'], 'wo-example-2'));
    singleRoomier.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    await singleRoomier.holdReservation('attempt-example-2');
    expect(await singleRoomier.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }))).toMatchObject({
      outcome: 'reserved',
    });

    // A record-parked run the journal has moved past holds one slot without a reservation.
    const parkedCapped = makeHarness({ maxActiveRuns: 1 });
    await parkedCapped.createRun(
      runRecord(RUN_B_ID, ['attempt-example-2'], 'wo-example-2', {
        parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null },
        parkCount: 1,
      }),
    );
    parkedCapped.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    expect(await parkedCapped.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }))).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_B_ID], attemptIds: [] },
    });
    expect(parkedCapped.reserveCalls).toHaveLength(0);

    const parkedRoomier = makeHarness({ maxActiveRuns: 2 });
    await parkedRoomier.createRun(
      runRecord(RUN_B_ID, ['attempt-example-2'], 'wo-example-2', {
        parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null },
        parkCount: 1,
      }),
    );
    parkedRoomier.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    expect(await parkedRoomier.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-example-9' }))).toMatchObject({
      outcome: 'reserved',
    });

    // An in-flight reservation counts one.
    const inFlightCapped = makeHarness({ maxActiveRuns: 1 });
    await inFlightCapped.holdReservation('attempt-example-9');
    expect(await inFlightCapped.adapter.reserveFirst(firstReservationRequest())).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(inFlightCapped.reserveCalls).toHaveLength(0);

    const inFlightRoomier = makeHarness({ maxActiveRuns: 2 });
    await inFlightRoomier.holdReservation('attempt-example-9');
    inFlightRoomier.attempts.set('attempt-example-9', attemptFixture('attempt-example-9', { workOrderId: 'wo-example-2' }));
    inFlightRoomier.workOrders.set('wo-example-2', workOrderFixture({ id: 'wo-example-2', ownedPaths: ['packages/other/src'] }));
    expect(await inFlightRoomier.adapter.reserveFirst(firstReservationRequest())).toMatchObject({ outcome: 'reserved' });

    // The three typed refusals of a first start stay unchanged.
    const noHost = makeHarness({ candidateHosts: [] });
    expect(await noHost.adapter.reserveFirst(firstReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'no-host',
    });
    expect(noHost.reserveCalls).toHaveLength(0);

    const noProjectHost = makeHarness({ candidateHosts: [CANDIDATE_HOSTS[0], OTHER_HOST] });
    expect(await noProjectHost.adapter.reserveFirst(firstReservationRequest({ project: OTHER_SCOPE }))).toMatchObject({
      outcome: 'refused',
      reason: 'no-project-host',
    });
    expect(noProjectHost.reserveCalls).toHaveLength(0);

    const noReviewRoute = makeHarness({ candidateHosts: [SSH_NO_AUTH_HOST] });
    expect(await noReviewRoute.adapter.reserveFirst(firstReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'no-review-route',
    });
    expect(noReviewRoute.reserveCalls).toHaveLength(0);
  });

  it('admit for one attempt of a multi-slot run ignores its sibling slots', async () => {
    const harness = makeHarness({ maxActiveRuns: 1 });
    // The run lists four attempts; its three siblings hold a reservation and
    // the fourth holds none.
    await seedFanOutRun(harness, [...FAN_ATTEMPTS, 'attempt-fan-4'], FAN_ATTEMPTS);
    harness.attempts.set('attempt-fan-1', attemptFixture('attempt-fan-1'));
    for (const attemptId of FAN_ATTEMPTS) {
      expect(await heldFor(harness.executionJournal, attemptId)).toBe(true);
    }
    expect(await heldFor(harness.executionJournal, 'attempt-fan-4')).toBe(false);

    // The fourth attempt of the run: the three slots its siblings hold are the
    // run's own, and the whole run is excluded from the caps.
    const admitted = await harness.adapter.admit(admitRequest({ attemptId: 'attempt-fan-4' }));
    expect(admitted).toEqual({ outcome: 'admitted' });

    const reserved = await harness.adapter.reserveFirst(firstReservationRequest({ attemptId: 'attempt-fan-4' }));
    expect(reserved).toMatchObject({ outcome: 'reserved' });
  });
});

describe('LaneRunAdmissionAdapter shared files and in-flight work order (CG2)', () => {
  it('an in-flight reservation carrying its work order id does not block a disjoint start', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-b' });

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toMatchObject({ outcome: 'reserved' });
  });

  it('an in-flight reservation with no work order id still blocks (fail closed)', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.holdReservation('attempt-example-9');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [],
        attemptIds: ['attempt-example-9'],
        unreadable: ['attempt-example-9'],
        overlaps: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('an in-flight reservation whose work order overlaps still blocks', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/example/src'] }));
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-b' });

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [],
        attemptIds: ['attempt-example-9'],
        unreadable: [],
        overlaps: [{ kind: 'attempt', id: 'attempt-example-9', path: 'packages/example/src' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('two work orders sharing only the manifest with disjoint packages both reserve', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set('wo-b', workOrderFixture({
      id: 'wo-b',
      ownedPaths: ['.architecture/manifest.yaml', 'packages/other/src'],
    }));
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-b' });

    const shared = await harness.adapter.reserveFirst(
      firstReservationRequest({
        attemptId: 'attempt-shared-manifest',
        workOrderId: 'wo-example-1',
      }),
    );
    expect(shared).toMatchObject({ outcome: 'reserved' });
  });

  it('the same overlap on a non-shared file does not reserve', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    harness.workOrders.set('wo-c', workOrderFixture({
      id: 'wo-c',
      ownedPaths: ['packages/example/src/other.ts'],
    }));
    await harness.holdReservation('attempt-example-10', { workOrderId: 'wo-c' });

    const nonShared = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(nonShared).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [],
        attemptIds: ['attempt-example-10'],
        unreadable: [],
        overlaps: [{ kind: 'attempt', id: 'attempt-example-10', path: 'packages/example/src' }],
      },
    });
  });

  it('the default cap of 1 still blocks a disjoint in-flight reservation', async () => {
    const harness = makeHarness();
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/other/src'] }));
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-b' });

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toStrictEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-example-9'] },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a saved reservation keeps its work order id through listActiveReservations', async () => {
    const harness = makeHarness();
    await harness.holdReservation('attempt-example-9', { workOrderId: 'wo-b' });

    const listed = await harness.executionJournal.listActiveReservations();
    const held = listed.find((reservation) => reservation.attemptId === 'attempt-example-9');
    expect(held?.workOrderId).toBe('wo-b');
  });
});

describe('LaneRunAdmissionBlockers overlaps and unreadable (CB10)', () => {
  it('an overlapping run records the first overlapping owned path of the requested order in declared order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/example/src/adapters/y.ts'] }));
    await harness.holdReservation('attempt-example-2');
    // Both declared paths overlap the blocker; the first one declared wins.
    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: ['packages/example/src', 'packages/example/src/adapters'] }),
    );

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: 'packages/example/src' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a run whose work order cannot be read is in runIds and unreadable and has no overlaps entry', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-missing'));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: ['run-01JB0000000000000000000001'],
        overlaps: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('overlaps are sorted by id then path and deduplicated', async () => {
    const harness = makeHarness({ maxActiveRuns: 5 });
    await harness.createRun(runRecord('run-01JB0000000000000000000009', ['attempt-example-2'], 'wo-b'));
    await harness.createRun(runRecord('run-01JB0000000000000000000003', ['attempt-example-4'], 'wo-b'));
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/example/src'] }));
    await harness.holdReservation('attempt-example-2');
    await harness.holdReservation('attempt-example-4');
    harness.attempts.set('attempt-example-9', attemptFixture('attempt-example-9', { workOrderId: 'wo-b' }));
    await harness.holdReservation('attempt-example-9');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000003', 'run-01JB0000000000000000000009'],
        attemptIds: ['attempt-example-9'],
        unreadable: [],
        overlaps: [
          { kind: 'attempt', id: 'attempt-example-9', path: 'packages/example/src' },
          { kind: 'run', id: 'run-01JB0000000000000000000003', path: 'packages/example/src' },
          { kind: 'run', id: 'run-01JB0000000000000000000009', path: 'packages/example/src' },
        ],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a getter in the blocker\'s ownedPaths is never run and fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    let getterRuns = 0;
    const hostile: string[] = ['packages/example/src'];
    Object.defineProperty(hostile, 0, {
      get() {
        getterRuns += 1;
        return 'packages/example/src';
      },
    });
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: hostile as unknown as readonly string[] }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(getterRuns).toBe(0);
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('an array hole in the blocker\'s ownedPaths fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    const holey: string[] = ['packages/other/src'];
    holey.length = 2;
    // The visible path is disjoint from the requested order's path, so only
    // the fail-closed treatment of the hole can block.
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: holey }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a non-string entry in the blocker\'s ownedPaths fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    harness.workOrders.set('wo-b', workOrderFixture({
      id: 'wo-b',
      ownedPaths: ['packages/other/src', 42] as unknown as readonly string[],
    }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a non-array ownedPaths on the blocker\'s work order does not crash and fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    harness.workOrders.set('wo-b', workOrderFixture({
      id: 'wo-b',
      ownedPaths: null as unknown as readonly string[],
    }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('an ownedPaths array longer than the scan bound fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    const huge: string[] = new Array(2000).fill('packages/other/src');
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: huge }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('malformed ownedPaths on the requested work order fail closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: ['packages/example/src'] }));
    await harness.holdReservation('attempt-example-2');
    harness.workOrders.set(
      'wo-example-1',
      workOrderFixture({ id: 'wo-example-1', ownedPaths: undefined as unknown as readonly string[] }),
    );

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a Proxy whose length get trap throws on the blocker\'s ownedPaths fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    const target: string[] = ['packages/other/src'];
    const hostile = new Proxy(target, {
      get(_target, property) {
        if (property === 'length') {
          throw new Error('hostile length');
        }
        return Reflect.get(_target, property);
      },
    });
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: hostile as unknown as readonly string[] }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('a revoked Proxy as the blocker\'s ownedPaths fails closed with the whole work order', async () => {
    const harness = makeHarness({ maxActiveRuns: 2 });
    await harness.createRun(runRecord('run-01JB0000000000000000000001', ['attempt-example-2'], 'wo-b'));
    const { proxy, revoke } = Proxy.revocable(['packages/other/src'], {});
    revoke();
    harness.workOrders.set('wo-b', workOrderFixture({ id: 'wo-b', ownedPaths: proxy as unknown as readonly string[] }));
    await harness.holdReservation('attempt-example-2');

    const result = await harness.adapter.reserveFirst(firstReservationRequest());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: ['run-01JB0000000000000000000001'],
        attemptIds: [],
        unreadable: [],
        overlaps: [{ kind: 'run', id: 'run-01JB0000000000000000000001', path: '(whole work order)' }],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
  });
});

describe('LaneRunAdmissionAdapter admission serialization (B3)', () => {
  /** N work orders on disjoint paths and N distinct first attempts, so only the cap can refuse. */
  function raceHarness(count: number, maxActiveRuns: number, admissionSerializer?: AdmissionSerializer) {
    const harness = makeHarness({
      maxActiveRuns,
      ...(admissionSerializer === undefined ? {} : { admissionSerializer }),
      candidateHosts: [
        { ...CANDIDATE_HOSTS[0], maxLanes: count },
      ],
    });
    for (let index = 1; index <= count; index += 1) {
      harness.workOrders.set(
        'wo-race-' + String(index),
        workOrderFixture({ id: 'wo-race-' + String(index), ownedPaths: ['packages/race-' + String(index) + '/src'] }),
      );
    }
    // Each reservation takes its own slot and worktree, with a yield in the middle so the sequence interleaves.
    // A rendezvous inside the reserve: when the admissions are NOT serialized every racer has passed its first check
    // and waits here for the others, so they all write before any re-check (the worst interleaving). When they are
    // serialized only one racer is ever here, and the rendezvous gives up after 30 ms.
    let arrived = 0;
    let everyoneArrived: () => void = () => undefined;
    const allArrived = new Promise<void>((resolve) => {
      everyoneArrived = resolve;
    });
    harness.setReserveAnswer(async (request) => {
      arrived += 1;
      if (arrived >= count) {
        everyoneArrived();
      }
      await Promise.race([allArrived, new Promise((resolve) => setTimeout(resolve, 30))]);
      const reservation = reservationFixture(request.attemptId, {
        slotIndex: Number(request.attemptId.split('-').pop()),
        workOrderId: request.workOrderId,
        worktreePath: WORKTREE_ROOT + '/' + request.attemptId,
      });
      await harness.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    return harness;
  }
  const raceRequests = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      firstReservationRequest({ attemptId: 'attempt-race-' + String(index + 1), workOrderId: 'wo-race-' + String(index + 1) }),
    );

  it('without a serializer, three parallel starts under a cap of two all see each other and starve (the race this fixes)', async () => {
    const harness = raceHarness(3, 2);
    const results = await Promise.all(raceRequests(3).map((request) => harness.adapter.reserveFirst(request)));
    expect(results.filter((result) => result.outcome === 'reserved')).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toHaveLength(0);
  });

  it('with the serializer, three parallel starts under a cap of two admit exactly two and refuse one, never more', async () => {
    const harness = raceHarness(3, 2, createAdmissionSerializer());
    const results = await Promise.all(raceRequests(3).map((request) => harness.adapter.reserveFirst(request)));
    expect(results.filter((result) => result.outcome === 'reserved')).toHaveLength(2);
    expect(results.filter((result) => result.outcome === 'no-capacity')).toHaveLength(1);
    expect((await harness.executionJournal.listActiveReservations()).filter((r) => r.held)).toHaveLength(2);
  });

  it('with the serializer, four parallel starts under a cap of four are all admitted', async () => {
    const harness = raceHarness(4, 4, createAdmissionSerializer());
    const results = await Promise.all(raceRequests(4).map((request) => harness.adapter.reserveFirst(request)));
    expect(results.every((result) => result.outcome === 'reserved')).toBe(true);
  });

  it('a busy serializer answers no-capacity (a wait, never a park) and reserves nothing', async () => {
    const harness = raceHarness(1, 4, async () => ({ outcome: 'busy' }));
    const result = await harness.adapter.reserveFirst(raceRequests(1)[0]);
    expect(result).toEqual({ outcome: 'no-capacity' });
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('admit is serialized too: a busy serializer waits the attempt without touching the reserve', async () => {
    const harness = raceHarness(1, 4, async () => ({ outcome: 'busy' }));
    const result = await harness.adapter.admit(admitRequest());
    expect(result).toEqual({ outcome: 'no-capacity' });
    expect(harness.reserveCalls).toHaveLength(0);
  });
});

describe('LaneRunAdmissionAdapter reserveFirstGroup (FANOUT-5)', () => {
  const GROUP_HOSTS = [
    { ...CANDIDATE_HOSTS[0]!, maxLanes: 3 },
  ];

  it('reserveFirstGroup refuses an empty, holey, duplicated or over-long attemptIds list as invalid-request before any read or write', async () => {
    const serializer = vi.fn(async (run: () => Promise<unknown>) => ({
      outcome: 'ran' as const,
      value: await run(),
    }));
    const harness = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: GROUP_HOSTS,
      admissionSerializer: serializer as unknown as AdmissionSerializer,
    });
    const journalSpy = vi.spyOn(harness.executionJournal, 'listActiveReservations');
    const holey: string[] = ['attempt-group-1'];
    holey.length = 2;

    const invalidRequests: readonly unknown[] = [
      groupReservationRequest({ attemptIds: [] }),
      groupReservationRequest({ attemptIds: holey }),
      groupReservationRequest({ attemptIds: ['attempt-group-1', 'attempt-group-1'] }),
      groupReservationRequest({
        attemptIds: ['attempt-group-1', 'attempt-group-2', 'attempt-group-3', 'attempt-group-4'],
      }),
    ];

    for (const request of invalidRequests) {
      expect(await reserveFirstGroup(harness.adapter, request)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(journalSpy).not.toHaveBeenCalled();
    expect(serializer).not.toHaveBeenCalled();
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup reserves N slots on one host with distinct worktree paths and excludes its own set from overlap', async () => {
    const executionJournal = new ExecutionJournalAdapter();
    const attemptRepo = new AttemptRepositoryAdapter();
    const reserve = new ReserveExecutionCapacityUseCase({
      journal: executionJournal,
      attemptRepo,
    });
    const runRepo = new LaneRunRepositoryAdapter();
    const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const workOrder = workOrderFixture();
    const attemptIds = ['attempt-real-1', 'attempt-real-2'];
    const adapter = new LaneRunAdmissionAdapter({
      reserve,
      runRepo,
      runJournal,
      workOrderRepo: {
        findWorkOrderById: async (workOrderId: string) =>
          workOrderId === workOrder.id ? workOrder : null,
      },
      attemptRepo,
      executionJournal,
      maxActiveRuns: 2,
      candidateHosts: [
        {
          ...CANDIDATE_HOSTS[0]!,
          maxLanes: 2,
        },
      ],
      newReservationId: (() => {
        let counter = 0;
        return () => {
          counter += 1;
          return `res-real-${String(counter)}`;
        };
      })(),
    });
    // This run names the group's own attempt ids but holds no slot yet. The
    // group path must exempt exactly these ids from its owned-path overlap.
    const created = await runRepo.create(runRecord(RUN_A_ID, attemptIds));
    expect(created.outcome).toBe('saved');

    const result = await reserveFirstGroup(
      adapter,
      groupReservationRequest({ attemptIds }),
    );

    expect(result).toMatchObject({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      slots: [
        { attemptId: attemptIds[0], hostName: HOST_NAME },
        { attemptId: attemptIds[1], hostName: HOST_NAME },
      ],
    });
    const reservations = (await executionJournal.listActiveReservations()).filter(
      (reservation) => reservation.held,
    );
    expect(reservations).toHaveLength(2);
    expect(reservations.every((reservation) => reservation.hostName === HOST_NAME)).toBe(true);
    expect(new Set(reservations.map((reservation) => reservation.slotIndex)).size).toBe(2);
    expect(new Set(reservations.map((reservation) => reservation.worktreePath)).size).toBe(2);
  });

  it('reserveFirstGroup refuses no-capacity when maxActiveRuns or maxConcurrentLanes cannot fit N slots', async () => {
    const globallyCapped = makeHarness({ maxActiveRuns: 1, candidateHosts: GROUP_HOSTS });
    expect(
      await reserveFirstGroup(globallyCapped.adapter, groupReservationRequest()),
    ).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: [] },
    });
    expect(globallyCapped.reserveCalls).toHaveLength(0);

    for (const maxActiveRuns of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalidGlobalCap = makeHarness({ maxActiveRuns, candidateHosts: GROUP_HOSTS });
      expect(
        await reserveFirstGroup(invalidGlobalCap.adapter, groupReservationRequest()),
      ).toEqual({
        outcome: 'no-capacity',
        blockedBy: { runIds: [], attemptIds: [] },
      });
      expect(invalidGlobalCap.reserveCalls).toHaveLength(0);
    }

    const projectCapped = makeHarness({
      maxActiveRuns: 5,
      candidateHosts: GROUP_HOSTS,
      profileRead: { maxConcurrentLanes: 1 },
    });
    expect(
      await reserveFirstGroup(projectCapped.adapter, groupReservationRequest()),
    ).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: [] },
    });
    expect(projectCapped.reserveCalls).toHaveLength(0);

    const dependencyPending = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    dependencyPending.workOrders.set(
      'wo-example-1',
      workOrderFixture({ prerequisiteWorkOrderIds: ['wo-missing'] }),
    );
    expect(
      await reserveFirstGroup(dependencyPending.adapter, groupReservationRequest()),
    ).toEqual({
      outcome: 'no-capacity',
      reason: 'dependency-pending',
      blockedBy: { runIds: [], attemptIds: [], pendingDependencies: ['wo-missing'] },
    });
    expect(dependencyPending.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup skips hosts with fewer than N free slots and refuses no-capacity if no single host holds N', async () => {
    const splitOnly = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: [
        { ...CANDIDATE_HOSTS[0]!, name: 'lane-one', maxLanes: 1 },
        { ...CANDIDATE_HOSTS[0]!, name: 'lane-two', maxLanes: 1 },
      ],
    });
    expect(await reserveFirstGroup(splitOnly.adapter, groupReservationRequest())).toEqual({
      outcome: 'no-capacity',
    });
    expect(splitOnly.reserveCalls).toHaveLength(0);

    const oneLargeHost = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: [
        { ...CANDIDATE_HOSTS[0]!, name: 'lane-one', maxLanes: 1, rank: 1 },
        { ...CANDIDATE_HOSTS[0]!, name: 'lane-two', maxLanes: 2, rank: 2 },
      ],
    });
    expect(await reserveFirstGroup(oneLargeHost.adapter, groupReservationRequest())).toMatchObject({
      outcome: 'reserved',
      hostName: 'lane-two',
    });
    expect(oneLargeHost.reserveCalls).toHaveLength(2);
    expect(
      oneLargeHost.reserveCalls.every(
        (request) => request.candidateHosts?.map((host) => host.name).join(',') === 'lane-two',
      ),
    ).toBe(true);
  });

  it('reserveFirstGroup rolls back all written reservations on partial reserve failure, throw, incomplete slot, or post-reserve re-check failure', async () => {
    const partial = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    partial.setReserveAnswer(async (request) => {
      if (request.attemptId !== 'attempt-group-1') {
        return { outcome: 'no-free-slot', heldCount: 1, maxSlots: 3 };
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await partial.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await reserveFirstGroup(partial.adapter, groupReservationRequest())).toEqual({
      outcome: 'no-capacity',
    });
    expect(await heldFor(partial.executionJournal, 'attempt-group-1')).toBe(false);

    const refused = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    refused.setReserveAnswer(async (request) => {
      if (request.attemptId !== 'attempt-group-1') {
        return { outcome: 'refused', reason: 'reserve refused' };
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await refused.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await reserveFirstGroup(refused.adapter, groupReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'reserve-refused',
    });
    expect(await heldFor(refused.executionJournal, 'attempt-group-1')).toBe(false);

    const mismatchedHost = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    mismatchedHost.setReserveAnswer(async (request) => {
      if (request.attemptId !== 'attempt-group-1') {
        const reservation = reservationFixture(request.attemptId, {
          hostName: 'lane-other',
          workOrderId: request.workOrderId,
        });
        return { outcome: 'reserved', reservation };
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await mismatchedHost.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await reserveFirstGroup(mismatchedHost.adapter, groupReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'reserve-refused',
    });
    expect(await heldFor(mismatchedHost.executionJournal, 'attempt-group-1')).toBe(false);

    const unknownOutcome = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    unknownOutcome.setReserveAnswer(async (request) => {
      if (request.attemptId !== 'attempt-group-1') {
        return { outcome: 'unknown' } as unknown as ReserveExecutionCapacityResult;
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await unknownOutcome.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await reserveFirstGroup(unknownOutcome.adapter, groupReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'reserve-refused',
    });
    expect(await heldFor(unknownOutcome.executionJournal, 'attempt-group-1')).toBe(false);

    const thrown = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    thrown.setReserveAnswer(async (request) => {
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await thrown.executionJournal.saveCapacityReservation(reservation);
      if (request.attemptId !== 'attempt-group-1') {
        throw new Error('reserve failed');
      }
      return { outcome: 'reserved', reservation };
    });
    await expect(
      reserveFirstGroup(thrown.adapter, groupReservationRequest()),
    ).rejects.toThrow('reserve failed');
    expect(await heldFor(thrown.executionJournal, 'attempt-group-1')).toBe(false);
    expect(await heldFor(thrown.executionJournal, 'attempt-group-2')).toBe(false);

    const incomplete = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    incomplete.setReserveAnswer(async (request) => {
      if (request.attemptId !== 'attempt-group-1') {
        return {
          outcome: 'reserved',
          reservation: reservationFixture(request.attemptId, {
            hostName: null,
            hostKind: null,
            worktreePath: null,
          }),
        };
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await incomplete.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    expect(await reserveFirstGroup(incomplete.adapter, groupReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'reservation-incomplete',
    });
    expect(await heldFor(incomplete.executionJournal, 'attempt-group-1')).toBe(false);

    const recheck = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    const originalList = recheck.executionJournal.listActiveReservations.bind(
      recheck.executionJournal,
    );
    let reads = 0;
    vi.spyOn(recheck.executionJournal, 'listActiveReservations').mockImplementation(
      async (...args) => {
        reads += 1;
        if (reads === 4) {
          throw new Error('post-reserve verdict failed');
        }
        return originalList(...args);
      },
    );
    await expect(
      reserveFirstGroup(recheck.adapter, groupReservationRequest()),
    ).rejects.toThrow('post-reserve verdict failed');
    expect(await heldFor(recheck.executionJournal, 'attempt-group-1')).toBe(false);
    expect(await heldFor(recheck.executionJournal, 'attempt-group-2')).toBe(false);

    const cleanupFailure = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    cleanupFailure.setReserveAnswer(async (request) => {
      if (request.attemptId === 'attempt-group-3') {
        return { outcome: 'no-free-slot', heldCount: 2, maxSlots: 3 };
      }
      const reservation = reservationFixture(request.attemptId, {
        hostName: HOST_NAME,
        workOrderId: request.workOrderId,
      });
      await cleanupFailure.executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved', reservation };
    });
    const originalRelease = cleanupFailure.executionJournal.releaseCapacityReservation.bind(
      cleanupFailure.executionJournal,
    );
    const releaseSpy = vi
      .spyOn(cleanupFailure.executionJournal, 'releaseCapacityReservation')
      .mockImplementation(async (attemptId, releasedAtIso) => {
        if (attemptId === 'attempt-group-1') {
          throw new Error('release failed');
        }
        return originalRelease(attemptId, releasedAtIso);
      });
    expect(
      await reserveFirstGroup(
        cleanupFailure.adapter,
        groupReservationRequest({
          attemptIds: ['attempt-group-1', 'attempt-group-2', 'attempt-group-3'],
        }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'reservation-incomplete' });
    expect(releaseSpy).toHaveBeenCalledWith('attempt-group-1', NOW);
    expect(releaseSpy).toHaveBeenCalledWith('attempt-group-2', NOW);
    expect(await heldFor(cleanupFailure.executionJournal, 'attempt-group-2')).toBe(false);
  });

  it('reserveFirstGroup keeps owned-path overlap blocking against other active runs, other in-flight reservations, and separate same-order starts', async () => {
    const activeRun = makeHarness({ maxActiveRuns: 10, candidateHosts: GROUP_HOSTS });
    activeRun.workOrders.set(
      'wo-other',
      workOrderFixture({ id: 'wo-other', ownedPaths: ['packages/example/src'] }),
    );
    await activeRun.createRun(runRecord(RUN_A_ID, ['attempt-other'], 'wo-other'));
    await activeRun.holdReservation('attempt-other', { workOrderId: 'wo-other' });
    expect(
      await reserveFirstGroup(activeRun.adapter, groupReservationRequest()),
    ).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(activeRun.reserveCalls).toHaveLength(0);

    const activeWithoutReservation = makeHarness({
      maxActiveRuns: 10,
      candidateHosts: GROUP_HOSTS,
    });
    activeWithoutReservation.workOrders.set(
      'wo-other',
      workOrderFixture({ id: 'wo-other', ownedPaths: ['packages/example/src'] }),
    );
    await activeWithoutReservation.createRun(
      runRecord(RUN_A_ID, ['attempt-other'], 'wo-other'),
    );
    expect(
      await reserveFirstGroup(activeWithoutReservation.adapter, groupReservationRequest()),
    ).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(activeWithoutReservation.reserveCalls).toHaveLength(0);

    const requestedIdOnAnotherHeldAttempt = makeHarness({
      maxActiveRuns: 10,
      candidateHosts: GROUP_HOSTS,
    });
    await requestedIdOnAnotherHeldAttempt.createRun(
      runRecord(RUN_A_ID, ['attempt-group-1', 'attempt-other-held']),
    );
    await requestedIdOnAnotherHeldAttempt.holdReservation('attempt-other-held', {
      workOrderId: 'wo-example-1',
    });
    expect(
      await reserveFirstGroup(
        requestedIdOnAnotherHeldAttempt.adapter,
        groupReservationRequest(),
      ),
    ).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(requestedIdOnAnotherHeldAttempt.reserveCalls).toHaveLength(0);

    const inFlight = makeHarness({ maxActiveRuns: 10, candidateHosts: GROUP_HOSTS });
    inFlight.workOrders.set(
      'wo-other',
      workOrderFixture({ id: 'wo-other', ownedPaths: ['packages/example/src'] }),
    );
    await inFlight.holdReservation('attempt-in-flight', { workOrderId: 'wo-other' });
    expect(
      await reserveFirstGroup(inFlight.adapter, groupReservationRequest()),
    ).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: ['attempt-in-flight'] },
    });
    expect(inFlight.reserveCalls).toHaveLength(0);

    const sameOrder = makeHarness({ maxActiveRuns: 10, candidateHosts: GROUP_HOSTS });
    await sameOrder.createRun(runRecord(RUN_A_ID, ['attempt-previous']));
    await sameOrder.holdReservation('attempt-previous', {
      workOrderId: 'wo-example-1',
    });
    expect(
      await reserveFirstGroup(sameOrder.adapter, groupReservationRequest()),
    ).toMatchObject({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(sameOrder.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup refuses null, undefined, wrong primitive, array holes, getter or Proxy, lying length, prototype-polluting keys, oversized array, and duplicate attemptIds as invalid-request', async () => {
    const serializer = vi.fn(async (run: () => Promise<unknown>) => ({
      outcome: 'ran' as const,
      value: await run(),
    }));
    const harness = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: GROUP_HOSTS,
      admissionSerializer: serializer as unknown as AdmissionSerializer,
    });
    const journalSpy = vi.spyOn(harness.executionJournal, 'listActiveReservations');
    let getterRuns = 0;
    let proxyTraps = 0;
    const getterRequest = {
      workOrderId: 'wo-example-1',
      seatTool: 'opencode',
      nowIso: NOW,
      project: PLATFORM_SCOPE,
      get attemptIds() {
        getterRuns += 1;
        return ['attempt-group-1'];
      },
    };
    const projectGetterRequest = {
      attemptIds: ['attempt-group-1'],
      workOrderId: 'wo-example-1',
      seatTool: 'opencode',
      nowIso: NOW,
      get project() {
        getterRuns += 1;
        return PLATFORM_SCOPE;
      },
    };
    const proxiedRequest = new Proxy(groupReservationRequest(), {
      get(target, key, receiver) {
        proxyTraps += 1;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        proxyTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const revoked = Proxy.revocable(groupReservationRequest(), {});
    revoked.revoke();
    const lyingLength = new Proxy(['attempt-group-1'], {
      get(target, key, receiver) {
        proxyTraps += 1;
        if (key === 'length') {
          return 99;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const polluted = { ...groupReservationRequest() } as Record<string, unknown>;
    Object.defineProperty(polluted, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const oversized = new Array(257).fill('attempt-group-1');
    const holeyAttemptIds: string[] = ['attempt-group-1'];
    holeyAttemptIds.length = 2;
    const cloneHostsHole: string[] = ['lane-example'];
    cloneHostsHole.length = 2;
    const secretShape = ['gh', 'p_', 'a'.repeat(20)].join('');

    const invalidRequests: readonly unknown[] = [
      null,
      undefined,
      42,
      'request',
      groupReservationRequest({ attemptIds: [] }),
      groupReservationRequest({ attemptIds: holeyAttemptIds }),
      groupReservationRequest({ attemptIds: oversized }),
      groupReservationRequest({
        attemptIds: ['attempt-group-1', 'attempt-group-1'],
      }),
      groupReservationRequest({ attemptIds: ['   '] }),
      groupReservationRequest({ attemptIds: ['a'.repeat(257)] }),
      groupReservationRequest({ attemptIds: ['é'.repeat(129)] }),
      groupReservationRequest({ attemptIds: [secretShape] }),
      groupReservationRequest({ seatTool: 'other' }),
      groupReservationRequest({ workOrderId: secretShape }),
      groupReservationRequest({
        project: { projectId: secretShape, platform: false, cloneHosts: [] },
      }),
      groupReservationRequest({
        project: { projectId: 'project-example-1', platform: false, cloneHosts: cloneHostsHole },
      }),
      getterRequest,
      projectGetterRequest,
      proxiedRequest,
      revoked.proxy,
      groupReservationRequest({ attemptIds: lyingLength }),
      polluted,
      { ...groupReservationRequest(), extra: true },
      { ...groupReservationRequest(), [Symbol('extra')]: true },
      new Date(),
    ];

    for (const request of invalidRequests) {
      expect(await reserveFirstGroup(harness.adapter, request)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(getterRuns).toBe(0);
    expect(proxyTraps).toBe(0);
    expect(journalSpy).not.toHaveBeenCalled();
    expect(serializer).not.toHaveBeenCalled();
    expect(harness.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup refuses no-host, no-project-host, no-review-route and seat-kind mismatch, and waits when every host is down', async () => {
    const noHost = makeHarness({ candidateHosts: [] });
    expect(await reserveFirstGroup(noHost.adapter, groupReservationRequest({ attemptIds: ['attempt-group-1'] }))).toEqual({
      outcome: 'refused',
      reason: 'no-host',
    });

    const noProjectHost = makeHarness({
      candidateHosts: [{ ...GROUP_HOSTS[0]!, projects: ['project-other'] }],
    });
    expect(
      await reserveFirstGroup(
        noProjectHost.adapter,
        groupReservationRequest({
          attemptIds: ['attempt-group-1'],
          project: {
            projectId: 'project-not-served',
            platform: false,
            cloneHosts: ['lane-other'],
          },
        }),
      ),
    ).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });

    const noReviewRoute = makeHarness({ candidateHosts: [SSH_NO_AUTH_HOST] });
    expect(
      await reserveFirstGroup(
        noReviewRoute.adapter,
        groupReservationRequest({ attemptIds: ['attempt-group-1'] }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'no-review-route' });

    const wrongKind = makeHarness({ candidateHosts: GROUP_HOSTS });
    expect(
      await reserveFirstGroup(
        wrongKind.adapter,
        groupReservationRequest({
          attemptIds: ['attempt-group-1'],
          seatTool: 'agy',
        }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'reserve-refused' });

    const allDown = makeHarness({
      candidateHosts: GROUP_HOSTS,
      isHostUp: () => false,
    });
    expect(
      await reserveFirstGroup(
        allDown.adapter,
        groupReservationRequest({ attemptIds: ['attempt-group-1'] }),
      ),
    ).toEqual({ outcome: 'no-capacity' });
    expect(noHost.reserveCalls).toHaveLength(0);
    expect(noProjectHost.reserveCalls).toHaveLength(0);
    expect(noReviewRoute.reserveCalls).toHaveLength(0);
    expect(wrongKind.reserveCalls).toHaveLength(0);
    expect(allDown.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup handles serializer contention as no-capacity and refuses pre-existing held attempts without releasing them', async () => {
    const busy = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: GROUP_HOSTS,
      admissionSerializer: async () => ({ outcome: 'busy' }),
    });
    expect(await reserveFirstGroup(busy.adapter, groupReservationRequest())).toEqual({
      outcome: 'no-capacity',
    });
    expect(busy.reserveCalls).toHaveLength(0);

    const existing = makeHarness({ maxActiveRuns: 3, candidateHosts: GROUP_HOSTS });
    await existing.holdReservation('attempt-group-1', { workOrderId: 'wo-example-1' });
    const releaseSpy = vi.spyOn(existing.executionJournal, 'releaseCapacityReservation');
    expect(await reserveFirstGroup(existing.adapter, groupReservationRequest())).toEqual({
      outcome: 'refused',
      reason: 'reserve-refused',
    });
    expect(existing.reserveCalls).toHaveLength(0);
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(await heldFor(existing.executionJournal, 'attempt-group-1')).toBe(true);
  });

  it('reserveFirstGroup defers on the review queue cap and skips a quarantined pair like reserveFirst', async () => {
    const reviewQueue = makeHarness({
      maxActiveRuns: 10,
      candidateHosts: GROUP_HOSTS,
      reviewSeatCount: 1,
      reviewQueueDepthOverride: 0,
    });
    reviewQueue.workOrders.set(
      'wo-review',
      workOrderFixture({ id: 'wo-review', ownedPaths: ['packages/review/src'] }),
    );
    await reviewQueue.createRun(runRecord(RUN_A_ID, ['attempt-review'], 'wo-review'));
    await reviewQueue.holdReservation('attempt-review', { workOrderId: 'wo-review' });
    const reviewEntry = await reviewQueue.runJournal.append(
      laneRunConductEntry('01JB0000000000000000000003', RUN_A_ID, 'gating', NOW),
    );
    expect(reviewEntry.outcome).toBe('appended');
    expect(
      await reserveFirstGroup(reviewQueue.adapter, groupReservationRequest()),
    ).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(reviewQueue.reserveCalls).toHaveLength(0);

    const quarantined = makeHarness({
      maxActiveRuns: 3,
      candidateHosts: GROUP_HOSTS,
      isPairQuarantined: () => true,
    });
    expect(
      await reserveFirstGroup(
        quarantined.adapter,
        groupReservationRequest({ attemptIds: ['attempt-group-1'] }),
      ),
    ).toEqual({ outcome: 'no-capacity' });
    expect(quarantined.reserveCalls).toHaveLength(0);
  });

  it('reserveFirstGroup asks the review queue cap once per group exactly as reserveFirst does', async () => {
    async function deferredHarness() {
      const harness = makeHarness({
        maxActiveRuns: 10,
        candidateHosts: GROUP_HOSTS,
        reviewSeatCount: 1,
        reviewQueueDepthOverride: 0,
      });
      harness.workOrders.set(
        'wo-review',
        workOrderFixture({ id: 'wo-review', ownedPaths: ['packages/review/src'] }),
      );
      await harness.createRun(runRecord(RUN_A_ID, ['attempt-review'], 'wo-review'));
      await harness.holdReservation('attempt-review', { workOrderId: 'wo-review' });
      const reviewEntry = await harness.runJournal.append(
        laneRunConductEntry('01JB0000000000000000000004', RUN_A_ID, 'gating', NOW),
      );
      expect(reviewEntry.outcome).toBe('appended');
      return harness;
    }

    const single = await deferredHarness();
    const singleList = vi.spyOn(single.runRepo, 'list');
    expect(await single.adapter.reserveFirst(firstReservationRequest())).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(singleList).toHaveBeenCalledTimes(1);

    const group = await deferredHarness();
    const groupList = vi.spyOn(group.runRepo, 'list');
    expect(await reserveFirstGroup(group.adapter, groupReservationRequest())).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [RUN_A_ID], attemptIds: [] },
    });
    expect(groupList).toHaveBeenCalledTimes(1);
    expect(group.reserveCalls).toHaveLength(0);
  });
});
