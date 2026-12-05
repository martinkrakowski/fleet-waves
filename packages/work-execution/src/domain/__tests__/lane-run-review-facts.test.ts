import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../lane-run-journal.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import {
  LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES,
  laneRunReviewFact,
  laneRunReviewSeatAvailability,
  snapshotLaneRunJournalForSeatUsage,
} from '../lane-run-review-facts.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = '0123456789ab';
const OTHER_HEAD = 'fedcba987654';
const BAD_RUN_ID = 'not-a-run-id';

function mustBuild(result: LaneRunKeyResult): string {
  if (!result.ok) {
    throw new Error('unreachable: key builder');
  }
  return result.key;
}

function reviewKey(
  step: 'brief-check' | 'code-review' | 'pre-merge',
  opts: { runId?: string; seatIndex: number; head12?: string | null; retry?: number | null },
): string {
  return mustBuild(buildLaneRunStepKey({
    runId: opts.runId ?? RUN_ID,
    round: 0,
    step,
    seatIndex: opts.seatIndex,
    attemptOrdinal: null,
    head12: opts.head12 === undefined ? HEAD : opts.head12,
    retry: opts.retry ?? null,
  }));
}

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

function intent(key: string, opts: { runId?: string } = {}): LaneRunJournalEntryRecord {
  return laneRunIntentEntry(nextEntryId(), opts.runId ?? RUN_ID, key, null, NOW);
}

function result(key: string, outcome: LaneRunJournalOutcome, reasonCode: LaneRunResultReasonCode | null = null): LaneRunJournalEntryRecord {
  return laneRunResultEntry(nextEntryId(), RUN_ID, key, outcome, reasonCode, NOW);
}

