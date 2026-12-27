// A confirmed merged pull request ends a run in any acting state (REM-MERGEDRUN): a live attempt is stopped first, a merge
// that carries the newest collected head ends `merged`, any other merge parks for a person, and nothing else changes.

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { canEnterLaneRunState } from '../lane-run-transitions.js';
import { LANE_RUN_MAX_RETRY } from '../lane-run-keys.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunDecision, LaneRunFacts } from '../lane-run-decider.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const NOW = '2026-12-19T10:00:00.000Z';
const ACTING: readonly LaneRunStateValue[] = [
  'dispatching', 'running', 'seat-failed', 'collecting', 'gating', 'brief-check', 'code-review', 'fixing', 'accepting',
  'opening-pr', 'pushing', 'awaiting-premerge', 'watching-ci', 'merging',
];

function record(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: 'run-01JB0000000000000000000000', workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1', ...overrides,
  });
  if (!result.success) throw new Error('fixture must be a valid LaneRun record');
  return result.value.toRecord();
}

const attemptFact = (overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact => ({
  attemptId: 'attempt-example-1', round: 0, seatIndex: 0, phase: 'ended', stopReason: 'none', deadlineIso: null,
  stopsIssued: 0, dispatchResult: 'started', collection: null, ...overrides,
});

type Carry = 'carried' | 'answered-false' | 'unavailable';
const mergedPr = (carry: Carry, confirmed = true): NonNullable<LaneRunFacts['pr']> => ({
  state: 'merged', head12: 'b'.repeat(12), containsLaneHead: false, ...(confirmed ? { mergedConfirmed: true, carry } : {}),
});

function facts(state: LaneRunStateValue, overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state, halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: attemptFact(), head12: null, acceptedHead12: null,
    gate: 'none', gateCongestion: null, gateUnknown: null, briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 }, preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none',
    acceptance: 'none', acceptanceRetry: null, ci: 'pending', pr: mergedPr('carried'), refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true }, ...overrides,
  };
}

const decide = (state: LaneRunStateValue, overrides: Partial<LaneRunFacts> = {}): LaneRunDecision =>
  nextLaneRunAction(record(), facts(state, overrides), NOW);
const isMergedEnter = (d: LaneRunDecision): boolean => d.kind === 'enter' && d.to === 'merged';

