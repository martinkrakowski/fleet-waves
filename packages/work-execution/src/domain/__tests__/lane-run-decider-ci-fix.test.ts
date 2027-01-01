// CB41: a quality-only CI failure after the review rounds are spent gets one CI-fix round before the park.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import { CI_SUITE_WAIT_LIMIT_MINUTES } from '../lane-run-records.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts } from '../lane-run-decider.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T12:00:00.000Z';
const HEAD = '0123456789ab';

function record(round: number, fixRoundLimit?: 1 | 2): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round,
    attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'].slice(0, round + 1),
    prNumber: 7, parked: null, parkCount: 0, lease: null, revision: 3, runPolicyRevision: 'policy-example-1',
    ...(fixRoundLimit === undefined ? {} : { fixRoundLimit }),
  });
  if (!result.success) throw new Error('fixture must be valid');
  return result.value.toRecord();
}

function attemptFact(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
  return {
    attemptId: 'attempt-example-3', round: 2, seatIndex: 1, phase: 'collected', stopReason: 'none',
    deadlineIso: null, stopsIssued: 0, dispatchResult: 'started',
    collection: { commits: 1, manifest: 'sealed', headUnchanged: false },
    ...overrides,
  };
}

function facts(over: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'watching-ci', halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 1 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: attemptFact(), head12: HEAD, acceptedHead12: HEAD,
    gate: 'none', gateCongestion: null, gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none', acceptance: 'none', acceptanceRetry: null,
    ci: 'failed', pr: null, refusedStep: null, merge: { oneWayDoor: false, policyGrant: true },
    ...over,
  };
}

