/**
 * Unit tests for the avoided hosts of `LaneRunAdmissionAdapter.reserveFirst`:
 * the request's `avoidHosts` — the hosts that pass the placement rules are
 * split into those not avoided and those avoided, and the reserve runs among
 * the unmarked ones first, falling through to the avoided ones only when it
 * cannot reserve there. A recording `ReserveExecutionCapacityPort` fake;
 * every store is in-memory; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type {
  ReserveExecutionCapacityCandidateHost,
  ReserveExecutionCapacityPort,
  ReserveExecutionCapacityRequest,
  ReserveExecutionCapacityResult,
} from '../../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import type { LaneRunFirstReservationRequest } from '../../../application/ports/out/LaneRunStartCapacityPort.out-port.js';
import { LaneRunAdmissionAdapter } from '../LaneRunAdmissionAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const WORKTREE_ROOT = '/tmp/fleet-example/wt';

const UNMARKED_HOST = 'lane-unmarked';
const MARKED_HOST = 'lane-marked';
const THIRD_HOST = 'lane-third';
const HOST_NAMES = [UNMARKED_HOST, MARKED_HOST, THIRD_HOST];

const PLATFORM_REPOSITORY = 'git@github.com:martinkrakowski/fleet-waves.git';
const PLATFORM_SCOPE = { projectId: 'project-example-1', platform: true, cloneHosts: HOST_NAMES };

const CANDIDATE_HOSTS: ReserveExecutionCapacityCandidateHost[] = HOST_NAMES.map((name) => ({
  name,
  kind: 'opencode' as const,
  transport: 'local' as const,
  sshAlias: null,
  port: null,
  maxLanes: 1,
  worktreeRoot: WORKTREE_ROOT,
}));

function workOrderFixture(): WorkOrderRecord {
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

interface HarnessOptions {
  /** IH1b: whether a host's tunnel is up; absent means every host is up. */
  readonly isHostUp?: (hostName: string) => boolean;
  /** The reserve's answer per call; the first candidate host is reserved by default. */
  readonly reserveAnswer?: (
    request: ReserveExecutionCapacityRequest,
    callIndex: number,
  ) => Promise<ReserveExecutionCapacityResult>;
  /** The work order per read; the plain fixture by default. */
  readonly workOrderAnswer?: (callIndex: number) => WorkOrderRecord;
}

function makeHarness(options: HarnessOptions = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const executionJournal = new ExecutionJournalAdapter();
  let workOrderCalls = 0;
  const workOrderRepo = {
    findWorkOrderById: async () => {
      const callIndex = workOrderCalls;
      workOrderCalls += 1;
      return options.workOrderAnswer === undefined ? workOrderFixture() : options.workOrderAnswer(callIndex);
    },
  };
  const attemptRepo = {
    findAttemptById: async () => null,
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
        port: null,
        worktreePath: WORKTREE_ROOT + '/example0000000000000000000000000001',
        reservedAtIso: request.nowIso ?? NOW,
        releasedAtIso: null,
      };
      await executionJournal.saveCapacityReservation(reservation);
      return { outcome: 'reserved' as const, reservation };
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
    maxActiveRuns: 1,
    candidateHosts: CANDIDATE_HOSTS,
    ...(options.isHostUp === undefined ? {} : { isHostUp: options.isHostUp }),
    profileRead: {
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
    },
    newReservationId: () => {
      reservationCounter += 1;
      return 'res-adm-' + String(reservationCounter);
    },
  });

  return { adapter, reserveCalls };
}

function firstReservationRequest(avoidHosts?: unknown): LaneRunFirstReservationRequest {
  return {
    attemptId: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    seatTool: 'opencode',
    project: PLATFORM_SCOPE,
    ...(avoidHosts === undefined ? {} : { avoidHosts: avoidHosts as readonly string[] }),
    nowIso: NOW,
  };
}

