/**
 * A busy second-review seat records the normal transport backoff. A genuine
 * fall-through to another second-review seat remains immediate.
 */

import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  CollectedAttemptArtifacts,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { SECOND_REVIEW_SEAT_RETRY_LIMIT } from '../advance-lane-run/review-fix.js';
import type { AcceptanceReceiptsResult } from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { ReviewRequest } from '../../ports/out/ReviewRequestPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROJECT_ID = 'project-example-1';
const WORK_ORDER_ID = 'wo-example-1';
const POLICY_REVISION = 'policy-example-1';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
const BRIEF_DIGEST = sha256HexDigest(PROSE + '\n' + MANIFEST);

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: POLICY_REVISION,
};

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT_ID,
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  ownedPaths: [],
  policyRevision: POLICY_REVISION,
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const SECOND_REVIEW_REJECTION: AcceptanceReceiptsResult = {
  outcome: 'rejected',
  reason: 'second review needed',
  blockerDetails: [{ kind: 'second-review-required', text: 'second review needed' }],
};

const BUSY_REVIEW = {
  outcome: 'no-receipt',
  reason: 'review-unavailable',
  detail: 'seat-busy',
} as const;

/**
 * The free keys of a second-review seat are its base key and
 * `SECOND_REVIEW_SEAT_RETRY_LIMIT` retry keys. That many busy results leave
 * the seat one key short of being spent: the next request uses the seat's
 * last key, and the busy result there spends the seat, so the seat choice
 * names another seat of the plan.
 */
const BUSY_UNTIL_LAST_RETRY = SECOND_REVIEW_SEAT_RETRY_LIMIT;

function reviewSeats(count: number): { id: string; model: string; tool: 'opencode' }[] {
  return Array.from({ length: count }, (_value, index) => ({
    id: `rev-${index + 1}`,
    model: `review-model-${index + 1}`,
    tool: 'opencode' as const,
  }));
}

function collectedAttempt(reviewCount: number): AttemptRecord {
  const artifacts: CollectedAttemptArtifacts = {
    headCommit: COMMIT,
    commitsSinceBase: [COMMIT],
    collectedArtifactPaths: [],
    notes: 'present',
  };
  return {
    id: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: BRIEF_DIGEST,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: 'attempt-example-1',
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: reviewSeats(reviewCount),
    },
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'fp-1',
      model: 'model-example-1',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

function reviewKey(seatIndex: number, retry: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'code-review',
    seatIndex,
    attemptOrdinal: null,
    head12: HEAD12,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly reviewRequests: ReviewRequest[];
}

async function makeHarness(
  reviewCount: number,
  options: { readonly failJournalAfterRequest?: boolean } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const reviewRequests: ReviewRequest[] = [];
  const state = { failNextJournalRead: false };
  const listForRun = runJournal.listForRun.bind(runJournal);
  runJournal.listForRun = async (runId) => {
    if (state.failNextJournalRead) {
      state.failNextJournalRead = false;
      throw new Error('journal unreadable');
    }
    return listForRun(runId);
  };

  const record = runRecord();
  const attempt = collectedAttempt(reviewCount);
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(attempt);

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    computeDigest: sha256HexDigest,
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt,
        status: {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        },
      }),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    newUlid: makeUlidMinter(),
    sameModelFamily: (left, right) => left === right,
    reviewRequest: {
      requestReview: async (request) => {
        reviewRequests.push(request);
        if (options.failJournalAfterRequest === true) {
          state.failNextJournalRead = true;
        }
        return BUSY_REVIEW;
      },
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    reviewAssessment: {
      openReviewAssessment: async () => ({ outcome: 'open' }),
    },
    workOrderRepo: {
      findWorkOrderById: async () => WORK_ORDER,
    },
    acceptanceAssessment: {
      assessHeadAcceptance: async () => {
        throw new Error('assessHeadAcceptance is not used by the accept step');
      },
      assessHeadReceipts: async () => SECOND_REVIEW_REJECTION,
    },
  };

  return { runRepo, runJournal, deps, reviewRequests };
}

