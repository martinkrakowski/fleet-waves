import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { nextLaneRunAction } from '../lane-run-decider.js';
import type { LaneRunDecision, LaneRunFacts } from '../lane-run-decider.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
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

const PARKED_HALTED = { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null };
const PARKED_BLOCKER = { reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'gating', questionId: null };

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

const ABANDON: LaneRunDecision = { kind: 'abandon-gate', key: GATE_KEY };
const WAIT_INCONSISTENT: LaneRunDecision = { kind: 'wait', reason: 'facts-inconsistent' };

describe('lane run decider: force stop over a pending gate intent', () => {
  it('force stop abandons an unread gate while gating', () => {
    const facts = baseFacts({ state: 'gating', stopMode: 'force', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual(ABANDON);
  });

  it('force stop abandons an unread gate while parked with no halt', () => {
    const rec = record({ parked: PARKED_BLOCKER, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', stopMode: 'force', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(rec, facts, NOW)).toEqual(ABANDON);
  });

  it('force stop abandons an unread gate on a halted park under halt', () => {
    const rec = record({ parked: PARKED_HALTED, parkCount: 1 });
    const facts = baseFacts({ state: 'parked', halted: true, stopMode: 'force', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(rec, facts, NOW)).toEqual(ABANDON);
  });

  it('force stop abandons an unread gate while gating under halt', () => {
    const facts = baseFacts({ state: 'gating', halted: true, stopMode: 'force', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual(ABANDON);
  });

  it('after the abandon a force stop enters stopped', () => {
    const rec = record();
    const before = baseFacts({ state: 'gating', stopMode: 'force', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(rec, before, NOW)).toEqual(ABANDON);
    const after = baseFacts({ state: 'gating', stopMode: 'force', pendingIntent: null, attempt: attemptFact() });
    expect(nextLaneRunAction(rec, after, NOW)).toEqual({ kind: 'enter', to: 'stopped' });
  });

  it('a graceful stop over an unread gate still reconciles it', () => {
    const facts = baseFacts({ state: 'gating', stopMode: 'graceful', pendingIntent: gateIntent() });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'reconcile', step: 'gate', key: GATE_KEY });
  });

  it('no stop over an unread gate still reconciles it', () => {
    const facts = baseFacts({ state: 'gating', stopMode: null, pendingIntent: gateIntent() });
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual({ kind: 'reconcile', step: 'gate', key: GATE_KEY });
  });

  it('an ambiguous gate under a force stop still parks ambiguous at gate', () => {
    const facts = baseFacts({ state: 'gating', stopMode: 'force', pendingIntent: gateIntent('ambiguous') });
    expect(nextLaneRunAction(record(), facts, NOW)).toMatchObject({ kind: 'park', reason: 'ambiguous', qualifier: 'gate' });
  });

  it('a force stop over an unread premerge intent is not an abandon-gate decision', () => {
    const key = `${RUN_ID}/r0/premerge@${HEAD}`;
    const facts = baseFacts({
      state: 'merging',
      stopMode: 'force',
      pendingIntent: { key, step: 'premerge', reconciliation: 'unread' },
    });
    expect(nextLaneRunAction(record(), facts, NOW).kind).not.toBe('abandon-gate');
  });
});

describe('lane run decider: force stop gate rule on hostile input', () => {
  const forced = (pendingIntent: LaneRunFacts['pendingIntent']): LaneRunFacts =>
    baseFacts({ state: 'gating', stopMode: 'force', pendingIntent });

  it('malformed input or non-gate key to nextLaneRunAction returns facts-inconsistent', () => {
    const rec = record();
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', `${OTHER_RUN_ID}/r0/gate/0@${HEAD}`)), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', `${RUN_ID}/r0/collect/0/a1`)), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', `${RUN_ID}/stop-force@web`)), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', 'not a key')), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', '')), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', 7 as unknown as string)), NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, forced(gateIntent('unread', 'x'.repeat(100_000))), NOW)).toEqual(WAIT_INCONSISTENT);
  });

  it('null and undefined input return facts-inconsistent', () => {
    const rec = record();
    expect(nextLaneRunAction(rec, null as unknown as LaneRunFacts, NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(rec, undefined as unknown as LaneRunFacts, NOW)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(null as unknown as LaneRunRecord, forced(gateIntent()), NOW)).toEqual(WAIT_INCONSISTENT);
  });

  it('a malformed nowIso returns facts-inconsistent', () => {
    expect(nextLaneRunAction(record(), forced(gateIntent()), 'not-a-date')).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunAction(record(), forced(gateIntent()), 5 as unknown as string)).toEqual(WAIT_INCONSISTENT);
  });

  it('a throwing getter on the pending intent returns facts-inconsistent', () => {
    const hostile = {
      step: 'gate',
      reconciliation: 'unread',
      get key(): string {
        throw new Error('hostile getter');
      },
    } as unknown as LaneRunFacts['pendingIntent'];
    expect(nextLaneRunAction(record(), forced(hostile), NOW)).toEqual(WAIT_INCONSISTENT);
  });

  it('a Proxy pending intent with a throwing trap returns facts-inconsistent', () => {
    const proxy = new Proxy(gateIntent(), {
      get() {
        throw new Error('hostile trap');
      },
    });
    expect(nextLaneRunAction(record(), forced(proxy), NOW)).toEqual(WAIT_INCONSISTENT);
  });

  it('a pending intent that is a non-object returns a typed decision, never a throw', () => {
    for (const bad of [5, 'gate', true, []]) {
      const decision = nextLaneRunAction(record(), forced(bad as unknown as LaneRunFacts['pendingIntent']), NOW);
      expect(decision.kind).not.toBe('abandon-gate');
    }
  });

  it('prototype-polluting keys leave prototypes untouched and do not abandon', () => {
    const polluted = { ['__proto__']: { step: 'gate' }, constructor: 'x', prototype: 'y' };
    const facts = forced(Object.assign(Object.create(null) as object, polluted, {
      step: 'gate',
      reconciliation: 'unread',
      key: `${OTHER_RUN_ID}/r0/gate/0@${HEAD}`,
    }) as LaneRunFacts['pendingIntent']);
    expect(nextLaneRunAction(record(), facts, NOW)).toEqual(WAIT_INCONSISTENT);
    expect(({} as Record<string, unknown>)['step']).toBeUndefined();
  });

  it('a sparse or array-like roundSeatIndexes does not turn a valid gate abandon into a throw', () => {
    const sparse = new Array(3) as number[];
    const decision = nextLaneRunAction(record(), { ...forced(gateIntent()), roundSeatIndexes: sparse }, NOW);
    expect(decision).toEqual(ABANDON);
    const liar = { length: 2 ** 31 } as unknown as number[];
    expect(nextLaneRunAction(record(), { ...forced(gateIntent()), roundSeatIndexes: liar }, NOW)).toEqual(ABANDON);
  });
});
