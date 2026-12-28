import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../lane-run-journal.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import {
  LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES,
  laneRunFreshReviewFact,
  laneRunReviewFact,
  laneRunReviewKeyFailed,
  laneRunReviewSeatAvailability,
  snapshotLaneRunJournalForSeats,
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

  it('counts a seat-busy result per seat and excludes the seat without marking it seat-none', () => {
    const entries = [intent(key0), result(key0, 'completed', 'seat-busy')];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [],
    });
  });

  it('exposes seatNoneSeatIndexes only for seat-none and never for seat-busy or timeout', () => {
    const before = [intent(key0)];
    expect(laneRunReviewSeatAvailability(before, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([]);
    const seatNone = [intent(key1), withDetail(key1, 'review-no-receipt', 'seat-none')];
    expect(laneRunReviewSeatAvailability(seatNone, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 1, count: 1 }],
      excludedSeatIndexes: [1],
      seatNoneSeatIndexes: [1],
    });
    const others = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'timeout'),
      intent(key1), withDetail(key1, 'review-no-receipt', 'seat-busy'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'transport'),
    ];
    const read = laneRunReviewSeatAvailability(others, RUN_ID, 'brief-check', HEAD);
    expect(read.excludedSeatIndexes).toEqual([0, 1, 2]);
    expect(read.seatNoneSeatIndexes).toEqual([]);
    const mixed = [...others, intent(key2), withDetail(key2, 'review-no-receipt', 'seat-none')];
    expect(laneRunReviewSeatAvailability(mixed, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([2]);
  });

  it('reads pre-merge availability from pre-merge keys only, with seat-none marked', () => {
    const pre0 = reviewKey('pre-merge', { seatIndex: 0 });
    const pre1 = reviewKey('pre-merge', { seatIndex: 1 });
    const entries = [
      intent(pre0), withDetail(pre0, 'review-no-receipt', 'seat-none'),
      intent(pre1), withDetail(pre1, 'review-no-receipt', 'timeout'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }, { seatIndex: 1, count: 1 }],
      excludedSeatIndexes: [0, 1],
      seatNoneSeatIndexes: [0],
    });
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([2]);
  });

  it('lets the latest non-ambiguous result of a key supersede an earlier one', () => {
    const superseded = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      withDetail(key0, 'review-passed', null),
    ];
    expect(laneRunReviewSeatAvailability(superseded, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    const reverse = [
      intent(key0), withDetail(key0, 'review-passed', null),
      withDetail(key0, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(reverse, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
    const ambiguousLast = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      laneRunResultEntry(nextEntryId(), RUN_ID, key0, 'ambiguous', 'review-passed', NOW, null),
    ];
    expect(laneRunReviewSeatAvailability(ambiguousLast, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });

  it('ignores a malformed detail and never selects or excludes a seat for it', () => {
    const malformed = (detail: unknown): LaneRunJournalEntryRecord =>
      ({ ...withDetail(key0, 'review-no-receipt', null), detail } as unknown as LaneRunJournalEntryRecord);
    for (const detail of [5, true, ['seat-none'], { seat: 'seat-none' }, 'SEAT-NONE', 'seat-none ']) {
      expect(laneRunReviewSeatAvailability([intent(key0), malformed(detail)], RUN_ID, 'brief-check', HEAD)).toEqual(none);
      // Beside a genuine unavailable seat, the malformed one is neither excluded nor marked seat-none.
      const beside = [intent(key0), malformed(detail), intent(key1), withDetail(key1, 'review-no-receipt', 'timeout')];
      expect(laneRunReviewSeatAvailability(beside, RUN_ID, 'brief-check', HEAD)).toEqual({
        unavailableBySeat: [{ seatIndex: 1, count: 1 }],
        excludedSeatIndexes: [1],
        seatNoneSeatIndexes: [],
      });
    }
  });

  it('reads a journal of the maximum size once per pass and refuses one past it', () => {
    const padding = Array.from({ length: LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES - 2 }, () => intent(key1, { runId: OTHER_RUN_ID }));
    const atLimit = [intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'), ...padding];
    expect(atLimit).toHaveLength(LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES);
    expect(laneRunReviewSeatAvailability(atLimit, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
    expect(laneRunReviewSeatAvailability([...atLimit, padding[0]], RUN_ID, 'brief-check', HEAD)).toEqual(none);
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
    for (const hostile of [undefined, null, 5, 'text', {}, accessor, proxy, hole, arrayLike, enormous, protoKey, wrongPrimitive, [null], [[]]]) {
      expect(() => laneRunReviewSeatAvailability(hostile, RUN_ID, 'brief-check', HEAD)).not.toThrow();
      expect(laneRunReviewSeatAvailability(hostile, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    }
  });

  it('refuses hostile input with the typed result even when the readable form would mark a seat-none seat', () => {
    const good = [intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none')];
    expect(laneRunReviewSeatAvailability(good, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
    const proxy = new Proxy(good, { getOwnPropertyDescriptor() { throw new Error('proxy ran'); } });
    const accessor = [good[0], Object.defineProperty({ ...good[1] }, 'detail', { get(): string { throw new Error('getter ran'); } })];
    const hole: unknown[] = [good[0]];
    hole.length = 2;
    hole.push(good[1]);
    const arrayLike = { length: 2, 0: good[0], 1: good[1] };
    const wrongPrimitive = [good[0], { ...good[1], key: 5 }];
    for (const hostile of [proxy, accessor, hole, arrayLike, wrongPrimitive]) {
      expect(laneRunReviewSeatAvailability(hostile, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    }
  });

  it('refuses an unsupported kind or a bad run id with the typed result', () => {
    const entries = [intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none')];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'dispatch' as unknown as 'brief-check', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, 5 as unknown as string, 'brief-check', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });
});

describe('snapshotLaneRunJournalForSeats (RSF1)', () => {
  it('refuses a stateful proxy that answers one snapshot and then throws as null, never thrown; the copy answers every later read', () => {
    const key = reviewKey('brief-check', { seatIndex: 0 });
    const good = [intent(key), laneRunResultEntry(nextEntryId(), RUN_ID, key, 'completed', 'review-no-receipt', NOW, 'seat-none')];
    let reads = 0;
    const stateful = new Proxy(good, {
      getOwnPropertyDescriptor(target, property) {
        reads += 1;
        if (reads > 3) {
          throw new Error('later read');
        }
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    // length + two entries = three descriptor reads for the first snapshot.
    const first = snapshotLaneRunJournalForSeats(stateful);
    expect(first).toHaveLength(2);
    expect(() => snapshotLaneRunJournalForSeats(stateful)).not.toThrow();
    expect(snapshotLaneRunJournalForSeats(stateful)).toBeNull();
    // Reading the one snapshot again never reaches the proxy: seat-none is stable.
    for (let read = 0; read < 3; read += 1) {
      expect(laneRunReviewSeatAvailability(first, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
    }
  });

  it('copies only the seat-usage fields', () => {
    const key = reviewKey('brief-check', { seatIndex: 0 });
    const copy = snapshotLaneRunJournalForSeats([intent(key)]);
    expect(copy).not.toBeNull();
    expect(Object.keys(copy![0]!).sort()).toEqual(['detail', 'key', 'kind', 'outcome', 'reasonCode', 'recordedAtIso', 'runId']);
  });
});

describe('laneRunReviewFact seat-none (RSF1)', () => {
  const key0 = reviewKey('code-review', { seatIndex: 0 });
  const key1 = reviewKey('code-review', { seatIndex: 1, retry: 1 });
  const noReceipt = (key: string, detail: string | null): LaneRunJournalEntryRecord =>
    laneRunResultEntry(nextEntryId(), RUN_ID, key, 'completed', 'review-no-receipt', NOW, detail);

  it('marks seatNone only when the latest no-receipt result says seat-none', () => {
    const seatNone = [intent(key0), noReceipt(key0, 'seat-none')];
    expect(laneRunReviewFact(seatNone, RUN_ID, 'code-review', HEAD)).toEqual({
      verdict: 'no-receipt', seatIndex: 0, retries: 0, seatNone: true,
    });
    for (const detail of ['timeout', 'seat-busy', 'transport', 'invalid-receipt', null]) {
      const other = [intent(key0), noReceipt(key0, detail)];
      expect(laneRunReviewFact(other, RUN_ID, 'code-review', HEAD)).toEqual({
        verdict: 'no-receipt', seatIndex: 0, retries: 0,
      });
    }
  });

  it('does not mark seatNone for a seat-none result of an earlier intent when the latest one differs', () => {
    const entries = [
      intent(key0), noReceipt(key0, 'seat-none'),
      intent(key1), noReceipt(key1, 'timeout'),
    ];
    expect(laneRunReviewFact(entries, RUN_ID, 'code-review', HEAD)).toEqual({
      verdict: 'no-receipt', seatIndex: 1, retries: 1,
    });
  });
});

describe('laneRunFreshReviewFact (CB30)', () => {
  const failedReview = (step: 'brief-check' | 'code-review', retry: number | null = null): LaneRunJournalEntryRecord[] => {
    const key = reviewKey(step, { seatIndex: 0, retry });
    return [intent(key), result(key, 'completed', 'review-failed')];
  };

  it('is null with no failed review at the head or with no head', () => {
    expect(laneRunFreshReviewFact([], RUN_ID, HEAD)).toBeNull();
    expect(laneRunFreshReviewFact(failedReview('code-review'), RUN_ID, null)).toBeNull();
    expect(laneRunFreshReviewFact(failedReview('code-review'), RUN_ID, OTHER_HEAD)).toBeNull();
    expect(laneRunFreshReviewFact(failedReview('code-review'), BAD_RUN_ID, HEAD)).toBeNull();
  });

  it('names the failing kind with one failure and no fresh request', () => {
    expect(laneRunFreshReviewFact(failedReview('brief-check'), RUN_ID, HEAD)).toEqual({
      kind: 'brief-check', failedCount: 1, issued: false, used: false,
    });
  });

  it('reads a request after the failure as issued, and a second failure as spent', () => {
    const pending = [...failedReview('brief-check'), intent(reviewKey('brief-check', { seatIndex: 0, retry: 1 }))];
    expect(laneRunFreshReviewFact(pending, RUN_ID, HEAD)).toEqual({ kind: 'brief-check', failedCount: 1, issued: true, used: false });
    const spent = [...failedReview('brief-check'), ...failedReview('brief-check', 1)];
    expect(laneRunFreshReviewFact(spent, RUN_ID, HEAD)).toEqual({ kind: 'brief-check', failedCount: 2, issued: true, used: false });
  });

  it('follows the latest failed kind and ignores another run', () => {
    const entries = [...failedReview('brief-check'), ...failedReview('code-review')];
    expect(laneRunFreshReviewFact(entries, RUN_ID, HEAD)?.kind).toBe('code-review');
    expect(laneRunFreshReviewFact(entries, OTHER_RUN_ID, HEAD)).toBeNull();
  });
});

describe('fresh review allowance across the head (CB30)', () => {
  it('is used once a fix round was entered after the fresh review, even when it passed', () => {
    const failed = reviewKey('brief-check', { seatIndex: 0 });
    const fresh = reviewKey('brief-check', { seatIndex: 0, retry: 1 });
    const conductFixing = laneRunConductEntry(nextEntryId(), RUN_ID, 'fixing', NOW);
    const entries = [
      intent(failed), result(failed, 'completed', 'review-failed'),
      intent(fresh), result(fresh, 'completed', 'review-passed'),
    ];
    expect(laneRunFreshReviewFact(entries, RUN_ID, HEAD)).toMatchObject({ issued: true, used: false });
    expect(laneRunFreshReviewFact([...entries, conductFixing], RUN_ID, HEAD)).toMatchObject({ issued: false, used: true });
  });

  it('laneRunReviewKeyFailed is true only for a key that ended review-failed', () => {
    const failed = reviewKey('code-review', { seatIndex: 0 });
    const passed = reviewKey('code-review', { seatIndex: 1 });
    const entries = [intent(failed), result(failed, 'completed', 'review-failed'), intent(passed), result(passed, 'completed', 'review-passed')];
    expect(laneRunReviewKeyFailed(entries, failed)).toBe(true);
    expect(laneRunReviewKeyFailed(entries, passed)).toBe(false);
    expect(laneRunReviewKeyFailed(entries, reviewKey('code-review', { seatIndex: 2 }))).toBe(false);
  });

  it('a fresh brief-check that passed spends the allowance for a later code-review failure at the same head', () => {
    const briefFailed = reviewKey('brief-check', { seatIndex: 0 });
    const briefFresh = reviewKey('brief-check', { seatIndex: 0, retry: 1 });
    const codeFailed = reviewKey('code-review', { seatIndex: 0 });
    const entries = [
      intent(briefFailed), result(briefFailed, 'completed', 'review-failed'),
      intent(briefFresh), result(briefFresh, 'completed', 'review-passed'),
      laneRunConductEntry(nextEntryId(), RUN_ID, 'fixing', NOW),
      intent(codeFailed), result(codeFailed, 'completed', 'review-failed'),
    ];
    expect(laneRunFreshReviewFact(entries, RUN_ID, HEAD)).toMatchObject({ kind: 'code-review', failedCount: 1, used: true });
  });

  it('a fresh retry that itself failed still counts as the head\'s fresh review (issued, not used)', () => {
    const original = reviewKey('brief-check', { seatIndex: 0 });
    const retry = reviewKey('brief-check', { seatIndex: 0, retry: 1 });
    const entries = [
      intent(original), result(original, 'completed', 'review-failed'),
      intent(retry), result(retry, 'completed', 'review-failed'),
    ];
    expect(laneRunFreshReviewFact(entries, RUN_ID, HEAD)).toEqual({ kind: 'brief-check', failedCount: 2, issued: true, used: false });
    const afterFix = [...entries, laneRunConductEntry(nextEntryId(), RUN_ID, 'fixing', NOW)];
    expect(laneRunFreshReviewFact(afterFix, RUN_ID, HEAD)).toEqual({ kind: 'brief-check', failedCount: 2, issued: false, used: true });
  });
});