async function conduct(harness: Harness, state: LaneRunStateValue): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendIntent(harness: Harness, key: string): Promise<void> {
  const entry = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, null, NOW);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendResult(
  harness: Harness,
  key: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
  detail: string | null = null,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, NOW, detail);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function acceptingSecondReviewHarness(
  reviewCount: number,
  options: {
    readonly failJournalAfterRequest?: boolean;
    readonly seededBusyKeys?: number;
  } = {},
): Promise<Harness> {
  const harness = await makeHarness(reviewCount, {
    ...(options.failJournalAfterRequest === undefined
      ? {}
      : { failJournalAfterRequest: options.failJournalAfterRequest }),
  });
  await conduct(harness, 'accepting');
  const firstReviewKey = reviewKey(0);
  await appendIntent(harness, firstReviewKey);
  await appendResult(harness, firstReviewKey, 'completed', 'review-passed');
  for (let index = 0; index < (options.seededBusyKeys ?? 0); index += 1) {
    const retry = index === 0 ? null : index;
    const key = reviewKey(1, retry);
    await appendIntent(harness, key);
    await appendResult(harness, key, 'completed', 'seat-busy', 'seat-busy');
  }
  expect(await advance(harness)).toMatchObject({
    outcome: 'acted',
    step: 'accept',
    reasonCode: 'acceptance-rejected',
    detail: 'second-review-required',
  });
  return harness;
}

async function expectBusyJournalResult(harness: Harness, key: string): Promise<void> {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  const result = entries.find((entry) => entry.kind === 'result' && entry.key === key);
  expect(result).toMatchObject({
    outcome: 'completed',
    reasonCode: 'seat-busy',
    detail: 'seat-busy',
  });
}

/** The reviewer models of the review requests the run made, in order: one per seat asked. */
function reviewerModelsOf(harness: Harness): readonly string[] {
  return harness.reviewRequests.map((request) => request.reviewerModel);
}

async function expectRetryAfterNow(harness: Harness): Promise<void> {
  const saved = await harness.runRepo.get(RUN_ID);
  expect(saved?.reviewTransportRetry).toMatchObject({
    step: 'code-review',
    head12: HEAD12,
    count: 1,
    firstBusyAtIso: LATER,
  });
  expect(Date.parse(saved?.reviewTransportRetry?.nextRetryAtIso ?? '')).toBeGreaterThan(Date.parse(LATER));
}

async function expectRetryWithoutDelay(harness: Harness): Promise<void> {
  const saved = await harness.runRepo.get(RUN_ID);
  expect(saved?.reviewTransportRetry).toMatchObject({
    step: 'code-review',
    head12: HEAD12,
    count: 1,
    firstBusyAtIso: LATER,
    nextRetryAtIso: LATER,
  });
}

describe('second-review busy backoff', () => {
  it('second review busy: the recorded retry time is after now', async () => {
    const harness = await acceptingSecondReviewHarness(2);
    const key = reviewKey(1);

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    await expectBusyJournalResult(harness, key);
    await expectRetryAfterNow(harness);
  });

  it('second review busy: a different second seat available falls through with no delay', async () => {
    // The busy seat is asked under its last retry key, so the busy result
    // spends it: the seat choice then names the other second-review seat,
    // which has not been busy, and the run is not delayed.
    const harness = await acceptingSecondReviewHarness(3, { seededBusyKeys: BUSY_UNTIL_LAST_RETRY });
    const key = reviewKey(1, SECOND_REVIEW_SEAT_RETRY_LIMIT);

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    await expectBusyJournalResult(harness, key);
    await expectRetryWithoutDelay(harness);
    expect(reviewerModelsOf(harness)).toEqual(['review-model-2']);
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    expect(reviewerModelsOf(harness)).toEqual(['review-model-2', 'review-model-3']);
  });

  it('second review busy: an unreadable journal keeps the backoff', async () => {
    const harness = await acceptingSecondReviewHarness(2, { failJournalAfterRequest: true });
    const key = reviewKey(1);

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    await expectBusyJournalResult(harness, key);
    await expectRetryAfterNow(harness);
  });

  it('second review busy: no other second seat keeps the backoff', async () => {
    // The same busy seat, but the plan has no other second-review seat to
    // take over: the seat choice names no seat and the backoff applies.
    const harness = await acceptingSecondReviewHarness(2, { seededBusyKeys: BUSY_UNTIL_LAST_RETRY });
    const key = reviewKey(1, SECOND_REVIEW_SEAT_RETRY_LIMIT);

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    await expectBusyJournalResult(harness, key);
    await expectRetryAfterNow(harness);
  });

  it('first review busy: the PF7 fall-through still has no backoff', async () => {
    const harness = await makeHarness(2);
    await conduct(harness, 'code-review');
    const key = reviewKey(0);

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
    await expectBusyJournalResult(harness, key);
    await expectRetryWithoutDelay(harness);
  });
});
