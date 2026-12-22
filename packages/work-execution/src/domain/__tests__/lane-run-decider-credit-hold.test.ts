// The credit hold: each step that can cost provider money waits, and only work that already runs is ended.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import { nextLaneRunAction, nextLaneRunActionUnderCreditHold } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts } from '../lane-run-decider.js';
import type { LaneRunRecord } from '../lane-run-records.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-20T12:00:00.000Z';
const HEAD = '0123456789ab';
const HALTED = { kind: 'wait', reason: 'halted' };

function record(overrides: { readonly round?: number; readonly [field: string]: unknown } = {}): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0,
    attemptIds: ['attempt-example-1', 'attempt-example-2'].slice(0, (overrides.round ?? 0) + 1),
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 3, runPolicyRevision: 'policy-example-1',
    ...overrides,
  });
  if (!result.success) throw new Error('fixture must be valid');
  return result.value.toRecord();
}

function attempt(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-1', round: 0, seatIndex: 0, phase: 'collected', stopReason: 'none',
    deadlineIso: null, stopsIssued: 0, dispatchResult: 'started',
    collection: { commits: 1, manifest: 'sealed', headUnchanged: false },
    ...overrides,
  };
}

const NO_REVIEW = { verdict: 'none', seatIndex: null, retries: 0 } as const;
const PASSED = { verdict: 'passed', seatIndex: 0, retries: 0 } as const;

function facts(over: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'ready', halted: true, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 1 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: attempt(), head12: HEAD, acceptedHead12: HEAD,
    gate: 'none', gateCongestion: null, gateUnknown: null, briefCheck: NO_REVIEW, codeReview: NO_REVIEW,
    preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none', acceptance: 'none', acceptanceRetry: null,
    ci: 'pending', pr: null, refusedStep: null, merge: { oneWayDoor: false, policyGrant: true },
    ...over,
  };
}

const OPEN_PR = { state: 'open', head12: HEAD, containsLaneHead: true } as const;
const prepared = attempt({ phase: 'prepared', dispatchResult: 'none', collection: null });
const stoppedSeat = attempt({ phase: 'cancelled', stopReason: 'timeout', collection: null });

describe('nextLaneRunActionUnderCreditHold', () => {
  it.each([
    ['a prepared first attempt', 'dispatch', { state: 'ready', attempt: prepared }],
    ['a new attempt', 'prepare', { state: 'ready', attempt: null }],
    ['the next seat after a stopped one', 'prepare', { state: 'seat-failed', attempt: stoppedSeat }],
    ['a dispatch that never started, tried again', 'dispatch', { state: 'seat-failed', attempt: { ...prepared, dispatchResult: 'not-started' } }],
    ['a gate', 'gate', { state: 'gating' }],
    ['a brief check', 'brief-check', { state: 'brief-check', gate: 'passed' }],
    ['a code review', 'code-review', { state: 'code-review', gate: 'passed', briefCheck: PASSED }],
  ] as const)('%s waits, and starts without the hold', (_name, step, over) => {
    const held = facts(over as Partial<LaneRunFacts>);
    expect(nextLaneRunAction(record(), { ...held, halted: false }, NOW)).toMatchObject({ kind: 'act', step });
    expect(nextLaneRunActionUnderCreditHold(record(), held, NOW)).toEqual(HALTED);
  });

  it('a fix round waits, and starts without the hold', () => {
    const fixing = facts({ state: 'fixing' });
    expect(nextLaneRunAction(record(), { ...fixing, halted: false }, NOW)).toMatchObject({ kind: 'act', step: 'prepare', round: 1 });
    expect(nextLaneRunActionUnderCreditHold(record(), fixing, NOW)).toEqual(HALTED);
  });

  it('a pre-merge review waits, and starts without the hold', () => {
    const merging = facts({ state: 'merging', gate: 'passed', briefCheck: PASSED, codeReview: PASSED, acceptance: 'accepted', ci: 'passed', pr: OPEN_PR });
    expect(nextLaneRunAction(record({ prNumber: 7 }), { ...merging, halted: false }, NOW)).toMatchObject({ kind: 'act', step: 'pre-merge' });
    expect(nextLaneRunActionUnderCreditHold(record({ prNumber: 7 }), merging, NOW)).toEqual(HALTED);
  });

  it('a run parked by an earlier halt stays parked', () => {
    const parked = record({ parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null }, parkCount: 1 });
    const over = facts({ state: 'parked' });
    expect(nextLaneRunAction(parked, { ...over, halted: false }, NOW)).toEqual({ kind: 'enter', to: 'gating' });
    expect(nextLaneRunActionUnderCreditHold(parked, over, NOW)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a dispatch without a recorded result is looked up, never sent again', () => {
    const key = `${RUN_ID}/r0/dispatch/0#1`;
    const over = facts({ attempt: prepared, pendingIntent: { step: 'dispatch', key, reconciliation: 'unread' } });
    expect(nextLaneRunActionUnderCreditHold(record(), over, NOW)).toEqual({ kind: 'reconcile', step: 'dispatch', key });
  });

  it('an acceptance that waits for its suites is not finished under a hold or a halt, and is without one', () => {
    const key = `${RUN_ID}/r0/accept/0@${HEAD}`;
    const over = facts({ state: 'accepting', gate: 'passed', briefCheck: PASSED, codeReview: PASSED, pendingIntent: { step: 'accept', key, reconciliation: 'unread' } });
    expect(nextLaneRunAction(record(), { ...over, halted: false }, NOW)).toEqual({ kind: 'reconcile', step: 'accept', key });
    expect(nextLaneRunActionUnderCreditHold(record(), over, NOW)).toEqual(HALTED);
    expect(nextLaneRunAction(record(), over, NOW)).toEqual(HALTED);
  });

  it.each(['ready', 'seat-failed', 'fixing'] as const)('a started attempt found in %s is watched again', (state) => {
    const round = state === 'fixing' ? 1 : 0;
    const over = facts({ state, attempt: attempt({ round, phase: 'running', collection: null }) });
    expect(nextLaneRunActionUnderCreditHold(record({ round }), over, NOW)).toEqual({ kind: 'enter', to: 'dispatching' });
    expect(nextLaneRunAction(record({ round }), over, NOW)).toEqual(HALTED);
  });

  it.each([
    ['its time limit', { deadlineIso: '2026-12-20T11:59:00.000Z' }],
    ['its no-progress limit', { fixNoProgress: true as const }],
  ])('a running attempt is stopped at %s', (_name, over) => {
    const running = facts({ state: 'running', attempt: attempt({ phase: 'running', collection: null, ...over }) });
    expect(nextLaneRunActionUnderCreditHold(record(), running, NOW)).toMatchObject({ kind: 'act', step: 'stop' });
  });

  it('an ended attempt is collected', () => {
    const ended = facts({ state: 'collecting', attempt: attempt({ phase: 'ended', collection: null }) });
    expect(nextLaneRunActionUnderCreditHold(record(), ended, NOW)).toMatchObject({ kind: 'act', step: 'collect' });
  });
});