describe('laneRunReviewFact', () => {
  it('returns none when no intent of the kind exists at the head', () => {
    const entries: LaneRunJournalEntryRecord[] = [];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });

  it('returns none for a null head12', () => {
    const key = reviewKey('brief-check', { seatIndex: 0 });
    const entries = [intent(key), result(key, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', null)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });

  it('returns pending when the latest intent has no final result', () => {
    const key = reviewKey('brief-check', { seatIndex: 1 });
    const entries = [intent(key)];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'pending', seatIndex: 1, retries: 0 });
  });

  it('maps a final review-passed to passed', () => {
    const key = reviewKey('code-review', { seatIndex: 2 });
    const entries = [intent(key), result(key, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'code-review', HEAD)).toEqual({ verdict: 'passed', seatIndex: 2, retries: 0 });
  });

  it('maps a final review-failed to failed', () => {
    const key = reviewKey('code-review', { seatIndex: 0 });
    const entries = [intent(key), result(key, 'completed', 'review-failed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'code-review', HEAD)).toEqual({ verdict: 'failed', seatIndex: 0, retries: 0 });
  });

  it('maps a final review-no-receipt to no-receipt', () => {
    const key = reviewKey('brief-check', { seatIndex: 3 });
    const entries = [intent(key), result(key, 'completed', 'review-no-receipt')];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'no-receipt', seatIndex: 3, retries: 0 });
  });

  it('maps a final result with no reason code to unknown, never pending', () => {
    const key = reviewKey('code-review', { seatIndex: 2 });
    const entries = [intent(key), result(key, 'completed', null)];
    expect(laneRunReviewFact(entries, RUN_ID, 'code-review', HEAD)).toEqual({ verdict: 'unknown', seatIndex: 2, retries: 0 });
  });

  it('maps any other final reason code to unknown', () => {
    const key = reviewKey('pre-merge', { seatIndex: 1 });
    const entries = [intent(key), result(key, 'completed', 'review-refused')];
    expect(laneRunReviewFact(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({ verdict: 'unknown', seatIndex: 1, retries: 0 });
  });

  it('maps a final review-unknown reason code to unknown', () => {
    const key = reviewKey('pre-merge', { seatIndex: 1 });
    const entries = [intent(key), result(key, 'completed', 'review-unknown')];
    expect(laneRunReviewFact(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({ verdict: 'unknown', seatIndex: 1, retries: 0 });
  });

  it('maps a final assessment-unavailable reason code to unknown', () => {
    const key = reviewKey('pre-merge', { seatIndex: 1 });
    const entries = [intent(key), result(key, 'refused', 'assessment-unavailable')];
    expect(laneRunReviewFact(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({ verdict: 'unknown', seatIndex: 1, retries: 0 });
  });

  it('lets the latest intent override an earlier one', () => {
    const firstKey = reviewKey('brief-check', { seatIndex: 0 });
    const secondKey = reviewKey('brief-check', { seatIndex: 2, retry: 1 });
    const entries = [
      intent(firstKey),
      result(firstKey, 'completed', 'review-failed'),
      intent(secondKey),
    ];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'pending', seatIndex: 2, retries: 1 });
  });

  it('counts retry intents of the latest seat at the head in retries', () => {
    const firstKey = reviewKey('code-review', { seatIndex: 4 });
    const retryKey = reviewKey('code-review', { seatIndex: 4, retry: 1 });
    const entries = [
      intent(firstKey),
      result(firstKey, 'completed', 'review-no-receipt'),
      intent(retryKey),
      result(retryKey, 'completed', 'review-passed'),
    ];
    expect(laneRunReviewFact(entries, RUN_ID, 'code-review', HEAD)).toEqual({ verdict: 'passed', seatIndex: 4, retries: 1 });
  });

  it('counts a retry intent without a final result as pending with retries counted', () => {
    const firstKey = reviewKey('brief-check', { seatIndex: 0 });
    const retryKey = reviewKey('brief-check', { seatIndex: 0, retry: 1 });
    const entries = [
      intent(firstKey),
      result(firstKey, 'completed', 'review-no-receipt'),
      intent(retryKey),
    ];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'pending', seatIndex: 0, retries: 1 });
  });

  it("ignores another run's entries", () => {
    const otherKey = reviewKey('brief-check', { runId: OTHER_RUN_ID, seatIndex: 0 });
    const entries = [intent(otherKey, { runId: OTHER_RUN_ID }), result(otherKey, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });

  it("ignores another head's entries", () => {
    const otherHeadKey = reviewKey('brief-check', { seatIndex: 0, head12: OTHER_HEAD });
    const entries = [intent(otherHeadKey), result(otherHeadKey, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });

  it('never lets a code-review entry answer brief-check', () => {
    const codeReviewKey = reviewKey('code-review', { seatIndex: 0 });
    const entries = [intent(codeReviewKey), result(codeReviewKey, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });

  it('never throws for a malformed run id and returns none', () => {
    const key = reviewKey('brief-check', { seatIndex: 0 });
    const entries = [intent(key), result(key, 'completed', 'review-passed')];
    expect(laneRunReviewFact(entries, BAD_RUN_ID, 'brief-check', HEAD)).toEqual({ verdict: 'none', seatIndex: null, retries: 0 });
  });
});

describe('laneRunReviewSeatAvailability (PF7)', () => {
  const key0 = reviewKey('brief-check', { seatIndex: 0, head12: HEAD });
  const key1 = reviewKey('brief-check', { seatIndex: 1, head12: HEAD });
  const key2 = reviewKey('brief-check', { seatIndex: 2, head12: HEAD });
  const none = { unavailableBySeat: [], excludedSeatIndexes: [], seatNoneSeatIndexes: [] };
  const withDetail = (key: string, reason: LaneRunResultReasonCode, detail: string | null): LaneRunJournalEntryRecord =>
    laneRunResultEntry(nextEntryId(), RUN_ID, key, 'completed', reason, NOW, detail);
  const withOutcome = (
    key: string,
    outcome: LaneRunJournalOutcome,
    reason: LaneRunResultReasonCode,
    detail: string | null,
  ): LaneRunJournalEntryRecord => laneRunResultEntry(nextEntryId(), RUN_ID, key, outcome, reason, NOW, detail);

  it('counts a seat-busy result per seat and excludes the seat', () => {
    const entries = [intent(key0), result(key0, 'completed', 'seat-busy')];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [],
    });
  });

  it('exposes seatNoneSeatIndexes only for seat-none and never for seat-busy, transport, timeout or transport-missing', () => {
    const keyBusy = key1;
    const keyTimeout = key2;
    const keyTransport = reviewKey('brief-check', { seatIndex: 3 });
    const keyMissing = reviewKey('brief-check', { seatIndex: 4 });
    const keyNone = reviewKey('brief-check', { seatIndex: 5 });
    const before = [
      intent(keyBusy), result(keyBusy, 'completed', 'seat-busy'),
      intent(keyTimeout), withDetail(keyTimeout, 'review-no-receipt', 'timeout'),
      intent(keyTransport), withDetail(keyTransport, 'review-no-receipt', 'transport'),
      intent(keyMissing), withDetail(keyMissing, 'review-no-receipt', 'transport-missing'),
    ];
    const without = laneRunReviewSeatAvailability(before, RUN_ID, 'brief-check', HEAD);
    expect(without.excludedSeatIndexes).toEqual([1, 2, 3, 4]);
    expect(without.seatNoneSeatIndexes).toEqual([]);

    const after = [...before, intent(keyNone), withDetail(keyNone, 'review-no-receipt', 'seat-none')];
    const withNone = laneRunReviewSeatAvailability(after, RUN_ID, 'brief-check', HEAD);
    expect(withNone.excludedSeatIndexes).toEqual([1, 2, 3, 4, 5]);
    expect(withNone.seatNoneSeatIndexes).toEqual([5]);
  });

  it('lists several seat-none seats ascending whatever the journal order', () => {
    const entries = [
      intent(key2), withDetail(key2, 'review-no-receipt', 'seat-none'),
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      intent(key1), result(key1, 'completed', 'seat-busy'),
    ];
    const availability = laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD);
    expect(availability.seatNoneSeatIndexes).toEqual([0, 2]);
    expect(availability.excludedSeatIndexes).toEqual([0, 1, 2]);
  });

  it('reads pre-merge availability and keeps it apart from the other kinds', () => {
    const preMerge0 = reviewKey('pre-merge', { seatIndex: 0 });
    const preMerge1 = reviewKey('pre-merge', { seatIndex: 1 });
    const entries = [
      intent(preMerge0), withDetail(preMerge0, 'review-no-receipt', 'seat-none'),
      intent(preMerge1), result(preMerge1, 'completed', 'seat-busy'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }, { seatIndex: 1, count: 1 }],
      excludedSeatIndexes: [0, 1],
      seatNoneSeatIndexes: [0],
    });
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([2]);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'code-review', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', OTHER_HEAD)).toEqual(none);
  });

  it('lets the latest non-ambiguous result of a key supersede an earlier one', () => {
    const supersededBySeatNone = [
      intent(key0), result(key0, 'completed', 'seat-busy'),
      withDetail(key0, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(supersededBySeatNone, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [0],
    });
    const supersededByVerdict = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      result(key0, 'completed', 'review-passed'),
    ];
    expect(laneRunReviewSeatAvailability(supersededByVerdict, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    const ambiguousIsNotFinal = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      withOutcome(key0, 'ambiguous', 'review-passed', null),
    ];
    expect(laneRunReviewSeatAvailability(ambiguousIsNotFinal, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });

  it('ignores a malformed detail: it never selects or excludes a seat', () => {
    const malformed: unknown[] = [5, null, undefined, {}, ['seat-none'], true, 'SEAT-NONE', ' seat-none', 'seat-none ', ''];
    for (const detail of malformed) {
      const entries = [
        intent(key0),
        laneRunResultEntry(nextEntryId(), RUN_ID, key0, 'completed', 'review-no-receipt', NOW, detail as string | null),
      ];
      expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    }
    const valid = [intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none')];
    expect(laneRunReviewSeatAvailability(valid, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });

  it('reads only the declared fields: constructor and prototype keys never matter', () => {
    const polluted = (entry: LaneRunJournalEntryRecord): LaneRunJournalEntryRecord =>
      ({ ...entry, constructor: 'seat-none', prototype: { kind: 'intent' } }) as unknown as LaneRunJournalEntryRecord;
    const entries = [
      polluted(intent(key0)),
      polluted(withDetail(key0, 'review-no-receipt', 'seat-none')),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });

  it('refuses a journal past the entry bound in O(1) instead of reading it', () => {
    const oversized: unknown[] = new Array<unknown>(LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES + 1);
    expect(laneRunReviewSeatAvailability(oversized, RUN_ID, 'brief-check', HEAD)).toEqual(none);
  });

  it('pairs each intent with its own key final result across many interleaved keys', () => {
    const seats = Array.from({ length: 30 }, (_, seatIndex) => seatIndex);
    const entries: LaneRunJournalEntryRecord[] = [];
    for (const seatIndex of seats) {
      entries.push(intent(reviewKey('code-review', { seatIndex })));
    }
    for (const seatIndex of [...seats].reverse()) {
      entries.push(withDetail(reviewKey('code-review', { seatIndex }), 'review-no-receipt', seatIndex % 2 === 0 ? 'seat-none' : 'timeout'));
    }
    const availability = laneRunReviewSeatAvailability(entries, RUN_ID, 'code-review', HEAD);
    expect(availability.excludedSeatIndexes).toEqual(seats);
    expect(availability.seatNoneSeatIndexes).toEqual(seats.filter((seatIndex) => seatIndex % 2 === 0));
  });

  it('counts a timeout no-receipt as unavailable but never a verdict, not-read-only, invalid-receipt or unknown', () => {
    const entries = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'timeout'),
      intent(key1), withDetail(key1, 'review-no-receipt', 'not-read-only'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'transport-failed'),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).excludedSeatIndexes).toEqual([0]);
    for (const reason of ['review-failed', 'review-passed', 'review-unknown', 'review-refused'] as const) {
      const verdict = [intent(key0), result(key0, 'completed', reason)];
      expect(laneRunReviewSeatAvailability(verdict, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    }
    const invalid = [intent(key0), withDetail(key0, 'review-no-receipt', 'invalid-receipt')];
    expect(laneRunReviewSeatAvailability(invalid, RUN_ID, 'brief-check', HEAD)).toEqual(none);
  });

  it('ignores another run, another head and another kind', () => {
    const entries = [intent(key0), result(key0, 'completed', 'seat-busy')];
    expect(laneRunReviewSeatAvailability(entries, OTHER_RUN_ID, 'brief-check', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', OTHER_HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'code-review', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, BAD_RUN_ID, 'brief-check', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', null)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).excludedSeatIndexes).toEqual([0]);
    expect(
      laneRunReviewSeatAvailability(entries, RUN_ID, 'unsupported' as unknown as 'brief-check', HEAD),
    ).toEqual(none);
  });

  it('hostile input reads as every seat available and never throws', () => {
    const good = [intent(key0), result(key0, 'completed', 'seat-busy')];
    const accessor = [{ get kind(): string { throw new Error('getter ran'); } }];
    const proxy = new Proxy(good, { getOwnPropertyDescriptor() { throw new Error('proxy ran'); } });
    const hole: unknown[] = [intent(key0)];
    hole.length = 2;
    hole.push(result(key0, 'completed', 'seat-busy'));
    const arrayLike = { length: 2, 0: good[0], 1: good[1] };
    const enormous = Object.defineProperty([], 'length', { value: 10 ** 9 });
    const protoKey = JSON.parse('[{"__proto__": {"kind": "intent"}}]') as unknown;
    const wrongPrimitive = [{ kind: 5, runId: RUN_ID, key: key0, recordedAtIso: NOW }];
    // Positive control: the same journal, unwrapped, is read; so a constant answer cannot pass the loop.
    expect(laneRunReviewSeatAvailability(good, RUN_ID, 'brief-check', HEAD).excludedSeatIndexes).toEqual([0]);
    for (const hostile of [undefined, null, 5, 'text', {}, accessor, proxy, hole, arrayLike, enormous, protoKey, wrongPrimitive, [null], [[]]]) {
      expect(() => laneRunReviewSeatAvailability(hostile, RUN_ID, 'brief-check', HEAD)).not.toThrow();
      expect(laneRunReviewSeatAvailability(hostile, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    }
  });
});

describe('snapshotLaneRunJournalForSeatUsage', () => {
  const key0 = reviewKey('brief-check', { seatIndex: 0, head12: HEAD });

  it('copies a valid journal into a plain array that no longer reads the input', () => {
    const entries = [intent(key0), result(key0, 'completed', 'seat-busy')];
    const snapshot = snapshotLaneRunJournalForSeatUsage(entries);
    expect(snapshot).not.toBeNull();
    expect(snapshot).not.toBe(entries);
    expect(snapshot).toHaveLength(2);
    expect(snapshot![1]).toMatchObject({ kind: 'result', key: key0, reasonCode: 'seat-busy' });
    entries.length = 0;
    expect(snapshot).toHaveLength(2);
  });

  it('returns null, never a throw, for a Proxy whose trap throws and for other hostile input', () => {
    const good = [intent(key0)];
    const proxy = new Proxy(good, { getOwnPropertyDescriptor() { throw new Error('proxy ran'); } });
    expect(snapshotLaneRunJournalForSeatUsage(good)).not.toBeNull();
    for (const hostile of [proxy, undefined, null, 5, {}, [null], new Array<unknown>(2)]) {
      expect(() => snapshotLaneRunJournalForSeatUsage(hostile)).not.toThrow();
      expect(snapshotLaneRunJournalForSeatUsage(hostile)).toBeNull();
    }
  });
});
