import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunFacts } from '../lane-run-decider.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = '0123456789ab';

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

function record(round: 0 | 1 | 2): LaneRunRecord {
  const result = LaneRun.create({
    ...BASE_RECORD,
    round,
    attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'].slice(0, round + 1),
    cursors: { 'first-pass': 0, fix: round === 0 ? null : 0, review: null },
  });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function attemptFact(round: 0 | 1 | 2): NonNullable<LaneRunFacts['attempt']> {
  return {
    attemptId: `attempt-example-${round + 1}`,
    round,
    seatIndex: 0,
    phase: 'collected',
    stopReason: 'none',
    deadlineIso: null,
    stopsIssued: 0,
    dispatchResult: 'started',
    collection: { commits: 1, manifest: 'sealed', headUnchanged: false },
  };
}

function baseFacts(overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'gating',
    halted: false,
    stopMode: null,
    stopRequestedAtIso: null,
    stopGraceMinutes: 45,
    pendingIntent: null,
    admission: 'admitted',
    costCeilingReached: false,
    implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 1 },
    roundSeatIndexes: [],
    attempt: attemptFact(0),
    head12: HEAD,
    acceptedHead12: null,
    gate: 'pending',
    gateCongestion: null,
    gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none',
    premergePost: 'none',
    mergeEnqueue: 'none',
    acceptance: 'none',
    acceptanceRetry: null,
    ci: 'pending',
    pr: null,
    refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true },
    ...overrides,
  };
}

function gateKey(round: 0 | 1 | 2): string {
  return `${RUN_ID}/r${round}/gate/0@${HEAD}`;
}

function gateIntent(round: 0 | 1 | 2): NonNullable<LaneRunFacts['pendingIntent']> {
  return { key: gateKey(round), step: 'gate', reconciliation: 'unread' };
}

const failedReview = { verdict: 'failed', seatIndex: 1, retries: 0 } as const;

