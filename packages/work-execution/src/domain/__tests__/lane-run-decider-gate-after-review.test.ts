import { describe, expect, it } from 'vitest';

import { laneRunConductEntry, laneRunResultEntry, laneRunFixRoundGateDriven } from '../lane-run-step-facts.js';
import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunDecision, LaneRunFacts } from '../lane-run-decider.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = '0123456789ab';
const GATE_KEY = `${RUN_ID}/r0/gate/0@${HEAD}`;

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

function attemptFact(): NonNullable<LaneRunFacts['attempt']> {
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
    acceptance: 'none',
    acceptanceRetry: null,
    ci: 'pending',
    pr: null,
    refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true },
    ...overrides,
  };
}

function gateIntent(
  reconciliation: 'unread' | 'ambiguous' = 'unread',
  key: string = GATE_KEY,
): NonNullable<LaneRunFacts['pendingIntent']> {
  return { key, step: 'gate', reconciliation };
}

const ABANDON_ON_REVIEW: LaneRunDecision = { kind: 'abandon-gate', key: GATE_KEY, cause: 'review-failed' };
const failed = { verdict: 'failed', seatIndex: 0, retries: 0 } as const;
const passed = { verdict: 'passed', seatIndex: 0, retries: 0 } as const;
const pending = { verdict: 'pending', seatIndex: 0, retries: 0 } as const;
const unknown = { verdict: 'unknown', seatIndex: 0, retries: 0 } as const;

