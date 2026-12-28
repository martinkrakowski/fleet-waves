import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { canEnterLaneRunState } from '../lane-run-transitions.js';
import { LANE_RUN_MAX_RETRY } from '../lane-run-keys.js';
import {
  GATE_CONGESTION_BACKOFF_MS,
  GATE_CONGESTION_MAX_RETRIES,
  CI_UNKNOWN_MAX_READS,
  CI_UNKNOWN_MIN_WINDOW_MS,
  GATE_UNKNOWN_MAX_RETRIES,
  REVIEW_SEAT_UNAVAILABLE_MAX_PASSES,
  REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS,
  classifyGateCommandInfrastructureFailure,
  laneRunAttemptPhaseOf,
  evaluateGlobalLaneRunGuards,
  nextLaneRunAction,
  reviewTransportBusyBackoffMs,
  decideConductorReviewOutcome,
  sanitizeJournalDetail,
} from '../lane-run-decider.js';
import { laneRunFreshReviewFact } from '../lane-run-review-facts.js';
import { buildLaneRunStepKey } from '../lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type {
  LaneRunAttemptFact,
  LaneRunDecision,
  LaneRunFacts,
  LaneRunReviewFact,
} from '../lane-run-decider.js';
import { ATTEMPT_STATES } from '../value-objects/AttemptState.vo.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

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

const PARKED_BLOCKER = { reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'gating', questionId: null };
const PARKED_HALTED = { reason: 'halted', qualifier: null, parkedFrom: 'running', questionId: null };
const PARKED_UNCONFIRMED = { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null };

function record(overrides: Record<string, unknown>): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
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
    state: 'ready',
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

function decide(rec: LaneRunRecord, facts: LaneRunFacts, nowIso: string = NOW): LaneRunDecision {
  return nextLaneRunAction(rec, facts, nowIso);
}

function reviewFacts(
  kind: 'brief-check' | 'code-review',
  review: Partial<LaneRunReviewFact>,
  extra: Partial<LaneRunFacts> = {},
): LaneRunFacts {
  const value: LaneRunReviewFact = { verdict: 'none', seatIndex: null, retries: 0, ...review };
  return baseFacts({
    state: kind,
    head12: HEAD,
    ...(kind === 'brief-check' ? { briefCheck: value } : { codeReview: value }),
    ...extra,
  });
}

/** Every `enter` decision produced by the rule tests must be a legal transition (§3.2). */
const enterDecisions: Array<{
  from: LaneRunStateValue;
  to: LaneRunStateValue;
  parkedFrom: string | null;
  settledOpenPr: boolean;
}> = [];

function assertDecision(facts: LaneRunFacts, rec: LaneRunRecord, decision: LaneRunDecision, expected: LaneRunDecision): void {
  expect(decision).toEqual(expected);
  if (expected.kind === 'enter') {
    enterDecisions.push({
      from: facts.state,
      to: expected.to,
      parkedFrom: rec.parked === null ? null : rec.parked.parkedFrom,
      settledOpenPr:
        rec.parked !== null &&
        rec.parked.reason === 'ambiguous' &&
        rec.parked.qualifier === 'open-pr' &&
        rec.prNumber !== null,
    });
  }
}