describe('lane run decider: a conclusive failed review makes a gate fail fast at every round', () => {
  it('abandons a gate at round 2 when a conclusive failed review parks the run', () => {
    const rec = record(2);
    const pending = baseFacts({
      attempt: attemptFact(2),
      pendingIntent: gateIntent(2),
      briefCheck: failedReview,
    });

    expect(nextLaneRunAction(rec, pending, NOW)).toEqual({
      kind: 'abandon-gate',
      key: gateKey(2),
      cause: 'review-failed',
    });

    const afterAbandon = baseFacts({
      attempt: attemptFact(2),
      gate: 'unknown',
      gateUnknown: { retry: 0, operatorAbandoned: false },
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, afterAbandon, NOW)).toEqual({
      kind: 'park',
      reason: 'blocker-after-round-2',
      qualifier: null,
      parkedFrom: 'gating',
    });
  });

  it('from gating, a failure at round 2 always parks, with or without a seat escalation or a CI fix round', () => {
    const rec = record(2);
    const flagSets: readonly Partial<LaneRunFacts>[] = [
      {},
      { seatEscalated: true },
      { ciFixRound: true },
      { seatEscalated: true, ciFixRound: true },
    ];
    for (const flags of flagSets) {
      const failed = baseFacts({
        attempt: attemptFact(2),
        gate: 'unknown',
        gateUnknown: { retry: 0, operatorAbandoned: false },
        briefCheck: failedReview,
        ...flags,
      });
      expect(nextLaneRunAction(rec, failed, NOW), JSON.stringify(flags)).toEqual({
        kind: 'park',
        reason: 'blocker-after-round-2',
        qualifier: null,
        parkedFrom: 'gating',
      });
      // The same failed review at round 2 abandons a still-pending gate first.
      const pending = baseFacts({
        attempt: attemptFact(2),
        pendingIntent: gateIntent(2),
        briefCheck: failedReview,
        ...flags,
      });
      expect(nextLaneRunAction(rec, pending, NOW), JSON.stringify(flags)).toEqual({
        kind: 'abandon-gate',
        key: gateKey(2),
        cause: 'review-failed',
      });
    }
  });

  it('a round-1 run in the fixing state prepares a round-2 attempt only on a seat escalation or a CI fix round', () => {
    for (const specialRound of ['seatEscalated', 'ciFixRound'] as const) {
      const rec = record(1);
      const failed = baseFacts({
        attempt: attemptFact(1),
        gate: 'unknown',
        gateUnknown: { retry: 0, operatorAbandoned: false },
        briefCheck: failedReview,
      });
      expect(nextLaneRunAction(rec, failed, NOW)).toEqual({ kind: 'enter', to: 'fixing' });

      const fixing = baseFacts({
        state: 'fixing',
        attempt: attemptFact(1),
        implementerSeat: { ok: true, seatIndex: 1 },
        [specialRound]: true,
      });
      expect(nextLaneRunAction(rec, fixing, NOW)).toMatchObject({
        kind: 'act',
        step: 'prepare',
        round: 2,
      });
    }
  });

  it('never abandons a gate for a pending, unknown or no-receipt review', () => {
    const rec = record(2);
    for (const verdict of ['pending', 'unknown', 'no-receipt', 'none'] as const) {
      const facts = baseFacts({
        attempt: attemptFact(2),
        pendingIntent: gateIntent(2),
        briefCheck: { verdict, seatIndex: 1, retries: 0 },
      });
      expect(nextLaneRunAction(rec, facts, NOW)).toEqual({
        kind: 'reconcile',
        step: 'gate',
        key: gateKey(2),
      });
    }
  });

  it('keeps the round 0 and round 1 behaviour unchanged', () => {
    for (const round of [0, 1] as const) {
      const rec = record(round);
      const pending = baseFacts({
        attempt: attemptFact(round),
        pendingIntent: gateIntent(round),
        briefCheck: failedReview,
      });
      expect(nextLaneRunAction(rec, pending, NOW)).toEqual({
        kind: 'abandon-gate',
        key: gateKey(round),
        cause: 'review-failed',
      });

      const afterAbandon = baseFacts({
        attempt: attemptFact(round),
        gate: 'unknown',
        gateUnknown: { retry: 0, operatorAbandoned: false },
        briefCheck: failedReview,
      });
      expect(nextLaneRunAction(rec, afterAbandon, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    }
  });

  it('keeps a decided gate and a halted or stopping run on their own rules', () => {
    const rec = record(2);
    const passed = baseFacts({
      attempt: attemptFact(2),
      gate: 'passed',
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, passed, NOW)).toEqual({ kind: 'enter', to: 'brief-check' });

    const failedGate = baseFacts({
      attempt: attemptFact(2),
      gate: 'failed',
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, failedGate, NOW)).toEqual({
      kind: 'park',
      reason: 'blocker-after-round-2',
      qualifier: null,
      parkedFrom: 'gating',
    });

    const halted = baseFacts({
      attempt: attemptFact(2),
      halted: true,
      pendingIntent: gateIntent(2),
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, halted, NOW)).toEqual({ kind: 'wait', reason: 'halted' });

    const graceful = baseFacts({
      attempt: attemptFact(2),
      stopMode: 'graceful',
      pendingIntent: gateIntent(2),
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, graceful, NOW)).toEqual({
      kind: 'reconcile',
      step: 'gate',
      key: gateKey(2),
    });

    const forced = baseFacts({
      attempt: attemptFact(2),
      stopMode: 'force',
      pendingIntent: gateIntent(2),
      briefCheck: failedReview,
    });
    expect(nextLaneRunAction(rec, forced, NOW)).toEqual({
      kind: 'abandon-gate',
      key: gateKey(2),
    });
  });

  it('never produces a merge step from a failed review', () => {
    const rec = record(2);
    const decisions = [
      nextLaneRunAction(rec, baseFacts({
        attempt: attemptFact(2),
        pendingIntent: gateIntent(2),
        briefCheck: failedReview,
      }), NOW),
      nextLaneRunAction(rec, baseFacts({
        attempt: attemptFact(2),
        gate: 'passed',
        codeReview: failedReview,
      }), NOW),
    ];

    for (const decision of decisions) {
      expect(decision).not.toMatchObject({ kind: 'act', step: 'merge-enqueue' });
      expect(decision).not.toMatchObject({ kind: 'enter', to: 'opening-pr' });
      expect(decision).not.toMatchObject({ kind: 'enter', to: 'merging' });
    }
  });
});