describe('lane run decider: a failed review abandons the pending gate (GAR1)', () => {
  it('review FAIL over an unread gate abandons it', () => {
    const facts = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual(ABANDON_ON_REVIEW);
  });

  it('after the abandon the run enters fixing with no gate retry', () => {
    const facts = baseFacts({ pendingIntent: null, gate: 'unknown', gateUnknown: { retry: 0, operatorAbandoned: false }, briefCheck: failed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
  });

  it('a restart before the abandon repeats the same decision, and after it the same enter (one fix round)', () => {
    const rec = record();
    const before = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(rec, before, NOW)).toEqual(ABANDON_ON_REVIEW);
    const after = baseFacts({ pendingIntent: null, gate: 'unknown', briefCheck: failed });
    expect(nextLaneRunAction(rec, after, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    // Already fixing: the fixing rules, not another enter, decide.
    const fixing = baseFacts({ state: 'fixing', pendingIntent: null, gate: 'unknown', briefCheck: failed });
    expect(nextLaneRunAction(rec, fixing, NOW)).not.toEqual({ kind: 'enter', to: 'fixing' });
  });

  it('review FAIL over an ambiguous gate intent abandons it instead of retrying the gate', () => {
    const facts = baseFacts({ pendingIntent: gateIntent('ambiguous'), gate: 'unknown', briefCheck: failed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual(ABANDON_ON_REVIEW);
  });

  it('an ambiguous gate intent without a failed review still retries', () => {
    const facts = baseFacts({ pendingIntent: gateIntent('ambiguous'), gate: 'unknown', briefCheck: pending });
    expect(nextLaneRunAction(record(), facts, NOW)).toMatchObject({ kind: 'act', step: 'gate' });
  });

  it('review PASS keeps reconciling the gate', () => {
    const facts = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: passed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'reconcile', step: 'gate', key: GATE_KEY });
  });

  it('review pending keeps reconciling the gate', () => {
    const facts = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: pending });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'reconcile', step: 'gate', key: GATE_KEY });
  });

  it('review unknown keeps reconciling the gate', () => {
    const facts = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: unknown });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'reconcile', step: 'gate', key: GATE_KEY });
  });

  it('a failed review in round 2 abandons the gate like rounds 0 and 1 (the park follows through afterFailure)', () => {
    const facts = baseFacts({ pendingIntent: gateIntent(), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(record({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'], cursors: { 'first-pass': 0, fix: 0, review: null } }), facts, NOW)).toEqual(ABANDON_ON_REVIEW);
  });

  it('a passed gate with a failed review still goes through the review step to fixing', () => {
    const facts = baseFacts({ gate: 'passed', briefCheck: failed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'enter', to: 'brief-check' });
  });

  it('a failed gate still takes its own path', () => {
    const facts = baseFacts({ gate: 'failed', gateFailed: { retry: 1, failedCount: 2 }, briefCheck: passed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
  });

  it('a halt or a stop is not overridden by the review abandon', () => {
    const halted = baseFacts({ halted: true, pendingIntent: gateIntent(), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(record(), halted, NOW)).not.toEqual(ABANDON_ON_REVIEW);
    const graceful = baseFacts({ stopMode: 'graceful', pendingIntent: gateIntent(), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(record(), graceful, NOW)).not.toEqual(ABANDON_ON_REVIEW);
  });

  it('a gate key of another head is inconsistent, never abandoned', () => {
    const otherKey = `${RUN_ID}/r0/gate/0@ba9876543210`;
    const facts = baseFacts({ pendingIntent: gateIntent('unread', otherKey), gate: 'pending', briefCheck: failed });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('never enters a merge-bound state from a pending gate', () => {
    for (const review of [failed, passed, pending, unknown]) {
      const facts = baseFacts({ pendingIntent: null, gate: 'pending', briefCheck: review, codeReview: review });
      const decision = nextLaneRunAction(record(), facts, NOW);
      expect(decision).not.toMatchObject({ kind: 'enter', to: 'accepting' });
      expect(decision).not.toMatchObject({ kind: 'enter', to: 'merging' });
    }
  });
});

describe('laneRunFixRoundGateDriven after a review-driven abandon (GAR1)', () => {
  const gateFail = [
    laneRunConductEntry('01JB0000000000000000000010', RUN_ID, 'gating', NOW),
    laneRunResultEntry('01JB0000000000000000000011', RUN_ID, GATE_KEY, 'completed', 'gate-failed', NOW),
    laneRunConductEntry('01JB0000000000000000000012', RUN_ID, 'fixing', NOW),
  ];
  it('a gate failure drives the fix round', () => {
    expect(laneRunFixRoundGateDriven(gateFail, RUN_ID)).toBe(true);
  });
  it('a gate abandoned for a failed review does not', () => {
    const entries = [
      gateFail[0]!,
      laneRunResultEntry('01JB0000000000000000000011', RUN_ID, GATE_KEY, 'overtaken', 'gate-abandoned-on-review-fail', NOW),
      gateFail[2]!,
    ];
    expect(laneRunFixRoundGateDriven(entries, RUN_ID)).toBe(false);
  });
});

describe('a no-commit fix round after a review-driven abandon (GAR1)', () => {
  const collected = (): NonNullable<LaneRunFacts['attempt']> => ({
    ...attemptFact(),
    round: 1,
    phase: 'collected',
    collection: { headUnchanged: true, commits: 1, manifest: 'sealed' },
  } as NonNullable<LaneRunFacts['attempt']>);
  const journal = (result: 'gate-failed' | 'gate-abandoned-on-review-fail') => [
    laneRunConductEntry('01JB0000000000000000000020', RUN_ID, 'gating', NOW),
    laneRunResultEntry('01JB0000000000000000000021', RUN_ID, GATE_KEY, result === 'gate-failed' ? 'completed' : 'overtaken', result, NOW),
    laneRunConductEntry('01JB0000000000000000000022', RUN_ID, 'fixing', NOW),
  ];
  const decideFor = (result: 'gate-failed' | 'gate-abandoned-on-review-fail') => {
    const facts = baseFacts({
      state: 'collecting',
      attempt: collected(),
      fixRoundGateDriven: laneRunFixRoundGateDriven(journal(result), RUN_ID),
      worktreeCleanForReGate: true,
      gateLatestRound: 0,
    });
    return nextLaneRunAction(record({}), facts, NOW);
  };

  it('after a review-driven abandon the unchanged head parks fix-no-progress', () => {
    expect(decideFor('gate-abandoned-on-review-fail')).toMatchObject({ kind: 'park', reason: 'fix-no-progress' });
  });

  it('after a real gate failure the same collection still gets its one re-gate', () => {
    expect(decideFor('gate-failed')).toEqual({ kind: 'enter', to: 'gating' });
  });
});

it('a .git folder that changed during a check parks before the fix round of a failed review', () => {
  const facts = (gitFolderChanged: boolean) => baseFacts({
    state: 'gating', gate: 'unknown', codeReview: { ...passed, verdict: 'failed' },
    gateUnknown: { retry: 0, operatorAbandoned: false, refused: true, ...(gitFolderChanged ? { gitFolderChanged: true as const } : {}) },
  });
  expect(nextLaneRunAction(record(), facts(true), NOW)).toMatchObject({ kind: 'park', reason: 'gate-infrastructure', qualifier: null });
  expect(nextLaneRunAction(record(), facts(false), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
});

describe('lane run decider: a failed slow gate phase after the reviews passed (GATEPHASE)', () => {
  const rejected = (overrides: Partial<LaneRunFacts> = {}) =>
    baseFacts({ state: 'accepting', gate: 'passed', briefCheck: passed, codeReview: passed, acceptance: 'rejected', acceptanceRejection: 'slow-gate', ...overrides });
  const round2 = () =>
    record({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'], cursors: { 'first-pass': 0, fix: 0, review: null } });

  it('sends the run to a fix round, never towards the pull request or the merge', () => {
    const decision = nextLaneRunAction(record(), rejected(), NOW);
    expect(decision).toEqual({ kind: 'enter', to: 'fixing' });
  });

  it('parks at round 2, like any other gate failure', () => {
    expect(nextLaneRunAction(round2(), rejected(), NOW)).toMatchObject({ kind: 'park' });
  });

  it('re-runs the slow phase under an accept retry key when the facts say one is due (SLOWGATE)', () => {
    expect(nextLaneRunAction(record(), rejected({ slowGateRetry: 1 }), NOW)).toMatchObject({ kind: 'act', step: 'accept', retry: 1 });
  });

  it('retries a slow gate that gave no verdict (infrastructure) instead of parking ambiguous (SLOWGATE)', () => {
    const unknown = (overrides: Partial<LaneRunFacts> = {}) => rejected({ acceptanceRejection: 'slow-gate-infra', ...overrides });
    expect(nextLaneRunAction(record(), unknown({ slowGateRetry: 2 }), NOW)).toMatchObject({ kind: 'act', step: 'accept', retry: 2 });
    expect(nextLaneRunAction(record(), unknown(), NOW)).toMatchObject({ kind: 'park', reason: 'ambiguous' });
  });

  it('stop and halt win over a due slow-gate retry, after a failure and after an infrastructure answer (SLOWGATE)', () => {
    for (const hold of [{ stopMode: 'force' as const }, { stopMode: 'graceful' as const }, { halted: true }]) {
      const slow = nextLaneRunAction(record(), rejected({ slowGateRetry: 1, ...hold }), NOW);
      expect(slow).not.toMatchObject({ kind: 'act', step: 'accept' });
      const infra = nextLaneRunAction(record(), rejected({ acceptanceRejection: 'slow-gate-infra', slowGateRetry: 1, ...hold }), NOW);
      expect(infra).not.toMatchObject({ kind: 'act', step: 'accept' });
    }
  });

  it('ignores a retry ordinal that is not an integer from 1 to the retry cap, and never retries without an attempt (SLOWGATE)', () => {
    for (const slowGateRetry of [0, -1, 1.5, Number.NaN, 10_000, null, undefined]) {
      expect(nextLaneRunAction(record(), rejected({ slowGateRetry: slowGateRetry as number | null }), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    }
    expect(nextLaneRunAction(record(), rejected({ slowGateRetry: 1, attempt: null }), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
  });

  it('is not a pass: a passed phase-one gate alone never enters opening-pr or merging', () => {
    const decision = nextLaneRunAction(record(), rejected({ acceptance: 'none', acceptanceRejection: undefined }), NOW);
    expect(decision).toMatchObject({ kind: 'act', step: 'accept' });
  });
});

describe('lane run decider: an accept that ended unknown (AB-CB9H)', () => {
  const pending = (overrides: Partial<LaneRunFacts> = {}) =>
    baseFacts({
      state: 'accepting',
      gate: 'passed',
      briefCheck: passed,
      codeReview: passed,
      acceptance: 'unknown',
      pendingIntent: { key: `${RUN_ID}/r0/accept/0@${HEAD}`, step: 'accept', reconciliation: 'ambiguous' } as LaneRunFacts['pendingIntent'],
      ...overrides,
    });

  it('starts a new acceptance under the next key when one is due, and parks ambiguous otherwise', () => {
    expect(nextLaneRunAction(record(), pending({ acceptUnknownRetry: 1 }), NOW)).toMatchObject({ kind: 'act', step: 'accept', retry: 1 });
    expect(nextLaneRunAction(record(), pending(), NOW)).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'accept' });
    for (const acceptUnknownRetry of [0, -1, 1.5, Number.NaN, 10_000, null]) {
      expect(nextLaneRunAction(record(), pending({ acceptUnknownRetry }), NOW)).toMatchObject({ kind: 'park', reason: 'ambiguous' });
    }
  });

  it('stop (force and graceful) and halt win over a due retry of an accept that ended unknown', () => {
    for (const hold of [{ stopMode: 'force' as const }, { stopMode: 'graceful' as const }, { halted: true }]) {
      const decision = nextLaneRunAction(record(), pending({ acceptUnknownRetry: 1, ...hold }), NOW);
      expect(decision).not.toMatchObject({ kind: 'act', step: 'accept' });
    }
    // The same facts without a hold do retry, so the rows above prove the hold and not a missing fact.
    expect(nextLaneRunAction(record(), pending({ acceptUnknownRetry: 1 }), NOW)).toMatchObject({ kind: 'act', step: 'accept', retry: 1 });
  });

  it('never retries while halted, or when the run is parked', () => {
    expect(nextLaneRunAction(record(), pending({ acceptUnknownRetry: 1, halted: true }), NOW)).not.toMatchObject({ kind: 'act', step: 'accept' });
    expect(nextLaneRunAction(record(), pending({ acceptUnknownRetry: 1, state: 'parked' }), NOW)).not.toMatchObject({ kind: 'act', step: 'accept' });
  });
});