describe('a confirmed merged pull request in any acting state', () => {
  it.each(ACTING)('ends a run in %s as merged once its pull request is confirmed merged and carries the head', (state) => {
    // `head12: null` is a stopped fix attempt without artifacts: the carry is the memo's, never the head12's.
    const decision = decide(state);
    expect(decision).toEqual({ kind: 'enter', to: 'merged' });
    expect(canEnterLaneRunState(state, 'merged')).toBe(true);
  });

  it.each(ACTING.filter((state) => !['awaiting-premerge', 'watching-ci', 'merging'].includes(state)))(
    'force-stops a live attempt in %s before ending it merged',
    (state) => {
      for (const phase of ['dispatching', 'running', 'blocked'] as const) {
        const decision = decide(state, { attempt: attemptFact({ phase }) });
        expect(decision).toMatchObject({ kind: 'act', step: 'stop' });
      }
      expect(decide(state, { attempt: attemptFact({ phase: 'running', stopsIssued: LANE_RUN_MAX_RETRY + 1 }) })).toMatchObject({
        kind: 'park', reason: 'stop-unconfirmed',
      });
    },
  );

  it('parks ambiguous merge when the merged pull request does not carry the head or the ancestry is unavailable', () => {
    expect(decide('fixing', { pr: mergedPr('answered-false') })).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'merge' });
    expect(decide('gating', { pr: mergedPr('unavailable') })).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'merge' });
  });

  it('changes nothing for an unconfirmed merge, a halt, an unread foreign intent, ready and a terminal state', () => {
    expect(isMergedEnter(decide('fixing', { pr: mergedPr('carried', false) }))).toBe(false);
    expect(isMergedEnter(decide('fixing', { halted: true }))).toBe(false);
    expect(decide('fixing', { halted: true })).toEqual(decide('fixing', { halted: true, pr: null }));
    const foreign = { step: 'gate', key: 'k', reconciliation: 'unread' } as unknown as LaneRunFacts['pendingIntent'];
    expect(isMergedEnter(decide('gating', { pendingIntent: foreign }))).toBe(false);
    expect(decide('ready')).toEqual(decide('ready', { pr: null }));
    expect(decide('merged')).toEqual({ kind: 'done' });
    expect(decide('stopped')).toEqual({ kind: 'done' });
  });

  it('lets an operator stop decide instead: no merged-confirmed decision under a stop mode', () => {
    for (const stopMode of ['graceful', 'force'] as const) {
      for (const state of ['fixing', 'gating', 'dispatching'] as const) {
        const withMerge = decide(state, { stopMode, attempt: attemptFact({ phase: 'running' }) });
        const without = decide(state, { stopMode, attempt: attemptFact({ phase: 'running' }), pr: null });
        expect(withMerge).toEqual(without);
      }
    }
  });

  it('touches a parked run with a live attempt only when the merge carries its head', () => {
    const rec = record({ parked: { reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating', questionId: null }, parkCount: 1 });
    const live = attemptFact({ phase: 'running' });
    const run = (carry: Carry): LaneRunDecision => nextLaneRunAction(rec, facts('parked', { attempt: live, pr: mergedPr(carry) }), NOW);
    const untouched = nextLaneRunAction(rec, facts('parked', { attempt: live, pr: null }), NOW);
    expect(run('answered-false')).toEqual(untouched);
    expect(run('unavailable')).toEqual(untouched);
    expect(run('carried')).toMatchObject({ kind: 'act', step: 'stop' });
    // An acting run keeps the order: stop first, then park on the next pass.
    expect(decide('fixing', { attempt: live, pr: mergedPr('answered-false') })).toMatchObject({ kind: 'act', step: 'stop' });
    expect(decide('fixing', { pr: mergedPr('answered-false') })).toMatchObject({ kind: 'park', qualifier: 'merge' });
  });

  it('keeps stopping through the last allowed stop attempt and parks visibly on the next', () => {
    for (const state of ['fixing', 'gating'] as const) {
      const last = decide(state, { attempt: attemptFact({ phase: 'running', stopsIssued: LANE_RUN_MAX_RETRY }) });
      expect(last).toMatchObject({ kind: 'act', step: 'stop', retry: LANE_RUN_MAX_RETRY });
      const next = decide(state, { attempt: attemptFact({ phase: 'running', stopsIssued: LANE_RUN_MAX_RETRY + 1 }) });
      expect(next).toMatchObject({ kind: 'park', reason: 'stop-unconfirmed' });
    }
    const rec = record({ parked: { reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating', questionId: null }, parkCount: 1 });
    const parkedLast = nextLaneRunAction(rec, facts('parked', { attempt: attemptFact({ phase: 'running', stopsIssued: LANE_RUN_MAX_RETRY }) }), NOW);
    expect(parkedLast).toMatchObject({ kind: 'act', step: 'stop' });
  });

  it('waits visibly, not by parking again, when a parked run\'s stop attempts are used up', () => {
    const rec = record({ parked: { reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating', questionId: null }, parkCount: 1 });
    const out = nextLaneRunAction(rec, facts('parked', { attempt: attemptFact({ phase: 'running', stopsIssued: LANE_RUN_MAX_RETRY + 1 }) }), NOW);
    expect(out).toEqual({ kind: 'wait', reason: 'stop-unconfirmed' });
  });

  it('reconciles a started prepared dispatch before the merged rule', () => {
    const decision = decide('dispatching', { attempt: attemptFact({ phase: 'prepared', dispatchResult: 'started' }) });
    expect(isMergedEnter(decision)).toBe(false);
    expect(decision.kind).not.toBe('park');
  });

  it('leaves a parked run to the existing rules unless the merge carries the head, and never parks it again', () => {
    const parked = { reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating', questionId: null };
    const rec = record({ parked, parkCount: 1 });
    const run = (pr: LaneRunFacts['pr'], extra: Partial<LaneRunFacts> = {}): LaneRunDecision =>
      nextLaneRunAction(rec, facts('parked', { pr, ...extra }), NOW);
    expect(run(mergedPr('carried'))).toEqual({ kind: 'enter', to: 'merged' });
    expect(run(mergedPr('answered-false'))).not.toMatchObject({ kind: 'park' });
    expect(run(mergedPr('unavailable'))).not.toMatchObject({ kind: 'park' });
    const withQuestion = record({ parked: { ...parked, questionId: 'q-1' }, parkCount: 1 });
    expect(nextLaneRunAction(withQuestion, facts('parked', { pr: mergedPr('carried') }), NOW)).toEqual({ kind: 'enter', to: 'merged' });
  });
});
