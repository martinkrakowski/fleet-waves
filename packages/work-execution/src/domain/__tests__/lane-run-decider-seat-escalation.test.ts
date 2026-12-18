// R7b: an escalated run in `fixing` parks `fix-seats-exhausted` when its escalation attempt ended without a result.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts } from '../lane-run-decider.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-09T12:00:00.000Z';
const SEAT_PLAN_EXHAUSTED = { kind: 'park', reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'fixing' };
const PRIOR_NOT_ENDED = { kind: 'wait', reason: 'prior-not-ended' };
const FACTS_INCONSISTENT = { kind: 'wait', reason: 'facts-inconsistent' };

function record(round = 2): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round,
    attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'],
    prNumber: null,
    parked: null,
    parkCount: 1,
    lease: null,
    revision: 3,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) throw new Error('fixture must be valid');
  return result.value.toRecord();
}

function attemptFact(phase: LaneRunAttemptFact['phase'], overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-3', round: 2, seatIndex: 1, phase, stopReason: 'none',
    deadlineIso: null, stopsIssued: 0, dispatchResult: 'started', collection: null,
    ...overrides,
  };
}

const ENDED = attemptFact('ended');

function facts(over: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'fixing', halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 1 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: ENDED, head12: null, acceptedHead12: null,
    gate: 'none', gateCongestion: null, gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none', acceptance: 'none', acceptanceRetry: null,
    ci: 'pending', pr: null, refusedStep: null, merge: { oneWayDoor: false, policyGrant: true },
    seatEscalated: true,
    ...over,
  };
}

describe('nextLaneRunAction: a seat-escalated fixing run with an ended attempt', () => {
  it('parks fix-seats-exhausted when seat-escalated in fixing with an ended attempt', () => {
    expect(nextLaneRunAction(record(), facts({ attempt: ENDED }), NOW)).toEqual(SEAT_PLAN_EXHAUSTED);
  });

  it('parks the resumable escalation-seat-unavailable when the escalation seat is barred or unconfigured', () => {
    const collected = attemptFact('collected', { collection: { commits: 1, manifest: 'sealed', headUnchanged: true } });
    expect(nextLaneRunAction(record(), facts({ attempt: collected, implementerSeat: { ok: false, escalation: true } }), NOW)).toEqual({
      kind: 'park', reason: 'escalation-seat-unavailable', qualifier: null, parkedFrom: 'fixing',
    });
    // A plain missing seat still parks stop-only.
    expect(nextLaneRunAction(record(), facts({ attempt: collected, implementerSeat: { ok: false } }), NOW)).toEqual(SEAT_PLAN_EXHAUSTED);
  });

  it('keeps the non-park decision for collected and cancelled attempts', () => {
    const collected = nextLaneRunAction(record(), facts({
      attempt: attemptFact('collected', { collection: { commits: 1, manifest: 'sealed', headUnchanged: true } }),
    }), NOW);
    const cancelled = nextLaneRunAction(record(), facts({ attempt: attemptFact('cancelled') }), NOW);
    expect(collected).toMatchObject({ kind: 'act', step: 'prepare', round: 2, seatIndex: 1 });
    expect(cancelled).toEqual(collected);
  });

  it('still waits prior-not-ended for a live attempt, and for an ended one without the escalation flag', () => {
    for (const phase of ['running', 'blocked'] as const) {
      expect(nextLaneRunAction(record(), facts({ attempt: attemptFact(phase, { dispatchResult: 'none' }) }), NOW)).toEqual(PRIOR_NOT_ENDED);
    }
    const round1Ended = attemptFact('ended', { round: 1 });
    expect(nextLaneRunAction(record(1), facts({ attempt: round1Ended, seatEscalated: undefined }), NOW)).toEqual(PRIOR_NOT_ENDED);
  });

  it('fails closed to facts-inconsistent on malformed or hostile input, never throws', () => {
    const throwingRecord = record();
    Object.defineProperty(throwingRecord, 'round', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('record getter ran');
      },
    });
    expect(nextLaneRunAction(throwingRecord, facts(), NOW)).toEqual(FACTS_INCONSISTENT);

    const throwingFacts = facts();
    Object.defineProperty(throwingFacts, 'seatEscalated', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('facts getter ran');
      },
    });
    expect(nextLaneRunAction(record(), throwingFacts, NOW)).toEqual(FACTS_INCONSISTENT);

    for (const nowIso of ['not-a-date', '', undefined, 42, Symbol('clock')]) {
      expect(nextLaneRunAction(record(), facts(), nowIso as never)).toEqual(FACTS_INCONSISTENT);
    }

    expect(nextLaneRunAction(record(), facts({ attempt: null }), NOW)).toEqual(FACTS_INCONSISTENT);
    expect(nextLaneRunAction(record(), facts({ state: 'not-a-state' as LaneRunStateValue }), NOW)).toEqual(FACTS_INCONSISTENT);
    expect(nextLaneRunAction(undefined as never, facts(), NOW)).toEqual(FACTS_INCONSISTENT);
    expect(nextLaneRunAction(record(), null as never, NOW)).toEqual(FACTS_INCONSISTENT);
  });
});
