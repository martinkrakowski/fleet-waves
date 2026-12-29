/**
 * A halted or paused merge pass never supersedes, and a force stop does not end
 * a run whose queue entry already merged.
 */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import { nextLaneRunAction, nextLaneRunActionUnderCreditHold } from '../lane-run-decider.js';
import type { LaneRunFacts } from '../lane-run-decider.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { decideMergeStep } from '../merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../merge-queue-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const MOVED = '0123456789abcdef0123456789abcdef01234568';
const NOW = '2026-11-01T12:00:00.000Z';
const INCONSISTENT = { kind: 'wait', reason: 'facts-inconsistent' };

const ENTRY = {
  version: MERGE_QUEUE_ENTRY_VERSION,
  entryId: '01JB0000000000000000000000',
  repository: { owner: 'fleet', repo: 'v2' },
  repoDigest: '0123456789ab',
  pullRequest: 1,
  headOid: HEAD,
  state: 'queued',
  reason: null,
  attempt: 0,
  notBeforeIso: null,
  enqueuedAtIso: '2026-11-01T10:00:00.000Z',
  enqueuedBy: 'conductor',
  supersedes: null,
  runId: null,
  attemptId: null,
  workOrderId: null,
  tier: 0,
  verifiedHeadOid: null,
  verifiedBy: null,
  policyRevision: null,
  premergeReceiptHeadOid: null,
  veto: null,
  mergeCommitOid: null,
  mergedAtIso: null,
  revision: 1,
};

/** Facts whose head has moved, so an unguarded pass supersedes. */
function movedFacts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    halted: false,
    paused: false,
    isQueueHead: true,
    pr: { status: 'open', headOid: MOVED, mergeStateStatus: 'CLEAN' },
    reReadHeadOid: MOVED,
    headObservedAtIso: NOW,
    contexts: {},
    unresolvedThreads: { status: 'known', count: 0 },
    updatesInLastHour: 0,
    premergeCarry: { status: 'ineligible' },
    disjointness: 'not-applicable',
    macosVerification: { status: 'none' },
    ...overrides,
  };
}

const step = (facts: unknown, ...rest: unknown[]) => decideMergeStep(rest.length === 0 ? ENTRY : rest[0], facts, null, NOW);

describe('decideMergeStep halt and pause order', () => {
  it('supersedes a moved head when neither halted nor paused', () => {
    expect(step(movedFacts())).toEqual({ kind: 'supersede', liveHeadOid: MOVED });
  });

  describe.each([
    ['halted', 'waits halted instead of superseding on moved head'],
    ['paused', 'waits paused instead of superseding on moved head'],
  ])('%s', (flag, title) => {
    it.each([true, 'unreadable'])(`${title}: %s`, (value) => {
      const expected = { kind: 'wait', reason: flag };
      expect(step(movedFacts({ [flag]: value }))).toEqual(expected);
      // The re-read head alone moved.
      const reRead = movedFacts({ [flag]: value, pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'CLEAN' } });
      expect(step(reRead)).toEqual(expected);
    });
  });
});

