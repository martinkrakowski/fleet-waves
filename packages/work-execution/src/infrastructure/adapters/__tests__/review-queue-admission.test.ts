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

interface HarnessOptions {
  readonly reviewSeatCount?: number;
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

  /** One active run holding a reservation, with the journal moved to `state`. */
  const addRunIn = async (index: number, state: LaneRunStateValue) => {
    const suffix = String(index).padStart(2, '0');
    const runId = 'run-01JB00000000000000000000' + suffix;
    const attemptId = 'attempt-queued-' + String(index);
    const orderId = 'wo-queued-' + String(index);
    workOrders.set(orderId, workOrder(orderId));
    expect((await runRepo.create(runRecord(runId, [attemptId], orderId))).outcome).toBe('saved');
    await executionJournal.saveCapacityReservation(reservation(attemptId));
    const appended = await runJournal.append(laneRunConductEntry('01JB00000000000000000000' + suffix, runId, state, NOW));
    expect(appended.outcome).toBe('appended');
  };

  return { adapter, reserveCalls, executionJournal, workOrders, attempts, runRepo, runJournal, addRunIn };
}

type Harness = ReturnType<typeof makeHarness>;

function firstStart() {
  return {
    attemptId: 'attempt-new-1',
    workOrderId: 'wo-new',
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
    expect(reviewQueueCap(0, 0, undefined)).toBe('admit');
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

    expect(result.outcome).toBe('no-capacity');
    expect(result).not.toHaveProperty('reason');
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [
          'run-01JB0000000000000000000001',
          'run-01JB0000000000000000000002',
          'run-01JB0000000000000000000003',
          'run-01JB0000000000000000000004',
          'run-01JB0000000000000000000005',
          'run-01JB0000000000000000000006',
          'run-01JB0000000000000000000007',
        ],
        attemptIds: [],
      },
    });
    expect(harness.reserveCalls).toHaveLength(0);
    const held = await harness.executionJournal.listActiveReservations();
    expect(held.some((entry) => entry.attemptId === 'attempt-new-1')).toBe(false);
    expect(held).toHaveLength(7);
    expect(await harness.runRepo.list()).toHaveLength(7);
  });

  it('admits a first start when review queue depth equals the threshold', async () => {
    const harness = makeHarness({ reviewSeatCount: 2 });
    await fillReviews(harness, 6);

    const result = await harness.adapter.reserveFirst(firstStart());

    expect(result.outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);
  });

  it('counts only non-parked runs in a review state, and caps nothing without a seat count', async () => {
    const capped = makeHarness({ reviewSeatCount: 1 });
    await capped.addRunIn(1, 'brief-check');
    await capped.addRunIn(2, 'code-review');
    await capped.addRunIn(3, 'running');
    await capped.addRunIn(4, 'parked');
    await capped.addRunIn(5, 'fixing');
    await capped.addRunIn(6, 'code-review');
    // Three runs are in review: depth 3 equals the threshold of 3.
    expect((await capped.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');

    const over = makeHarness({ reviewSeatCount: 1 });
    await fillReviews(over, 4);
    await over.addRunIn(5, 'parked');
    expect((await over.adapter.reserveFirst(firstStart())).outcome).toBe('no-capacity');

    const uncapped = makeHarness();
    await fillReviews(uncapped, 9);
    expect((await uncapped.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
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

  it('ignores reservation-less review runs in depth and blockedBy', async () => {
    /** A review-state run whose record holds no capacity reservation (an orphaned record). */
    const addOrphanRunIn = async (harness: Harness, index: number, state: LaneRunStateValue) => {
      const suffix = String(index).padStart(2, '0');
      const runId = 'run-01JC00000000000000000000' + suffix;
      const orderId = 'wo-orphan-' + String(index);
      harness.workOrders.set(orderId, workOrder(orderId));
      expect(
        (await harness.runRepo.create(runRecord(runId, ['attempt-orphan-' + String(index)], orderId))).outcome,
      ).toBe('saved');
      const appended = await harness.runJournal.append(
        laneRunConductEntry('01JC00000000000000000000' + suffix, runId, state, NOW),
      );
      expect(appended.outcome).toBe('appended');
    };

    const harness = makeHarness({ reviewSeatCount: 1 });
    // Three slot-holding review runs at the threshold of 3, plus four orphaned
    // review records: only the slot holders count, so the first start admits.
    for (let index = 1; index <= 3; index += 1) {
      await harness.addRunIn(index, index % 2 === 0 ? 'code-review' : 'brief-check');
    }
    for (let index = 1; index <= 4; index += 1) {
      await addOrphanRunIn(harness, index, 'gating');
    }
    expect((await harness.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');

    // Above the threshold: `blockedBy` names the slot-holding review runs only.
    const over = makeHarness({ reviewSeatCount: 1 });
    for (let index = 1; index <= 4; index += 1) {
      await over.addRunIn(index, 'code-review');
    }
    for (let index = 1; index <= 4; index += 1) {
      await addOrphanRunIn(over, index, 'brief-check');
    }
    const result = await over.adapter.reserveFirst(firstStart());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [
          'run-01JB0000000000000000000001',
          'run-01JB0000000000000000000002',
          'run-01JB0000000000000000000003',
          'run-01JB0000000000000000000004',
        ],
        attemptIds: [],
      },
    });
    expect(over.reserveCalls).toHaveLength(0);
  });

  it('treats zero review seats as uncapped', async () => {
    expect(reviewQueueCap(7, 0, undefined)).toBe('admit');
    expect(reviewQueueCap(1, 0, undefined)).toBe('admit');

    const harness = makeHarness({ reviewSeatCount: 0 });
    await fillReviews(harness, 9);
    expect((await harness.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
    expect(harness.reserveCalls).toHaveLength(1);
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
    // F4b: the seat count comes from the admitted run's own seat plan, so the
    // cap and the seat selection read the same review run.
    const harness = makeHarness({ reviewSeatCount: seatPlan.review.length });
    await fillReviews(harness, 5);

    const runId = 'run-01JB0000000000000000000000';
    // The admitted run's attempt is the one `reserveFirst` reserved a slot for.
    const attemptId = 'attempt-new-1';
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
    const implementer = {
      id: attemptId,
      worktreePath: WORKTREE_PATH,
      runner: { hostName: HOST_NAME },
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
    const orderId = 'wo-admitted';
    harness.workOrders.set(orderId, workOrder(orderId));
    harness.attempts.set(attemptId, implementer);
    expect((await harness.runRepo.create(runRecord(runId, [attemptId], orderId))).outcome).toBe('saved');
    for (const entry of [
      laneRunConductEntry('01JB0000000000000000000012', runId, 'brief-check', NOW),
      laneRunIntentEntry('01JB0000000000000000000010', runId, built.key, null, NOW),
      laneRunResultEntry('01JB0000000000000000000011', runId, built.key, 'completed', 'seat-busy', NOW, 'seat-busy'),
    ]) {
      const appended = await harness.runJournal.append(entry);
      expect(appended.outcome).toBe('appended');
    }

    // The admitted review run counts toward the cap: depth 6 admits, a 7th start defers.
    expect((await harness.adapter.reserveFirst(firstStart())).outcome).toBe('reserved');
    // One more slot-holding review run: depth 7 exceeds the threshold of 6.
    await harness.addRunIn(6, 'code-review');
    const deferred = await harness.adapter.reserveFirst({ ...firstStart(), attemptId: 'attempt-new-2' });
    expect(deferred).toEqual({
      outcome: 'no-capacity',
      blockedBy: {
        runIds: [
          runId,
          'run-01JB0000000000000000000001',
          'run-01JB0000000000000000000002',
          'run-01JB0000000000000000000003',
          'run-01JB0000000000000000000004',
          'run-01JB0000000000000000000005',
          'run-01JB0000000000000000000006',
        ],
        attemptIds: [],
      },
    });

    // Seat selection falls through from busy seat 0 to seat 1, on the entries stored for that run.
    const entries = await harness.runJournal.listForRun(runId);
    const plan = latestSeatPlanOf([implementer]);
    if (plan === null) {
      throw new Error('fixture must carry a valid seat plan');
    }
    expect(
      laneReviewSeatOf({
        plan,
        kind: 'brief-check',
        entries,
        runId,
        round: 0,
        attemptRecords: [implementer],
        head12,
        sameFamily: (left, right) => left === right,
      }),
    ).toEqual({ ok: true, seatIndex: 1 });
  });
});
