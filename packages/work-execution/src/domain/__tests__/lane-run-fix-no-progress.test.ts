// CB42: a fix seat with no new commit by the cap is stopped and the round moves to the next fix seat;
// an exhausted fix chain parks `fix-seats-exhausted`; a resume with no seat left fails fast.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts } from '../lane-run-decider.js';
import { checkLaneRunResume } from '../lane-run-transitions.js';
import type { LaneRunParkRecord } from '../lane-run-records.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T12:00:00.000Z';

function record(round: number, parked: LaneRunParkRecord | null = null): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round,
    attemptIds: round >= 2 ? ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] : ['attempt-example-1', 'attempt-example-2'],
    prNumber: null,
    parked,
    parkCount: parked === null ? 0 : 1,
    lease: null,
    revision: 3,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) throw new Error('fixture must be valid');
  return result.value.toRecord();
}

function attemptFact(phase: LaneRunAttemptFact['phase'], overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-2', round: 1, seatIndex: 1, phase, stopReason: 'none',
    deadlineIso: '2026-12-16T13:30:00.000Z', stopsIssued: 0, dispatchResult: 'started', collection: null,
    ...overrides,
  };
}

function facts(state: LaneRunStateValue, over: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state, halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 2 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: attemptFact('running'), head12: null,
    acceptedHead12: null, gate: 'none', gateCongestion: null, gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none', acceptance: 'none', acceptanceRetry: null,
    ci: 'pending', pr: null, refusedStep: null, merge: { oneWayDoor: false, policyGrant: true },
    ...over,
  };
}

describe('CB42: a running fix attempt past the no-progress cap', () => {
  it('stops the attempt before its deadline when it recorded no new commit by the cap', () => {
    const decision = nextLaneRunAction(record(1), facts('running', { attempt: attemptFact('running', { fixNoProgress: true }) }), NOW);
    expect(decision).toMatchObject({ kind: 'act', step: 'stop', round: 1, seatIndex: 1 });
  });

  it('keeps waiting while the cap has not been reached, and when progress was made', () => {
    expect(nextLaneRunAction(record(1), facts('running'), NOW)).toEqual({ kind: 'wait', reason: 'lane-running' });
  });

  it('after the stop, the cancelled attempt re-enters seat-failed and the next seat prepares', () => {
    const enter = nextLaneRunAction(record(1), facts('running', { attempt: attemptFact('cancelled') }), NOW);
    expect(enter).toEqual({ kind: 'enter', to: 'seat-failed' });
    const next = nextLaneRunAction(record(1), facts('seat-failed', { attempt: attemptFact('cancelled') }), NOW);
    expect(next).toMatchObject({ kind: 'act', step: 'prepare', round: 1, seatIndex: 2 });
  });
});

describe('CB42: an exhausted fix chain parks fix-seats-exhausted, never seat-plan-exhausted', () => {
  it('parks fix-seats-exhausted from seat-failed in a fix round', () => {
    const decision = nextLaneRunAction(
      record(1),
      facts('seat-failed', { attempt: attemptFact('cancelled'), implementerSeat: { ok: false } }),
      NOW,
    );
    expect(decision).toEqual({ kind: 'park', reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'seat-failed' });
  });

  it('keeps seat-plan-exhausted for the first pass', () => {
    const decision = nextLaneRunAction(
      record(0),
      facts('seat-failed', { attempt: attemptFact('cancelled', { round: 0, seatIndex: 0 }), implementerSeat: { ok: false } }),
      NOW,
    );
    expect(decision).toMatchObject({ kind: 'park', reason: 'seat-plan-exhausted' });
  });

  it('parks fix-seats-exhausted when the escalation attempt ended without a result', () => {
    const decision = nextLaneRunAction(
      record(2),
      facts('fixing', { attempt: attemptFact('ended', { round: 2 }), seatEscalated: true }),
      NOW,
    );
    expect(decision).toMatchObject({ kind: 'park', reason: 'fix-seats-exhausted', parkedFrom: 'fixing' });
  });
});

describe('CB42: a resume with no seat left fails once with a clear reason', () => {
  const parkedFrom = (reason: LaneRunParkRecord['reason'], from: LaneRunStateValue): LaneRunParkRecord => ({
    reason, qualifier: null, parkedFrom: from, questionId: null, class: 'other',
  });

  it('refuses a fix-seats-exhausted park', () => {
    const parked = record(1, parkedFrom('fix-seats-exhausted', 'seat-failed'));
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: 3 }))
      .toEqual({ ok: false, reason: 'fix-seats-exhausted' });
  });

  it('refuses a seat-plan-exhausted park from seat-failed once the escalation seat is spent', () => {
    const parked = record(2, parkedFrom('seat-plan-exhausted', 'seat-failed'));
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: 3, seatEscalated: true }))
      .toEqual({ ok: false, reason: 'fix-seats-exhausted' });
  });

  it('refuses a seat-plan-exhausted park from fixing once the escalation seat is spent', () => {
    const parked = record(2, parkedFrom('seat-plan-exhausted', 'fixing'));
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: 3, seatEscalated: true }))
      .toEqual({ ok: false, reason: 'fix-seats-exhausted' });
  });

  it('resumes an escalation-seat-unavailable park back to fixing even though the run escalated', () => {
    const parked = record(2, parkedFrom('escalation-seat-unavailable', 'fixing'));
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: 3, seatEscalated: true }))
      .toEqual({ ok: true, to: 'fixing' });
  });

  it('still resumes a seat-plan-exhausted park that has not escalated', () => {
    const parked = record(2, parkedFrom('seat-plan-exhausted', 'seat-failed'));
    expect(checkLaneRunResume({ record: parked, state: 'parked', stopMode: null, expectedRevision: 3 }))
      .toEqual({ ok: true, to: 'seat-failed' });
  });

  it('parks seat-plan-exhausted (resumable) when the fix seat block is transient rather than genuinely exhausted', () => {
    const decision = nextLaneRunAction(
      record(1),
      facts('seat-failed', {
        attempt: attemptFact('cancelled'),
        implementerSeat: { ok: false, transient: true },
      }),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'park',
      reason: 'seat-plan-exhausted',
      qualifier: null,
      parkedFrom: 'seat-failed',
    });
    expect(
      checkLaneRunResume({
        record: record(1, parkedFrom('seat-plan-exhausted', 'seat-failed')),
        state: 'parked',
        stopMode: null,
        expectedRevision: 3,
      }),
    ).toEqual({ ok: true, to: 'seat-failed' });
  });
});
