/**
 * F4: new admissions are capped on review queue depth. The pure `reviewQueueCap` and its wiring in
 * `LaneRunAdmissionAdapter.reserveFirst` (only the first start of a run is capped; `admit` is not).
 * Every store is in-memory; a recording `ReserveExecutionCapacityPort` fake; no runner, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CapacityReservationRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import { reviewQueueCap } from '../../../domain/review-queue-cap.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type {
  ReserveExecutionCapacityPort,
  ReserveExecutionCapacityRequest,
} from '../../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import { laneReviewSeatOf, latestSeatPlanOf } from '../../../application/use-cases/gather-seat-selection-facts.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { LaneRunAdmissionAdapter } from '../LaneRunAdmissionAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const WORKTREE_ROOT = '/tmp/fleet-example/wt';
const WORKTREE_PATH = WORKTREE_ROOT + '/example0000000000000000000000000001';
const HOST_NAME = 'lane-example';
const REPOSITORY = 'git@github.com:martinkrakowski/fleet-waves.git';
const SCOPE = { projectId: 'project-example-1', platform: true, cloneHosts: [HOST_NAME] };
const HOSTS = [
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

function workOrder(id: string): WorkOrderRecord {
  return {
    id,
    projectId: 'project-example-1',
    taskId: 'task-' + id,
    laneId: 'lane-' + id,
    repository: 'repo-example-1',
    baseCommit: COMMIT,
    ownedPaths: ['packages/' + id + '/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function runRecord(runId: string, attemptIds: readonly string[], workOrderId: string): LaneRunRecord {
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
  };
}

function reservation(attemptId: string): CapacityReservationRecord {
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
  };
}

function runIdFor(index: number): string {
  return 'run-01JB00000000000000000000' + String(index).padStart(2, '0');
}

interface HarnessOptions {
  readonly reviewSeatCount?: number | (() => number);
  readonly reviewQueueDepthOverride?: number;
}

function makeHarness(options: HarnessOptions = {}) {
  const runRepo = new LaneRunRepositoryAdapter({});
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const executionJournal = new ExecutionJournalAdapter({});
  const workOrders = new Map<string, WorkOrderRecord>([['wo-new', workOrder('wo-new')]]);
  const attempts = new Map<string, AttemptRecord>();
  const reserveCalls: ReserveExecutionCapacityRequest[] = [];
  const reserve: ReserveExecutionCapacityPort = {
    async reserveExecutionCapacity(request) {
      reserveCalls.push(request);
      const held = reservation(request.attemptId);
      await executionJournal.saveCapacityReservation(held);
      return { outcome: 'reserved', reservation: held };
    },
  };
  let counter = 0;
  const adapter = new LaneRunAdmissionAdapter({
    reserve,
    runRepo,
    runJournal,
    workOrderRepo: { findWorkOrderById: async (id: string) => workOrders.get(id) ?? null },
    attemptRepo: { findAttemptById: async (id: string) => attempts.get(id) ?? null },
    executionJournal,
    maxActiveRuns: 100,
    candidateHosts: HOSTS,
    profileRead: {
      readProjectProfile: async () => ({
        projectId: 'project-example-1',
        status: 'active' as const,
        repository: REPOSITORY,
        clones: { [HOST_NAME]: { path: '/tmp/fleet-example/clone', worktreeRoot: WORKTREE_ROOT } },
        gateProcedures: [],
        revision: 1,
      }),
    },
    newReservationId: () => 'res-adm-' + String(++counter),
    ...(options.reviewSeatCount === undefined ? {} : { reviewSeatCount: options.reviewSeatCount }),
    ...(options.reviewQueueDepthOverride === undefined
      ? {}
      : { reviewQueueDepthOverride: options.reviewQueueDepthOverride }),
  });

  /** One active run moved to `state`; only the leaked-slot shape holds a reservation. */
  const addRunIn = async (
    index: number,
    state: LaneRunStateValue,
    options: { readonly held?: boolean } = {},
  ) => {
    const suffix = String(index).padStart(2, '0');
    const runId = runIdFor(index);
    const attemptId = 'attempt-queued-' + String(index);
    const orderId = 'wo-queued-' + String(index);
    workOrders.set(orderId, workOrder(orderId));
    expect((await runRepo.create(runRecord(runId, [attemptId], orderId))).outcome).toBe('saved');
    if (options.held === true) {
      await executionJournal.saveCapacityReservation(reservation(attemptId));
    }
    const appended = await runJournal.append(laneRunConductEntry('01JB00000000000000000000' + suffix, runId, state, NOW));
    expect(appended.outcome).toBe('appended');
  };

  return { adapter, reserveCalls, executionJournal, workOrders, attempts, runRepo, runJournal, addRunIn };
}