const RECORD = ((): LaneRunRecord => {
  const result = LaneRun.create({
    version: 1,
    runId: 'run-01JB0000000000000000000000',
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
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
})();

function runFacts(overrides: Record<string, unknown> = {}): LaneRunFacts {
  return {
    state: 'merging',
    halted: false,
    stopMode: 'force',
    stopRequestedAtIso: null,
    stopGraceMinutes: 45,
    pendingIntent: null,
    admission: 'admitted',
    costCeilingReached: false,
    implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 },
    roundSeatIndexes: [],
    attempt: {
      attemptId: 'attempt-example-1',
      round: 0,
      seatIndex: 0,
      phase: 'ended',
      stopReason: 'none',
      deadlineIso: null,
      stopsIssued: 0,
      dispatchResult: 'started',
      collection: null,
    },
    head12: HEAD.slice(0, 12),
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
  } as LaneRunFacts;
}

const decide = (facts: unknown, ...rest: unknown[]) =>
  nextLaneRunAction((rest.length === 0 ? RECORD : rest[0]) as LaneRunRecord, facts as LaneRunFacts, NOW);

describe('nextLaneRunAction force stop in merging', () => {
  it('ends the run when the queue has no merged answer', () => {
    expect(decide(runFacts())).toEqual({ kind: 'enter', to: 'stopped' });
  });

  it('waits facts-inconsistent on force stop when mergeEnqueue is merged', () => {
    expect(decide(runFacts({ mergeEnqueue: 'merged' }))).toEqual(INCONSISTENT);
  });

  it('a force stop waits only when a merging park\u0027s queue entry is merged', () => {
    const parkedRecord = (parked: {
      reason: string;
      qualifier: string | null;
      parkedFrom: string;
      questionId: string | null;
    }): LaneRunRecord => {
      const result = LaneRun.create({
        version: 1,
        runId: 'run-01JB0000000000000000000000',
        workOrderId: 'wo-example-1',
        tier: 2,
        seatPlanRef: 'a'.repeat(64),
        cursors: { 'first-pass': 0, fix: null, review: null },
        round: 0,
        attemptIds: ['attempt-example-1'],
        prNumber: null,
        parked,
        parkCount: 1,
        lease: null,
        revision: 1,
        runPolicyRevision: 'policy-example-1',
      });
      if (!result.success) {
        throw new Error('fixture must be a valid LaneRun record');
      }
      return result.value.toRecord();
    };
    const mergingPark = {
      reason: 'owner-merge',
      qualifier: null,
      parkedFrom: 'merging',
      questionId: null,
    };
    const otherPark = {
      reason: 'stop-unconfirmed',
      qualifier: null,
      parkedFrom: 'running',
      questionId: null,
    };
    // Row 1: parked from merging, merged queue, every nothing-to-stop phase.
    for (const phase of [null, 'ended', 'collected', 'cancelled']) {
      expect(
        decide(
          runFacts({
            state: 'parked',
            mergeEnqueue: 'merged',
            pr: null,
            attempt: phase === null ? null : { ...runFacts().attempt, phase },
          }),
          parkedRecord(mergingPark),
        ),
      ).toEqual(INCONSISTENT);
    }
    // Row 2: graceful stop, same wait.
    expect(
      decide(runFacts({ state: 'parked', mergeEnqueue: 'merged', stopMode: 'graceful' }), parkedRecord(mergingPark)),
    ).toEqual(INCONSISTENT);
    // Row 3: queue answer is none or held: the run is stopped.
    for (const mergeEnqueue of ['none', 'held'] as const) {
      expect(
        decide(runFacts({ state: 'parked', mergeEnqueue }), parkedRecord(mergingPark)),
      ).toEqual({ kind: 'enter', to: 'stopped' });
    }
    // Row 4: parked from running with a merged queue: the run is stopped.
    expect(
      decide(runFacts({ state: 'parked', mergeEnqueue: 'merged' }), parkedRecord(otherPark)),
    ).toEqual({ kind: 'enter', to: 'stopped' });
    // Row 5: live attempt phase running: the stop is issued again.
    expect(
      decide(
        runFacts({
          state: 'parked',
          mergeEnqueue: 'merged',
          attempt: { ...runFacts().attempt, phase: 'running', dispatchResult: 'started', stopsIssued: 0 },
        }),
        parkedRecord(mergingPark),
      ),
    ).toEqual({ kind: 'act', step: 'stop', key: 'run-01JB0000000000000000000000/r0/stop/0', round: 0, seatIndex: 0, head12: null, retry: null });
    // Row 6: prepared attempt: reconcile dispatch first.
    expect(
      decide(
        runFacts({
          state: 'parked',
          mergeEnqueue: 'merged',
          attempt: { ...runFacts().attempt, phase: 'prepared', dispatchResult: 'started' },
        }),
        parkedRecord(mergingPark),
      ),
    ).toEqual({ kind: 'reconcile', step: 'dispatch', key: 'run-01JB0000000000000000000000/r0/reconcile/0' });
    // Row 7: a merged PR carrying the lane head ends the run merged.
    expect(
      decide(
        runFacts({
          state: 'parked',
          mergeEnqueue: 'merged',
          attempt: { ...runFacts().attempt, phase: 'collected' },
          pr: { state: 'merged', head12: HEAD.slice(0, 12), containsLaneHead: true },
        }),
        parkedRecord(mergingPark),
      ),
    ).toEqual({ kind: 'enter', to: 'merged' });
    // Row 7b: an open pull request can still turn merged; a closed one, or one merged without the lane head, cannot.
    const forgeRead = (state: 'open' | 'closed' | 'merged') =>
      decide(
        runFacts({
          state: 'parked',
          mergeEnqueue: 'merged',
          pr: { state, head12: 'f'.repeat(12), containsLaneHead: false },
        }),
        parkedRecord(mergingPark),
      );
    expect(forgeRead('open')).toEqual(INCONSISTENT);
    expect(forgeRead('closed')).toEqual({ kind: 'enter', to: 'stopped' });
    expect(forgeRead('merged')).toEqual({ kind: 'enter', to: 'stopped' });
    // Row 8: the credit hold path waits the same way.
    expect(
      nextLaneRunActionUnderCreditHold(
        parkedRecord(mergingPark),
        runFacts({ state: 'parked', mergeEnqueue: 'merged' }) as LaneRunFacts,
        NOW,
      ),
    ).toEqual(INCONSISTENT);
    // Row 9: existing merging rows stay.
    expect(decide(runFacts({ mergeEnqueue: 'none' }))).toEqual({ kind: 'enter', to: 'stopped' });
    expect(decide(runFacts({ mergeEnqueue: 'merged' }))).toEqual(INCONSISTENT);
  });
});

const throwingGetter = (target: Record<string, unknown>, key: string) =>
  Object.defineProperty({ ...target }, key, {
    enumerable: true,
    get: () => {
      throw new Error('getter');
    },
  });

const trap = (): never => {
  throw new Error('trap');
};
const throwingProxy = (target: object) => new Proxy(target, { get: trap, getOwnPropertyDescriptor: trap });

const polluting = (value: unknown) =>
  JSON.parse(`{"__proto__":${JSON.stringify(value)},"constructor":1,"prototype":2}`) as unknown;

const sparse = new Array<unknown>(2);
const lying = { length: 2 ** 40 };

describe('decideMergeStep with hostile input', () => {
  it.each([
    ['null facts', null, ENTRY],
    ['undefined facts', undefined, ENTRY],
    ['null entry', movedFacts(), null],
    ['undefined entry', movedFacts(), undefined],
    ['throwing facts getter', throwingGetter(movedFacts(), 'halted'), ENTRY],
    ['throwing entry getter', movedFacts(), throwingGetter(ENTRY, 'headOid')],
    ['throwing facts proxy', throwingProxy(movedFacts()), ENTRY],
    ['throwing entry proxy', movedFacts(), throwingProxy({ ...ENTRY })],
  ])('refuses %s as facts-inconsistent', (_name, facts, entry) => {
    expect(step(facts, entry)).toEqual(INCONSISTENT);
  });

  it.each([
    ['a non-iterable head', movedFacts({ pr: { status: 'open', headOid: 5 }, reReadHeadOid: null }), ENTRY],
    ['a sparse array head', movedFacts({ pr: { status: 'open', headOid: sparse }, reReadHeadOid: null }), ENTRY],
    ['an array-like head', movedFacts({ pr: { status: 'open', headOid: lying }, reReadHeadOid: null }), ENTRY],
    ['a number for the halt flag', movedFacts({ halted: 0 }), ENTRY],
    ['a string for the queue-head flag', movedFacts({ isQueueHead: 'true' }), ENTRY],
    ['a number for the entry head', movedFacts(), { ...ENTRY, headOid: 5 }],
    ['polluting keys as facts', polluting(movedFacts()), ENTRY],
    ['polluting keys as the entry', movedFacts(), polluting(ENTRY)],
    ['an entry with very many keys', movedFacts(), { ...ENTRY, ...Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, i])) }],
  ])('neither supersedes nor merges on %s', (_name, facts, entry) => {
    expect(step(facts, entry).kind).toBe('wait');
  });
});