describe('global rules', () => {
  it('G1: merged ends done', () => {
    expect(decide(record({}), baseFacts({ state: 'merged' }))).toEqual({ kind: 'done' });
    expect(decide(record({}), baseFacts({ state: 'stopped' }))).toEqual({ kind: 'done' });
  });

  it('G2: a parked-state mismatch is inconsistent', () => {
    expect(decide(record({}), baseFacts({ state: 'parked' }))).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    expect(decide(record({ parked: PARKED_BLOCKER, parkCount: 1 }), baseFacts({ state: 'ready' }))).toEqual({
      kind: 'wait', reason: 'facts-inconsistent',
    });
  });

  it('G3a: an unread intent reconciles first, in any state', () => {
    const facts = baseFacts({
      state: 'running',
      attempt: attemptFact(),
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'unread' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'reconcile', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}`,
    });
  });

  it('G3b: an ambiguous intent waits while parked', () => {
    const rec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'ambiguous' },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G3c: an ambiguous intent parks with its step as qualifier', () => {
    const facts = baseFacts({
      state: 'running',
      attempt: attemptFact(),
      pendingIntent: { key: `${RUN_ID}/r0/collect/0/a1`, step: 'collect', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'collect', parkedFrom: 'running',
    });
  });

  it('G3d: a landed merge ends merged, never stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'graceful',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
      attempt: attemptFact(),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });

    const otherHead = baseFacts({
      state: 'merging',
      stopMode: 'graceful',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false },
      attempt: attemptFact(),
    });
    assertDecision(otherHead, rec, decide(rec, otherHead), {
      kind: 'park', reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging',
    });
  });

  it('G4a: a force stop with nothing running enters stopped', () => {
    const rec = record({});
    const none = baseFacts({ state: 'running', stopMode: 'force', attempt: null });
    assertDecision(none, rec, decide(rec, none), { kind: 'enter', to: 'stopped' });
    const ended = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'ended' }) });
    assertDecision(ended, rec, decide(rec, ended), { kind: 'enter', to: 'stopped' });
  });

  it('G3a / G4a: a force stop over an unread premerge intent in merging enters stopped', () => {
    const rec = record({});
    const intent = { key: `${RUN_ID}/r0/premerge/0@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'force',
      head12: HEAD,
      acceptedHead12: HEAD,
      attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: intent,
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
  });

  it('G3a: a graceful stop over an unread premerge intent in merging still reconciles premerge', () => {
    const rec = record({});
    const intent = { key: `${RUN_ID}/r0/premerge/0@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'graceful',
      head12: HEAD,
      acceptedHead12: HEAD,
      attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: intent,
      preMergeReviewWired: false,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'premerge', key: intent.key });
  });

  it('G3a / G3d: a force stop over an unread premerge intent with a merged PR carrying the head enters merged', () => {
    const rec = record({});
    const intent = { key: `${RUN_ID}/r0/premerge/0@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'force',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
      attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: intent,
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3a: a halted run with a force stop and an unread premerge intent still parks halted', () => {
    const rec = record({});
    const intent = { key: `${RUN_ID}/r0/premerge/0@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'merging',
      halted: true,
      stopMode: 'force',
      head12: HEAD,
      acceptedHead12: HEAD,
      attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: intent,
    });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'merging',
    });
  });

  it('G4h: a halted park with a stop pending lifts by itself', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      halted: false,
      stopMode: 'force',
      attempt: attemptFact(),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'running' });
  });

  it('G4e: a never-dispatched prepared attempt is cancelled under its stop key', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'running',
      stopMode: 'force',
      attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'cancel',
      key: `${RUN_ID}/r0/stop/0`,
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      retry: null,
    });
  });

  it('G4f: a parked graceful stop reconciles a started prepared attempt, then enters stopped once ended', () => {
    const rec = record({ parked: PARKED_UNCONFIRMED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      stopMode: 'graceful',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });
    const ended = { ...facts, attempt: attemptFact({ phase: 'ended' }) };
    assertDecision(ended, rec, decide(rec, ended), { kind: 'enter', to: 'stopped' });
  });

  it('G4b: a halted parked run with a graceful stop and started prepared attempt waits parked', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      halted: true,
      stopMode: 'graceful',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G4j: a parked graceful stop with exhausted stopsIssued waits stop-unconfirmed (synthetic stopsIssued: 10)', () => {
    const rec = record({ parked: PARKED_UNCONFIRMED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      stopMode: 'graceful',
      attempt: attemptFact({ phase: 'prepared', stopsIssued: 10 }),
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'stop-unconfirmed' });
  });

  it('G4g: a graceful stop parks a started prepared attempt as ambiguous dispatch', () => {
    const facts = baseFacts({
      state: 'running',
      stopMode: 'graceful',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running',
    });
  });

  it('G4b: a halted parked run with a stop waits', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      halted: true,
      stopMode: 'force',
      attempt: attemptFact(),
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G4c: a halted run with a stop parks halted', () => {
    const facts = baseFacts({
      state: 'running',
      halted: true,
      stopMode: 'graceful',
      attempt: attemptFact(),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'running',
    });
  });

  it('G4j: a force stop reconciles a started prepared attempt first', () => {
    const facts = baseFacts({
      state: 'running',
      stopMode: 'force',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });

    const parkedRec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const parked = baseFacts({
      state: 'parked',
      stopMode: 'force',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(parkedRec, parked)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });
  });

  it('G4d: a force stop stops a dispatching, running or blocked attempt', () => {
    const rec = record({});
    const running = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(decide(rec, running)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const dispatching = baseFacts({
      state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'dispatching' }),
    });
    expect(decide(rec, dispatching)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const blocked = baseFacts({
      state: 'parked', stopMode: 'force', attempt: attemptFact({ phase: 'blocked' }),
    });
    const parkedRec = record({ parked: PARKED_UNCONFIRMED, parkCount: 1 });
    expect(decide(parkedRec, blocked)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('GD1: a graceful stop with no live attempt and no drain left enters stopped', () => {
    const rec = record({});
    const none = baseFacts({ state: 'brief-check', stopMode: 'graceful', attempt: null, head12: HEAD });
    assertDecision(none, rec, decide(rec, none), { kind: 'enter', to: 'stopped' });
    const ended = baseFacts({ state: 'code-review', stopMode: 'graceful', attempt: attemptFact({ phase: 'ended' }), head12: HEAD });
    assertDecision(ended, rec, decide(rec, ended), { kind: 'enter', to: 'stopped' });
  });

  it('GD2: a parked graceful-stop run whose attempt may still run stands', () => {
    const rec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const running = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact() });
    expect(decide(rec, running)).toEqual({ kind: 'wait', reason: 'parked' });
    const blocked = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact({ phase: 'blocked' }) });
    expect(decide(rec, blocked)).toEqual({ kind: 'wait', reason: 'parked' });
    const dispatching = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact({ phase: 'dispatching' }) });
    expect(decide(rec, dispatching)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('GD3: a live graceful-stop attempt outside the drain waits on the drain', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'fixing',
      stopMode: 'graceful',
      attempt: attemptFact(),
      stopRequestedAtIso: '2026-10-27T09:16:00.000Z',
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'stop-draining' });
  });

  it('GD4: inside the drain states the state rules still apply', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'collecting',
      stopMode: 'graceful',
      stopRequestedAtIso: '2026-10-27T09:16:00.000Z',
      attempt: attemptFact({ phase: 'collected', collection: null }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'collect', key: `${RUN_ID}/r0/collect/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('GD5: the drain substitutes for dispatch-pending and lane-running waits', () => {
    const rec = record({});
    const grace = { stopRequestedAtIso: '2026-10-27T09:16:00.000Z' };
    const running = baseFacts({ state: 'running', stopMode: 'graceful', attempt: attemptFact(), ...grace });
    expect(decide(rec, running)).toEqual({ kind: 'wait', reason: 'stop-draining' });
    const dispatching = baseFacts({ state: 'dispatching', stopMode: 'graceful', attempt: attemptFact({ phase: 'dispatching' }), ...grace });
    expect(decide(rec, dispatching)).toEqual({ kind: 'wait', reason: 'stop-draining' });
  });

  it('G5: parked waits', () => {
    const rec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    expect(decide(rec, baseFacts({ state: 'parked' }))).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G5: an owner-merge park enters merged once its PR merges containing the lane head', () => {
    const rec = record({ parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null }, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('R4c: an owner-merge park with its question recorded ends merged, because the merge answers it', () => {
    const rec = record({ parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: 'q-1' }, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: HEAD, containsLaneHead: true } });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3e: an owner-merge park with a stop recorded still ends merged, never stopped, once its PR merges (CT-2a Fable)', () => {
    const rec = record({ parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null }, parkCount: 1 });
    for (const stopMode of ['force', 'graceful'] as const) {
      const facts = baseFacts({
        state: 'parked',
        stopMode,
        attempt: attemptFact({ phase: 'collected' }),
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true },
      });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('G5: an owner-merge park waits when its merged PR does not contain the lane head', () => {
    const rec = record({ parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null }, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G3f: a branch-behind park enters merged once its PR merges containing the lane head', () => {
    const rec = record({ parked: { reason: 'branch-behind', qualifier: null, parkedFrom: 'merging', questionId: null }, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3f: an ambiguous open-pr park enters merged once its PR merges containing the lane head', () => {
    const rec = record({ parked: { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null }, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3f: a stop recorded on a parked ambiguous open-pr run still ends merged, never stopped, once its PR merges (CT-2a Fable)', () => {
    const rec = record({ parked: { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null }, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      stopMode: 'force',
      attempt: attemptFact({ phase: 'collected' }),
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3b0: a stop recorded after the resume adopted the PR wins over watching-ci (R4a)', () => {
    const parked = { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null } as const;
    const rec = record({ parked, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({
      state: 'parked',
      stopMode: 'force',
      attempt: attemptFact({ phase: 'collected' }),
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'enter', to: 'stopped' });
  });

  it('G6 (CB20): a halt with no stop pending waits instead of parking, in every live state', () => {
    for (const state of ['running', 'gating', 'fixing', 'opening-pr'] as const) {
      const facts = baseFacts({ state, halted: true, attempt: attemptFact() });
      expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
    }
  });

  it('G6 (CB20): watching-ci, merging and collecting (no intent) wait halted', () => {
    for (const state of ['watching-ci', 'merging', 'collecting'] as const) {
      const facts = baseFacts({ state, halted: true, head12: HEAD, acceptedHead12: HEAD, attempt: attemptFact({ phase: 'ended' }) });
      expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
    }
  });

  it('G6 (CB20): one run waits under the halt, then takes its normal decision once lifted, with one intent', () => {
    const base = { state: 'gating' as const, gate: 'none' as const, head12: HEAD, attempt: attemptFact() };
    expect(decide(record({}), baseFacts({ ...base, halted: true }))).toEqual({ kind: 'wait', reason: 'halted' });
    const lifted = decide(record({}), baseFacts({ ...base, halted: false }));
    expect(lifted).toMatchObject({ kind: 'act', step: 'gate' });
    // The act mints one key; a second decision over the same facts mints the same key (no duplicate intent).
    expect(decide(record({}), baseFacts({ ...base, halted: false }))).toEqual(lifted);
  });

  it('G3b (CB20): an ambiguous gate intent under a halt with no stop waits; with a stop it still parks', () => {
    const intent = { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate' as const, reconciliation: 'ambiguous' as const };
    const common = { state: 'gating' as const, head12: HEAD, attempt: attemptFact(), pendingIntent: intent, halted: true };
    expect(decide(record({}), baseFacts(common))).toEqual({ kind: 'wait', reason: 'halted' });
    const stopped = decide(record({}), baseFacts({ ...common, stopMode: 'graceful' }));
    expect(stopped).toMatchObject({ kind: 'park' });
  });

  it('G4b (CB20): an owner stop during a halt still parks halted', () => {
    const facts = baseFacts({ state: 'running', halted: true, stopMode: 'force', attempt: attemptFact() });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'running',
    });
  });

  it('G7: a head change re-enters gating', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: 'aaaaaaaaaaaa',
      pr: { state: 'open', head12: HEAD, containsLaneHead: true },
      attempt: attemptFact(),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'gating' });
  });

  it('G7b: a head-change state with a missing head is inconsistent', () => {
    const merging = baseFacts({ state: 'merging', head12: null, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: false } });
    expect(decide(record({}), merging)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    const pushing = baseFacts({ state: 'pushing', head12: HEAD, acceptedHead12: null, pr: { state: 'open', head12: HEAD, containsLaneHead: true } });
    expect(decide(record({}), pushing)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('G8: a refused state step parks step-refused', () => {
    const rec = record({});
    const facts = baseFacts({ state: 'gating', gate: 'none', head12: HEAD, attempt: attemptFact(), refusedStep: 'gate' });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('G8b: a refused prepare parks step-refused in ready, seat-failed and fixing', () => {
    for (const state of ['ready', 'seat-failed', 'fixing'] as const) {
      const rec = record({});
      const facts = baseFacts({ state, attempt: attemptFact(), refusedStep: 'prepare' });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'park', reason: 'step-refused', qualifier: 'prepare', parkedFrom: state,
      });
    }
  });

  describe('G8: a normalized fix-round collect refusal', () => {
    const collectRefused = (overrides: Partial<LaneRunFacts> = {}): LaneRunFacts =>
      baseFacts({
        state: 'collecting',
        attempt: attemptFact({ round: 1, phase: 'ended' }),
        refusedStep: 'collect',
        collectRefusalNormalized: true,
        worktreeCleanForCollectRetry: true,
        ...overrides,
      });
    const parkedCollect = {
      kind: 'park', reason: 'step-refused', qualifier: 'collect', parkedFrom: 'collecting',
    } as const;

    it('round 1 with a clean worktree enters fixing', () => {
      const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
      const facts = collectRefused();
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'fixing' });
    });

    it('round 2 with a clean worktree parks blocker-after-round-2', () => {
      const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
      const facts = collectRefused({ attempt: attemptFact({ round: 2, phase: 'ended' }) });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'collecting',
      });
    });

    it('round 0 with a clean worktree enters fixing', () => {
      const rec = record({});
      const facts = collectRefused({ attempt: attemptFact({ round: 0, phase: 'ended' }) });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'fixing' });
    });

    it('round-0 non-normalized collect refusal still parks step-refused collect', () => {
      const rec = record({});
      const facts = collectRefused({
        attempt: attemptFact({ round: 0, phase: 'ended' }),
        collectRefusalNormalized: false,
      });
      assertDecision(facts, rec, decide(rec, facts), parkedCollect);
    });

    it('round-0 normalized collect refusal with dirty worktree parks step-refused collect', () => {
      const rec = record({});
      for (const worktreeCleanForCollectRetry of [false, undefined]) {
        const facts = collectRefused({
          attempt: attemptFact({ round: 0, phase: 'ended' }),
          worktreeCleanForCollectRetry,
        });
        assertDecision(facts, rec, decide(rec, facts), parkedCollect);
      }
    });

    it('round >= 1 normalized collect refusal behaviour unchanged', () => {
      const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
      const facts = collectRefused({ collectRefusalNormalized: false });
      assertDecision(facts, rec, decide(rec, facts), parkedCollect);
      const normalized = collectRefused();
      assertDecision(normalized, rec, decide(rec, normalized), { kind: 'enter', to: 'fixing' });
    });

    it('normalized collect refusal at round 2 still parks blocker-after-round-2', () => {
      const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
      const facts = collectRefused({ attempt: attemptFact({ round: 2, phase: 'ended' }) });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'collecting',
      });
    });

    it('a non-normalized refusal parks step-refused collect', () => {
      const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
      for (const collectRefusalNormalized of [false, undefined]) {
        const facts = collectRefused({ collectRefusalNormalized });
        assertDecision(facts, rec, decide(rec, facts), parkedCollect);
      }
    });

    it('a dirty, unread or absent worktree fact parks step-refused collect', () => {
      const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
      for (const worktreeCleanForCollectRetry of [false, undefined]) {
        const facts = collectRefused({ worktreeCleanForCollectRetry });
        assertDecision(facts, rec, decide(rec, facts), parkedCollect);
      }
    });
  });

  describe('G8b: a refused fix-round prepare', () => {
    it('parks step-refused prepare in fixing from the prepare fact alone while the prior attempt is ended', () => {
      const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
      const facts = baseFacts({
        state: 'fixing',
        attempt: attemptFact({ round: 1, phase: 'ended' }),
        refusedStep: null,
        prepareRefusedAtFixRound: true,
      });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'park', reason: 'step-refused', qualifier: 'prepare', parkedFrom: 'fixing',
      });
    });

    it('does not park outside fixing on the prepare fact', () => {
      const facts = baseFacts({ state: 'ready', prepareRefusedAtFixRound: true });
      expect(decide(record({}), facts).kind).not.toBe('park');
    });
  });

  it('a pending unread intent wins over a stop request in either mode', () => {
    const intent = { key: `${RUN_ID}/r0/collect/0/a1`, step: 'collect' as const, reconciliation: 'unread' as const };
    for (const stopMode of ['force', 'graceful'] as const) {
      const facts = baseFacts({ state: 'running', stopMode, attempt: attemptFact(), pendingIntent: intent });
      expect(decide(record({}), facts)).toEqual({ kind: 'reconcile', step: 'collect', key: intent.key });
    }
  });

  it('a forced stop with nothing running wins over the halt', () => {
    const facts = baseFacts({ state: 'running', halted: true, stopMode: 'force', attempt: null });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'stopped' });
  });

  it('a cancel wins over the halt', () => {
    const facts = baseFacts({
      state: 'running', halted: true, stopMode: 'force', attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none' }),
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'cancel',
      key: `${RUN_ID}/r0/stop/0`,
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      retry: null,
    });
  });

  it('halted wins over every state rule (CB20: by waiting)', () => {
    const facts = baseFacts({ state: 'gating', halted: true, gate: 'none', head12: HEAD, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
  });
});

describe('ready state', () => {
  it('R1: cost ceiling parks', () => {
    const facts = baseFacts({ state: 'ready', costCeilingReached: true });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'cost-ceiling', qualifier: null, parkedFrom: 'ready',
    });
  });

  it('R2: prepares the first attempt', () => {
    const rec = record({ attemptIds: [] });
    const facts = baseFacts({ state: 'ready' });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r0/prepare/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('R2: dispatches a prepared round-0 attempt on its seat', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'ready',
      attempt: attemptFact({ seatIndex: 1, phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r0/dispatch/1/a1`, round: 0, seatIndex: 1, head12: null, retry: null,
    });
  });

  it('R2: parks when no seat is eligible', () => {
    const facts = baseFacts({ state: 'ready', implementerSeat: { ok: false } });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'ready',
    });
  });

  it('R2: a dispatch needs admission', () => {
    const facts = baseFacts({
      state: 'ready',
      admission: 'no-capacity',
      attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'admission' });
  });
});

describe('dispatching state', () => {
  it('D1: running enters running', () => {
    const facts = baseFacts({ state: 'dispatching', attempt: attemptFact() });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'running' });
  });

  it('D2: cancelled or a trigger stop enters seat-failed', () => {
    const cancelled = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'cancelled' }) });
    assertDecision(cancelled, record({}), decide(record({}), cancelled), { kind: 'enter', to: 'seat-failed' });
    const trigger = baseFacts({
      state: 'dispatching', attempt: attemptFact({ phase: 'ended', stopReason: 'rate-limited' }),
    });
    assertDecision(trigger, record({}), decide(record({}), trigger), { kind: 'enter', to: 'seat-failed' });
  });

  it('D3: ended or collected otherwise enters running', () => {
    const ended = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'ended' }) });
    assertDecision(ended, record({}), decide(record({}), ended), { kind: 'enter', to: 'running' });
    const collected = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'collected' }) });
    assertDecision(collected, record({}), decide(record({}), collected), { kind: 'enter', to: 'running' });
  });

  it('D4: blocked parks ambiguous dispatch', () => {
    const facts = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'blocked' }) });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'dispatching',
    });
  });

  it('D5: prepared or dispatching waits dispatch-pending', () => {
    const prepared = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'prepared' }) });
    expect(decide(record({}), prepared)).toEqual({ kind: 'wait', reason: 'dispatch-pending' });
    const dispatching = baseFacts({ state: 'dispatching', attempt: attemptFact({ phase: 'dispatching' }) });
    expect(decide(record({}), dispatching)).toEqual({ kind: 'wait', reason: 'dispatch-pending' });
  });
});

describe('running state', () => {
  it('U1: a trigger stop enters seat-failed', () => {
    const facts = baseFacts({ state: 'running', attempt: attemptFact({ phase: 'ended', stopReason: 'payment' }) });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'seat-failed' });
  });

  it('U2: ended or collected otherwise enters collecting', () => {
    const ended = baseFacts({ state: 'running', attempt: attemptFact({ phase: 'ended' }) });
    assertDecision(ended, record({}), decide(record({}), ended), { kind: 'enter', to: 'collecting' });
    const collected = baseFacts({ state: 'running', attempt: attemptFact({ phase: 'collected' }) });
    assertDecision(collected, record({}), decide(record({}), collected), { kind: 'enter', to: 'collecting' });
  });

  it('U3: cancelled enters seat-failed', () => {
    const facts = baseFacts({ state: 'running', attempt: attemptFact({ phase: 'cancelled' }) });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'seat-failed' });
  });

  it('U4: blocked parks ambiguous dispatch', () => {
    const facts = baseFacts({ state: 'running', attempt: attemptFact({ phase: 'blocked' }) });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running',
    });
  });

  it('U5: past the deadline stops, exhausted parks ambiguous stop', () => {
    const past = baseFacts({
      state: 'running',
      attempt: attemptFact({ deadlineIso: '2026-10-27T09:00:00.000Z' }),
    });
    expect(decide(record({}), past)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const exhausted = baseFacts({
      state: 'running',
      attempt: attemptFact({ deadlineIso: '2026-10-27T09:00:00.000Z', stopsIssued: 10 }),
    });
    assertDecision(exhausted, record({}), decide(record({}), exhausted), {
      kind: 'park', reason: 'ambiguous', qualifier: 'stop', parkedFrom: 'running',
    });
  });

  it('U6: otherwise waits lane-running', () => {
    const noDeadline = baseFacts({ state: 'running', attempt: attemptFact() });
    expect(decide(record({}), noDeadline)).toEqual({ kind: 'wait', reason: 'lane-running' });
    const future = baseFacts({
      state: 'running',
      attempt: attemptFact({ deadlineIso: '2026-10-27T11:00:00.000Z' }),
    });
    expect(decide(record({}), future)).toEqual({ kind: 'wait', reason: 'lane-running' });
  });
});

describe('seat-failed state', () => {
  it('F1: cost ceiling parks', () => {
    const facts = baseFacts({ state: 'seat-failed', costCeilingReached: true });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'cost-ceiling', qualifier: null, parkedFrom: 'seat-failed',
    });
  });

  it('F2: a prepared attempt for the record round dispatches', () => {
    const rec = record({});
    const facts = baseFacts({ state: 'seat-failed', attempt: attemptFact({ phase: 'prepared' }) });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r0/dispatch/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('F3: an unavailable seat parks', () => {
    const unavailable = baseFacts({ state: 'seat-failed', implementerSeat: { ok: false } });
    assertDecision(unavailable, record({}), decide(record({}), unavailable), {
      kind: 'park', reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'seat-failed',
    });
  });

  it('F3b: a chosen seat is prepared even when its index appears in roundSeatIndexes', () => {
    const used = baseFacts({
      state: 'seat-failed',
      implementerSeat: { ok: true, seatIndex: 0 },
      roundSeatIndexes: [0],
    });
    expect(decide(record({}), used)).toEqual({
      kind: 'act',
      step: 'prepare',
      key: `${RUN_ID}/r0/prepare/0/a2`,
      round: 0,
      seatIndex: 0,
      head12: null,
      retry: null,
    });
  });

  it('F4: otherwise prepares for the record round', () => {
    const facts = baseFacts({ state: 'seat-failed' });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r0/prepare/0/a2`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });
});

describe('collecting state', () => {
  it('C1: before collection, collects', () => {
    const facts = baseFacts({ state: 'collecting', attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'collect', key: `${RUN_ID}/r0/collect/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('C2: no commits enters seat-failed', () => {
    const facts = baseFacts({
      state: 'collecting', attempt: attemptFact({ collection: { headUnchanged: false, commits: 0, manifest: 'sealed' } }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'seat-failed' });
  });

  it('C3: a missing or mismatched manifest parks artifacts-unsealed', () => {
    const missing = baseFacts({
      state: 'collecting', attempt: attemptFact({ collection: { headUnchanged: false, commits: 1, manifest: 'missing' } }),
    });
    assertDecision(missing, record({}), decide(record({}), missing), {
      kind: 'park', reason: 'artifacts-unsealed', qualifier: null, parkedFrom: 'collecting',
    });
    const mismatch = baseFacts({
      state: 'collecting', attempt: attemptFact({ collection: { headUnchanged: false, commits: 1, manifest: 'mismatch' } }),
    });
    assertDecision(mismatch, record({}), decide(record({}), mismatch), {
      kind: 'park', reason: 'artifacts-unsealed', qualifier: null, parkedFrom: 'collecting',
    });
  });

  it('C4: sealed with commits enters gating', () => {
    const facts = baseFacts({
      state: 'collecting', attempt: attemptFact({ collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'gating' });
  });

  it('C4b: a fix attempt collected at its prior head parks fix-no-progress', () => {
    const facts = baseFacts({
      state: 'collecting', attempt: attemptFact({ collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'fix-no-progress', qualifier: null, parkedFrom: 'collecting',
    });
  });

  // GD1: a clean gate-driven fix round round >= 1 with no prior re-gate this
  // round enters gating once; every other shape keeps the park.
  it('GD1: a clean gate-driven fix round at round >= 1 re-gates once', () => {
    const facts = baseFacts({
      state: 'collecting',
      attempt: attemptFact({ round: 1, collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }),
      fixRoundGateDriven: true,
      worktreeCleanForReGate: true,
      gateLatestRound: null,
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'gating' });
  });

  it('GD1: an already re-gated round parks fix-no-progress (at most once per round)', () => {
    const facts = baseFacts({
      state: 'collecting',
      attempt: attemptFact({ round: 1, collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }),
      fixRoundGateDriven: true,
      worktreeCleanForReGate: true,
      gateLatestRound: 1,
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'fix-no-progress', qualifier: null, parkedFrom: 'collecting',
    });
  });

  it('GD1: a dirty worktree, a non-gate-driven round or round 0 parks fix-no-progress', () => {
    const base = {
      state: 'collecting' as const,
      attempt: attemptFact({ round: 1, collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }),
    };
    for (const extra of [
      { fixRoundGateDriven: true, worktreeCleanForReGate: false, gateLatestRound: null },
      { fixRoundGateDriven: false, worktreeCleanForReGate: true, gateLatestRound: null },
      { fixRoundGateDriven: true, worktreeCleanForReGate: true, gateLatestRound: null, attempt: attemptFact({ round: 0, collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }) },
      {}, // absent facts read as not gate-driven and not clean
    ]) {
      const facts = baseFacts({ ...base, ...extra });
      assertDecision(facts, record({}), decide(record({}), facts), {
        kind: 'park', reason: 'fix-no-progress', qualifier: null, parkedFrom: 'collecting',
      });
    }
  });

  // CB30: a no-op fix round at a green-gated head goes to one fresh review of the
  // failing kind instead of parking; a second no-op at the same head still parks.
  describe('CB30 fresh review after a no-op fix round', () => {
    // The fresh-review fact built from a real journal through the journal helper: brief-check
    // intents at the head in order ('failed' | 'fresh' pending), 'fixing' a conduct entry.
    const journalFresh = (steps: readonly ('failed' | 'fresh' | 'fixing')[]) => {
      const runId = 'run-01JB0000000000000000000000';
      const entries: ReturnType<typeof laneRunIntentEntry>[] = [];
      let id = 0;
      const nextId = (): string => '01JB' + String(id++).padStart(22, '0');
      let retry = 0;
      for (const step of steps) {
        if (step === 'fixing') {
          entries.push(laneRunConductEntry(nextId(), runId, 'fixing', NOW));
          continue;
        }
        const built = buildLaneRunStepKey({
          runId, round: 1, step: 'brief-check', seatIndex: 0, attemptOrdinal: null, head12: HEAD, retry: retry === 0 ? null : retry,
        });
        if (!built.ok) throw new Error('key');
        retry += 1;
        entries.push(laneRunIntentEntry(nextId(), runId, built.key, null, NOW));
        if (step === 'failed') entries.push(laneRunResultEntry(nextId(), runId, built.key, 'completed', 'review-failed', NOW));
      }
      const fact = laneRunFreshReviewFact(entries, runId, HEAD);
      if (fact === null) throw new Error('no fact');
      return fact;
    };
    const noOp = (overrides: Partial<LaneRunFacts> = {}): LaneRunFacts =>
      baseFacts({
        state: 'collecting',
        head12: HEAD,
        gate: 'passed',
        attempt: attemptFact({ round: 1, collection: { headUnchanged: true, commits: 1, manifest: 'sealed' } }),
        briefCheck: { verdict: 'failed', seatIndex: 0, retries: 0 },
        freshReview: { kind: 'brief-check', failedCount: 1, issued: false, used: false },
        ...overrides,
      });

    it('a green gate at an unchanged head requests one fresh review of the failing kind', () => {
      const facts = noOp();
      expect(decide(record({}), facts)).toMatchObject({
        kind: 'act', step: 'brief-check', round: 1, seatIndex: 0, head12: HEAD, retry: null,
      });
    });

    it('a failing code review is re-reviewed as a code review', () => {
      const facts = noOp({
        codeReview: { verdict: 'failed', seatIndex: 0, retries: 0 },
        freshReview: { kind: 'code-review', failedCount: 1, issued: false, used: false },
      });
      expect(decide(record({}), facts)).toMatchObject({ kind: 'act', step: 'code-review' });
    });

    it('a second no-op at the same head (a fresh review already failed there) parks fix-no-progress', () => {
      const facts = noOp({ freshReview: journalFresh(['failed', 'failed', 'fixing']), briefCheck: { verdict: 'failed', seatIndex: 0, retries: 1 } });
      expect(facts.freshReview).toMatchObject({ failedCount: 2, used: true });
      expect(decide(record({}), facts)).toMatchObject({ kind: 'park', reason: 'fix-no-progress' });
    });

    it('a fresh review already used at the head (it passed, a later no-op follows) parks fix-no-progress', () => {
      const facts = noOp({
        freshReview: { kind: 'brief-check', failedCount: 1, issued: false, used: true },
        briefCheck: { verdict: 'passed', seatIndex: 0, retries: 1 },
      });
      expect(decide(record({}), facts)).toMatchObject({ kind: 'park', reason: 'fix-no-progress' });
    });

    it('a red or missing gate keeps today\'s park', () => {
      for (const gate of ['failed', 'none', 'pending', 'unknown'] as const) {
        expect(decide(record({}), noOp({ gate }))).toMatchObject({ kind: 'park', reason: 'fix-no-progress' });
      }
    });

    it('a head with no failed review keeps today\'s park', () => {
      const facts = noOp();
      expect(decide(record({}), { ...facts, freshReview: undefined })).toMatchObject({ kind: 'park', reason: 'fix-no-progress' });
    });

    it('waits while the fresh review is pending and re-gates once it passes', () => {
      const issued = journalFresh(['failed', 'fresh']);
      expect(issued).toMatchObject({ issued: true, used: false });
      expect(decide(record({}), noOp({ freshReview: issued, briefCheck: { verdict: 'pending', seatIndex: 0, retries: 1 } })))
        .toMatchObject({ kind: 'wait', reason: 'review-pending' });
      // An unusable answer to the fresh review parks: the FAIL at this head is not handed to another seat.
      for (const chosen of [0, 2]) {
        expect(decide(record({}), noOp({
          freshReview: issued, reviewSeat: { ok: true, seatIndex: chosen },
          briefCheck: { verdict: 'unknown', seatIndex: 0, retries: 1, unusableAnswer: true },
        }))).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'brief-check' });
      }
      expect(decide(record({}), noOp({ freshReview: issued, briefCheck: { verdict: 'passed', seatIndex: 0, retries: 1 } })))
        .toEqual({ kind: 'enter', to: 'gating' });
    });

    it('a fresh review that fails again takes the ordinary failure path, not a second fresh review', () => {
      // The exact journal: the original brief-check failed, the fresh retry failed too.
      const freshReview = journalFresh(['failed', 'failed']);
      expect(freshReview).toEqual({ kind: 'brief-check', failedCount: 2, issued: true, used: false });
      const facts = noOp({ freshReview, briefCheck: { verdict: 'failed', seatIndex: 0, retries: 1 } });
      expect(decide(record({}), facts)).toEqual({ kind: 'enter', to: 'fixing' });
    });
  });

  it('GD1: an unsealed manifest parks artifacts-unsealed even on an unchanged head', () => {
    for (const manifest of ['missing', 'mismatch'] as const) {
      const facts = baseFacts({
        state: 'collecting',
        attempt: attemptFact({ round: 1, collection: { headUnchanged: true, commits: 1, manifest } }),
        fixRoundGateDriven: true,
        worktreeCleanForReGate: true,
        gateLatestRound: null,
      });
      assertDecision(facts, record({}), decide(record({}), facts), {
        kind: 'park', reason: 'artifacts-unsealed', qualifier: null, parkedFrom: 'collecting',
      });
    }
  });
});

describe('gating state', () => {
  it('T1: gate none acts gate', () => {
    const facts = baseFacts({ state: 'gating', head12: HEAD, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('T2: pending waits gate-pending', () => {
    const facts = baseFacts({ state: 'gating', gate: 'pending' });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'gate-pending' });
  });

  it('T3: an unknown gate within the automatic bound acts the gate under /retry<n+1>', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'unknown',
      head12: HEAD,
      attempt: attemptFact(),
      gateUnknown: { retry: 0, operatorAbandoned: false },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it('T3b: an unknown gate past the automatic bound parks ambiguous gate', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'unknown',
      head12: HEAD,
      attempt: attemptFact(),
      gateUnknown: { retry: GATE_UNKNOWN_MAX_RETRIES, operatorAbandoned: false },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('T3c: an operator-abandoned unknown gate retries again past the automatic bound', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'unknown',
      head12: HEAD,
      attempt: attemptFact(),
      gateUnknown: { retry: GATE_UNKNOWN_MAX_RETRIES, operatorAbandoned: true },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry2`, round: 0, seatIndex: 0, head12: HEAD, retry: 2,
    });
  });

  it('T3d: an unknown gate without its gateUnknown fact waits facts-inconsistent', () => {
    const facts = baseFacts({ state: 'gating', gate: 'unknown', head12: HEAD, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('T3e: an operator-abandoned unknown gate at the max retry parks ambiguous gate', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'unknown',
      head12: HEAD,
      attempt: attemptFact(),
      gateUnknown: { retry: LANE_RUN_MAX_RETRY, operatorAbandoned: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('T3f: an ambiguous gate pending intent acts the gate under /retry1 without parking', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'pending',
      head12: HEAD,
      attempt: attemptFact(),
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'ambiguous' },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it('T3g: an ambiguous gate pending intent already at retry 1 parks ambiguous gate', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'pending',
      head12: HEAD,
      attempt: attemptFact(),
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, step: 'gate', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('T3h: an ambiguous non-gate pending intent still parks with its step as qualifier', () => {
    const facts = baseFacts({
      state: 'collecting',
      pendingIntent: { key: `${RUN_ID}/r0/collect/0/a1`, step: 'collect', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'collect', parkedFrom: 'collecting',
    });
  });

  it('T3i: an ambiguous gate pending intent under a graceful stop parks ambiguous gate', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'pending',
      head12: HEAD,
      attempt: attemptFact(),
      stopMode: 'graceful',
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('T3j: an ambiguous gate pending intent under a halt waits halted (CB20)', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'pending',
      head12: HEAD,
      attempt: attemptFact(),
      halted: true,
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'ambiguous' },
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
  });

  it('T4: passed enters brief-check', () => {
    const facts = baseFacts({ state: 'gating', gate: 'passed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'brief-check' });
  });

  it('T5: failed enters fixing, after round 2 parks', () => {
    const failed = baseFacts({ state: 'gating', gate: 'failed' });
    assertDecision(failed, record({}), decide(record({}), failed), { kind: 'enter', to: 'fixing' });
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const roundTwo = baseFacts({ state: 'gating', gate: 'failed' });
    assertDecision(roundTwo, rec, decide(rec, roundTwo), {
      kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'gating',
    });
  });

  it('R7b: a seat-escalated fixing run prepares its fix in round 2 on the escalation seat; unescalated it parks blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const collected = attemptFact({ round: 2, seatIndex: 0, phase: 'collected', dispatchResult: 'started' });
    const escalated = baseFacts({
      state: 'fixing',
      attempt: collected,
      implementerSeat: { ok: true, seatIndex: 1 },
      seatEscalated: true,
    });
    assertDecision(escalated, rec, decide(rec, escalated), {
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r2/prepare/1/a4`, round: 2, seatIndex: 1, head12: null, retry: null,
    });
    for (const seatEscalated of [false, undefined]) {
      const plain = baseFacts({
        state: 'fixing',
        attempt: collected,
        implementerSeat: { ok: true, seatIndex: 1 },
        ...(seatEscalated === undefined ? {} : { seatEscalated }),
      });
      assertDecision(plain, rec, decide(rec, plain), {
        kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'fixing',
      });
    }
  });

  it('R7b: a seat-escalated fixing run with no escalation seat parks fix-seats-exhausted, never blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ round: 2, phase: 'collected' }),
      implementerSeat: { ok: false },
      seatEscalated: true,
    });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'fixing',
    });
  });

  // GD1: the round's single gate-failed run retries once under /retry<n+1>.
  it('GD1: a single gate-failed run retries once under /retry<n+1>', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      head12: HEAD,
      attempt: attemptFact(),
      gateFailed: { retry: 0, failedCount: 1 },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it('GD1: a gate-failed after congestion retries still gets its one retry', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      head12: HEAD,
      attempt: attemptFact(),
      gateFailed: { retry: 2, failedCount: 1 },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry3`, round: 0, seatIndex: 0, head12: HEAD, retry: 3,
    });
  });

  it('GD1: a second gate-failed at the same (round, head12) takes the failure path', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      head12: HEAD,
      attempt: attemptFact(),
      gateFailed: { retry: 0, failedCount: 2 },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('GD1: a gate-failed past LANE_RUN_MAX_RETRY takes the failure path', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      head12: HEAD,
      attempt: attemptFact(),
      gateFailed: { retry: LANE_RUN_MAX_RETRY, failedCount: 1 },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('GD1: ignores malformed gateFailed facts and falls through to afterFailure', () => {
    for (const gateFailed of [null, undefined, { retry: -1, failedCount: 1 }, { retry: 1.5, failedCount: 1 }, { retry: 0, failedCount: 0 }, 'failed', 7]) {
      const facts = baseFacts({
        state: 'gating',
        gate: 'failed',
        head12: HEAD,
        attempt: attemptFact(),
        gateFailed: gateFailed as never,
      });
      assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
    }
  });

  it('GD1: gate none without any attempt waits facts-inconsistent', () => {
    const facts = baseFacts({ state: 'gating', gate: 'none', head12: HEAD });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('GD1: a gate intent from an earlier round acts this round\u2019s own run 0 gate', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      gateLatestRound: 0,
      head12: HEAD,
      attempt: attemptFact({ round: 1 }),
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r1/gate/0@${HEAD}`, round: 1, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('GD1: a gate intent of this round never re-runs run 0 (the re-gate bound holds)', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'failed',
      gateLatestRound: 1,
      head12: HEAD,
      attempt: attemptFact({ round: 1 }),
      gateFailed: { retry: 0, failedCount: 2 },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('T6: a congested gate within the backoff waits gate-congested', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'congested',
      head12: HEAD,
      attempt: attemptFact(),
      gateCongestion: { retry: 0, atIso: NOW },
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'gate-congested' });
  });

  it('T6b: a congested gate after the backoff acts the gate under /retry<n+1>', () => {
    const after = new Date(Date.parse(NOW) + GATE_CONGESTION_BACKOFF_MS + 1000).toISOString();
    const facts = baseFacts({
      state: 'gating',
      gate: 'congested',
      head12: HEAD,
      attempt: attemptFact(),
      gateCongestion: { retry: 0, atIso: NOW },
    });
    expect(decide(record({}), facts, after)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it('T6c: a congested gate past the retry bound parks ambiguous gate', () => {
    const after = new Date(Date.parse(NOW) + GATE_CONGESTION_BACKOFF_MS + 1000).toISOString();
    const facts = baseFacts({
      state: 'gating',
      gate: 'congested',
      head12: HEAD,
      attempt: attemptFact(),
      gateCongestion: { retry: GATE_CONGESTION_MAX_RETRIES, atIso: NOW },
    });
    assertDecision(facts, record({}), decide(record({}), facts, after), {
      kind: 'park', reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating',
    });
  });

  it('T6d: the congestion backoff boundary is exact: +59_999 ms waits, +60_000 ms acts', () => {
    const facts = baseFacts({
      state: 'gating',
      gate: 'congested',
      head12: HEAD,
      attempt: attemptFact(),
      gateCongestion: { retry: 0, atIso: NOW },
    });
    const waiting = new Date(Date.parse(NOW) + 59_999).toISOString();
    expect(decide(record({}), facts, waiting)).toEqual({ kind: 'wait', reason: 'gate-congested' });
    const acting = new Date(Date.parse(NOW) + GATE_CONGESTION_BACKOFF_MS).toISOString();
    expect(decide(record({}), facts, acting)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it('T6e: malformed congestion facts wait facts-inconsistent instead of acting', () => {
    const malformed: Array<{ retry: number; atIso: string }> = [
      { retry: 0, atIso: 'not-a-timestamp' },
      { retry: -1, atIso: NOW },
      { retry: 1.5, atIso: NOW },
    ];
    for (const gateCongestion of malformed) {
      const facts = baseFacts({
        state: 'gating',
        gate: 'congested',
        head12: HEAD,
        attempt: attemptFact(),
        gateCongestion,
      });
      expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    }
  });
});

describe('review rules per kind', () => {
  it.each(['brief-check', 'code-review'] as const)('V1: %s with no seat and no pass count parks review-seat-unavailable', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'none' }, { reviewSeat: { ok: false } });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V1b: %s with no seat below the pass bound waits review-seat-unavailable', (kind) => {
    for (const reviewSeatUnavailablePasses of [0, REVIEW_SEAT_UNAVAILABLE_MAX_PASSES - 1]) {
      const facts = reviewFacts(kind, { verdict: 'none' }, { reviewSeat: { ok: false }, reviewSeatUnavailablePasses });
      expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
    }
  });

  it.each(['brief-check', 'code-review'] as const)('V1c: %s with no seat at the pass bound parks review-seat-unavailable', (kind) => {
    const facts = reviewFacts(
      kind,
      { verdict: 'none' },
      { reviewSeat: { ok: false }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V1d: %s none with a free seat acts even at the pass bound', (kind) => {
    const facts = reviewFacts(
      kind,
      { verdict: 'none' },
      { reviewSeat: { ok: true, seatIndex: 0 }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V1e: %s malformed reviewSeatUnavailablePasses waits facts-inconsistent at both sites', (kind) => {
    for (const reviewSeatUnavailablePasses of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      const site1 = reviewFacts(
        kind,
        { verdict: 'none' },
        { reviewSeat: { ok: false }, reviewSeatUnavailablePasses },
      );
      expect(decide(record({}), site1)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });

      const site2 = reviewFacts(
        kind,
        { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
        { reviewSeatUnavailablePasses },
      );
      expect(decide(record({}), site2)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    }
  });

  it.each(['brief-check', 'code-review'] as const)('V2: %s none acts the kind', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'none' });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V3: %s pending waits review-pending', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'pending' });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'review-pending' });
  });

  it.each(['brief-check', 'code-review'] as const)('V4: %s no-receipt retries the same seat once', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'no-receipt', seatIndex: 0, retries: 0 });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V4b: %s no-receipt with retries: 0 retries the same seat even with no free seat and at the pass bound', (kind) => {
    const facts = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 0 },
      { reviewSeat: { ok: false }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V5: %s no-receipt switches to a new seat without retry', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'no-receipt', seatIndex: 0, retries: 1 }, { reviewSeat: { ok: true, seatIndex: 2 } });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/2@${HEAD}`, round: 0, seatIndex: 2, head12: HEAD, retry: null,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V5b: %s no-receipt switches to a new seat even at the pass bound', (kind) => {
    const facts = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      { reviewSeat: { ok: true, seatIndex: 2 }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/2@${HEAD}`, round: 0, seatIndex: 2, head12: HEAD, retry: null,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V6: %s no-receipt with no other seat and no pass count parks review-seat-unavailable', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'no-receipt', seatIndex: 0, retries: 1 });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V6b: %s no-receipt with no other seat waits below the pass bound and parks at the bound', (kind) => {
    for (const reviewSeatUnavailablePasses of [0, REVIEW_SEAT_UNAVAILABLE_MAX_PASSES - 1]) {
      const below = reviewFacts(
        kind,
        { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
        { reviewSeatUnavailablePasses },
      );
      expect(decide(record({}), below)).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
    }

    const atBound = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      { reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    assertDecision(atBound, record({}), decide(record({}), atBound), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V6c: %s no-receipt with reviewSeat not ok parks when pass count omitted, waits below the bound, and parks at the bound', (kind) => {
    const omitted = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      { reviewSeat: { ok: false } },
    );
    assertDecision(omitted, record({}), decide(record({}), omitted), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });

    const below = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      { reviewSeat: { ok: false }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES - 1 },
    );
    expect(decide(record({}), below)).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });

    const atBound = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      { reviewSeat: { ok: false }, reviewSeatUnavailablePasses: REVIEW_SEAT_UNAVAILABLE_MAX_PASSES },
    );
    assertDecision(atBound, record({}), decide(record({}), atBound), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V6d: %s first no-receipt on a seat-none seat moves to the next seat and never retries the vanished seat, while other details still retry', (kind) => {
    const seatNone = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 0, seatNone: true },
      { reviewSeat: { ok: true, seatIndex: 1 } },
    );
    expect(decide(record({}), seatNone)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/1@${HEAD}`, round: 0, seatIndex: 1, head12: HEAD, retry: null,
    });
    const otherDetail = reviewFacts(
      kind,
      { verdict: 'no-receipt', seatIndex: 0, retries: 0 },
      { reviewSeat: { ok: true, seatIndex: 1 } },
    );
    expect(decide(record({}), otherDetail)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V6e: %s first no-receipt on a seat-none seat with no other seat parks review-seat-unavailable instead of retrying it', (kind) => {
    for (const reviewSeat of [{ ok: false } as const, { ok: true, seatIndex: 0 } as const]) {
      const facts = reviewFacts(kind, { verdict: 'no-receipt', seatIndex: 0, retries: 0, seatNone: true }, { reviewSeat });
      assertDecision(facts, record({}), decide(record({}), facts), {
        kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: kind,
      });
    }
  });

  it.each(['brief-check', 'code-review'] as const)('V7: %s a review verdict the conductor could not read retries the same seat once', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'unknown', seatIndex: 0, retries: 0 });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: kind, key: `${RUN_ID}/r0/${kind}/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V7b: %s unknown with retries: 1 parks ambiguous', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'unknown', seatIndex: 0, retries: 1 });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: kind, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V7c: %s unknown with seatIndex: null parks ambiguous', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'unknown', seatIndex: null, retries: 0 });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: kind, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V7d: %s unknown with retries: 1 and a different seat offered still parks ambiguous (no seat switch)', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'unknown', seatIndex: 0, retries: 1 }, { reviewSeat: { ok: true, seatIndex: 2 } });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: kind, parkedFrom: kind,
    });
  });

  it.each(['brief-check', 'code-review'] as const)('V8: %s passed enters the next state', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'passed' });
    const to = kind === 'brief-check' ? 'code-review' : 'accepting';
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to });
  });

  it.each(['brief-check', 'code-review'] as const)('V9: %s failed enters fixing', (kind) => {
    const facts = reviewFacts(kind, { verdict: 'failed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });
});

describe('fixing state', () => {
  it('X1: after round 2 parks blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = baseFacts({ state: 'fixing' });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'fixing',
    });
  });

  it('X2: cost ceiling parks', () => {
    const facts = baseFacts({ state: 'fixing', costCeilingReached: true });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'cost-ceiling', qualifier: null, parkedFrom: 'fixing',
    });
  });

  it('X3: a prepared round+1 attempt dispatches round+1', () => {
    const rec = record({ attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r1/dispatch/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('X4: a prior attempt that has not ended waits prior-not-ended', () => {
    const facts = baseFacts({ state: 'fixing', attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'prior-not-ended' });
  });

  it('X5: otherwise prepares round+1', () => {
    const rec = record({ attemptIds: ['attempt-example-1'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r1/prepare/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: fixing round 1 with a prepared round-1 attempt refused (not-started) dispatches it even when not admitted', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      admission: 'no-capacity',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'prepared', dispatchResult: 'not-started' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r1/dispatch/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: fixing round 1 with a cancelled round-1 attempt prepares round 1 with the next ordinal', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'cancelled', dispatchResult: 'not-started' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r1/prepare/0/a3`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: fixing round 2 with a prepared or cancelled round-2 attempt does not park blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const prepared = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'a3', round: 2, phase: 'prepared', dispatchResult: 'not-started' }),
    });
    expect(decide(rec, prepared)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r2/dispatch/0/a3`, round: 2, seatIndex: 0, head12: null, retry: null,
    });
    const cancelled = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'a3', round: 2, phase: 'cancelled', dispatchResult: 'not-started' }),
    });
    expect(decide(rec, cancelled)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r2/prepare/0/a4`, round: 2, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: fixing round 2 with a collected round-2 attempt still parks blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'a3', round: 2, phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
    });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'fixing',
    });
  });

  it('KF-17: fixing round 1 with a collected round-1 attempt prepares round 2 (unchanged)', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r2/prepare/0/a3`, round: 2, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: a cancelled round-1 attempt with no dispatch record (a burned ordinal) is not this round: round 2 is prepared', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-3', round: 1, phase: 'cancelled', dispatchResult: 'none' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r2/prepare/0/a4`, round: 2, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('KF-17: fixing round 0 with a cancelled round-1 attempt (raise save refused) prepares round 1', () => {
    const rec = record({ attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'cancelled', dispatchResult: 'not-started' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r1/prepare/0/a3`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('a normalized collect refusal leaves an ended round-1 attempt that prepares round 2', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'ended' }),
      collectRefusalNormalized: true,
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r2/prepare/0/a3`, round: 2, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('an ended prior attempt waits prior-not-ended without a normalized refusal or at another round, and prepares round 1 from a normalized round-0 refusal', () => {
    const round1 = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const ended = attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'ended' });
    for (const collectRefusalNormalized of [false, undefined]) {
      const facts = baseFacts({ state: 'fixing', attempt: ended, collectRefusalNormalized });
      expect(decide(round1, facts)).toEqual({ kind: 'wait', reason: 'prior-not-ended' });
    }
    const round0 = baseFacts({
      state: 'fixing', attempt: attemptFact({ phase: 'ended' }), collectRefusalNormalized: true,
    });
    expect(decide(record({}), round0)).toMatchObject({ kind: 'act', step: 'prepare', round: 1 });
    const otherRound = baseFacts({
      state: 'fixing', attempt: attemptFact({ round: 0, phase: 'ended' }), collectRefusalNormalized: true,
    });
    expect(decide(round1, otherRound)).toEqual({ kind: 'wait', reason: 'prior-not-ended' });
  });

  it('X5: parks when the next seat is exhausted', () => {
    const rec = record({ attemptIds: ['attempt-example-1'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
      implementerSeat: { ok: false },
    });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'fixing',
    });
  });
});

describe('accepting, premerge, PR and CI states', () => {
  it('A1: acceptance none acts accept', () => {
    const facts = baseFacts({ state: 'accepting', head12: HEAD, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'accept', key: `${RUN_ID}/r0/accept/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('A2: acceptance unknown parks ambiguous accept', () => {
    const facts = baseFacts({ state: 'accepting', acceptance: 'unknown' });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'accept', parkedFrom: 'accepting',
    });
  });

  it('A3: rejection parks acceptance-rejected', () => {
    const facts = baseFacts({ state: 'accepting', acceptance: 'rejected' });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('A4: accepted enters the acceptance exit', () => {
    const facts = baseFacts({ state: 'accepting', acceptance: 'accepted' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'opening-pr' });
    const tierOne = baseFacts({ state: 'accepting', acceptance: 'accepted' });
    const rec = record({ tier: 1 });
    assertDecision(tierOne, rec, decide(rec, tierOne), { kind: 'enter', to: 'opening-pr' });
  });

  it('AR1: a rejected acceptance with retry facts never retries accept and parks', () => {
    const facts = baseFacts({
      state: 'accepting', head12: HEAD, attempt: attemptFact(), acceptance: 'rejected', acceptanceRetry: 1,
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('AR1: a rejected acceptance above the retry cap parks acceptance-rejected', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRetry: LANE_RUN_MAX_RETRY + 1,
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('a pre-merge review keeps its limit of one repeat: the next seat is asked once, then the run parks', () => {
    const facts = (seatIndex: number, retries: number) => baseFacts({
      state: 'awaiting-premerge', head12: HEAD, acceptedHead12: HEAD, attempt: attemptFact(), preMerge: 'none',
      preMergeReview: { verdict: 'unknown', seatIndex, retries, unusableAnswer: true }, reviewSeat: { ok: true, seatIndex: 1 - seatIndex },
    });
    const rec = record({ tier: 2 });
    expect(decide(rec, facts(0, 0))).toMatchObject({ kind: 'act', step: 'pre-merge', seatIndex: 1, retry: null });
    expect(decide(rec, facts(1, 1))).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge' });
  });

  it('a second review whose input could not be read twice in a row parks instead of asking the next seat', () => {
    const facts = (inputUnreadable: number) => baseFacts({
      state: 'accepting', head12: HEAD, attempt: attemptFact(), acceptance: 'rejected', acceptanceRejection: 'second-review-required',
      codeReview: { verdict: 'no-receipt', seatIndex: 1, retries: 1, inputUnreadable }, secondReviewSeat: { ok: true, seatIndex: 1 },
    });
    expect(decide(record({}), facts(1))).toMatchObject({ kind: 'act', step: 'code-review', seatIndex: 1 });
    expect(decide(record({}), facts(2))).toEqual({
      kind: 'park', reason: 'ambiguous', qualifier: 'code-review', parkedFrom: 'accepting',
    });
  });

  it('AR1: a review-blocked rejection at round 0 enters fixing', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'review-findings',
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('AR1: a review-blocked rejection at round 1 enters fixing', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'review-findings',
    });
    const rec = record({ round: 1, attemptIds: ['attempt-example-0', 'attempt-example-1'] });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'fixing' });
  });

  it('AR1: a review-blocked rejection at round 2 parks acceptance-rejected', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'review-findings',
    });
    const rec = record({ round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('CB21: a second-review-required rejection with no eligible second seat parks second-review-unavailable', () => {
    for (const secondReviewSeat of [undefined, { ok: false } as const]) {
      const facts = baseFacts({
        state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'second-review-required',
        ...(secondReviewSeat !== undefined ? { secondReviewSeat } : {}),
      });
      assertDecision(facts, record({}), decide(record({}), facts), {
        kind: 'park', reason: 'second-review-unavailable', qualifier: null, parkedFrom: 'accepting',
      });
    }
  });

  it('CB21: a second-review-required rejection requests a code-review on the next eligible seat', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'second-review-required',
      head12: HEAD, attempt: attemptFact(), secondReviewSeat: { ok: true, seatIndex: 1 },
    });
    const decision = decide(record({}), facts);
    expect(decision.kind).toBe('act');
    if (decision.kind === 'act') {
      expect(decision.step).toBe('code-review');
      expect(decision.seatIndex).toBe(1);
      expect(decision.retry).toBeNull();
    }
  });

  it('CB21: a review landed or a resume since the rejection re-assesses the head under a retry key first', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'second-review-required',
      head12: HEAD, attempt: attemptFact(), secondReviewReassess: 1, secondReviewSeat: { ok: true, seatIndex: 1 },
    });
    const decision = decide(record({}), facts);
    expect(decision.kind).toBe('act');
    if (decision.kind === 'act') {
      expect(decision.step).toBe('accept');
      expect(decision.retry).toBe(1);
    }
  });

  it('AR1: a rejection classified other parks acceptance-rejected', () => {
    const facts = baseFacts({
      state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'other',
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('AR1: a rejection with the classification absent parks acceptance-rejected', () => {
    const facts = baseFacts({ state: 'accepting', acceptance: 'rejected' });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  it('AR1: a rejection with no retry ordinal at round 2 parks without an accept act', () => {
    const facts = baseFacts({
      state: 'accepting', head12: HEAD, attempt: attemptFact(), acceptance: 'rejected',
      acceptanceRetry: null,
    });
    const rec = record({ round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] });
    const decision = decide(rec, facts);
    expect(decision).not.toEqual(expect.objectContaining({ kind: 'act' }));
    assertDecision(facts, rec, decision, {
      kind: 'park', reason: 'acceptance-rejected', qualifier: null, parkedFrom: 'accepting',
    });
  });

  const premergeAct = (seatIndex: number, retry: 1 | null): LaneRunDecision => ({
    kind: 'act',
    step: 'pre-merge',
    key: `${RUN_ID}/r0/pre-merge/${seatIndex}@${HEAD}${retry === null ? '' : '/retry1'}`,
    round: 0,
    seatIndex,
    head12: HEAD,
    retry,
  });
  const awaitingPremerge = (extra: Partial<LaneRunFacts> = {}): LaneRunFacts =>
    baseFacts({ state: 'awaiting-premerge', head12: HEAD, acceptedHead12: HEAD, ...extra });

  it('P1: awaiting-premerge with preMerge none and no pending intent acts pre-merge', () => {
    expect(decide(record({}), awaitingPremerge())).toEqual(premergeAct(0, null));
    // The chosen seat index is the one the supplier computed, not a constant.
    expect(decide(record({}), awaitingPremerge({ reviewSeat: { ok: true, seatIndex: 2 } }))).toEqual(premergeAct(2, null));
  });

  it('P1b: awaiting-premerge with a pre-merge request in flight waits premerge-pending', () => {
    const facts = awaitingPremerge({ preMergeReview: { verdict: 'pending', seatIndex: 0, retries: 0 } });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'premerge-pending' });
  });

  it('P1c: test_awaiting_premerge_reconciles_dropped_pre_merge_by_re_requesting', () => {
    // The intent was journalled, the process crashed, the reconcile closed it `review-no-receipt`.
    const dropped = awaitingPremerge({ preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 0 } });
    expect(decide(record({}), dropped)).toEqual(premergeAct(0, 1));
    // After the one retry the request moves to another seat, and never waits forever.
    const retried = awaitingPremerge({
      preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      reviewSeat: { ok: true, seatIndex: 1 },
    });
    expect(decide(record({}), retried)).toEqual(premergeAct(1, null));
    const noSeat = awaitingPremerge({
      preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 1 },
      reviewSeat: { ok: false },
    });
    expect(decide(record({}), noSeat)).toEqual({
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'awaiting-premerge',
    });
  });

  it('P1c2: a pre-merge no-receipt on a seat-none seat moves to the next seat without the retry', () => {
    const vanished = awaitingPremerge({
      preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 0, seatNone: true },
      reviewSeat: { ok: true, seatIndex: 1 },
    });
    expect(decide(record({}), vanished)).toEqual(premergeAct(1, null));
    const onlySeat = awaitingPremerge({
      preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 0, seatNone: true },
      reviewSeat: { ok: false },
    });
    expect(decide(record({}), onlySeat)).toEqual({
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'awaiting-premerge',
    });
  });

  it('P1d: test_awaiting_premerge_no_review_seat_waits_seat_unavailable', () => {
    const noSeat = awaitingPremerge({ reviewSeat: { ok: false } });
    assertDecision(noSeat, record({}), decide(record({}), noSeat), {
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'awaiting-premerge',
    });
    for (const reviewSeatUnavailablePasses of [0, REVIEW_SEAT_UNAVAILABLE_MAX_PASSES - 1]) {
      const below = awaitingPremerge({ reviewSeat: { ok: false }, reviewSeatUnavailablePasses });
      expect(decide(record({}), below)).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
    }
    expect(decide(record({}), awaitingPremerge({ reviewSeat: { ok: false } })).kind).not.toBe('act');
  });

  it('P1e: a journal verdict with no readable receipt waits and never passes', () => {
    for (const verdict of ['passed', 'failed'] as const) {
      const facts = awaitingPremerge({ preMergeReview: { verdict, seatIndex: 0, retries: 0 } });
      expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'premerge-pending' });
    }
    const unknown = awaitingPremerge({ preMergeReview: { verdict: 'unknown', seatIndex: 0, retries: 1 } });
    assertDecision(unknown, record({}), decide(record({}), unknown), {
      kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'awaiting-premerge',
    });
  });

  it('P1f: test_premerge_post_intent_distinct_from_pre_merge_review_intent', () => {
    // An unread `premerge` (status post) intent is the OTHER step: it reconciles as `premerge`, and
    // once it is settled the pre-merge request is still issued.
    const post = awaitingPremerge({
      pendingIntent: { key: `${RUN_ID}/r0/premerge@${HEAD}`, step: 'premerge', reconciliation: 'unread' },
    });
    expect(decide(record({}), post)).toEqual({ kind: 'reconcile', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD}` });
    const review = awaitingPremerge({
      pendingIntent: { key: `${RUN_ID}/r0/pre-merge/0@${HEAD}`, step: 'pre-merge', reconciliation: 'unread' },
    });
    expect(decide(record({}), review)).toEqual({ kind: 'reconcile', step: 'pre-merge', key: `${RUN_ID}/r0/pre-merge/0@${HEAD}` });
  });

  it('P1g: test_premerge_receipt_unreadable_or_throwing_parks_ambiguous', () => {
    const facts = awaitingPremerge({ preMerge: 'unknown' });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'awaiting-premerge',
    });
    expect(decide(record({}), facts).kind).not.toBe('act');
  });

  it('P2: premerge unknown parks ambiguous pre-merge', () => {
    const facts = baseFacts({ state: 'awaiting-premerge', head12: HEAD, acceptedHead12: HEAD, preMerge: 'unknown' });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'awaiting-premerge',
    });
  });

  it('P3: premerge passed enters the pre-merge exit', () => {
    const facts = baseFacts({ state: 'awaiting-premerge', head12: HEAD, acceptedHead12: HEAD, preMerge: 'passed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'opening-pr' });
  });

  it('P4: premerge failed enters fixing', () => {
    const facts = baseFacts({ state: 'awaiting-premerge', head12: HEAD, acceptedHead12: HEAD, preMerge: 'failed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('O1: with a PR number enters watching-ci', () => {
    const rec = record({ prNumber: 7 });
    const facts = baseFacts({ state: 'opening-pr', head12: HEAD, acceptedHead12: HEAD });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'watching-ci' });
  });

  it('O2: without a PR number opens the PR', () => {
    const facts = baseFacts({ state: 'opening-pr', head12: HEAD, acceptedHead12: HEAD, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'open-pr', key: `${RUN_ID}/r0/open-pr/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('H1: pushing without a PR is inconsistent', () => {
    const facts = baseFacts({ state: 'pushing', head12: HEAD, acceptedHead12: HEAD });
    expect(decide(record({ prNumber: 7 }), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('H2: pushing at the PR head enters watching-ci', () => {
    const rec = record({ prNumber: 7 });
    const facts = baseFacts({ state: 'pushing', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: true } });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'watching-ci' });
  });

  it('H3: pushing behind the PR head pushes', () => {
    const rec = record({ prNumber: 7 });
    const facts = baseFacts({
      state: 'pushing', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: 'ffffffffffff', containsLaneHead: false }, attempt: attemptFact(),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'push', key: `${RUN_ID}/r0/push/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('W1: ci pending waits ci-pending', () => {
    const facts = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'ci-pending' });
  });

  it('W2: ci unknown waits ci-unknown', () => {
    const facts = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'unknown' });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'ci-unknown' });
  });

  describe('CB16: consecutive unknown CI reads park ci-unreadable', () => {
    const unknownFacts = (): LaneRunFacts =>
      baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'unknown' });
    const MINUTE = 60_000;
    const iso = (offsetMs: number): string => new Date(Date.parse(NOW) + offsetMs).toISOString();
    // A streak whose first read was `agoMs` before NOW.
    const counted = (count: number, agoMs: number, head12: string = HEAD) =>
      record({ ciUnreadable: { head12, count, firstUnknownAtIso: iso(-agoMs) } });

    it('policy: 10 reads and 20 minutes', () => {
      expect(CI_UNKNOWN_MAX_READS).toBe(10);
      expect(CI_UNKNOWN_MIN_WINDOW_MS).toBe(20 * MINUTE);
    });

    it('ten fast reads (about 100 s) never park', () => {
      expect(decide(counted(9, 100_000), unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
      expect(decide(counted(500, 19 * MINUTE), unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
    });

    it('the 9th read waits even after the window', () => {
      expect(decide(counted(8, 30 * MINUTE), unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
    });

    it('20 minutes of unknowns with at least 10 reads parks with the fixed reason and no qualifier', () => {
      expect(decide(counted(9, 20 * MINUTE), unknownFacts())).toEqual({
        kind: 'park', reason: 'ci-unreadable', qualifier: null, parkedFrom: 'watching-ci',
      });
    });

    it('a counter at another head, a null counter or none counts nothing', () => {
      expect(decide(counted(50, 60 * MINUTE, 'f'.repeat(12)), unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
      expect(decide(record({ ciUnreadable: null }), unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
    });

    it('the earlier { head12, count } shape still parses and reads as an unknown start: it waits, never parks', () => {
      const legacy = record({ ciUnreadable: { head12: HEAD, count: 50 } });
      expect(LaneRun.create({ ...legacy }).success).toBe(true);
      expect(decide(legacy, unknownFacts())).toEqual({ kind: 'wait', reason: 'ci-unknown' });
    });

    it('a malformed start time is refused', () => {
      expect(() => record({ ciUnreadable: { head12: HEAD, count: 1, firstUnknownAtIso: 'yesterday' } })).toThrow();
    });

    it('a known read never parks on a stale count', () => {
      const passed = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'passed' });
      expect(decide(counted(50, 60 * MINUTE), passed)).toEqual({ kind: 'enter', to: 'merging' });
      const pending = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'pending' });
      expect(decide(counted(50, 60 * MINUTE), pending)).toEqual({ kind: 'wait', reason: 'ci-pending' });
    });
  });

  it('W3: ci passed enters merging', () => {
    const facts = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'passed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merging' });
  });

  it('W4: ci failed acts the keyed ci step, after round 2 parks ci-failed-no-rounds', () => {
    const failed = baseFacts({
      state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'failed',
      attempt: attemptFact({ phase: 'collected' }),
    });
    expect(decide(record({}), failed)).toEqual({
      kind: 'act', step: 'ci', key: `${RUN_ID}/r0/ci/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const roundTwo = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'failed' });
    assertDecision(roundTwo, rec, decide(rec, roundTwo), {
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
  });

  it('W4: a ci failed fact with no attempt waits facts-inconsistent, never acts', () => {
    const failed = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'failed' });
    expect(decide(record({}), failed)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('W4: a recorded ci failure resumes only the transition to fixing', () => {
    const failed = baseFacts({
      state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'failed', ciFailureRecorded: true,
    });
    assertDecision(failed, record({}), decide(record({}), failed), { kind: 'enter', to: 'fixing' });
  });
});

describe('merging state', () => {
  const FULL_HEAD = `${HEAD}${'0'.repeat(28)}`;
  it('M1: merging without a PR is inconsistent', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('M2: merged at the head enters merged', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: HEAD, containsLaneHead: true } });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merged' });
  });

  it('M3: merged at another head or closed parks ambiguous merge', () => {
    const otherHead = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false } });
    assertDecision(otherHead, record({}), decide(record({}), otherHead), {
      kind: 'park', reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging',
    });
    const closed = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'closed', head12: 'ffffffffffff', containsLaneHead: false } });
    assertDecision(closed, record({}), decide(record({}), closed), {
      kind: 'park', reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging',
    });
  });

  it('M2b: merged at the lane head enters merged even when the ancestry answer is false (CT-2a Fable)', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: HEAD, containsLaneHead: false } });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merged' });
  });

  it('M3b: merged at another head that contains the lane head enters merged', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true } });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merged' });
  });

  it('M4: a one-way door parks one-way-door', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: true }, merge: { oneWayDoor: true, policyGrant: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'one-way-door', qualifier: null, parkedFrom: 'merging',
    });
  });

  it('M6: after the premerge success, without a policy grant parks owner-merge', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success', pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, merge: { oneWayDoor: false, policyGrant: false },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'owner-merge', qualifier: null, parkedFrom: 'merging',
    });
  });

  it('KS7b M5: a behind branch no longer parks; the queue updates it, so the run enqueues', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success', attempt: attemptFact(),
      pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true },
    });
    expect(decide(record({}), facts)).toMatchObject({ kind: 'act', step: 'merge-enqueue' });
  });

  it('KS7b M8: after the premerge success, otherwise acts merge-enqueue under the round/head key', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success', pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('KS7b: no merge act, trainFree or branchBehind remains: a pr-open merging run never acts merge', () => {
    const facts = baseFacts({ state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success', pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, attempt: attemptFact() });
    expect(decide(record({}), facts)).not.toMatchObject({ step: 'merge' });
  });

  it('KS7b: the pending enqueue hand-off is reconciled, never acted again', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true },
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, step: 'merge-enqueue', reconciliation: 'unread' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'reconcile', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`,
    });
  });

  it('KS7b: a merged PR ends the run even while the enqueue intent is unread', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, step: 'merge-enqueue', reconciliation: 'unread' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merged' });
  });

  it('a force stop wins over an unread merge-enqueue intent whose queue tip is never final', () => {
    const enqueuing = (stopMode: 'force' | 'graceful'): LaneRunFacts => baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, stopMode,
      stopRequestedAtIso: '2026-11-29T11:22:52.317Z',
      pr: { state: 'closed', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, step: 'merge-enqueue', reconciliation: 'unread' },
    });
    const forced = enqueuing('force');
    assertDecision(forced, record({}), decide(record({}), forced), { kind: 'enter', to: 'stopped' });
    const open = { ...enqueuing('force'), pr: { state: 'open' as const, head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true } };
    expect(decide(record({}), open)).toMatchObject({ kind: 'reconcile', step: 'merge-enqueue' });
    const noPr = { ...enqueuing('force'), pr: null };
    expect(decide(record({}), noPr)).toMatchObject({ kind: 'reconcile', step: 'merge-enqueue' });
    const graceful = enqueuing('graceful');
    expect(decide(record({}), graceful)).toMatchObject({ kind: 'reconcile', step: 'merge-enqueue' });
  });

  it('a merged PR under a force stop and an unread merge-enqueue intent ends merged (via G3f, independent of the bypass)', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, stopMode: 'force',
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true }, attempt: attemptFact({ phase: 'collected' }),
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, step: 'merge-enqueue', reconciliation: 'unread' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'merged' });
  });

  it('KS7b: a halt parks a pending enqueue hand-off instead of reconciling it', () => {
    const facts = baseFacts({
      state: 'merging', halted: true, head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true },
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, step: 'merge-enqueue', reconciliation: 'unread' },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'wait', reason: 'halted',
    });
  });

  const queueFacts = (mergeEnqueue: LaneRunFacts['mergeEnqueue']): LaneRunFacts =>
    baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success', attempt: attemptFact(),
      pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, mergeEnqueue,
    });

  it('KS7b: a fixable queue drop with a round left enters fixing', () => {
    assertDecision(queueFacts('dropped-fixable'), record({}), decide(record({}), queueFacts('dropped-fixable')), { kind: 'enter', to: 'fixing' });
    const round1 = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    assertDecision(queueFacts('dropped-fixable'), round1, decide(round1, queueFacts('dropped-fixable')), { kind: 'enter', to: 'fixing' });
  });

  it('KS7b: a fixable queue drop with no round left parks blocker-after-round-2', () => {
    const round2 = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    assertDecision(queueFacts('dropped-fixable'), round2, decide(round2, queueFacts('dropped-fixable')), {
      kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'merging',
    });
  });

  it('CB25 / CB41: a checks drop with the head CI failed enters fixing at round 0 and at round 2 is judged in watching-ci, where the CI-fix round or the ci-failed-no-rounds park follows', () => {
    const round2 = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = { ...queueFacts('dropped-fixable'), ci: 'failed' as const };
    assertDecision(facts, round2, decide(round2, facts), { kind: 'enter', to: 'watching-ci' });
    const round0 = record({});
    assertDecision(facts, round0, decide(round0, facts), { kind: 'enter', to: 'fixing' });
  });

  it('CB25 / CB41 follow-on: a round-2 failed-CI head in watching-ci takes the park the code gives and a round-0 head enters fixing', () => {
    const round2 = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const round0 = record({});
    const facts = { ...queueFacts('dropped-fixable'), ci: 'failed' as const };
    // The round-2 head left `merging` for `watching-ci`; there the CI failure
    // is judged, and with no round left it parks `ci-failed-no-rounds`.
    const watching = { ...facts, state: 'watching-ci' as const };
    assertDecision(watching, round2, decide(round2, watching), {
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
    // The park is round-bound: the same head judged in `watching-ci` at round 0
    // has a round left, so the branch acts the `ci` step and never parks.
    assertDecision(watching, round0, decide(round0, watching), {
      kind: 'act', step: 'ci', key: `${RUN_ID}/r0/ci/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
    // With a round left the failed-CI head takes the fix round from `merging`.
    assertDecision(facts, round0, decide(round0, facts), { kind: 'enter', to: 'fixing' });
  });

  it('KS7b: a queue veto-hold parks owner-merge; any other final answer parks step-refused merge-enqueue', () => {
    assertDecision(queueFacts('held'), record({}), decide(record({}), queueFacts('held')), {
      kind: 'park', reason: 'owner-merge', qualifier: null, parkedFrom: 'merging',
    });
    assertDecision(queueFacts('stuck'), record({}), decide(record({}), queueFacts('stuck')), {
      kind: 'park', reason: 'step-refused', qualifier: 'merge-enqueue', parkedFrom: 'merging',
    });
  });

  it('KS7b: a queue-merged answer with the forge still reading open waits, never enters merged', () => {
    expect(decide(record({}), queueFacts('merged'))).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('KS7a-2: a Tier 2 merging hold with no post acts premerge before the owner-merge park', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, attempt: attemptFact(), pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, merge: { oneWayDoor: false, policyGrant: false },
      preMergeReviewWired: false,
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  describe('PMR1: the pre-merge request from merging', () => {
    const mergingFacts = (extra: Partial<LaneRunFacts> = {}): LaneRunFacts =>
      baseFacts({
        state: 'merging', head12: HEAD, headSha: FULL_HEAD, acceptedHead12: HEAD, attempt: attemptFact(),
        pr: { state: 'open', head12: HEAD, headSha: FULL_HEAD, containsLaneHead: true }, ...extra,
      });
    const requestAct = (seatIndex: number, retry: 1 | null): LaneRunDecision => ({
      kind: 'act', step: 'pre-merge',
      key: `${RUN_ID}/r0/pre-merge/${seatIndex}@${HEAD}${retry === null ? '' : '/retry1'}`,
      round: 0, seatIndex, head12: HEAD, retry,
    });

    it('a Tier 2 merging run with no receipt and a free seat acts pre-merge before the pending post', () => {
      expect(decide(record({}), mergingFacts())).toEqual(requestAct(0, null));
    });

    it('a request in flight waits premerge-pending; a dropped one retries', () => {
      expect(decide(record({}), mergingFacts({ preMergeReview: { verdict: 'pending', seatIndex: 0, retries: 0 } })))
        .toEqual({ kind: 'wait', reason: 'premerge-pending' });
      expect(decide(record({}), mergingFacts({ preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 0 } })))
        .toEqual(requestAct(0, 1));
    });

    it('no free seat parks review-seat-unavailable (below the pass bound it waits); an unwired conductor keeps the pending hold', () => {
      expect(decide(record({}), mergingFacts({ reviewSeat: { ok: false } })))
        .toEqual({ kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'merging' });
      expect(decide(record({}), mergingFacts({ reviewSeat: { ok: false }, reviewSeatUnavailablePasses: 0 })))
        .toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
      expect(decide(record({}), mergingFacts({ reviewSeat: { ok: false }, preMergeReviewWired: false })))
        .toMatchObject({ kind: 'act', step: 'premerge' });
      expect(decide(record({ tier: 1 }), mergingFacts({ reviewSeat: { ok: false } })))
        .toMatchObject({ kind: 'act', step: 'premerge' });
    });

    it('an exhausted request path parks: a terminal no-receipt with no other seat, and an unread verdict after its retry', () => {
      expect(decide(record({}), mergingFacts({
        preMergeReview: { verdict: 'no-receipt', seatIndex: 0, retries: 1 }, reviewSeat: { ok: false },
      }))).toEqual({ kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'merging' });
      expect(decide(record({}), mergingFacts({ preMergeReview: { verdict: 'unknown', seatIndex: 0, retries: 1 } })))
        .toEqual({ kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'merging' });
    });

    it('a journal verdict without a readable receipt is never a pass', () => {
      for (const verdict of ['passed', 'failed'] as const) {
        expect(decide(record({}), mergingFacts({ preMergeReview: { verdict, seatIndex: 0, retries: 0 } })))
          .toMatchObject({ kind: 'act', step: 'premerge' });
      }
    });

    it('a passed receipt releases the hold: the success post, never a second request', () => {
      expect(decide(record({}), mergingFacts({ preMerge: 'passed' }))).toMatchObject({ kind: 'act', step: 'premerge' });
      expect(decide(record({}), mergingFacts({ preMerge: 'unknown' }))).toMatchObject({ kind: 'park', reason: 'ambiguous' });
    });

    it('Tier 1 never requests a pre-merge review', () => {
      expect(decide(record({ tier: 1 }), mergingFacts())).toMatchObject({ kind: 'act', step: 'premerge' });
    });

    describe('a run already holding an unread pending premerge intent', () => {
      const pendingIntent = { key: `${RUN_ID}/r0/premerge@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };
      const withIntent = (extra: Partial<LaneRunFacts> = {}): LaneRunFacts => mergingFacts({ pendingIntent, ...extra });
      const reconcile: LaneRunDecision = { kind: 'reconcile', step: 'premerge', key: pendingIntent.key };

      it('requests the review through the later guards, and parks when the request path is exhausted', () => {
        expect(decide(record({}), withIntent())).toEqual(requestAct(0, null));
        expect(decide(record({}), withIntent({ reviewSeat: { ok: false } })))
          .toEqual({ kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'merging' });
        expect(decide(record({}), withIntent({ preMergeReview: { verdict: 'unknown', seatIndex: 0, retries: 1 } })))
          .toEqual({ kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'merging' });
      });

      it('reconciles when unwired, when the request is in flight, or when a receipt exists', () => {
        expect(decide(record({}), withIntent({ preMergeReviewWired: false }))).toEqual(reconcile);
        expect(decide(record({}), withIntent({ preMergeReview: { verdict: 'pending', seatIndex: 0, retries: 0 } }))).toEqual(reconcile);
        expect(decide(record({}), withIntent({ preMerge: 'passed' }))).toEqual(reconcile);
      });

      it('never spends a review ahead of the stop, halt, head-change, merged/closed PR and one-way-door guards', () => {
        // A stop in flight reconciles as before; it never requests.
        expect(decide(record({}), withIntent({ stopMode: 'graceful', stopRequestedAtIso: NOW })).kind).not.toBe('act');
        // A halt waits (CB20).
        expect(decide(record({}), withIntent({ halted: true }))).toEqual({ kind: 'wait', reason: 'halted' });
        // A moved head re-enters gating.
        expect(decide(record({}), withIntent({ acceptedHead12: 'f'.repeat(12) }))).toEqual({ kind: 'enter', to: 'gating' });
        // A merged PR carrying the head ends the run; a closed one parks ambiguous merge.
        expect(decide(record({}), withIntent({ pr: { state: 'merged', head12: HEAD, containsLaneHead: true } })))
          .toEqual({ kind: 'enter', to: 'merged' });
        expect(decide(record({}), withIntent({ pr: { state: 'closed', head12: HEAD, containsLaneHead: true } })))
          .toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'merge' });
        // A one-way door parks one-way-door.
        expect(decide(record({}), withIntent({ merge: { oneWayDoor: true, policyGrant: true } })))
          .toMatchObject({ kind: 'park', reason: 'one-way-door' });
      });
    });
  });

  it('KS7a-2: an unread premerge intent reconciles first, never an act', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: true },
      pendingIntent: { key: `${RUN_ID}/r0/premerge@${HEAD}`, step: 'premerge', reconciliation: 'unread' },
      preMergeReviewWired: false,
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'reconcile', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD}`,
    });
  });

  it('KS7a-2: a failed premerge result sends the run to fixing', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'failed', premergePost: 'failure', pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('KS7a-2: an unknown receipt parks ambiguous pre-merge, never an act', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'unknown', premergePost: 'none', pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'merging',
    });
  });

  it('KS7a-2: a success recorded while the hold is fail parks ambiguous pre-merge', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'failed', premergePost: 'success', pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: 'merging',
    });
  });

  it('KS7a-2: a refused premerge posts nothing and parks step-refused premerge', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'none', premergePost: 'refused', pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'step-refused', qualifier: 'premerge', parkedFrom: 'merging',
    });
  });

  it('KS7a-2: Tier 1 posts success on the first merging advance', () => {
    const rec = record({ tier: 1 });
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, attempt: attemptFact(), pr: { state: 'open', head12: HEAD, containsLaneHead: true }, merge: { oneWayDoor: false, policyGrant: false },
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  describe('RM3: a Tier 2 run never publishes premerge success off its exact head', () => {
    const OTHER = 'ffffffffffff';

    it('RM3: a parked owner-merge run reconciles its unread premerge intent (G3a) — G5 never lets the hold act while parked', () => {
      const rec = record({ parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null }, parkCount: 1 });
      const facts = baseFacts({
        state: 'parked', head12: HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'none',
        pr: { state: 'open', head12: HEAD, containsLaneHead: true }, attempt: attemptFact(),
        pendingIntent: { key: `${RUN_ID}/r0/premerge@${HEAD}`, step: 'premerge', reconciliation: 'unread' },
      });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'reconcile', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD}`,
      });
    });

    it('RM3: a Tier 2 released hold with the PR head moved off the run head waits premerge-pending, on the act and after a posted success', () => {
      const prMoved = { state: 'open' as const, head12: OTHER, containsLaneHead: true };
      const actFacts = baseFacts({
        state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'none',
        pr: prMoved, attempt: attemptFact(), merge: { oneWayDoor: false, policyGrant: false },
      });
      assertDecision(actFacts, record({}), decide(record({}), actFacts), { kind: 'wait', reason: 'premerge-pending' });
      const successFacts = baseFacts({
        state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: prMoved, attempt: attemptFact(),
      });
      assertDecision(successFacts, record({}), decide(record({}), successFacts), { kind: 'wait', reason: 'premerge-pending' });
    });

    it('RM3 fix round 2: a PR head move that shares the 12-character prefix waits premerge-pending at full sha precision, on the act and after a posted success', () => {
      const headSha = `${HEAD}${'0'.repeat(28)}`;
      const movedSha = `${HEAD}${'f'.repeat(28)}`;
      const prMoved = { state: 'open' as const, head12: HEAD, headSha: movedSha, containsLaneHead: true };
      const actFacts = baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'none',
        pr: prMoved, attempt: attemptFact(), merge: { oneWayDoor: false, policyGrant: false },
      });
      assertDecision(actFacts, record({}), decide(record({}), actFacts), { kind: 'wait', reason: 'premerge-pending' });
      const successFacts = baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: prMoved, attempt: attemptFact(),
      });
      assertDecision(successFacts, record({}), decide(record({}), successFacts), { kind: 'wait', reason: 'premerge-pending' });
      // The same head at full sha precision still falls through to merge-enqueue.
      const sameFacts = baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: { state: 'open', head12: HEAD, headSha, containsLaneHead: true }, attempt: attemptFact(),
      });
      expect(decide(record({}), sameFacts)).toEqual({
        kind: 'act', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
      });
      // Tier 1 is unchanged: the same-prefix move never holds a Tier 1 released premerge.
      const tier1Facts = baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: prMoved, attempt: attemptFact(),
      });
      expect(decide(record({ tier: 1 }), tier1Facts)).toEqual({
        kind: 'act', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
      });
    });

    describe('U6: a head move by a clean base merge carries the release', () => {
      const FROM = `${HEAD}${'0'.repeat(28)}`;
      const TO_12 = 'ffffffffffff';
      const TO = `${TO_12}${'1'.repeat(28)}`;
      const carry = (toHeadSha: string = TO) => ({
        attemptId: 'attempt-1', fromHeadSha: FROM, toHeadSha, mainParentSha: 'c'.repeat(40), mainRangeBaseSha: 'e'.repeat(40),
        changedPaths: ['src/a.ts'], decidedAtIso: '2026-11-27T12:00:00.000Z', reason: 'base-merge-clean' as const,
      });
      const moved = (extra: Partial<LaneRunFacts>): LaneRunFacts => baseFacts({
        state: 'merging', head12: HEAD, headSha: FROM, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'none',
        pr: { state: 'open', head12: TO_12, headSha: TO, containsLaneHead: true }, attempt: attemptFact(),
        merge: { oneWayDoor: false, policyGrant: false }, ...extra,
      });

      it('acts premerge on the PR head key when the carry matches, and falls through to the merge tail once success is posted there', () => {
        const actFacts = moved({ premergeCarry: carry() });
        expect(decide(record({}), actFacts)).toEqual({
          kind: 'act', step: 'premerge', key: `${RUN_ID}/r0/premerge@${TO_12}`, round: 0, seatIndex: 0, head12: TO_12, retry: null,
        });
        const posted = moved({ premergeCarry: carry(), premergePost: 'success', merge: { oneWayDoor: false, policyGrant: true } });
        expect(decide(record({}), posted)).toMatchObject({ kind: 'act', step: 'merge-enqueue' });
      });

      it('never lets a carry for another head release the hold', () => {
        const wrong = moved({ premergeCarry: carry(`${TO_12}${'2'.repeat(28)}`) });
        expect(decide(record({}), wrong)).toEqual({ kind: 'wait', reason: 'premerge-pending' });
      });

      it('parks branch-behind when the carry evidence refused the move, on the act and on a pending premerge intent', () => {
        const refused = moved({ premergeCarryRefused: true });
        expect(decide(record({}), refused)).toEqual({ kind: 'park', reason: 'branch-behind', qualifier: null, parkedFrom: 'merging' });
        const pending = moved({
          premergeCarryRefused: true,
          pendingIntent: { key: `${RUN_ID}/r0/premerge@${HEAD}`, step: 'premerge', reconciliation: 'unread' },
        });
        expect(decide(record({}), pending)).toEqual({ kind: 'park', reason: 'branch-behind', qualifier: null, parkedFrom: 'merging' });
      });

      it('keeps waiting premerge-pending while the carry evidence is unanswered', () => {
        expect(decide(record({}), moved({ premergeCarryRefused: false }))).toEqual({ kind: 'wait', reason: 'premerge-pending' });
        expect(decide(record({}), moved({}))).toEqual({ kind: 'wait', reason: 'premerge-pending' });
      });
    });

    it('RM3 helper round 2: a queue outcome on a Tier 2 run whose PR head the queue moved is handled, never masked by premerge-pending', () => {
      const headSha = `${HEAD}${'0'.repeat(28)}`;
      const movedSha = `${HEAD}${'f'.repeat(28)}`;
      const queued = (mergeEnqueue: LaneRunFacts['mergeEnqueue']): LaneRunFacts => baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: { state: 'open', head12: HEAD, headSha: movedSha, containsLaneHead: true }, attempt: attemptFact(), mergeEnqueue,
      });
      expect(decide(record({}), queued('none'))).toEqual({ kind: 'wait', reason: 'premerge-pending' });
      assertDecision(queued('dropped-fixable'), record({}), decide(record({}), queued('dropped-fixable')), { kind: 'enter', to: 'fixing' });
      assertDecision(queued('held'), record({}), decide(record({}), queued('held')), {
        kind: 'park', reason: 'owner-merge', qualifier: null, parkedFrom: 'merging',
      });
      assertDecision(queued('stuck'), record({}), decide(record({}), queued('stuck')), {
        kind: 'park', reason: 'step-refused', qualifier: 'merge-enqueue', parkedFrom: 'merging',
      });
    });

    it('RM3 helper round: a missing full sha on either side stays premerge-pending, never trusting a shared 12-character prefix', () => {
      const headSha = `${HEAD}${'0'.repeat(28)}`;
      const missingLane = baseFacts({
        state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: { state: 'open', head12: HEAD, headSha, containsLaneHead: true }, attempt: attemptFact(),
      });
      assertDecision(missingLane, record({}), decide(record({}), missingLane), { kind: 'wait', reason: 'premerge-pending' });
      const missingPr = baseFacts({
        state: 'merging', head12: HEAD, headSha, acceptedHead12: HEAD, preMerge: 'passed', premergePost: 'success',
        pr: { state: 'open', head12: HEAD, containsLaneHead: true }, attempt: attemptFact(),
      });
      assertDecision(missingPr, record({}), decide(record({}), missingPr), { kind: 'wait', reason: 'premerge-pending' });
    });

    it('RM3: a head move after premerge success re-enters gating (G7 unchanged), and the new head posts pending, never success', () => {
      const movedFacts = baseFacts({
        state: 'merging', head12: OTHER, acceptedHead12: HEAD, preMerge: 'none', premergePost: 'success',
        pr: { state: 'open', head12: OTHER, containsLaneHead: true }, attempt: attemptFact(),
      });
      assertDecision(movedFacts, record({}), decide(record({}), movedFacts), { kind: 'enter', to: 'gating' });
      // The new head's journal key holds no premerge result: once the run is
      // accepted at the new head, the hold is `wait` and the act posts pending.
      const newHeadFacts = baseFacts({
        state: 'merging', head12: OTHER, acceptedHead12: OTHER, preMerge: 'none', premergePost: 'none',
        pr: { state: 'open', head12: OTHER, containsLaneHead: true }, attempt: attemptFact(), merge: { oneWayDoor: false, policyGrant: false },
        preMergeReviewWired: false,
      });
      assertDecision(newHeadFacts, record({}), decide(record({}), newHeadFacts), {
        kind: 'act', step: 'premerge', key: `${RUN_ID}/r0/premerge@${OTHER}`, round: 0, seatIndex: 0, head12: OTHER, retry: null,
      });
    });

    it('RM3: Tier 1 is unchanged — a PR head mismatch never holds a Tier 1 released premerge', () => {
      const rec = record({ tier: 1 });
      const facts = baseFacts({
        state: 'merging', head12: HEAD, acceptedHead12: HEAD, preMerge: 'none', premergePost: 'success',
        pr: { state: 'open', head12: OTHER, containsLaneHead: true }, attempt: attemptFact(),
      });
      assertDecision(facts, rec, decide(rec, facts), {
        kind: 'act', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
      });
    });
  });
});

