// PF2: the decider parks a decided phantom run `no-worktree`, and only then.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { LANE_RUN_PARK_QUALIFIER, LANE_RUN_PARK_REASONS } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunAttemptFact, LaneRunFacts } from '../lane-run-decider.js';
import { PHANTOM_GUARD_STATES } from '../phantom-run-guard.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-02T12:00:00.000Z';
const HEAD = '0123456789ab';

function record(): LaneRunRecord {
  const result = LaneRun.create({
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
  });
  if (!result.success) throw new Error('fixture must be valid');
  return result.value.toRecord();
}

const attempt: LaneRunAttemptFact = {
  attemptId: 'attempt-example-1', round: 0, seatIndex: 0, phase: 'running', stopReason: 'none',
  deadlineIso: null, stopsIssued: 0, dispatchResult: 'started', collection: null,
};

function facts(state: LaneRunStateValue, over: Partial<LaneRunFacts> = {}): LaneRunFacts {
  return {
    state, halted: false, stopMode: null, stopRequestedAtIso: null, stopGraceMinutes: 45, pendingIntent: null,
    admission: 'admitted', costCeilingReached: false, implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 }, roundSeatIndexes: [], attempt, head12: HEAD, acceptedHead12: null,
    gate: 'none', gateCongestion: null, gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'none', premergePost: 'none', mergeEnqueue: 'none', acceptance: 'none', acceptanceRetry: null,
    ci: 'pending', pr: null, refusedStep: null, merge: { oneWayDoor: false, policyGrant: true },
    ...over,
  };
}

describe('no-worktree park reason', () => {
  it('is a park reason with no qualifier', () => {
    expect(LANE_RUN_PARK_REASONS).toContain('no-worktree');
    expect(LANE_RUN_PARK_QUALIFIER['no-worktree']).toBe('none');
  });
});

describe('a phantom finding parks an active run', () => {
  it.each([...PHANTOM_GUARD_STATES])('%s parks no-worktree from itself', (state) => {
    expect(nextLaneRunAction(record(), facts(state, { worktreePhantom: true }), NOW)).toEqual({
      kind: 'park', reason: 'no-worktree', qualifier: null, parkedFrom: state,
    });
  });

  it.each([...PHANTOM_GUARD_STATES])('%s without a finding never parks no-worktree', (state) => {
    for (const worktreePhantom of [undefined, false]) {
      const decision = nextLaneRunAction(record(), facts(state, { ...(worktreePhantom === undefined ? {} : { worktreePhantom }) }), NOW);
      expect(decision.kind === 'park' && decision.reason === 'no-worktree').toBe(false);
    }
  });

  it('a finding on a state outside the active set is ignored', () => {
    for (const state of ['ready', 'brief-check', 'code-review', 'accepting', 'watching-ci'] as const) {
      const decision = nextLaneRunAction(record(), facts(state, { worktreePhantom: true }), NOW);
      expect(decision.kind === 'park' && decision.reason === 'no-worktree').toBe(false);
    }
  });

  it('a pending intent is reconciled, never parked over', () => {
    const decision = nextLaneRunAction(
      record(),
      facts('gating', {
        worktreePhantom: true,
        pendingIntent: { key: `${RUN_ID}/r0/gate@${HEAD}`, step: 'gate', reconciliation: 'unread' },
      }),
      NOW,
    );
    expect(decision.kind === 'park' && decision.reason === 'no-worktree').toBe(false);
  });

  it('a halt wins over the finding', () => {
    const decision = nextLaneRunAction(record(), facts('running', { worktreePhantom: true, halted: true }), NOW);
    expect(decision).toEqual({ kind: 'park', reason: 'halted', qualifier: null, parkedFrom: 'running' });
  });
});
