import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts, LaneRunSeatFact } from '../lane-run-decider.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const AFTER_RETRY = '2026-10-27T10:06:00.000Z';
const NEXT_RETRY = '2026-10-27T10:05:00.000Z';
const FIRST_BUSY_RECENT = '2026-10-27T09:59:00.000Z';
const FIRST_BUSY_ELAPSED = '2026-10-27T08:00:00.000Z';
const HEAD = '0123456789ab';
const SECOND_SEAT = { ok: true, seatIndex: 1 } as const;

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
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
  runPolicyRevision: 'policy-example-1',
};

function record(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function retryState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    step: 'code-review',
    head12: HEAD,
    count: 1,
    nextRetryAtIso: NEXT_RETRY,
    ...overrides,
  };
}

function withUncheckedRetry(retry: unknown): LaneRunRecord {
  return { ...record(), reviewTransportRetry: retry } as unknown as LaneRunRecord;
}

function attemptFact(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-1',
    round: 0,
    seatIndex: 0,
    phase: 'running',
    stopReason: 'none',
    deadlineIso: null,
    stopsIssued: 0,
    dispatchResult: 'started',
    collection: null,
    ...overrides,
  };
}

function baseFacts(overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'accepting',
    halted: false,
    stopMode: null,
    stopRequestedAtIso: null,
    stopGraceMinutes: 45,
    pendingIntent: null,
    admission: 'admitted',
    costCeilingReached: false,
    implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 },
    roundSeatIndexes: [],
    attempt: attemptFact(),
    head12: HEAD,
    acceptedHead12: null,
    gate: 'none',
    gateCongestion: null,
    gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none',
    premergePost: 'none',
    mergeEnqueue: 'none',
    acceptance: 'rejected',
    acceptanceRejection: 'second-review-required',
    acceptanceRetry: null,
    ci: 'pending',
    pr: null,
    refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true },
    ...overrides,
  };
}

function expectSecondReviewAct(decision: ReturnType<typeof nextLaneRunAction>): void {
  expect(decision).toMatchObject({
    kind: 'act',
    step: 'code-review',
    round: 0,
    seatIndex: 1,
    head12: HEAD,
    retry: null,
  });
}

describe('lane run decider: second-review seat backoff', () => {
  it('second review: waits before nextRetryAtIso instead of requesting the seat again', () => {
    const rec = record({
      reviewTransportRetry: retryState({ firstBusyAtIso: FIRST_BUSY_RECENT }),
    });

    expect(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW)).toEqual({
      kind: 'wait',
      reason: 'review-seat-unavailable',
    });
  });

  it('second review: requests the seat once nextRetryAtIso has passed', () => {
    const rec = record({ reviewTransportRetry: retryState() });

    expectSecondReviewAct(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT }), AFTER_RETRY));
  });

  it('second review: the busy window parks review-seat-unavailable', () => {
    const rec = record({
      reviewTransportRetry: retryState({ firstBusyAtIso: FIRST_BUSY_ELAPSED }),
    });

    expect(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW)).toEqual({
      kind: 'park',
      reason: 'review-seat-unavailable',
      qualifier: null,
      parkedFrom: 'accepting',
    });
  });

  it('second review: a malformed retry record waits facts-inconsistent', () => {
    const malformed: unknown[] = [
      retryState({ count: -1 }),
      retryState({ count: 1.5 }),
      retryState({ count: undefined }),
      retryState({ nextRetryAtIso: 'not-a-time' }),
      retryState({ nextRetryAtIso: undefined }),
      retryState({ firstBusyAtIso: 42 }),
      retryState({ firstBusyAtIso: null }),
      retryState({ firstBusyAtIso: 'not-a-time' }),
      'not-a-record',
      [],
    ];

    for (const retry of malformed) {
      expect(nextLaneRunAction(withUncheckedRetry(retry), baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW)).toEqual({
        kind: 'wait',
        reason: 'facts-inconsistent',
      });
    }
  });

  it('second review: a spent seat parks second-review-unavailable ahead of the hold', () => {
    const rec = record({
      reviewTransportRetry: retryState({ firstBusyAtIso: FIRST_BUSY_RECENT }),
    });
    const spentSeats: readonly (LaneRunSeatFact | undefined)[] = [
      undefined,
      { ok: false },
      {} as LaneRunSeatFact,
    ];

    for (const secondReviewSeat of spentSeats) {
      expect(nextLaneRunAction(rec, baseFacts({ secondReviewSeat }), NOW)).toEqual({
        kind: 'park',
        reason: 'second-review-unavailable',
        qualifier: null,
        parkedFrom: 'accepting',
      });
    }
  });

  it('second review: a retry record for another head or step does not hold the request', () => {
    const otherStep = record({
      reviewTransportRetry: retryState({ step: 'brief-check' }),
    });
    const otherHead = record({
      reviewTransportRetry: retryState({ head12: 'ffffffffff01' }),
    });

    expectSecondReviewAct(nextLaneRunAction(otherStep, baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW));
    expectSecondReviewAct(nextLaneRunAction(otherHead, baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW));
  });

  it('second review: a reassess is not held by the seat backoff', () => {
    const rec = record({
      reviewTransportRetry: retryState({ firstBusyAtIso: FIRST_BUSY_RECENT }),
    });

    expect(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT, secondReviewReassess: 1 }), NOW)).toMatchObject({
      kind: 'act',
      step: 'accept',
      retry: 1,
    });
  });

  it('second review: no retry record requests the seat at once', () => {
    expectSecondReviewAct(nextLaneRunAction(record(), baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW));
  });

  it('second review: an absent firstBusyAtIso skips only the window park', () => {
    const rec = record({ reviewTransportRetry: retryState() });

    expect(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT }), NOW)).toEqual({
      kind: 'wait',
      reason: 'review-seat-unavailable',
    });
    expectSecondReviewAct(nextLaneRunAction(rec, baseFacts({ secondReviewSeat: SECOND_SEAT }), AFTER_RETRY));
  });
});