describe('CB41 CI-fix round in the decider', () => {
  it('a quality-only CI failure at round 2 with a CI-fix round left acts the keyed ci step instead of parking', () => {
    expect(nextLaneRunAction(record(2), facts({ ciFixAvailable: true }), NOW)).toEqual({
      kind: 'act', step: 'ci', key: `${RUN_ID}/r2/ci/1@${HEAD}`, round: 2, seatIndex: 1, head12: HEAD, retry: null,
    });
  });

  it('the recorded CI failure then enters fixing', () => {
    expect(nextLaneRunAction(record(2), facts({ ciFixAvailable: true, ciFailureRecorded: true }), NOW)).toEqual({
      kind: 'enter', to: 'fixing',
    });
  });

  it('without a CI-fix round left (a second failure, a test failure, an unreadable class) it parks ci-failed-no-rounds', () => {
    const parked = { kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci' };
    expect(nextLaneRunAction(record(2), facts(), NOW)).toEqual(parked);
    expect(nextLaneRunAction(record(2), facts({ ciFixAvailable: false }), NOW)).toEqual(parked);
  });

  describe('while the checks beside a quality failure still run', () => {
    const LIMIT_MS = CI_SUITE_WAIT_LIMIT_MINUTES * 60_000;
    const watchedFor = (ms: number) => ({ ciFixPending: true, ciWatchedSinceIso: new Date(Date.parse(NOW) - ms).toISOString() });
    const unfinished = {
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci', detail: 'checks-did-not-finish',
    };

    it('waits until the limit and parks from it on, naming the checks', () => {
      expect(nextLaneRunAction(record(2), facts(watchedFor(0)), NOW)).toEqual({ kind: 'wait', reason: 'ci-pending' });
      expect(nextLaneRunAction(record(2), facts(watchedFor(LIMIT_MS - 1)), NOW)).toEqual({ kind: 'wait', reason: 'ci-pending' });
      expect(nextLaneRunAction(record(2), facts(watchedFor(LIMIT_MS)), NOW)).toEqual(unfinished);
      expect(nextLaneRunAction(record(2), facts(watchedFor(LIMIT_MS + 1)), NOW)).toEqual(unfinished);
    });

    it('a start that is not known ends the wait instead of extending it for ever', () => {
      for (const ciWatchedSinceIso of [undefined, null, 'not a time']) {
        expect(nextLaneRunAction(record(2), facts({ ciFixPending: true, ciWatchedSinceIso }), NOW)).toEqual(unfinished);
      }
    });

    it('with a review round left waits for still-running checks, then takes that round, and with no such checks left the CI-fix round', () => {
      expect(nextLaneRunAction(record(1), facts({ attempt: attemptFact({ round: 1 }), ...watchedFor(0) }), NOW)).toEqual({ kind: 'wait', reason: 'ci-pending' });
      expect(nextLaneRunAction(record(1), facts({ attempt: attemptFact({ round: 1 }), ...watchedFor(LIMIT_MS) }), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 1 });
      expect(nextLaneRunAction(record(2), facts({ ...watchedFor(LIMIT_MS), ciFixPending: false, ciFixAvailable: true }), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 2 });
    });
  });

  it('a round left keeps today\'s ordinary fix round, flag or not', () => {
    const act = { kind: 'act', step: 'ci', round: 1 };
    expect(nextLaneRunAction(record(1), facts({ attempt: attemptFact({ round: 1 }) }), NOW)).toMatchObject(act);
    expect(nextLaneRunAction(record(1), facts({ attempt: attemptFact({ round: 1 }), ciFixAvailable: true }), NOW)).toMatchObject(act);
  });

  it('the CI-fix round in fixing is placed in the last round with a prepare, not parked blocker-after-round-2', () => {
    const decision = nextLaneRunAction(record(2), facts({ state: 'fixing', ciFixRound: true }), NOW);
    expect(decision).toMatchObject({ kind: 'act', step: 'prepare', round: 2 });
    expect(nextLaneRunAction(record(2), facts({ state: 'fixing' }), NOW)).toMatchObject({
      kind: 'park', reason: 'blocker-after-round-2',
    });
  });
});

describe('quality-only CI failures whose findings lie outside the changed lines', () => {
  const PASS = { kind: 'enter', to: 'merging', detail: 'quality-check-no-findings-on-changed-lines' } as const;
  const LIMIT_MS = CI_SUITE_WAIT_LIMIT_MINUTES * 60_000;
  const roundZero = () => record(0);
  const roundZeroFacts = (over: Partial<LaneRunFacts> = {}) => facts({ attempt: attemptFact({ round: 0 }), ...over });
  const watchedFor = (ms: number) => ({ ciFixPending: true, ciWatchedSinceIso: new Date(Date.parse(NOW) - ms).toISOString() });

  it('enters merging with a plain detail in round 0 when a non-required quality check has no findings on changed lines', () => {
    expect(nextLaneRunAction(roundZero(), roundZeroFacts({ ciQualityUnchangedPass: true }), NOW)).toEqual(PASS);
    expect(nextLaneRunAction(record(2), facts({ ciQualityUnchangedPass: true }), NOW)).toEqual(PASS);
  });

  it('never sends a head to merging again that the merge queue already dropped', () => {
    const dropped = { ciQualityUnchangedPass: true, mergeEnqueue: 'dropped-fixable' } as const;
    expect(nextLaneRunAction(record(2), facts(dropped), NOW)).toEqual({
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
    expect(nextLaneRunAction(roundZero(), roundZeroFacts(dropped), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 0 });
  });

  it('starts an ordinary ci fix round in round 0 when quality findings hit changed lines or another check failed', () => {
    for (const over of [{}, { ciQualityUnchangedPass: false }, { ciFixAvailable: false }]) {
      expect(nextLaneRunAction(roundZero(), roundZeroFacts(over), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 0 });
    }
  });

  it('waits in round 0 while other checks still run after a non-required quality check fails with no findings on changed lines', () => {
    expect(nextLaneRunAction(roundZero(), roundZeroFacts(watchedFor(0)), NOW)).toEqual({ kind: 'wait', reason: 'ci-pending' });
    expect(nextLaneRunAction(roundZero(), roundZeroFacts(watchedFor(LIMIT_MS - 1)), NOW)).toEqual({ kind: 'wait', reason: 'ci-pending' });
    // Past the wait limit the ordinary round proceeds so the run cannot wait forever.
    expect(nextLaneRunAction(roundZero(), roundZeroFacts(watchedFor(LIMIT_MS)), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 0 });
  });

  it('keeps last-round ci-fix and park behavior unchanged when quality findings hit changed lines or are unreadable', () => {
    expect(nextLaneRunAction(record(2), facts({ ciFixAvailable: true }), NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 2 });
    expect(nextLaneRunAction(record(2), facts(), NOW)).toEqual({
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
    expect(nextLaneRunAction(record(2), facts({ ciQualityUnchangedPass: false, ciFixAvailable: false }), NOW)).toEqual({
      kind: 'park', reason: 'ci-failed-no-rounds', qualifier: null, parkedFrom: 'watching-ci',
    });
  });
});

describe('a run started with one fix round', () => {
  const atRound = (round: number) => attemptFact({ round });
  const open = { state: 'open', head12: HEAD, containsLaneHead: true } as const;

  it('takes its first fix round, then parks where a default run would take a second', () => {
    const failed = (round: number) => facts({ state: 'gating', gate: 'failed', attempt: atRound(round) });
    expect(nextLaneRunAction(record(0, 1), failed(0), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    expect(nextLaneRunAction(record(1, 1), failed(1), NOW)).toMatchObject({ kind: 'park', reason: 'blocker-after-round-2' });
    expect(nextLaneRunAction(record(1), failed(1), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    expect(nextLaneRunAction(record(1, 2), failed(1), NOW)).toEqual({ kind: 'enter', to: 'fixing' });
  });

  it.each([
    ['a failed pre-merge review', { state: 'merging', preMerge: 'failed', premergePost: 'failure', pr: open }, 'blocker-after-round-2'],
    ['review findings at acceptance', { state: 'accepting', acceptance: 'rejected', acceptanceRejection: 'review-findings' }, 'acceptance-rejected'],
  ] as const)('counts %s against the limit', (_name, over, reason) => {
    const at = facts({ ...over, ci: 'passed', attempt: atRound(1) });
    expect(nextLaneRunAction(record(1), at, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    expect(nextLaneRunAction(record(1, 1), at, NOW)).toMatchObject({ kind: 'park', reason });
  });

  it('judges a queue drop for failed CI in watching-ci once its rounds are spent', () => {
    const dropped = facts({ state: 'merging', acceptance: 'accepted', preMerge: 'passed', premergePost: 'success', mergeEnqueue: 'dropped-fixable', pr: open, attempt: atRound(1) });
    expect(nextLaneRunAction(record(1), dropped, NOW)).toEqual({ kind: 'enter', to: 'fixing' });
    expect(nextLaneRunAction(record(1, 1), dropped, NOW)).toEqual({ kind: 'enter', to: 'watching-ci' });
  });

  it('places no second fix round from fixing', () => {
    const fixing = facts({ state: 'fixing', attempt: atRound(1) });
    expect(nextLaneRunAction(record(1, 1), fixing, NOW)).toMatchObject({ kind: 'park', reason: 'blocker-after-round-2' });
    expect(nextLaneRunAction(record(1), fixing, NOW)).toMatchObject({ kind: 'act', step: 'prepare', round: 2 });
  });

  it('replaces a seat within the one fix round: a raised round that never ran is not over the limit', () => {
    const replaced = facts({ state: 'fixing', attempt: attemptFact({ round: 1, phase: 'cancelled', dispatchResult: 'not-started', collection: null }) });
    expect(nextLaneRunAction(record(1, 1), replaced, NOW)).toMatchObject({ kind: 'act', step: 'prepare', round: 1 });
  });

  it('keeps the separate CI-fix round after the one review round', () => {
    const ciFailed = facts({ attempt: atRound(1) });
    expect(nextLaneRunAction(record(1, 1), ciFailed, NOW)).toMatchObject({ kind: 'park', reason: 'ci-failed-no-rounds' });
    expect(nextLaneRunAction(record(1, 1), { ...ciFailed, ciFixAvailable: true }, NOW)).toMatchObject({ kind: 'act', step: 'ci', round: 1 });
    const ciFix = facts({ state: 'fixing', ciFixRound: true, attempt: atRound(1) });
    expect(nextLaneRunAction(record(1, 1), ciFix, NOW)).toMatchObject({ kind: 'act', step: 'prepare', round: 2 });
  });
});

describe('a conflict drop of the merge queue', () => {
  const open = { state: 'open', head12: HEAD, containsLaneHead: true } as const;
  const atRound = (round: number) => attemptFact({ round });
  const watchingCi = (mergeEnqueue: 'dropped-fixable' | 'dropped-conflict'): LaneRunFacts =>
    facts({ ciQualityUnchangedPass: true, mergeEnqueue });
  const queueDrop = (mergeEnqueue: 'dropped-fixable' | 'dropped-conflict'): LaneRunFacts =>
    facts({ state: 'merging', acceptance: 'accepted', preMerge: 'passed', premergePost: 'success', mergeEnqueue, pr: open, attempt: atRound(1) });

  it('a conflict drop with failed CI is decided like a checks drop', () => {
    expect(nextLaneRunAction(record(2), watchingCi('dropped-conflict'), NOW)).toEqual(
      nextLaneRunAction(record(2), watchingCi('dropped-fixable'), NOW),
    );
    expect(nextLaneRunAction(record(0), { ...watchingCi('dropped-conflict'), attempt: atRound(0) }, NOW)).toEqual(
      nextLaneRunAction(record(0), { ...watchingCi('dropped-fixable'), attempt: atRound(0) }, NOW),
    );
    expect(nextLaneRunAction(record(1), queueDrop('dropped-conflict'), NOW)).toEqual(
      nextLaneRunAction(record(1), queueDrop('dropped-fixable'), NOW),
    );
    expect(nextLaneRunAction(record(1, 1), queueDrop('dropped-conflict'), NOW)).toEqual(
      nextLaneRunAction(record(1, 1), queueDrop('dropped-fixable'), NOW),
    );
  });
});
