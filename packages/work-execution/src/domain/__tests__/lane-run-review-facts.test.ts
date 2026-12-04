import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../lane-run-journal.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import { laneRunReviewFact, laneRunReviewSeatAvailability } from '../lane-run-review-facts.js';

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

  it('counts a seat-busy result per seat and excludes the seat', () => {
    const entries = [intent(key0), result(key0, 'completed', 'seat-busy')];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [],
    });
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

  it('exposes seatNoneSeatIndexes only for seat-none and never for seat-busy, transport, timeout or transport-missing', () => {
    const noneKey = reviewKey('brief-check', { seatIndex: 3, head12: HEAD });
    const before = [intent(key0), withDetail(key0, 'review-no-receipt', 'timeout')];
    expect(laneRunReviewSeatAvailability(before, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [],
    });
    const entries = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'timeout'),
      intent(key1), result(key1, 'completed', 'seat-busy'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'transport'),
      intent(noneKey), withDetail(noneKey, 'review-no-receipt', 'seat-none'),
    ];
    const availability = laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD);
    expect(availability.seatNoneSeatIndexes).toEqual([3]);
    // seat-none is also an unavailable seat; the other details are unavailable but not seat-none.
    expect(availability.excludedSeatIndexes).toEqual([0, 1, 2, 3]);
    const missingKey = reviewKey('brief-check', { seatIndex: 4, head12: HEAD });
    const missing = [intent(missingKey), withDetail(missingKey, 'review-no-receipt', 'transport-missing')];
    expect(laneRunReviewSeatAvailability(missing, RUN_ID, 'brief-check', HEAD)).toMatchObject({
      excludedSeatIndexes: [4],
      seatNoneSeatIndexes: [],
    });
  });

  it('lists several seat-none seats ascending whatever the journal order', () => {
    const seat2 = reviewKey('code-review', { seatIndex: 2 });
    const seat0 = reviewKey('code-review', { seatIndex: 0 });
    const entries = [
      intent(seat2), withDetail(seat2, 'review-no-receipt', 'seat-none'),
      intent(seat0), withDetail(seat0, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'code-review', HEAD).seatNoneSeatIndexes).toEqual([0, 2]);
  });

  it('counts the pre-merge kind and keeps it separate from the other kinds', () => {
    const pre0 = reviewKey('pre-merge', { seatIndex: 0 });
    const entries = [
      intent(pre0), withDetail(pre0, 'review-no-receipt', 'seat-none'),
      intent(key1), result(key1, 'completed', 'seat-busy'),
    ];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 0, count: 1 }],
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [0],
    });
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual({
      unavailableBySeat: [{ seatIndex: 1, count: 1 }],
      excludedSeatIndexes: [1],
      seatNoneSeatIndexes: [],
    });
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'code-review', HEAD)).toEqual(none);
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'pre-merge', OTHER_HEAD)).toEqual(none);
  });

  it('refuses an unsupported kind with the typed all-available result, never throwing', () => {
    const entries = [intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none')];
    for (const kind of ['accept', 'dispatch', '', 5, null, undefined]) {
      const call = () => laneRunReviewSeatAvailability(entries, RUN_ID, kind as never, HEAD);
      expect(call).not.toThrow();
      expect(call()).toEqual(none);
    }
  });

  it('the latest non-ambiguous result on a key decides: a pass after seat-none frees the seat, seat-none after a pass excludes it', () => {
    const superseded = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'), result(key0, 'completed', 'review-passed'),
    ];
    expect(laneRunReviewSeatAvailability(superseded, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    const reverse = [
      intent(key0), result(key0, 'completed', 'review-passed'), withDetail(key0, 'review-no-receipt', 'seat-none'),
    ];
    expect(laneRunReviewSeatAvailability(reverse, RUN_ID, 'brief-check', HEAD)).toMatchObject({
      excludedSeatIndexes: [0],
      seatNoneSeatIndexes: [0],
    });
    // An ambiguous result is not final: the earlier seat-none still stands.
    const ambiguous = [
      intent(key0), withDetail(key0, 'review-no-receipt', 'seat-none'),
      laneRunResultEntry(nextEntryId(), RUN_ID, key0, 'ambiguous', 'review-passed', NOW),
    ];
    expect(laneRunReviewSeatAvailability(ambiguous, RUN_ID, 'brief-check', HEAD).seatNoneSeatIndexes).toEqual([0]);
  });

  it('ignores a malformed detail: a non-string, a lookalike or an object never selects or excludes a seat', () => {
    const malformed = [
      intent(key0), laneRunResultEntry(nextEntryId(), RUN_ID, key0, 'completed', 'review-no-receipt', NOW, 5 as never),
      intent(key1), withDetail(key1, 'review-no-receipt', 'Seat-None'),
      intent(key2), withDetail(key2, 'review-no-receipt', 'seat-none '),
    ];
    expect(laneRunReviewSeatAvailability(malformed, RUN_ID, 'brief-check', HEAD)).toEqual(none);
    const objectDetail = [
      intent(key0),
      laneRunResultEntry(nextEntryId(), RUN_ID, key0, 'completed', 'review-no-receipt', NOW, { x: 'seat-none' } as never),
    ];
    expect(laneRunReviewSeatAvailability(objectDetail, RUN_ID, 'brief-check', HEAD)).toEqual(none);
  });

  it('a seat-none detail under another reason code is not a seat-none seat', () => {
    const entries = [intent(key0), withDetail(key0, 'review-failed', 'seat-none')];
    expect(laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD)).toEqual(none);
  });

  it('indexes the journal once: thousands of intents on one head answer in linear time', () => {
    const entries: LaneRunJournalEntryRecord[] = [];
    // 3 rounds x 1000 seats x 10 retry slots = 30_000 distinct keys, each with an intent and a result.
    for (const round of [0, 1, 2]) {
      for (let seatIndex = 0; seatIndex < 1000; seatIndex += 1) {
        for (const retry of [null, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
          const key = mustBuild(buildLaneRunStepKey({
            runId: RUN_ID, round, step: 'brief-check', seatIndex, attemptOrdinal: null, head12: HEAD, retry,
          }));
          entries.push(intent(key), withDetail(key, 'review-no-receipt', 'seat-none'));
        }
      }
    }
    const started = Date.now();
    const availability = laneRunReviewSeatAvailability(entries, RUN_ID, 'brief-check', HEAD);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(availability.unavailableBySeat).toHaveLength(1000);
    expect(availability.unavailableBySeat[0]).toEqual({ seatIndex: 0, count: 30 });
    expect(availability.seatNoneSeatIndexes).toHaveLength(1000);
    expect(availability.seatNoneSeatIndexes.slice(0, 3)).toEqual([0, 1, 2]);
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
      for (const kind of ['brief-check', 'pre-merge'] as const) {
        expect(() => laneRunReviewSeatAvailability(hostile, RUN_ID, kind, HEAD)).not.toThrow();
        expect(laneRunReviewSeatAvailability(hostile, RUN_ID, kind, HEAD)).toEqual(none);
      }
    }
  });
});