describe('nextLaneRunAction with hostile input', () => {
  it.each([
    ['null facts', null, RECORD],
    ['undefined facts', undefined, RECORD],
    ['null record', runFacts(), null],
    ['undefined record', runFacts(), undefined],
    ['throwing facts getter', throwingGetter({ ...runFacts() }, 'stopMode'), RECORD],
    ['throwing record getter', runFacts(), throwingGetter({ ...RECORD }, 'parked')],
    ['throwing facts proxy', throwingProxy({ ...runFacts() }), RECORD],
    ['polluting keys as facts', polluting(runFacts()), RECORD],
  ])('does not end the run on %s', (name, facts, record) => {
    const decision = decide(facts, record);
    expect(decision).not.toEqual({ kind: 'enter', to: 'stopped' });
    if (!name.startsWith('polluting')) {
      expect(decision).toEqual(INCONSISTENT);
    }
  });

  it.each([
    ['a non-iterable', 5],
    ['a sparse array', sparse],
    ['an array-like with an enormous length', lying],
    ['a number', 1],
    ['polluting keys', polluting({ mode: 'force' })],
    ['a very long string', 'force'.repeat(100_000)],
  ])('does not end the run when the stop mode is %s', (_name, stopMode) => {
    expect(decide(runFacts({ stopMode }))).not.toEqual({ kind: 'enter', to: 'stopped' });
  });
});