describe('rounds across the run', () => {
  it('a failed first gate enters fixing', () => {
    const facts = baseFacts({ state: 'gating', gate: 'failed' });
    assertDecision(facts, record({}), decide(record({}), facts), { kind: 'enter', to: 'fixing' });
  });

  it('fixing with a collected prior attempt prepares round 1', () => {
    const rec = record({ attemptIds: ['attempt-example-1'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r1/prepare/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('fixing with a prepared round-1 attempt dispatches round 1', () => {
    const rec = record({ attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'dispatch', key: `${RUN_ID}/r1/dispatch/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('at round 2 a failed code review parks blocker-after-round-2', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = reviewFacts('code-review', { verdict: 'failed' });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'code-review',
    });
  });

  it('failed CI at round 2 parks ci-failed-no-rounds', () => {
    const rec = record({ round: 2, attemptIds: ['a1', 'a2', 'a3'] });
    const facts = baseFacts({ state: 'watching-ci', head12: HEAD, acceptedHead12: HEAD, ci: 'failed' });
    assertDecision(facts, rec, decide(rec, facts), {
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
  });
});

describe('stop retries', () => {
  it('G4d stop retry follows stopsIssued', () => {
    const zero = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(decide(record({}), zero)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const three = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact({ stopsIssued: 3 }) });
    expect(decide(record({}), three)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0/retry3`, round: 0, seatIndex: 0, head12: null, retry: 3,
    });
    const ten = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact({ stopsIssued: 10 }) });
    expect(decide(record({}), ten)).toEqual({ kind: 'wait', reason: 'stop-unconfirmed' });
  });

  it('U5 exhausted parks ambiguous stop', () => {
    const facts = baseFacts({
      state: 'running',
      attempt: attemptFact({ deadlineIso: '2026-10-27T09:00:00.000Z', stopsIssued: 10 }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'stop', parkedFrom: 'running',
    });
  });
});

describe('inconsistent input never throws', () => {
  it('a rejected nowIso is inconsistent', () => {
    expect(decide(record({}), baseFacts(), 'soon')).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('a step needing a head with a null head is inconsistent', () => {
    const facts = baseFacts({ state: 'gating', gate: 'none', head12: null, attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('a state needing an attempt with none is inconsistent', () => {
    const facts = baseFacts({ state: 'running', attempt: null });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it('a throwing merge getter is inconsistent', () => {
    const facts = baseFacts({
      state: 'merging', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: true },
    });
    Object.defineProperty(facts, 'merge', {
      get() {
        throw new Error('boom');
      },
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});

describe('laneRunAttemptPhaseOf', () => {
  it('maps every attempt state to a phase, and anything else to blocked', () => {
    expect(laneRunAttemptPhaseOf('intent-recorded')).toBe('prepared');
    expect(laneRunAttemptPhaseOf('dispatching')).toBe('dispatching');
    expect(laneRunAttemptPhaseOf('running')).toBe('running');
    expect(laneRunAttemptPhaseOf('reconciling')).toBe('running');
    expect(laneRunAttemptPhaseOf('blocked')).toBe('blocked');
    expect(laneRunAttemptPhaseOf('ended')).toBe('ended');
    expect(laneRunAttemptPhaseOf('collected')).toBe('collected');
    expect(laneRunAttemptPhaseOf('cancelled')).toBe('cancelled');
    for (const state of ATTEMPT_STATES) {
      expect(laneRunAttemptPhaseOf(state)).not.toBe(undefined);
    }
    expect(laneRunAttemptPhaseOf('XYZZY')).toBe('blocked');
    expect(laneRunAttemptPhaseOf(42)).toBe('blocked');
  });
});

describe('cancel and modes (plan §3.9.1)', () => {
  it('G4e cancels under the stop key in either mode', () => {
    for (const stopMode of ['force', 'graceful'] as const) {
      const facts = baseFacts({
        state: 'running', stopMode, attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none' }),
      });
      expect(decide(record({}), facts)).toEqual({
        kind: 'cancel',
        key: `${RUN_ID}/r0/stop/0`,
        attemptId: 'attempt-example-1',
        round: 0,
        seatIndex: 0,
        retry: null,
      });
    }
  });

  it('G4e retry suffix follows stopsIssued and 10 waits stop-unconfirmed', () => {
    const two = baseFacts({
      state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none', stopsIssued: 2 }),
    });
    expect(decide(record({}), two)).toEqual({
      kind: 'cancel',
      key: `${RUN_ID}/r0/stop/0/retry2`,
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      retry: 2,
    });
    const ten = baseFacts({
      state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none', stopsIssued: 10 }),
    });
    expect(decide(record({}), ten)).toEqual({ kind: 'wait', reason: 'stop-unconfirmed' });
  });

  it('G4e cancels even when halted', () => {
    const facts = baseFacts({
      state: 'running', halted: true, stopMode: 'force', attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none' }),
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'cancel',
      key: `${RUN_ID}/r0/stop/0`,
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      retry: null,
    });
  });

  it('G4e cancels a not-started dispatch too', () => {
    const facts = baseFacts({
      state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'prepared', dispatchResult: 'not-started' }),
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'cancel',
      key: `${RUN_ID}/r0/stop/0`,
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      retry: null,
    });
  });

  it('graceful with a started prepared attempt parks ambiguous dispatch, never acts stop', () => {
    const facts = baseFacts({
      state: 'running', stopMode: 'graceful', attempt: attemptFact({ phase: 'prepared' }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running',
    });
  });

  it('the same graceful prepared attempt reconciles while parked, then enters stopped once ended', () => {
    const rec = record({ parked: PARKED_UNCONFIRMED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked', stopMode: 'graceful', attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });
    const ended = { ...facts, attempt: attemptFact({ phase: 'ended' }) };
    assertDecision(ended, rec, decide(rec, ended), { kind: 'enter', to: 'stopped' });
  });

  it('force with a started prepared attempt reconciles, never acts stop, in parked too', () => {
    const running = baseFacts({
      state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(record({}), running)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });
    const parkedRec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const parked = baseFacts({
      state: 'parked', stopMode: 'force', attempt: attemptFact({ phase: 'prepared' }),
    });
    expect(decide(parkedRec, parked)).toEqual({
      kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/reconcile/0`,
    });
  });

  it('the same force with halted parks halted', () => {
    const facts = baseFacts({
      state: 'running', halted: true, stopMode: 'force', attempt: attemptFact({ phase: 'prepared' }),
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'running',
    });
  });

  it('a graceful drain collects, gates and ends stopped once the gate passes', () => {
    const rec = record({});
    const grace = { stopRequestedAtIso: '2026-10-27T09:16:00.000Z' };

    const s1 = baseFacts({ state: 'running', stopMode: 'graceful', attempt: attemptFact(), ...grace });
    expect(decide(rec, s1)).toEqual({ kind: 'wait', reason: 'stop-draining' });

    const s2 = baseFacts({ state: 'running', stopMode: 'graceful', attempt: attemptFact({ phase: 'ended' }), ...grace });
    assertDecision(s2, rec, decide(rec, s2), { kind: 'enter', to: 'collecting' });

    const s3 = baseFacts({ state: 'collecting', stopMode: 'graceful', attempt: attemptFact({ phase: 'collected', collection: null }), ...grace });
    expect(decide(rec, s3)).toEqual({
      kind: 'act', step: 'collect', key: `${RUN_ID}/r0/collect/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });

    const sealed = { commits: 2, manifest: 'sealed' as const, headUnchanged: false };
    const s4 = baseFacts({ state: 'collecting', stopMode: 'graceful', attempt: attemptFact({ phase: 'collected', collection: sealed }), ...grace });
    assertDecision(s4, rec, decide(rec, s4), { kind: 'enter', to: 'gating' });

    const s5 = baseFacts({ state: 'gating', stopMode: 'graceful', attempt: attemptFact({ phase: 'collected', collection: sealed }), head12: HEAD, ...grace });
    expect(decide(rec, s5)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });

    const s6 = baseFacts({ state: 'gating', stopMode: 'graceful', attempt: attemptFact({ phase: 'collected', collection: sealed }), head12: HEAD, gate: 'pending', ...grace });
    expect(decide(rec, s6)).toEqual({ kind: 'wait', reason: 'gate-pending' });

    const s7 = baseFacts({ state: 'gating', stopMode: 'graceful', attempt: attemptFact({ phase: 'collected', collection: sealed }), head12: HEAD, gate: 'passed', ...grace });
    assertDecision(s7, rec, decide(rec, s7), { kind: 'enter', to: 'stopped' });
  });

  it('a decided failed or unknown gate ends the drain stopped, never fixing or ambiguous', () => {
    const rec = record({});
    const base: Partial<LaneRunFacts> = {
      state: 'gating',
      stopMode: 'graceful',
      head12: HEAD,
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 2, manifest: 'sealed' } }),
    };
    const failed = baseFacts({ ...base, gate: 'failed' });
    assertDecision(failed, rec, decide(rec, failed), { kind: 'enter', to: 'stopped' });
    const unknown = baseFacts({ ...base, gate: 'unknown' });
    assertDecision(unknown, rec, decide(rec, unknown), { kind: 'enter', to: 'stopped' });
  });

  it('a zero-commit collection ends the drain stopped, never preparing the next seat', () => {
    const rec = record({});
    const attempt = attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 0, manifest: 'sealed' } });
    const collecting = baseFacts({ state: 'collecting', stopMode: 'graceful', stopRequestedAtIso: '2026-10-27T09:16:00.000Z', attempt });
    assertDecision(collecting, rec, decide(rec, collecting), { kind: 'enter', to: 'seat-failed' });
    const seatFailed = baseFacts({ state: 'seat-failed', stopMode: 'graceful', attempt });
    assertDecision(seatFailed, rec, decide(rec, seatFailed), { kind: 'enter', to: 'stopped' });
  });

  it('an unsealed collection parks, then the parked run enters stopped', () => {
    const attempt = attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 2, manifest: 'missing' } });
    const rec = record({});
    const collecting = baseFacts({ state: 'collecting', stopMode: 'graceful', stopRequestedAtIso: '2026-10-27T09:16:00.000Z', attempt });
    assertDecision(collecting, rec, decide(rec, collecting), {
      kind: 'park', reason: 'artifacts-unsealed', qualifier: null, parkedFrom: 'collecting',
    });
    const parkedRec = record({
      parked: { reason: 'artifacts-unsealed', qualifier: null, parkedFrom: 'collecting', questionId: null },
      parkCount: 1,
    });
    const parked = baseFacts({ state: 'parked', stopMode: 'graceful', attempt });
    assertDecision(parked, parkedRec, decide(parkedRec, parked), { kind: 'enter', to: 'stopped' });
  });

  it('grace: the stop grace decides between stop-draining and stop-grace-exceeded', () => {
    const rec = record({});
    const attempt = attemptFact();
    const within = baseFacts({ state: 'running', stopMode: 'graceful', attempt, stopRequestedAtIso: '2026-10-27T09:16:00.000Z' });
    expect(decide(rec, within)).toEqual({ kind: 'wait', reason: 'stop-draining' });
    const exceeded = baseFacts({ state: 'running', stopMode: 'graceful', attempt, stopRequestedAtIso: '2026-10-27T09:15:00.000Z' });
    expect(decide(rec, exceeded)).toEqual({ kind: 'wait', reason: 'stop-grace-exceeded' });
    const none = baseFacts({ state: 'running', stopMode: 'graceful', attempt, stopRequestedAtIso: null });
    expect(decide(rec, none)).toEqual({ kind: 'wait', reason: 'stop-grace-exceeded' });
  });

  it('GD7: a collecting drain with no live attempt and the grace passed enters stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'collecting',
      stopMode: 'graceful',
      stopRequestedAtIso: '2026-10-27T09:00:00.000Z',
      attempt: attemptFact({ phase: 'collected', collection: null }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
  });

  it('GD7: the same collecting drain inside the grace still lets the collecting rules decide', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'collecting',
      stopMode: 'graceful',
      stopRequestedAtIso: '2026-10-27T09:16:00.000Z',
      attempt: attemptFact({ phase: 'collected', collection: null }),
    });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'collect', key: `${RUN_ID}/r0/collect/0/a1`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('GD7: a gating drain with no live attempt and the grace passed enters stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'gating',
      stopMode: 'graceful',
      stopRequestedAtIso: '2026-10-27T09:00:00.000Z',
      head12: HEAD,
      gate: 'none',
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 2, manifest: 'sealed' } }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
  });

  it('GD7: a live running attempt past the grace still waits stop-grace-exceeded', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'running',
      stopMode: 'graceful',
      stopRequestedAtIso: '2026-10-27T09:00:00.000Z',
      attempt: attemptFact(),
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'stop-grace-exceeded' });
  });

  it('GD7: a missing stopRequestedAtIso with no live attempt in collecting enters stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'collecting',
      stopMode: 'graceful',
      stopRequestedAtIso: null,
      attempt: attemptFact({ phase: 'collected', collection: null }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
  });

  it('GD7: an invalid stopRequestedAtIso with no live attempt in collecting enters stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'collecting',
      stopMode: 'graceful',
      stopRequestedAtIso: 'not-a-timestamp',
      attempt: attemptFact({ phase: 'collected', collection: null }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
  });

  it('the run deadline still stops the attempt under a graceful stop', () => {
    const rec = record({});
    const facts = baseFacts({ state: 'running', stopMode: 'graceful', attempt: attemptFact({ deadlineIso: NOW }) });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('a halt parks the drain and it continues once lifted', () => {
    const attempt = attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 2, manifest: 'sealed' } });
    const rec = record({});
    const halted = baseFacts({ state: 'gating', stopMode: 'graceful', halted: true, head12: HEAD, gate: 'none', attempt });
    assertDecision(halted, rec, decide(rec, halted), { kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'gating' });

    const parkedRec = record({
      parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const lifted = baseFacts({ state: 'parked', stopMode: 'graceful', halted: false, head12: HEAD, gate: 'none', attempt });
    assertDecision(lifted, parkedRec, decide(parkedRec, lifted), { kind: 'enter', to: 'gating' });

    const resumed = baseFacts({ state: 'gating', stopMode: 'graceful', halted: false, head12: HEAD, gate: 'none', stopRequestedAtIso: '2026-10-27T09:16:00.000Z', attempt });
    expect(decide(rec, resumed)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}`, round: 0, seatIndex: 0, head12: HEAD, retry: null,
    });
  });

  it('a force stop escalates over the graceful drain', () => {
    const rec = record({});
    const facts = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(decide(rec, facts)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it.each(['brief-check', 'code-review', 'fixing', 'accepting', 'awaiting-premerge', 'opening-pr', 'watching-ci', 'merging'] as const)(
    'a graceful stop ends the collected attempt in %s as stopped',
    (state) => {
      const rec = record({});
      const facts = baseFacts({
        state,
        stopMode: 'graceful',
        attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 2, manifest: 'sealed' } }),
        head12: HEAD,
        acceptedHead12: HEAD,
      });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'stopped' });
    },
  );

  it('an ambiguous park with a live attempt stands under a graceful stop', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const facts = baseFacts({ state: 'parked', stopMode: 'graceful', attempt: attemptFact() });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('force over graceful stops a running attempt', () => {
    const facts = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('force stops a session-less dispatching attempt by worktree', () => {
    const facts = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact({ phase: 'dispatching' }) });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });
});

describe('halt-marker exit (G4h)', () => {
  it('a halted park with a stop lifts to running, then the next call stops', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked', halted: false, stopMode: 'force', attempt: attemptFact(),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'running' });

    const next = baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(decide(record({}), next)).toEqual({
      kind: 'act', step: 'stop', key: `${RUN_ID}/r0/stop/0`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
  });

  it('the same with halted true waits parked (G4b)', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked', halted: true, stopMode: 'force', attempt: attemptFact(),
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a plain halted park with no stop waits parked (G5)', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', halted: true });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('G4h: a halted park with no stop pending enters parkedFrom once the halt is lifted', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', halted: false, stopMode: null, pendingIntent: null });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'running' });
  });

  it('halted park stays parked while halted is true', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', halted: true, stopMode: null, pendingIntent: null });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('non-halted parks never exit via G4h when halted is false', () => {
    for (const reason of ['blocker-after-round-2', 'one-way-door', 'stop-unconfirmed']) {
      const rec = record({
        parked: { reason, qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
      });
      const facts = baseFacts({ state: 'parked', halted: false, stopMode: null, pendingIntent: null });
      expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('force stop with unread gate intent abandons gate before G4h on halt lift', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const key = `${RUN_ID}/r0/gate/0@${HEAD}`;
    const facts = baseFacts({
      state: 'parked',
      halted: false,
      stopMode: 'force',
      attempt: attemptFact(),
      pendingIntent: { key, step: 'gate', reconciliation: 'unread' },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'abandon-gate', key });
  });
});

describe('merged before stopped (G3d)', () => {
  it('a landed merge ends merged under a graceful stop', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging', stopMode: 'graceful', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a merge at another head that contains the lane head ends merged under a stop (CT-2a)', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging', stopMode: 'graceful', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a merge at another head parks ambiguous merge under a stop', () => {
    const facts = baseFacts({
      state: 'merging', stopMode: 'graceful', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false },
    });
    assertDecision(facts, record({}), decide(record({}), facts), {
      kind: 'park', reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging',
    });
  });

  it('an unread merge intent reconciles before any stop', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'graceful',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
      pendingIntent: { key: `${RUN_ID}/r0/merge/0@${HEAD}`, step: 'merge', reconciliation: 'unread' },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'merge', key: `${RUN_ID}/r0/merge/0@${HEAD}` });
  });
});

describe('KF-1: a lost dispatching conduct is repaired, never re-prepared', () => {
  it('a ready run with a started, still-live attempt enters dispatching (not a second prepare)', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'ready',
      attempt: attemptFact({ phase: 'dispatching', dispatchResult: 'started' }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'dispatching' });
  });

  it('a seat-failed run with a started, still-live attempt enters dispatching (not a second prepare)', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'seat-failed',
      attempt: attemptFact({ phase: 'dispatching', dispatchResult: 'started' }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'dispatching' });
  });

  it('a fixing run with a started round+1 attempt enters dispatching (not a second prepare)', () => {
    const rec = record({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] });
    const facts = baseFacts({
      state: 'fixing',
      attempt: attemptFact({ attemptId: 'attempt-example-2', round: 1, phase: 'dispatching', dispatchResult: 'started' }),
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'dispatching' });
  });

  it('an ended or cancelled attempt never repairs: seat-failed prepares the retry, fixing waits', () => {
    const ended = baseFacts({
      state: 'seat-failed',
      attempt: attemptFact({ phase: 'ended', dispatchResult: 'started' }),
    });
    expect(decide(record({}), ended)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r0/prepare/0/a2`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const cancelled = baseFacts({
      state: 'seat-failed',
      attempt: attemptFact({ phase: 'cancelled', dispatchResult: 'started' }),
    });
    expect(decide(record({}), cancelled)).toEqual({
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r0/prepare/0/a2`, round: 0, seatIndex: 0, head12: null, retry: null,
    });
    const prior = baseFacts({ state: 'fixing', attempt: attemptFact({ phase: 'running', dispatchResult: 'started' }) });
    expect(decide(record({}), prior)).toEqual({ kind: 'wait', reason: 'prior-not-ended' });
  });
});

describe('KF-1: halt blocks the collect and gate reconcile (G3a under halt)', () => {
  const collectIntent = { key: `${RUN_ID}/r0/collect/0`, step: 'collect' as const, reconciliation: 'unread' as const };

  it('a pending collect intent under a halt takes the halt decision, not the reconcile', () => {
    const facts = baseFacts({
      state: 'collecting',
      halted: true,
      attempt: attemptFact({ phase: 'ended' }),
      pendingIntent: collectIntent,
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
  });

  it('the same pending collect intent without a halt reconciles as today', () => {
    const facts = baseFacts({
      state: 'collecting',
      attempt: attemptFact({ phase: 'ended' }),
      pendingIntent: collectIntent,
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'reconcile', step: 'collect', key: collectIntent.key });
  });

  it('a pending gate intent under a halt takes the halt decision, not the reconcile', () => {
    const facts = baseFacts({
      state: 'gating',
      halted: true,
      attempt: attemptFact({ phase: 'collected', collection: { headUnchanged: false, commits: 1, manifest: 'sealed' } }),
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'unread' },
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'wait', reason: 'halted' });
  });

  it('a pending dispatch intent under a halt is still reconciled', () => {
    const facts = baseFacts({
      state: 'ready',
      halted: true,
      attempt: attemptFact({ phase: 'dispatching', dispatchResult: 'started' }),
      pendingIntent: { key: `${RUN_ID}/r0/dispatch/0/a1`, step: 'dispatch', reconciliation: 'unread' },
    });
    expect(decide(record({}), facts)).toEqual({ kind: 'reconcile', step: 'dispatch', key: `${RUN_ID}/r0/dispatch/0/a1` });
  });
});

describe('G3b0 (R4a): the settled open-pr park', () => {
  const PARKED_AMBIGUOUS_OPEN_PR = {
    reason: 'ambiguous',
    qualifier: 'open-pr',
    parkedFrom: 'opening-pr',
    questionId: null,
  };
  const openPrPath: NonNullable<LaneRunFacts['pr']> = { state: 'open', head12: HEAD, containsLaneHead: false };

  it('a settled open-pr park enters watching-ci', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: openPrPath });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'watching-ci' });
  });

  it('the park waits while record.prNumber is null', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: openPrPath });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('the park waits while the spent key is unsettled', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      pr: openPrPath,
      pendingIntent: { key: `${RUN_ID}/r0/open-pr/0@${HEAD}`, step: 'open-pr', reconciliation: 'ambiguous' },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a changed PR head keeps the park', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: { state: 'open', head12: '000000000000', containsLaneHead: false } });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('no PR fact keeps the park', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: null });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a closed PR keeps the park', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1, prNumber: 7 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: { state: 'closed', head12: HEAD, containsLaneHead: false } });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('another ambiguous step keeps the park', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging', questionId: null },
      parkCount: 1,
      prNumber: 7,
    });
    const facts = baseFacts({ state: 'parked', head12: HEAD, pr: openPrPath });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });
});

describe('G3f (R4b): a merged PR with the lane head leaves branch-behind and ambiguous open-pr parks', () => {
  const PARKED_BRANCH_BEHIND = { reason: 'branch-behind', qualifier: null, parkedFrom: 'merging', questionId: null };
  const PARKED_AMBIGUOUS_OPEN_PR = { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null };
  const mergedAtHead: NonNullable<LaneRunFacts['pr']> = { state: 'merged', head12: HEAD, containsLaneHead: true };
  const mergedOtherHeadContaining: NonNullable<LaneRunFacts['pr']> = { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true };
  const mergedOtherHeadNotContaining: NonNullable<LaneRunFacts['pr']> = { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false };

  it('a branch-behind park enters merged when its merged PR carries the lane head', () => {
    const rec = record({ parked: PARKED_BRANCH_BEHIND, parkCount: 1 });
    for (const pr of [mergedAtHead, mergedOtherHeadContaining]) {
      const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('an ambiguous open-pr park enters merged when its merged PR carries the lane head', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1 });
    for (const pr of [mergedAtHead, mergedOtherHeadContaining]) {
      const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('a merged PR that does not carry the lane head keeps both parks', () => {
    for (const parked of [PARKED_BRANCH_BEHIND, PARKED_AMBIGUOUS_OPEN_PR]) {
      const rec = record({ parked, parkCount: 1 });
      const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedOtherHeadNotContaining });
      expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('a closed or open PR keeps both parks', () => {
    for (const parked of [PARKED_BRANCH_BEHIND, PARKED_AMBIGUOUS_OPEN_PR]) {
      const rec = record({ parked, parkCount: 1 });
      const closed = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'closed', head12: HEAD, containsLaneHead: false } });
      expect(decide(rec, closed)).toEqual({ kind: 'wait', reason: 'parked' });
      const open = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: { state: 'open', head12: HEAD, containsLaneHead: true } });
      expect(decide(rec, open)).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('no PR fact keeps both parks', () => {
    for (const parked of [PARKED_BRANCH_BEHIND, PARKED_AMBIGUOUS_OPEN_PR]) {
      const rec = record({ parked, parkCount: 1 });
      const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: null });
      expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('an ambiguous pending intent cannot shadow the merged exit', () => {
    const rec = record({ parked: PARKED_AMBIGUOUS_OPEN_PR, parkCount: 1 });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: { key: `${RUN_ID}/r0/open-pr/0@${HEAD}`, step: 'open-pr', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3f: a step-refused open-pr park enters merged once its PR merges containing the lane head', () => {
    const rec = record({ parked: { reason: 'step-refused', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null }, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3f: a stop-unconfirmed park enters merged once its PR merges containing the lane head', () => {
    const rec = record({ parked: PARKED_UNCONFIRMED, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('G3f: a parked run with a saved question id ends merged once its PR carries the lane head', () => {
    const rec = record({ parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'running', questionId: 'question-example-1' }, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('R4c: eligible parks leave once their merged PR carries the lane head', () => {
    for (const parked of [
      { reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging', questionId: null },
      { reason: 'halted', qualifier: null, parkedFrom: 'running', questionId: null },
      { reason: 'step-refused', qualifier: 'premerge', parkedFrom: 'merging', questionId: null },
      { reason: 'fix-no-progress', qualifier: null, parkedFrom: 'fixing', questionId: null },
      { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
    ]) {
      const rec = record({ parked, parkCount: 1 });
      const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('R4c: a halt keeps today\u2019s behaviour even with a merged PR carrying the lane head', () => {
    const rec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', halted: true, head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });
});

describe('G3f (R4c): a merged PR carrying the lane head ends the run from any waiting state', () => {
  const mergedAtHead: NonNullable<LaneRunFacts['pr']> = { state: 'merged', head12: HEAD, containsLaneHead: true };
  const mergedOtherHeadNotContaining: NonNullable<LaneRunFacts['pr']> = { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false };
  const premergeIntent = { key: `${RUN_ID}/r0/premerge/0@${HEAD}`, step: 'premerge' as const, reconciliation: 'unread' as const };

  it('merging with an unread premerge intent and a merged PR carrying the head enters merged', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: premergeIntent,
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('the same with a recorded stop enters merged, never stopped', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'graceful',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: premergeIntent,
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('awaiting-premerge and watching-ci enter merged when the PR merged with the head', () => {
    for (const state of ['awaiting-premerge', 'watching-ci'] as const) {
      const rec = record({});
      const facts = baseFacts({ state, head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('a merged PR not carrying the head, in merging with the pending intent, is not merged', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedOtherHeadNotContaining,
      pendingIntent: premergeIntent,
      preMergeReviewWired: false,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'premerge', key: premergeIntent.key });
  });

  it('an open PR with a pending intent is unchanged', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'open', head12: HEAD, containsLaneHead: true },
      pendingIntent: premergeIntent,
      preMergeReviewWired: false,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'premerge', key: premergeIntent.key });
  });

  it('an unread merge intent reconciles first instead of entering merged', () => {
    const rec = record({});
    const mergeIntent = { key: `${RUN_ID}/r0/merge/0@${HEAD}`, step: 'merge' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: mergeIntent,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'merge', key: mergeIntent.key });
  });

  it('an unread intent shadows the merged PR rule unless its step is premerge', () => {
    const rec = record({});
    const openPrIntent = { key: `${RUN_ID}/r0/open-pr/0@${HEAD}`, step: 'open-pr' as const, reconciliation: 'unread' as const };
    const facts = baseFacts({
      state: 'watching-ci',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: openPrIntent,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'reconcile', step: 'open-pr', key: openPrIntent.key });
  });

  it('a park with a non-null questionId enters merged', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: 'question-1' },
      parkCount: 1,
    });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a one-way-door park with a merged PR at the lane head enters merged', () => {
    const rec = record({
      parked: { reason: 'one-way-door', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: 1,
    });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a one-way-door park with an owner question enters merged', () => {
    const rec = record({
      parked: { reason: 'one-way-door', qualifier: null, parkedFrom: 'merging', questionId: 'question-example-1' },
      parkCount: 1,
    });
    const facts = baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a parked run whose latest attempt is still live returns null and stays parked', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    for (const phase of ['dispatching', 'running', 'blocked'] as const) {
      const facts = baseFacts({
        state: 'parked',
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: mergedAtHead,
        attempt: attemptFact({ phase }),
      });
      expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('a parked run whose latest attempt is not live enters merged', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    for (const phase of ['ended', 'collected', 'cancelled'] as const) {
      const facts = baseFacts({
        state: 'parked',
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: mergedAtHead,
        attempt: attemptFact({ phase }),
      });
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
  });

  it('a halted merging run with an unread premerge intent and a merged PR stays unchanged', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      halted: true,
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: premergeIntent,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'halted' });
  });

  it('a parked run with a pending ambiguous intent and a merged PR enters merged', () => {
    const rec = record({
      parked: { reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging', questionId: null },
      parkCount: 1,
    });
    const facts = baseFacts({
      state: 'parked',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
      pendingIntent: { key: `${RUN_ID}/r0/merge/0@${HEAD}`, step: 'merge', reconciliation: 'ambiguous' },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('owner-merge under a halt keeps its prior result', () => {
    const rec = record({
      parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: 1,
    });
    const facts = baseFacts({
      state: 'parked',
      halted: true,
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: mergedAtHead,
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a head mismatch with containsLaneHead: true counts and enters merged', () => {
    const rec = record({});
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: true },
    });
    assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
  });

  it('a null head with containsLaneHead: false does not count', () => {
    const rec = record({
      parked: { reason: 'branch-behind', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: 1,
    });
    const facts = baseFacts({
      state: 'parked',
      head12: null,
      acceptedHead12: HEAD,
      pr: { state: 'merged', head12: HEAD, containsLaneHead: false },
    });
    expect(decide(rec, facts)).toEqual({ kind: 'wait', reason: 'parked' });
  });
});

describe('G3f / REM-MERGEDRUN: a parked run with a saved question id', () => {
  const mergedAtHead: NonNullable<LaneRunFacts['pr']> = {
    state: 'merged', head12: HEAD, containsLaneHead: true, mergedConfirmed: true, carry: 'carried',
  };
  const withQuestion = (reason: NonNullable<LaneRunRecord['parked']>['reason']): LaneRunRecord =>
    record({ parked: { reason, qualifier: null, parkedFrom: 'fixing', questionId: 'question-example-1' }, parkCount: 1 });
  const parkedFacts = (overrides: Partial<LaneRunFacts> = {}): LaneRunFacts =>
    baseFacts({ state: 'parked', head12: HEAD, acceptedHead12: HEAD, pr: mergedAtHead, ...overrides });

  it('a parked run with a saved question id ends merged when its PR merges carrying the lane head', () => {
    for (const reason of ['blocker-after-round-2', 'fix-seats-exhausted', 'fix-no-progress'] as const) {
      const rec = withQuestion(reason);
      const facts = parkedFacts();
      assertDecision(facts, rec, decide(rec, facts), { kind: 'enter', to: 'merged' });
    }
    const rec = withQuestion('blocker-after-round-2');
    const confirmedCarry = parkedFacts({
      head12: null,
      pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false, mergedConfirmed: true, carry: 'carried' },
    });
    assertDecision(confirmedCarry, rec, decide(rec, confirmedCarry), { kind: 'enter', to: 'merged' });
  });

  it('a parked run with a saved question id stays parked while halted even when the PR merged', () => {
    expect(decide(withQuestion('blocker-after-round-2'), parkedFacts({ halted: true }))).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a parked run with a saved question id stays parked when the merge does not show the head', () => {
    const rec = withQuestion('fix-seats-exhausted');
    const prs: LaneRunFacts['pr'][] = [
      { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false, mergedConfirmed: true, carry: 'answered-false' },
      { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false, mergedConfirmed: true, carry: 'unavailable' },
      { state: 'closed', head12: HEAD, containsLaneHead: false },
      null,
    ];
    for (const pr of prs) {
      expect(decide(rec, parkedFacts({ pr }))).toEqual({ kind: 'wait', reason: 'parked' });
    }
  });

  it('a parked run with a saved question id and a live attempt is not ended while live', () => {
    const rec = withQuestion('fix-no-progress');
    for (const phase of ['dispatching', 'running', 'blocked'] as const) {
      const attempt = attemptFact({ phase });
      expect(decide(rec, parkedFacts({ attempt, pr: { state: 'merged', head12: HEAD, containsLaneHead: true } }))).toEqual({
        kind: 'wait', reason: 'parked',
      });
      expect(decide(rec, parkedFacts({ attempt }))).toMatchObject({ kind: 'act', step: 'stop' });
    }
  });

  it('an unread foreign intent keeps a parked run with a question id parked', () => {
    const intent = { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate' as const, reconciliation: 'unread' as const };
    expect(decide(withQuestion('blocker-after-round-2'), parkedFacts({ pendingIntent: intent }))).toEqual({
      kind: 'reconcile', step: 'gate', key: intent.key,
    });
  });

  it('an inconsistent parked state fails closed even when the PR merged', () => {
    expect(decide(record({}), parkedFacts())).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});

describe('the global guard table', () => {
  interface GuardRow {
    /** The labelled guard branch the row exercises. */
    readonly branch: string;
    readonly rec: LaneRunRecord;
    readonly facts: LaneRunFacts;
    readonly expected: LaneRunDecision;
  }

  const OPEN_PR_PARK = { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null };
  const GATE_KEY = `${RUN_ID}/r0/gate/0@${HEAD}`;

  // One row per labelled guard branch, each built from `baseFacts` and each
  // with the decision written out by hand: the expectations never come from
  // the code under test.
  const guardRows: readonly GuardRow[] = [
    {
      branch: 'G1: a terminal state ends the run',
      rec: record({}),
      facts: baseFacts({ state: 'merged' }),
      expected: { kind: 'done' },
    },
    {
      branch: 'G2: the projected state and the record park disagree',
      rec: record({}),
      facts: baseFacts({ state: 'parked' }),
      expected: { kind: 'wait', reason: 'facts-inconsistent' },
    },
    {
      branch: 'G3f: a merged PR carrying the lane head ends the run',
      rec: record({ parked: PARKED_BLOCKER, parkCount: 1 }),
      facts: baseFacts({
        state: 'parked',
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: { state: 'merged', head12: HEAD, containsLaneHead: true },
      }),
      expected: { kind: 'enter', to: 'merged' },
    },
    {
      branch: 'STOP1: a force stop abandons an unread gate intent',
      rec: record({}),
      facts: baseFacts({
        state: 'gating',
        stopMode: 'force',
        head12: HEAD,
        attempt: attemptFact(),
        pendingIntent: { key: GATE_KEY, step: 'gate', reconciliation: 'unread' },
      }),
      expected: { kind: 'abandon-gate', key: GATE_KEY },
    },
    {
      branch: 'G3a: an unread intent reconciles first',
      rec: record({}),
      facts: baseFacts({
        state: 'running',
        attempt: attemptFact(),
        pendingIntent: { key: GATE_KEY, step: 'gate', reconciliation: 'unread' },
      }),
      expected: { kind: 'reconcile', step: 'gate', key: GATE_KEY },
    },
    {
      branch: 'G3b0: a settled open-pr park leaves by itself',
      rec: record({ parked: OPEN_PR_PARK, parkCount: 1, prNumber: 7 }),
      facts: baseFacts({
        state: 'parked',
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: { state: 'open', head12: HEAD, containsLaneHead: true },
      }),
      expected: { kind: 'enter', to: 'watching-ci' },
    },
    {
      branch: 'G3b: an ambiguous intent waits while parked',
      rec: record({ parked: PARKED_BLOCKER, parkCount: 1 }),
      facts: baseFacts({
        state: 'parked',
        pendingIntent: { key: GATE_KEY, step: 'gate', reconciliation: 'ambiguous' },
      }),
      expected: { kind: 'wait', reason: 'parked' },
    },
    {
      branch: 'G3c: an ambiguous intent parks with its step as qualifier',
      rec: record({}),
      facts: baseFacts({
        state: 'running',
        attempt: attemptFact(),
        pendingIntent: { key: `${RUN_ID}/r0/collect/0/a1`, step: 'collect', reconciliation: 'ambiguous' },
      }),
      expected: { kind: 'park', reason: 'ambiguous', qualifier: 'collect', parkedFrom: 'running' },
    },
    {
      branch: 'G3c (GU1): an ambiguous gate intent gets one fresh read under a retry key',
      rec: record({}),
      facts: baseFacts({
        state: 'gating',
        head12: HEAD,
        attempt: attemptFact(),
        pendingIntent: { key: GATE_KEY, step: 'gate', reconciliation: 'ambiguous' },
      }),
      expected: {
        kind: 'act',
        step: 'gate',
        key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`,
        round: 0,
        seatIndex: 0,
        head12: HEAD,
        retry: 1,
      },
    },
    {
      branch: 'G3d: a landed merge ends merged, never stopped',
      rec: record({}),
      facts: baseFacts({
        state: 'merging',
        stopMode: 'graceful',
        head12: HEAD,
        acceptedHead12: HEAD,
        pr: { state: 'merged', head12: 'ffffffffffff', containsLaneHead: false },
        attempt: attemptFact(),
      }),
      expected: { kind: 'park', reason: 'ambiguous', qualifier: 'merge', parkedFrom: 'merging' },
    },
    {
      branch: 'G4a: a force stop with nothing to stop ends the run',
      rec: record({}),
      facts: baseFacts({ state: 'running', stopMode: 'force', attempt: null }),
      expected: { kind: 'enter', to: 'stopped' },
    },
    {
      branch: 'G4b: a halted parked run with a stop waits',
      rec: record({ parked: PARKED_HALTED, parkCount: 1 }),
      facts: baseFacts({ state: 'parked', halted: true, stopMode: 'force', attempt: attemptFact() }),
      expected: { kind: 'wait', reason: 'parked' },
    },
    {
      branch: 'G4c: a halted run with a stop parks halted',
      rec: record({}),
      facts: baseFacts({ state: 'running', halted: true, stopMode: 'graceful', attempt: attemptFact() }),
      expected: { kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'running' },
    },
    {
      branch: 'G4d: a force stop stops a live attempt',
      rec: record({}),
      facts: baseFacts({ state: 'running', stopMode: 'force', attempt: attemptFact() }),
      expected: {
        kind: 'act',
        step: 'stop',
        key: `${RUN_ID}/r0/stop/0`,
        round: 0,
        seatIndex: 0,
        head12: null,
        retry: null,
      },
    },
    {
      branch: 'G4e: a never-dispatched prepared attempt is cancelled under its stop key',
      rec: record({}),
      facts: baseFacts({
        state: 'running',
        stopMode: 'force',
        attempt: attemptFact({ phase: 'prepared', dispatchResult: 'none' }),
      }),
      expected: {
        kind: 'cancel',
        key: `${RUN_ID}/r0/stop/0`,
        attemptId: 'attempt-example-1',
        round: 0,
        seatIndex: 0,
        retry: null,
      },
    },
    {
      branch: 'G4f / G4g: a graceful stop parks a started prepared attempt as an ambiguous dispatch',
      rec: record({}),
      facts: baseFacts({
        state: 'running',
        stopMode: 'graceful',
        attempt: attemptFact({ phase: 'prepared' }),
      }),
      expected: { kind: 'park', reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running' },
    },
    {
      branch: 'G4h: a halted park lifts by itself',
      rec: record({ parked: PARKED_HALTED, parkCount: 1 }),
      facts: baseFacts({ state: 'parked', halted: false, stopMode: 'force', attempt: attemptFact() }),
      expected: { kind: 'enter', to: 'running' },
    },
    {
      branch: 'G4i (GD3): a graceful stop drains the live attempt',
      rec: record({}),
      facts: baseFacts({
        state: 'fixing',
        stopMode: 'graceful',
        attempt: attemptFact(),
        stopRequestedAtIso: '2026-10-27T09:16:00.000Z',
      }),
      expected: { kind: 'wait', reason: 'stop-draining' },
    },
    {
      branch: 'G5: a parked run waits',
      rec: record({ parked: PARKED_BLOCKER, parkCount: 1 }),
      facts: baseFacts({ state: 'parked' }),
      expected: { kind: 'wait', reason: 'parked' },
    },
    {
      branch: 'G6: the halt allows no external action',
      rec: record({}),
      facts: baseFacts({ state: 'running', halted: true, attempt: attemptFact() }),
      expected: { kind: 'wait', reason: 'halted' },
    },
    {
      branch: 'G7: a head change re-enters gating',
      rec: record({}),
      facts: baseFacts({
        state: 'merging',
        head12: HEAD,
        acceptedHead12: 'aaaaaaaaaaaa',
        pr: { state: 'open', head12: HEAD, containsLaneHead: true },
        attempt: attemptFact(),
      }),
      expected: { kind: 'enter', to: 'gating' },
    },
    {
      branch: 'G7b: a head-change state with a missing head is inconsistent',
      rec: record({}),
      facts: baseFacts({
        state: 'pushing',
        head12: HEAD,
        acceptedHead12: null,
        pr: { state: 'open', head12: HEAD, containsLaneHead: true },
      }),
      expected: { kind: 'wait', reason: 'facts-inconsistent' },
    },
    {
      branch: 'G8: a refused state step parks step-refused',
      rec: record({}),
      facts: baseFacts({
        state: 'gating',
        gate: 'none',
        head12: HEAD,
        attempt: attemptFact(),
        refusedStep: 'gate',
      }),
      expected: { kind: 'park', reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating' },
    },
    {
      branch: 'G8b: a refused prepare parks step-refused',
      rec: record({}),
      facts: baseFacts({ state: 'ready', attempt: attemptFact(), refusedStep: 'prepare' }),
      expected: { kind: 'park', reason: 'step-refused', qualifier: 'prepare', parkedFrom: 'ready' },
    },
    {
      branch: 'PF2: a phantom run parks instead of sitting in its state',
      rec: record({}),
      facts: baseFacts({ state: 'running', attempt: attemptFact(), worktreePhantom: true }),
      expected: { kind: 'park', reason: 'no-worktree', qualifier: null, parkedFrom: 'running' },
    },
  ];

  it('evaluateGlobalLaneRunGuards preserves the expected decision for every labelled G1-G8/PF2 branch', () => {
    expect(guardRows.length).toBeGreaterThan(0);
    for (const row of guardRows) {
      // The extracted guards answer the same decision the whole decider answers.
      expect(evaluateGlobalLaneRunGuards(row.rec, row.facts, NOW), row.branch).toEqual(row.expected);
      assertDecision(row.facts, row.rec, decide(row.rec, row.facts), row.expected);
    }
  });
});

describe('decision legality', () => {
  it('every enter decision produced above is a legal transition', () => {
    expect(enterDecisions.length).toBeGreaterThan(0);
    for (const entry of enterDecisions) {
      expect(canEnterLaneRunState(entry.from, entry.to, entry.parkedFrom, entry.settledOpenPr)).toBe(true);
    }
  });
});

const UNPARSEABLE_VERDICT_LABELS = [
  'empty',
  'no-json',
  'no-fence',
  'multiple-fences',
  'duplicate-keys',
  'extra-keys',
  'bad-verdict-word',
  'bad-findings',
  'truncated',
  'other',
] as const;
const LABELLED_DETAILS: readonly string[] = UNPARSEABLE_VERDICT_LABELS.map(
  (label) => `unparseable-verdict-${label}`,
);

describe('labelled unparseable-verdict journal details', () => {
  it('sanitizeJournalDetail preserves every declared unparseable-verdict-<label> token unchanged', () => {
    expect(LABELLED_DETAILS).toHaveLength(10);
    for (const detail of LABELLED_DETAILS) {
      expect(sanitizeJournalDetail(detail)).toBe(detail);
    }
    for (const plain of ['empty', 'unparseable-verdict', 'no-findings-on-fail']) {
      expect(sanitizeJournalDetail(plain)).toBe(plain);
    }
  });

  it('sanitizeJournalDetail returns null for null', () => {
    expect(sanitizeJournalDetail(null)).toBeNull();
  });

  it('sanitizeJournalDetail collapses non-string inputs to unparseable-verdict', () => {
    const sparse: unknown[] = ['x', 'y'];
    delete sparse[0];
    const throwing = Object.defineProperty({}, 'toString', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    const trapped = new Proxy({}, {
      get() {
        throw new Error('trap');
      },
    });
    const hostile: unknown[] = [
      undefined,
      0,
      1,
      true,
      false,
      [],
      [LABELLED_DETAILS[0]],
      {},
      sparse,
      { length: 2 ** 32, 0: LABELLED_DETAILS[0] },
      throwing,
      trapped,
    ];
    for (const value of hostile) {
      expect(sanitizeJournalDetail(value)).toBe('unparseable-verdict');
    }
  });

  it('sanitizeJournalDetail collapses unknown unparseable-verdict-<unknown> labels and malformed tokens to unparseable-verdict', () => {
    const malformed = [
      'unparseable-verdict-unknown-label',
      'unparseable-verdict-',
      'unparseable-verdict-empty ',
      ' unparseable-verdict-empty',
      'unparseable-verdict-EMPTY',
      'Unparseable-Verdict-Empty',
      'unparseable-verdict-empty\n',
      'unparseable-verdict-empty:extra',
      '__proto__',
      'constructor',
      'sk-live-abcdef0123456789',
      '',
      `unparseable-verdict-${'a'.repeat(64)}`,
    ];
    for (const value of malformed) {
      expect(sanitizeJournalDetail(value)).toBe('unparseable-verdict');
    }
  });

  it('decideConductorReviewOutcome carries every declared label for unknown, unverified and zero-finding failed receipts', () => {
    for (const detail of LABELLED_DETAILS) {
      expect(decideConductorReviewOutcome({ verdict: 'unknown', findings: [], unknownReason: detail })).toEqual({
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail,
        carriedMinors: [],
      });
      expect(decideConductorReviewOutcome({ verdict: 'failed', findings: [], unknownReason: detail }).detail).toBe(detail);
      expect(
        decideConductorReviewOutcome({ verdict: 'passed', findings: [], readOnlyVerified: false, unknownReason: detail }).detail,
      ).toBe(detail);
    }
  });

  it('decideConductorReviewOutcome collapses an undeclared label and never throws on hostile receipts', () => {
    const collapsed = {
      outcome: 'unknown',
      reasonCode: 'review-unknown',
      detail: 'unparseable-verdict',
      carriedMinors: [],
    };
    expect(
      decideConductorReviewOutcome({ verdict: 'unknown', findings: [], unknownReason: 'unparseable-verdict-unknown-label' }),
    ).toEqual(collapsed);
    const sparse: unknown[] = [{ severity: 'nit' }, { severity: 'nit' }];
    delete sparse[0];
    const pollution = JSON.parse('{"__proto__":{"verdict":"passed"},"findings":[]}') as unknown;
    const hostileInputs: unknown[] = [
      null,
      undefined,
      [],
      'x',
      7,
      { verdict: 'unknown', findings: sparse },
      { verdict: 'unknown', findings: [null] },
      pollution,
    ];
    for (const input of hostileInputs) {
      expect(() => decideConductorReviewOutcome(input)).not.toThrow();
      expect(decideConductorReviewOutcome(input)).toEqual(collapsed);
    }
    const throwingReason = Object.defineProperty({ verdict: 'unknown', findings: [] }, 'unknownReason', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    // An own accessor reads as present-but-hostile (never as absent), so the
    // detail is the unparseable-verdict fallback, and it never throws.
    expect(decideConductorReviewOutcome(throwingReason).detail).toBe('unparseable-verdict');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('uncertain pending intents (UN1)', () => {
  it('the decider parks ambiguous with reasonCode uncertain and never acts on an uncertain push', () => {
    const facts = baseFacts({
      state: 'running',
      attempt: attemptFact({ phase: 'ended' }),
      pendingIntent: { key: `${RUN_ID}/r0/push/0@${HEAD}`, step: 'push', reconciliation: 'ambiguous', uncertain: true },
    });
    const rec = record({});
    const decision = decide(rec, facts);
    expect(decision).toEqual({
      kind: 'park', reason: 'ambiguous', qualifier: 'push', parkedFrom: 'running', reasonCode: 'uncertain',
    });
    expect(decision.kind).not.toBe('act');
  });

  it('the decider never issues a retry key for an uncertain merge-enqueue', () => {
    const facts = baseFacts({
      state: 'merging',
      head12: HEAD,
      attempt: attemptFact({ phase: 'ended' }),
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue/0@${HEAD}`, step: 'merge-enqueue', reconciliation: 'ambiguous', uncertain: true },
    });
    const rec = record({});
    const decision = decide(rec, facts);
    expect(decision.kind).not.toBe('act');
    expect(decision).toEqual({
      kind: 'park', reason: 'ambiguous', qualifier: 'merge-enqueue', parkedFrom: 'merging', reasonCode: 'uncertain',
    });
    // Already parked: it waits instead of acting or re-parking.
    const parked = baseFacts({
      state: 'parked',
      pendingIntent: { key: `${RUN_ID}/r0/merge-enqueue/0@${HEAD}`, step: 'merge-enqueue', reconciliation: 'ambiguous' },
    });
    expect(decide(record({ parked: PARKED_BLOCKER, parkCount: 1 }), parked)).toEqual({ kind: 'wait', reason: 'parked' });
  });

  it('a plain ambiguous push or merge-enqueue result parks ambiguous without the uncertain reasonCode', () => {
    for (const [step, state, key] of [
      ['push', 'running', `${RUN_ID}/r0/push/0@${HEAD}`],
      ['merge-enqueue', 'merging', `${RUN_ID}/r0/merge-enqueue/0@${HEAD}`],
    ] as const) {
      const facts = baseFacts({
        state,
        head12: HEAD,
        attempt: attemptFact({ phase: 'ended' }),
        pendingIntent: { key, step, reconciliation: 'ambiguous' },
      });
      expect(decide(record({}), facts)).toEqual({
        kind: 'park', reason: 'ambiguous', qualifier: step, parkedFrom: state,
      });
    }
  });

  it('the gate ambiguous path still takes its one automatic retry', () => {
    const facts = baseFacts({
      state: 'gating',
      head12: HEAD,
      attempt: attemptFact(),
      pendingIntent: { key: `${RUN_ID}/r0/gate/0@${HEAD}`, step: 'gate', reconciliation: 'ambiguous' },
    });
    expect(decide(record({}), facts)).toEqual({
      kind: 'act', step: 'gate', key: `${RUN_ID}/r0/gate/0@${HEAD}/retry1`, round: 0, seatIndex: 0, head12: HEAD, retry: 1,
    });
  });
});

describe('classifyGateCommandInfrastructureFailure (AB-CB17B)', () => {
  const cmd = (exitCode: number | null): Record<string, unknown> => ({
    name: 'command 1: x', kind: 'command', verdict: 'fail', exitCode, durationMs: 1, detail: '?',
  });
  const classify = (
    results: unknown,
    isProxy: unknown = types.isProxy,
  ): ReturnType<typeof classifyGateCommandInfrastructureFailure> =>
    classifyGateCommandInfrastructureFailure(results, isProxy as Parameters<typeof classifyGateCommandInfrastructureFailure>[1]);

  it('the first command exiting 127 is an infrastructure failure even with later skipped commands', () => {
    expect(
      classify([cmd(127), cmd(null), cmd(null)]),
    ).toEqual({ ok: true, infrastructureFailure: true });
  });

  it('every command exiting 127 is an infrastructure failure', () => {
    expect(
      classify([cmd(127), cmd(127)]),
    ).toEqual({ ok: true, infrastructureFailure: true });
  });

  it('a later 127 after an earlier command passed is an ordinary gate failure', () => {
    expect(
      classify([cmd(0), cmd(127)]),
    ).toEqual({ ok: true, infrastructureFailure: false });
  });

  it('a null exit code is never an infrastructure failure', () => {
    expect(classify([cmd(null)])).toEqual({ ok: true, infrastructureFailure: false });
  });

  it('no command elements is not an infrastructure failure', () => {
    expect(classify([{ name: 'x', kind: 'file', verdict: 'fail' }])).toEqual({
      ok: true, infrastructureFailure: false,
    });
    expect(classify([])).toEqual({ ok: true, infrastructureFailure: false });
  });

  it('hostile inputs return invalid-input, never a throw', () => {
    expect(classify(null)).toEqual({ ok: false, error: 'invalid-input' });
    expect(classify(undefined)).toEqual({ ok: false, error: 'invalid-input' });
    expect(classify(42)).toEqual({ ok: false, error: 'invalid-input' });
    expect(classify('commands')).toEqual({ ok: false, error: 'invalid-input' });
    // Array-like (not a real Array) is refused.
    expect(classify({ length: 1, 0: cmd(127) })).toEqual({
      ok: false, error: 'invalid-input',
    });
    // A hole refuses without invoking any getter.
    const hole: unknown[] = [cmd(127)];
    hole.length = 2;
    expect(classify(hole)).toEqual({ ok: false, error: 'invalid-input' });
    // An enormous length is refused at the O(1) gate.
    const huge = Object.assign([], { length: 65 });
    expect(classify(huge)).toEqual({ ok: false, error: 'invalid-input' });
    // A getter on an array slot is refused (the getter is never invoked).
    const withGetter: unknown[] = [];
    Object.defineProperty(withGetter, 0, { get: () => { throw new Error('must not run'); }, enumerable: true });
    withGetter.length = 1;
    expect(classify(withGetter)).toEqual({ ok: false, error: 'invalid-input' });
    // A getter on an object property is refused (the getter is never invoked).
    expect(classify([{
      get exitCode(): number { throw new Error('must not run'); },
    }])).toEqual({ ok: false, error: 'invalid-input' });
    // A throwing Proxy is refused without consulting its traps.
    const throwing = new Proxy([], {
      get(): never { throw new Error('must not run'); },
      ownKeys(): never { throw new Error('must not run'); },
      getOwnPropertyDescriptor(): never { throw new Error('must not run'); },
    });
    expect(classify(throwing)).toEqual({ ok: false, error: 'invalid-input' });
    // An own __proto__ key on an element is refused.
    const protoElement = JSON.parse('{"kind":"command","__proto__":{}}') as Record<string, unknown>;
    expect(classify([protoElement])).toEqual({ ok: false, error: 'invalid-input' });
    // A non-plain element (an Array element) is refused.
    expect(classify([[cmd(127)]])).toEqual({ ok: false, error: 'invalid-input' });
  });

  it('a transparent Proxy around the results array is refused without consulting its traps', () => {
    const trapReads: string[] = [];
    const target = [cmd(127)];
    const transparent = new Proxy(target, {
      get(t, key, receiver) {
        trapReads.push(String(key));
        return Reflect.get(t, key, receiver);
      },
      getOwnPropertyDescriptor(t, key) {
        trapReads.push('descriptor:' + String(key));
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      ownKeys(t) {
        trapReads.push('ownKeys');
        return Reflect.ownKeys(t);
      },
    });
    expect(classify(transparent)).toEqual({ ok: false, error: 'invalid-input' });
    expect(trapReads).toEqual([]);
  });

  it('a transparent Proxy around a plain 127 command element is refused without consulting its traps', () => {
    const trapReads: string[] = [];
    const transparentElement = new Proxy(cmd(127), {
      get(t, key, receiver) {
        trapReads.push(String(key));
        return Reflect.get(t, key, receiver);
      },
      getOwnPropertyDescriptor(t, key) {
        trapReads.push('descriptor:' + String(key));
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      ownKeys(t) {
        trapReads.push('ownKeys');
        return Reflect.ownKeys(t);
      },
    });
    expect(classify([transparentElement, cmd(0)])).toEqual({ ok: false, error: 'invalid-input' });
    expect(trapReads).toEqual([]);
  });

  it('a missing or untrusted detector fails closed to invalid-input', () => {
    // An absent detector can never be read as "no proxies present".
    expect(classifyGateCommandInfrastructureFailure([cmd(127)], undefined as never)).toEqual({ ok: false, error: 'invalid-input' });
    expect(classify([cmd(127)], 42)).toEqual({ ok: false, error: 'invalid-input' });
    // A throwing detector fails closed rather than throwing.
    expect(classify([cmd(127)], () => { throw new Error('must not propagate'); })).toEqual({
      ok: false, error: 'invalid-input',
    });
  });
});

describe('AB-TP4B: review-transport busy backoff and retry window', () => {
  const RETRY_AT = '2026-10-27T10:00:30.000Z';
  const AFTER_RETRY_AT = '2026-10-27T10:01:00.000Z';

  function briefCheckRecord(overrides: Record<string, unknown>): LaneRunRecord {
    return record({
      round: 0,
      attemptIds: ['attempt-example-1'],
      ...overrides,
    });
  }

  function briefCheckFacts(review: Partial<LaneRunReviewFact> = {}): LaneRunFacts {
    return baseFacts({
      state: 'brief-check',
      head12: HEAD,
      acceptedHead12: HEAD,
      attempt: attemptFact({ phase: 'collected', round: 0 }),
      briefCheck: { verdict: 'none', seatIndex: null, retries: 0, ...review },
    });
  }

  describe('reviewTransportBusyBackoffMs', () => {
    it('doubles from the base and caps at REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS', () => {
      expect(reviewTransportBusyBackoffMs(1)).toBe(15_000);
      expect(reviewTransportBusyBackoffMs(2)).toBe(30_000);
      expect(reviewTransportBusyBackoffMs(3)).toBe(60_000);
      expect(reviewTransportBusyBackoffMs(4)).toBe(120_000);
      expect(reviewTransportBusyBackoffMs(5)).toBe(240_000);
      expect(reviewTransportBusyBackoffMs(6)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs(40)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS).toBe(300_000);
    });

    it('fails closed to the cap on invalid or non-positive input, never throws', () => {
      expect(reviewTransportBusyBackoffMs(0)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs(-1)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs(1.5)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs(Number.NaN)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs(Number.POSITIVE_INFINITY)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
      expect(reviewTransportBusyBackoffMs('2' as never)).toBe(REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS);
    });
  });

  it('an outstanding retry at the same step and head waits review-seat-unavailable before nextRetryAtIso', () => {
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 1, nextRetryAtIso: RETRY_AT },
    });
    expect(decide(rec, briefCheckFacts())).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
  });

  it('after nextRetryAtIso the SAME review step retries with round unchanged while count is below the cap', () => {
    for (const count of [1, 2, 3, 4, 9]) {
      const rec = briefCheckRecord({
        reviewTransportRetry: { step: 'brief-check', head12: HEAD, count, nextRetryAtIso: RETRY_AT },
      });
      const decision = decide(rec, briefCheckFacts(), AFTER_RETRY_AT);
      expect(decision).toEqual({
        kind: 'act',
        step: 'brief-check',
        key: expect.any(String) as unknown as string,
        round: 0,
        seatIndex: 0,
        head12: HEAD,
        retry: null,
      });
      // The retry never raises the round.
      if (decision.kind === 'act') {
        expect(decision.round).toBe(0);
      }
    }
  });

  it('CB43: a high count never parks; only the busy window does (default 2 h)', () => {
    const FIRST = '2026-10-27T08:30:00.000Z'; // 90 min before NOW: Luna busy for 90 min
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 12, nextRetryAtIso: RETRY_AT, firstBusyAtIso: FIRST },
    });
    expect(decide(rec, briefCheckFacts(), AFTER_RETRY_AT)).toMatchObject({ kind: 'act', step: 'brief-check', round: 0 });
    const past = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 2, nextRetryAtIso: RETRY_AT, firstBusyAtIso: '2026-10-27T08:00:00.000Z' },
    });
    expect(decide(past, briefCheckFacts(), AFTER_RETRY_AT)).toEqual({
      kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'brief-check',
    });
  });

  it('CB43: the window is the policy key; 20 minutes of busy parks nothing at the default, and parks at a 15 minute window', () => {
    const twenty = '2026-10-27T09:40:00.000Z';
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 6, nextRetryAtIso: RETRY_AT, firstBusyAtIso: twenty },
    });
    expect(decide(rec, briefCheckFacts(), AFTER_RETRY_AT)).toMatchObject({ kind: 'act' });
    const short = { ...briefCheckFacts(), reviewBusyWindowMinutes: 15 };
    expect(decide(rec, short, AFTER_RETRY_AT)).toMatchObject({ kind: 'park', reason: 'review-seat-unavailable' });
  });

  it('CB43: an unreadable verdict followed by a busy seat waits behind the backoff and parks at the window like the other verdicts', () => {
    const FIRST = '2026-10-27T09:40:00.000Z';
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 3, nextRetryAtIso: RETRY_AT, firstBusyAtIso: FIRST },
    });
    const unknown = briefCheckFacts({ verdict: 'unknown', seatIndex: 0, retries: 1, latestSeatIntents: 2 });
    expect(decide(rec, unknown, NOW)).toEqual({ kind: 'wait', reason: 'review-seat-unavailable' });
    expect(decide(rec, { ...unknown, reviewBusyWindowMinutes: 15 }, AFTER_RETRY_AT)).toMatchObject({ kind: 'park', reason: 'review-seat-unavailable' });
  });

  it('CB43: a record without a recorded start never parks by window (restart-safe read)', () => {
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 9, nextRetryAtIso: RETRY_AT },
    });
    expect(decide(rec, briefCheckFacts(), AFTER_RETRY_AT)).toMatchObject({ kind: 'act' });
  });

  it('a retry recorded for another step or another head does not hold this step', () => {
    const otherStep = briefCheckRecord({
      reviewTransportRetry: { step: 'code-review', head12: HEAD, count: 1, nextRetryAtIso: RETRY_AT },
    });
    expect(decide(otherStep, briefCheckFacts(), NOW)).toMatchObject({ kind: 'act', step: 'brief-check' });
    const otherHead = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: 'ffffffffff01', count: 1, nextRetryAtIso: RETRY_AT },
    });
    expect(decide(otherHead, briefCheckFacts(), NOW)).toMatchObject({ kind: 'act', step: 'brief-check' });
  });

  it('a decided verdict (passed or failed) falls through the retry window to the caller rules', () => {
    const rec = briefCheckRecord({
      reviewTransportRetry: { step: 'brief-check', head12: HEAD, count: 1, nextRetryAtIso: RETRY_AT },
    });
    expect(decide(rec, briefCheckFacts({ verdict: 'passed' }), NOW)).toEqual({ kind: 'enter', to: 'code-review' });
  });

  it('a null reviewTransportRetry reads as no active retry', () => {
    const rec = briefCheckRecord({ reviewTransportRetry: null });
    expect(decide(rec, briefCheckFacts(), NOW)).toMatchObject({ kind: 'act', step: 'brief-check' });
  });

  it('malformed reviewTransportRetry fails closed to facts-inconsistent', () => {
    const malformed: Array<Record<string, unknown>> = [
      { step: 'brief-check', head12: HEAD, count: -1, nextRetryAtIso: RETRY_AT },
      { step: 'brief-check', head12: HEAD, count: 1.5, nextRetryAtIso: RETRY_AT },
      { step: 'brief-check', head12: HEAD, count: 1, nextRetryAtIso: 'not-a-time' },
      { step: 'brief-check', head12: HEAD, count: 1 },
      { step: 'brief-check', head12: HEAD, nextRetryAtIso: RETRY_AT },
    ];
    for (const retryState of malformed) {
      // Malformed shapes cannot come through LaneRun.create; they are cast in,
      // because the decider must fail closed on them regardless.
      const rec = { ...briefCheckRecord({}), reviewTransportRetry: retryState } as unknown as LaneRunRecord;
      expect(decide(rec, briefCheckFacts(), NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    }
  });

  it('a throwing getter on reviewTransportRetry is caught and never throws', () => {
    const rec = record({ round: 0 }) as unknown as Record<string, unknown>;
    Object.defineProperty(rec, 'reviewTransportRetry', {
      get(): never {
        throw new Error('must not propagate');
      },
      enumerable: true,
    });
    let decision: LaneRunDecision;
    expect(() => {
      decision = nextLaneRunAction(rec as unknown as LaneRunRecord, briefCheckFacts(), NOW);
    }).not.toThrow();
    // ownProp marks an own accessor as ACCESSOR, never as absent, so the
    // malformed retry state fails closed to facts-inconsistent instead of
    // letting the step act.
    expect(decision!).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});