type Harness = ReturnType<typeof makeHarness>;

function firstStart(attemptId = 'attempt-new-1', workOrderId = 'wo-new') {
  return {
    attemptId,
    workOrderId,
    seatTool: 'opencode' as const,
    project: SCOPE,
    nowIso: NOW,
  };
}

/** `count` runs in a review state, alternating brief-check and code-review. */
async function fillReviews(harness: Harness, count: number) {
  for (let index = 1; index <= count; index += 1) {
    await harness.addRunIn(index, index % 2 === 0 ? 'code-review' : 'brief-check');
  }
}

describe('reviewQueueCap', () => {
  it('admits at or below the threshold and defers above it', () => {
    expect(reviewQueueCap(6, 2, undefined)).toBe('admit');
    expect(reviewQueueCap(7, 2, undefined)).toBe('defer');
  });

  it('treats zero review seats as uncapped', () => {
    expect(reviewQueueCap(1, 0, undefined)).toBe('admit');
    expect(reviewQueueCap(99, 0, undefined)).toBe('admit');
  });

  it('prefers the override to seats times 3', () => {
    expect(reviewQueueCap(2, 5, 1)).toBe('defer');
    expect(reviewQueueCap(10, 1, 10)).toBe('admit');
  });
});

describe('LaneRunAdmissionAdapter review queue cap (F4)', () => {
  it('defers a first start when review queue depth exceeds seats times 3 and reserves nothing', async () => {
    const harness = makeHarness({ reviewSeatCount: 2 });
    await fillReviews(harness, 7);

    const result = await harness.adapter.reserveFirst(firstStart());

    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: Array.from({ length: 7 }, (_value, index) => runIdFor(index + 1)),
        attemptIds: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
    const held = await harness.executionJournal.listActiveReservations();
    expect(held.some((entry) => entry.attemptId === 'attempt-new-1')).toBe(false);
    expect(held).toHaveLength(0);
    expect(await harness.runRepo.list()).toHaveLength(7);
  });

  it('admits a first start when review queue depth equals the threshold', async () => {
    const harness = makeHarness({ reviewSeatCount: 2 });
    await fillReviews(harness, 6);

    const result = await harness.adapter.reserveFirst(firstStart());

    expect(result.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('treats zero review seats as uncapped', async () => {
    let calls = 0;
    const harness = makeHarness({
      reviewSeatCount: () => {
        calls += 1;
        return 0;
      },
    });
    harness.workOrders.set('wo-new-2', workOrder('wo-new-2'));
    await fillReviews(harness, 9);

    const first = await harness.adapter.reserveFirst(firstStart());
    expect(first.outcome).toBe('reserved');
    harness.attempts.set('attempt-new-1', { workOrderId: 'wo-new' } as unknown as AttemptRecord);

    const second = await harness.adapter.reserveFirst(firstStart('attempt-new-2', 'wo-new-2'));
    expect(second.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(2);
    expect(calls).toBe(2);
  });

  it('admits with zero review seats even when a numeric override is present', async () => {
    const harness = makeHarness({ reviewSeatCount: 0, reviewQueueDepthOverride: 0 });
    await fillReviews(harness, 3);

    const result = await harness.adapter.reserveFirst(firstStart());

    expect(result.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('counts reservation-less review runs and skips parked runs', async () => {
    const reservationless = makeHarness({ reviewSeatCount: 1 });
    await reservationless.addRunIn(1, 'brief-check');
    await reservationless.addRunIn(2, 'code-review');
    await reservationless.addRunIn(3, 'gating');
    await reservationless.addRunIn(4, 'parked');
    await reservationless.addRunIn(5, 'fixing');
    await reservationless.addRunIn(6, 'code-review');

    const result = await reservationless.adapter.reserveFirst(firstStart());

    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [runIdFor(1), runIdFor(2), runIdFor(3), runIdFor(6)],
        attemptIds: [],
      },
    });
    expect(reservationless.reserveCalls).toHaveLength(0);
    expect(await reservationless.executionJournal.listActiveReservations()).toHaveLength(0);
    expect(await reservationless.runRepo.list()).toHaveLength(6);

    const leaked = makeHarness({ reviewSeatCount: 1 });
    for (let index = 1; index <= 4; index += 1) {
      await leaked.addRunIn(index, 'code-review', { held: true });
    }

    expect(await leaked.adapter.reserveFirst(firstStart())).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [runIdFor(1), runIdFor(2), runIdFor(3), runIdFor(4)],
        attemptIds: [],
      },
    });
    expect(leaked.reserveCalls).toHaveLength(0);
    expect(await leaked.executionJournal.listActiveReservations()).toHaveLength(4);
  });

  it('caps nothing without a seat count', async () => {
    const uncapped = makeHarness();
    await fillReviews(uncapped, 9);
    expect((await uncapped.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
  });

  it('reads the seat count at each first start', async () => {
    let seats = 1;
    let calls = 0;
    const harness = makeHarness({
      reviewSeatCount: () => {
        calls += 1;
        return seats;
      },
    });
    await fillReviews(harness, 4);

    const first = await harness.adapter.reserveFirst(firstStart());
    expect(first).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [runIdFor(1), runIdFor(2), runIdFor(3), runIdFor(4)],
        attemptIds: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);

    seats = 2;
    const second = await harness.adapter.reserveFirst(firstStart('attempt-new-2', 'wo-new'));

    expect(second.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('waits when the seats cannot be counted', async () => {
    const throwing = makeHarness({
      reviewSeatCount: () => {
        throw new Error('boom');
      },
    });

    const thrown = await throwing.adapter.reserveFirst(firstStart());
    expect(thrown).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: [] },
    });
    expect(throwing.reserveCalls).toHaveLength(0);

    const negative = makeHarness({ reviewSeatCount: () => -1 });
    const badCount = await negative.adapter.reserveFirst(firstStart('attempt-new-3', 'wo-new'));
    expect(badCount).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: [], attemptIds: [] },
    });
    expect(negative.reserveCalls).toHaveLength(0);
  });

  it('counts a run in gating, which may hold both review intents in flight', async () => {
    const harness = makeHarness({ reviewSeatCount: 1 });
    for (let index = 1; index <= 4; index += 1) {
      await harness.addRunIn(index, 'gating');
    }
    expect((await harness.adapter.reserveFirst(firstStart())).outcome).toBe('no-capacity');

    const atThreshold = makeHarness({ reviewSeatCount: 1 });
    for (let index = 1; index <= 3; index += 1) {
      await atThreshold.addRunIn(index, 'gating');
    }
    expect((await atThreshold.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
  });

  it('uses the numeric override option when it is present', async () => {
    const overridden = makeHarness({ reviewSeatCount: 10, reviewQueueDepthOverride: 1 });
    await fillReviews(overridden, 2);
    expect((await overridden.adapter.reserveFirst(firstStart())).outcome).toBe('no-capacity');
    expect(overridden.reserveCalls).toHaveLength(0);

    const roomy = makeHarness({ reviewSeatCount: 1, reviewQueueDepthOverride: 5 });
    await fillReviews(roomy, 5);
    expect((await roomy.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
  });

  it('does not cap a later attempt of an admitted run', async () => {
    const harness = makeHarness({ reviewSeatCount: 1 });
    for (let index = 2; index <= 12; index += 1) {
      await harness.addRunIn(index, 'code-review');
    }
    const ownRunId = 'run-01JB0000000000000000000099';
    harness.workOrders.set('wo-own', workOrder('wo-own'));
    harness.attempts.set('attempt-own-1', {
      worktreePath: WORKTREE_PATH,
      runner: { hostName: HOST_NAME },
    } as unknown as AttemptRecord);
    const created = await harness.runRepo.create(
      runRecord(ownRunId, ['attempt-own-1', 'attempt-own-2'], 'wo-own'),
    );
    expect(created.outcome).toBe('saved');
    const appended = await harness.runJournal.append(
      laneRunConductEntry('01JB0000000000000000000099', ownRunId, 'fixing', NOW),
    );
    expect(appended.outcome).toBe('appended');

    expect((await harness.adapter.reserveFirst(firstStart())).outcome).toBe('no-capacity');

    const admitted = await harness.adapter.admit({
      attemptId: 'attempt-own-2',
      workOrderId: 'wo-own',
      seatTool: 'opencode',
      worktreePath: WORKTREE_PATH,
      nowIso: NOW,
    });
    expect(admitted).toEqual({ outcome: 'admitted' });
  });

  it('fails closed to defer on invalid input even with zero seats', () => {
    expect(reviewQueueCap(-1, 0, undefined)).toBe('defer');
    expect(reviewQueueCap(0, 0, -1)).toBe('defer');
  });

  it('fails closed to defer on a non-integer or negative depth', () => {
    expect(reviewQueueCap(-1, 2, undefined)).toBe('defer');
    expect(reviewQueueCap(1.5, 2, undefined)).toBe('defer');
    expect(reviewQueueCap(Number.NaN, 2, undefined)).toBe('defer');
    expect(reviewQueueCap(Number.POSITIVE_INFINITY, 2, undefined)).toBe('defer');
    expect(reviewQueueCap(0, -1, undefined)).toBe('defer');
    expect(reviewQueueCap(0, 2.5, undefined)).toBe('defer');
    expect(reviewQueueCap(0, 2, -1)).toBe('defer');
    expect(reviewQueueCap(0, 2, 0.5)).toBe('defer');
  });

  it('reserves when the review queue depth equals the threshold with mixed states and defers one above it', async () => {
    const harness = makeHarness({ reviewSeatCount: 1 });
    await harness.addRunIn(1, 'gating');
    await harness.addRunIn(2, 'brief-check');
    await harness.addRunIn(3, 'code-review');
    await harness.addRunIn(4, 'parked');
    await harness.addRunIn(5, 'fixing');
    expect(
      (
        await harness.runRepo.create(
          runRecord(runIdFor(0), ['attempt-new-1'], 'wo-new'),
        )
      ).outcome,
    ).toBe('saved');

    const admitted = await harness.adapter.reserveFirst(firstStart());

    expect(admitted.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);

    await harness.addRunIn(6, 'code-review');
    harness.workOrders.set('wo-next', workOrder('wo-next'));

    const deferred = await harness.adapter.reserveFirst(firstStart('attempt-new-2', 'wo-next'));

    expect(deferred).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [runIdFor(1), runIdFor(2), runIdFor(3), runIdFor(6)],
        attemptIds: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('leaves a busy first review seat to the existing fall-through at the head', async () => {
    const seatPlan = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [
        { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
        { id: 'rev-2', model: 'review-model-2', tool: 'opencode' },
      ],
    };
    const harness = makeHarness({ reviewSeatCount: seatPlan.review.length });
    await fillReviews(harness, 6);

    const runId = 'run-01JB0000000000000000000010';
    const implementer = {
      id: 'attempt-new-1',
      seatPlan,
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'fp-1',
        model: 'model-example-1',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
    } as unknown as AttemptRecord;
    harness.attempts.set(implementer.id, implementer);
    expect(
      (await harness.runRepo.create(runRecord(runId, [implementer.id], 'wo-new'))).outcome,
    ).toBe('saved');

    const admitted = await harness.adapter.reserveFirst(firstStart());

    expect(admitted.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);

    const head12 = 'a'.repeat(12);
    const built = buildLaneRunStepKey({
      runId,
      round: 0,
      step: 'brief-check',
      seatIndex: 0,
      attemptOrdinal: null,
      head12,
      retry: null,
    });
    if (!built.ok) {
      throw new Error('fixture must build a review key');
    }
    expect(
      (
        await harness.runJournal.append(
          laneRunConductEntry('01JB0000000000000000000010', runId, 'brief-check', NOW),
        )
      ).outcome,
    ).toBe('appended');
    expect(
      (
        await harness.runJournal.append(
          laneRunIntentEntry('01JB0000000000000000000011', runId, built.key, null, NOW),
        )
      ).outcome,
    ).toBe('appended');
    expect(
      (
        await harness.runJournal.append(
          laneRunResultEntry(
            '01JB0000000000000000000012',
            runId,
            built.key,
            'completed',
            'seat-busy',
            NOW,
            'seat-busy',
          ),
        )
      ).outcome,
    ).toBe('appended');

    harness.workOrders.set('wo-next', workOrder('wo-next'));
    const deferred = await harness.adapter.reserveFirst(firstStart('attempt-new-2', 'wo-next'));

    expect(deferred.outcome).toBe('no-capacity');
    if (deferred.outcome !== 'no-capacity') {
      throw new Error('the review queue above its threshold must defer');
    }
    expect(deferred.blockedBy).toEqual({
      runIds: [
        ...Array.from({ length: 6 }, (_value, index) => runIdFor(index + 1)),
        runId,
      ],
      attemptIds: [],
    });
    expect(harness.reserveCalls).toHaveLength(1);

    const storedAttempt = harness.attempts.get(implementer.id);
    if (storedAttempt === undefined) {
      throw new Error('fixture must retain the admitted attempt');
    }
    const plan = latestSeatPlanOf([storedAttempt]);
    if (plan === null) {
      throw new Error('fixture must carry a valid seat plan');
    }
    const entries = await harness.runJournal.listForRun(runId);

    expect(
      laneReviewSeatOf({
        plan,
        kind: 'brief-check',
        entries,
        runId,
        round: 0,
        attemptRecords: [storedAttempt],
        head12,
        sameFamily: (left, right) => left === right,
      }),
    ).toEqual({ ok: true, seatIndex: 1 });
  });
});
