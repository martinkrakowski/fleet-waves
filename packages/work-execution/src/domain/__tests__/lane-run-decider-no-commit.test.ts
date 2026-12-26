import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunDecision, LaneRunFacts } from '../lane-run-decider.js';
import type { StopReasonValue } from '../value-objects/StopReason.vo.js';

const NOW = '2026-10-27T10:00:00.000Z';
const ENTER_SEAT_FAILED = { kind: 'enter', to: 'seat-failed' };

function record(round: number): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: 'run-01JB0000000000000000000000',
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round,
    attemptIds: ['attempt-example-1', 'attempt-example-2'].slice(0, round + 1),
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function attemptFact(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-1',
    round: 0,
    seatIndex: 0,
    phase: 'ended',
    stopReason: 'none',
    deadlineIso: null,
    stopsIssued: 0,
    dispatchResult: 'started',
    collection: null,
    ...overrides,
  };
}

function facts(overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'collecting',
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
    attempt: null,
    head12: null,
    acceptedHead12: null,
    gate: 'none',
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

function decide(round: number, input: LaneRunFacts): LaneRunDecision {
  return nextLaneRunAction(record(round), input, NOW);
}

describe('collecting an attempt that stopped with no-commit', () => {
  it('stop reason no-commit in collecting enters seat-failed', () => {
    const input = facts({ attempt: attemptFact({ stopReason: 'no-commit' }) });
    expect(decide(0, input)).toMatchObject(ENTER_SEAT_FAILED);
  });

  it('stop reason no-commit does not park fix-no-progress and does not re-gate', () => {
    const attempt = attemptFact({
      attemptId: 'attempt-example-2',
      round: 1,
      stopReason: 'no-commit',
      collection: { headUnchanged: true, commits: 1, manifest: 'sealed' },
    });
    expect(decide(1, facts({ attempt }))).toMatchObject(ENTER_SEAT_FAILED);
    const gateDriven = facts({ attempt, fixRoundGateDriven: true, worktreeCleanForReGate: true });
    expect(decide(1, gateDriven)).toMatchObject(ENTER_SEAT_FAILED);
  });

  it('a missing attempt in collecting waits facts-inconsistent', () => {
    expect(decide(0, facts({ attempt: null }))).toMatchObject({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('a stop reason other than no-commit with nothing collected still acts collect', () => {
    for (const value of ['none', 'unknown', '', 'No-Commit', 'length', '__proto__', 'constructor']) {
      const input = facts({ attempt: attemptFact({ stopReason: value as StopReasonValue }) });
      expect(decide(0, input), value).toMatchObject({ kind: 'act', step: 'collect' });
    }
  });

  it('a throwing stopReason read waits facts-inconsistent', () => {
    const attempt = attemptFact();
    Object.defineProperty(attempt, 'stopReason', {
      get(): never {
        throw new Error('unreadable');
      },
    });
    expect(decide(0, facts({ attempt }))).toMatchObject({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});
