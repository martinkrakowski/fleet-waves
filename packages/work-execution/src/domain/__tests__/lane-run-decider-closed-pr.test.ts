// A merging run whose pull request was closed unmerged, confirmed by the pass's own read, ends stopped instead of
// reconciling an unread `premerge` or `merge-enqueue` intent for ever; everything else stays as it is.

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunDecision, LaneRunFacts } from '../lane-run-decider.js';

const NOW = '2026-12-19T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const HEAD12 = 'a'.repeat(12);

function record(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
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

const closedPr = (confirmed = true): NonNullable<LaneRunFacts['pr']> => ({
  state: 'closed', head12: HEAD12, containsLaneHead: true, ...(confirmed ? { closedConfirmed: true } : {}),
});

const unreadIntent = (step: 'premerge' | 'merge-enqueue'): NonNullable<LaneRunFacts['pendingIntent']> => ({
  step, key: `${RUN_ID}/r0/${step}@${HEAD12}`, reconciliation: 'unread',
});

function facts(overrides: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state: 'merging', halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt: attemptFact(), head12: HEAD12, acceptedHead12: HEAD12,
    gate: 'none', gateCongestion: null, gateUnknown: null, briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 }, preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none',
    acceptance: 'none', acceptanceRetry: null, ci: 'pending', pr: closedPr(), refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true }, ...overrides,
  };
}

const decide = (overrides: Partial<LaneRunFacts> = {}, recordOverrides: Record<string, unknown> = {}): LaneRunDecision =>
  nextLaneRunAction(record(recordOverrides), facts(overrides), NOW);

describe('a merging run whose pull request was closed unmerged', () => {
  it('ends a merging run with an open premerge intent when its pull request is confirmed closed', () => {
    expect(decide({ pendingIntent: unreadIntent('premerge') })).toEqual({ kind: 'enter', to: 'stopped' });
    expect(decide({ pendingIntent: unreadIntent('merge-enqueue') })).toEqual({ kind: 'enter', to: 'stopped' });
  });

  it('ends it also when a graceful stop is queued', () => {
    expect(decide({ pendingIntent: unreadIntent('premerge'), stopMode: 'graceful', stopRequestedAtIso: NOW })).toEqual({
      kind: 'enter', to: 'stopped',
    });
  });

  it('keeps reconciling while the close is young or its time is unreadable', () => {
    // `preMerge: 'passed'`: the run needs no review, so today's rules reconcile the hold.
    const young = decide({ pendingIntent: unreadIntent('premerge'), pr: closedPr(false), preMerge: 'passed' });
    expect(young).toEqual({ kind: 'reconcile', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD12}` });
    const open = decide({ pendingIntent: unreadIntent('merge-enqueue'), pr: closedPr(false), preMerge: 'passed' });
    expect(open).toEqual({ kind: 'reconcile', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD12}` });
  });

  it('leaves an open or merged pull request to the existing rules', () => {
    const openToday = decide({ pendingIntent: unreadIntent('premerge'), pr: { state: 'open', head12: HEAD12, containsLaneHead: true } });
    const openUnconfirmed = decide({ pendingIntent: unreadIntent('premerge'), pr: { state: 'open', head12: HEAD12, containsLaneHead: true, closedConfirmed: true } });
    expect(openUnconfirmed).toEqual(openToday);
    expect(openUnconfirmed).not.toEqual({ kind: 'enter', to: 'stopped' });
    const mergedToday = decide({ pendingIntent: unreadIntent('premerge'), pr: { state: 'merged', head12: HEAD12, containsLaneHead: false } });
    const mergedUnconfirmed = decide({ pendingIntent: unreadIntent('premerge'), pr: { state: 'merged', head12: HEAD12, containsLaneHead: false, closedConfirmed: true } });
    expect(mergedUnconfirmed).toEqual(mergedToday);
    expect(mergedUnconfirmed).not.toEqual({ kind: 'enter', to: 'stopped' });
    // A closed pull request without an unread intent still parks ambiguous merge.
    expect(decide({ pr: closedPr() })).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'merge' });
  });

  it('keeps reconciling when the queue already merged the head', () => {
    expect(decide({ pendingIntent: unreadIntent('premerge'), mergeEnqueue: 'merged', preMerge: 'passed' })).toEqual({
      kind: 'reconcile', step: 'premerge', key: `${RUN_ID}/r0/premerge@${HEAD12}`,
    });
    expect(decide({ pendingIntent: unreadIntent('merge-enqueue'), mergeEnqueue: 'merged', preMerge: 'passed' })).toEqual({
      kind: 'reconcile', step: 'merge-enqueue', key: `${RUN_ID}/r0/merge-enqueue@${HEAD12}`,
    });
  });

  it('changes nothing under a halt', () => {
    const halted = { pendingIntent: unreadIntent('premerge'), halted: true };
    expect(decide(halted)).toEqual(decide({ ...halted, pr: null }));
    expect(decide(halted)).toEqual({ kind: 'wait', reason: 'halted' });
    expect(decide({ ...halted, stopMode: 'graceful' as const, stopRequestedAtIso: NOW })).toMatchObject({ kind: 'park', reason: 'halted' });
  });
});