describe('LaneRunAdmissionAdapter reserveFirst avoidHosts', () => {
  it('prefers an unmarked host among those that pass the rules', async () => {
    const harness = makeHarness();
    const result = await harness.adapter.reserveFirst(firstReservationRequest([MARKED_HOST]));

    expect(result).toMatchObject({ outcome: 'reserved', hostName: UNMARKED_HOST });
    expect(harness.reserveCalls).toHaveLength(1);
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual([UNMARKED_HOST, THIRD_HOST]);
  });

  it('chooses as today when every passing host is marked', async () => {
    // All but the last host marked: the marks decide, only that host is offered.
    const steered = makeHarness();
    const last = await steered.adapter.reserveFirst(firstReservationRequest([UNMARKED_HOST, MARKED_HOST]));
    expect(last).toMatchObject({ outcome: 'reserved', hostName: THIRD_HOST });
    expect(steered.reserveCalls.map((call) => call.candidateHosts?.map((host) => host.name))).toEqual([[THIRD_HOST]]);

    // The last one marked too: no host is better than another, so one call offers them all.
    const harness = makeHarness();
    const result = await harness.adapter.reserveFirst(firstReservationRequest(HOST_NAMES));
    expect(result).toMatchObject({ outcome: 'reserved', hostName: UNMARKED_HOST });
    expect(harness.reserveCalls.map((call) => call.candidateHosts?.map((host) => host.name))).toEqual([HOST_NAMES]);
  });

  it('never admits a host the placement rules refuse', async () => {
    const harness = makeHarness({
      isHostUp: (hostName) => hostName !== THIRD_HOST,
    });
    const result = await harness.adapter.reserveFirst(firstReservationRequest([UNMARKED_HOST, MARKED_HOST]));

    expect(result).toMatchObject({ outcome: 'reserved', hostName: UNMARKED_HOST });
    for (const call of harness.reserveCalls) {
      expect(call.candidateHosts?.map((host) => host.name)).not.toContain(THIRD_HOST);
    }
  });

  it.each([
    { outcome: 'no-capacity' as const },
    { outcome: 'no-free-slot' as const, heldCount: 1, maxSlots: 1 },
  ])('falls through to a marked host when the preferred one cannot be reserved ($outcome)', async (refusal) => {
    const harness = makeHarness({
      reserveAnswer: async (request) => {
        if (request.candidateHosts?.[0]?.name === UNMARKED_HOST) {
          return refusal;
        }
        const reservation = {
          id: request.reservationId,
          attemptId: request.attemptId,
          hostId: MARKED_HOST,
          slotIndex: 0,
          held: true,
          seatTool: request.seatTool,
          hostName: MARKED_HOST,
          hostKind: 'opencode' as const,
          transport: 'local' as const,
          sshAlias: null,
          port: null,
          worktreePath: WORKTREE_ROOT + '/example0000000000000000000000000001',
          reservedAtIso: request.nowIso ?? NOW,
          releasedAtIso: null,
        };
        return { outcome: 'reserved' as const, reservation };
      },
    });
    const result = await harness.adapter.reserveFirst(firstReservationRequest([MARKED_HOST]));

    expect(result).toMatchObject({ outcome: 'reserved', hostName: MARKED_HOST });
    expect(harness.reserveCalls).toHaveLength(2);
    expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual([UNMARKED_HOST, THIRD_HOST]);
    expect(harness.reserveCalls[1]?.candidateHosts?.map((host) => host.name)).toEqual([MARKED_HOST]);
    expect(harness.reserveCalls[1]?.reservationId).not.toBe(harness.reserveCalls[0]?.reservationId);
  });

  it('does not fall back to avoided hosts after busy-worktree', async () => {
    const harness = makeHarness({
      reserveAnswer: async () => ({ outcome: 'busy-worktree' as const, blockingAttemptId: 'attempt-other' }),
    });
    const result = await harness.adapter.reserveFirst(firstReservationRequest([MARKED_HOST]));

    // The busy worktree is a refusal of that worktree, not of the host: the
    // start waits, and no second reserve among the avoided hosts is made.
    expect(result).toMatchObject({ outcome: 'no-capacity' });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('does not fall back to avoided hosts when the re-check after a reservation blocks', async () => {
    // The first read is the check before the reserve; every read after it
    // carries a prerequisite that is not merged, so the re-check blocks.
    const harness = makeHarness({
      workOrderAnswer: (callIndex) =>
        callIndex === 0
          ? workOrderFixture()
          : { ...workOrderFixture(), prerequisiteWorkOrderIds: ['wo-not-merged'] },
    });
    const result = await harness.adapter.reserveFirst(firstReservationRequest([MARKED_HOST]));

    expect(result).toMatchObject({ outcome: 'no-capacity', reason: 'dependency-pending' });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('chooses as today when avoidHosts is absent, malformed or unreadable', async () => {
    const malformed: unknown[] = [
      'lane-marked',
      HOST_NAMES.concat(HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES, HOST_NAMES),
      [MARKED_HOST, ''],
      [MARKED_HOST, 5],
      [],
    ];
    for (const avoidHosts of [undefined, ...malformed]) {
      const harness = makeHarness();
      const result = await harness.adapter.reserveFirst(firstReservationRequest(avoidHosts));

      expect(result).toMatchObject({ outcome: 'reserved', hostName: UNMARKED_HOST });
      expect(harness.reserveCalls).toHaveLength(1);
      expect(harness.reserveCalls[0]?.candidateHosts?.map((host) => host.name)).toEqual(HOST_NAMES);
    }
  });
});
