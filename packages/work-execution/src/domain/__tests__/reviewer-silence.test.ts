import { describe, expect, it } from 'vitest';

import * as domain from '../index.js';
import {
  decodeReviewerAttemptObservation,
  decodeReviewerAttemptObservations,
  isReviewerObservationOutcome,
  isReviewerSeatId,
  isReviewerSeatSilent,
  REVIEWER_OBSERVATION_OUTCOMES,
  REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
  REVIEWER_SILENCE_THRESHOLDS,
  summarizeReviewerSilence,
  type ReviewerAttemptObservation,
  type ReviewerObservationOutcome,
} from '../reviewer-silence.js';

const BASE_MS = Date.parse('2026-12-29T10:00:00.000Z');

function at(minutes: number): string {
  return new Date(BASE_MS + minutes * 60_000).toISOString();
}

function row(
  seat: string,
  runId: string,
  minute: number,
  outcome: ReviewerObservationOutcome,
): ReviewerAttemptObservation {
  return { seat, runId, atIso: at(minute), outcome };
}

describe('reviewer silence aggregation', () => {
  it('groups observations by seat id and counts seat-busy, review-no-receipt/seat-none, and empty review-unknown', () => {
    expect(REVIEWER_SILENCE_NO_ANSWER_OUTCOMES).toEqual([
      'seat-busy',
      'review-no-receipt/seat-none',
      'review-unknown-empty',
    ]);

    const rows: ReviewerAttemptObservation[] = [
      row('seat-b', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-1', 1, 'seat-busy'),
      row('seat-b', 'run-2', 2, 'review-no-receipt/seat-none'),
      row('seat-a', 'run-2', 3, 'review-no-receipt/seat-none'),
      row('seat-b', 'run-3', 4, 'review-unknown-empty'),
      row('seat-a', 'run-1', 20, 'review-unknown-empty'),
    ];

    expect(summarizeReviewerSilence(rows)).toEqual([
      { seat: 'seat-a', noAnswer: 3, spanMinutes: 19, runs: 2 },
      { seat: 'seat-b', noAnswer: 3, spanMinutes: 4, runs: 3 },
    ]);
  });

  it('does not count review-base-mismatch as no-answer', () => {
    const rows: ReviewerAttemptObservation[] = [
      row('seat-a', 'run-1', 0, 'review-base-mismatch'),
      row('seat-a', 'run-2', 5, 'review-base-mismatch'),
      row('seat-a', 'run-3', 10, 'review-base-mismatch'),
      row('seat-a', 'run-4', 15, 'review-base-mismatch'),
      row('seat-a', 'run-5', 20, 'review-base-mismatch'),
      row('seat-a', 'run-6', 25, 'other'),
    ];

    const [summary] = summarizeReviewerSilence(rows);
    expect(summary).toEqual({ seat: 'seat-a', noAnswer: 0, spanMinutes: 0, runs: 0 });
    expect(isReviewerSeatSilent(summary!)).toBe(false);
  });

  it('resets a seat streak when an answered review occurs in between', () => {
    const rows: ReviewerAttemptObservation[] = [
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-2', 5, 'seat-busy'),
      row('seat-a', 'run-3', 10, 'seat-busy'),
      row('seat-a', 'run-4', 15, 'seat-busy'),
      row('seat-a', 'run-5', 20, 'seat-busy'),
      row('seat-a', 'run-6', 30, 'answered'),
      row('seat-a', 'run-7', 40, 'seat-busy'),
      row('seat-a', 'run-8', 45, 'review-unknown-empty'),
    ];

    const [summary] = summarizeReviewerSilence(rows);
    expect(summary).toEqual({ seat: 'seat-a', noAnswer: 2, spanMinutes: 5, runs: 2 });
    expect(isReviewerSeatSilent(summary!)).toBe(false);
  });

  it('flags silence only at 5 unanswered tries over 15 minutes across 2 distinct runs', () => {
    expect(REVIEWER_SILENCE_THRESHOLDS).toEqual({
      minNoAnswer: 5,
      minSpanMinutes: 15,
      minRuns: 2,
    });

    const silent = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-1', 3, 'seat-busy'),
      row('seat-a', 'run-2', 6, 'review-no-receipt/seat-none'),
      row('seat-a', 'run-3', 9, 'review-unknown-empty'),
      row('seat-a', 'run-4', 15, 'seat-busy'),
    ])[0]!;
    expect(silent).toEqual({ seat: 'seat-a', noAnswer: 5, spanMinutes: 15, runs: 4 });
    expect(isReviewerSeatSilent(silent)).toBe(true);

    const fourTries = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-2', 5, 'seat-busy'),
      row('seat-a', 'run-3', 10, 'seat-busy'),
      row('seat-a', 'run-4', 20, 'seat-busy'),
    ])[0]!;
    expect(isReviewerSeatSilent(fourTries)).toBe(false);

    const shortSpan = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-2', 2, 'seat-busy'),
      row('seat-a', 'run-3', 4, 'seat-busy'),
      row('seat-a', 'run-4', 6, 'seat-busy'),
      row('seat-a', 'run-5', 14, 'seat-busy'),
    ])[0]!;
    expect(shortSpan.spanMinutes).toBe(14);
    expect(isReviewerSeatSilent(shortSpan)).toBe(false);

    const oneRun = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-1', 5, 'seat-busy'),
      row('seat-a', 'run-1', 10, 'seat-busy'),
      row('seat-a', 'run-1', 15, 'seat-busy'),
      row('seat-a', 'run-1', 20, 'seat-busy'),
    ])[0]!;
    expect(oneRun.runs).toBe(1);
    expect(isReviewerSeatSilent(oneRun)).toBe(false);
  });

  it('does not re-export reviewer-silence from the domain barrel', () => {
    expect('summarizeReviewerSilence' in domain).toBe(false);
    expect('REVIEWER_SILENCE_THRESHOLDS' in domain).toBe(false);
    expect('isReviewerSeatSilent' in domain).toBe(false);
  });

  it('ignores observations with an invalid timestamp without producing a NaN span', () => {
    const rows: ReviewerAttemptObservation[] = [
      { seat: 'seat-a', runId: 'run-1', atIso: 'bad', outcome: 'seat-busy' },
      row('seat-a', 'run-2', 0, 'seat-busy'),
      { seat: 'seat-a', runId: 'run-3', atIso: '2026-02-30T10:00:00.000Z', outcome: 'seat-busy' },
      row('seat-a', 'run-4', 15, 'seat-busy'),
    ];

    const [summary] = summarizeReviewerSilence(rows);
    expect(summary).toEqual({ seat: 'seat-a', noAnswer: 2, spanMinutes: 15, runs: 2 });
    expect(Number.isFinite(summary!.spanMinutes)).toBe(true);
  });

  it('rejects a row whose seat id is malformed', () => {
    const malformedSeats = ['', ' ', 'seat a', 'seat:a', 'seat/a', 42, null, undefined];
    for (const seat of malformedSeats) {
      expect(decodeReviewerAttemptObservation({ seat, runId: 'run-1', atIso: at(0), outcome: 'seat-busy' })).toBeNull();
      expect(isReviewerSeatId(seat)).toBe(false);
    }

    expect(isReviewerSeatId('seat-a')).toBe(true);
    expect(isReviewerSeatId('rv.luna_2')).toBe(true);
    expect(decodeReviewerAttemptObservation(row('seat-a', 'run-1', 0, 'seat-busy'))).toEqual({
      seat: 'seat-a',
      runId: 'run-1',
      atIso: at(0),
      outcome: 'seat-busy',
    });
  });

  it('rejects a row whose outcome is not a known reviewer outcome', () => {
    const malformedOutcomes = ['SEAT-BUSY', 'seat_busy', 'answered ', '', 'unknown', 7, null];
    for (const outcome of malformedOutcomes) {
      expect(decodeReviewerAttemptObservation({ seat: 'seat-a', runId: 'run-1', atIso: at(0), outcome })).toBeNull();
      expect(isReviewerObservationOutcome(outcome)).toBe(false);
    }

    expect(REVIEWER_OBSERVATION_OUTCOMES).toEqual([
      'answered',
      'seat-busy',
      'review-no-receipt/seat-none',
      'review-unknown-empty',
      'review-base-mismatch',
      'other',
    ]);
    expect(isReviewerObservationOutcome('other')).toBe(true);
    expect(isReviewerObservationOutcome('review-base-mismatch')).toBe(true);
  });

  it('drops malformed rows when decoding a list of rows and counts them', () => {
    const decoded = decodeReviewerAttemptObservations([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      { seat: '', runId: 'run-2', atIso: at(1), outcome: 'seat-busy' },
      { seat: 'seat-b', runId: 'run-3', atIso: at(2), outcome: 'not-an-outcome' },
      { seat: 'seat-b', runId: 'run-4', atIso: 'bad', outcome: 'seat-busy' },
      { seat: 'seat-c', runId: 'run 6', atIso: at(3), outcome: 'seat-busy' },
      row('seat-b', 'run-5', 3, 'answered'),
    ]);

    expect(decoded.rows).toEqual([row('seat-a', 'run-1', 0, 'seat-busy'), row('seat-b', 'run-5', 3, 'answered')]);
    expect(decoded.rejected).toBe(4);
  });

  it('ignores a malformed row when summarizing a seat streak', () => {
    const rows: ReviewerAttemptObservation[] = [
      row('seat-a', 'run-1', 0, 'seat-busy'),
      { seat: '', runId: 'run-2', atIso: at(5), outcome: 'seat-busy' } as unknown as ReviewerAttemptObservation,
      { seat: 'seat-a', runId: 'run-3', atIso: at(15), outcome: 'seat-busy ' } as unknown as ReviewerAttemptObservation,
    ];

    expect(summarizeReviewerSilence(rows)).toEqual([{ seat: 'seat-a', noAnswer: 1, spanMinutes: 0, runs: 1 }]);
  });

  it('never lets a malformed row extend or break a seat streak', () => {
    const rows: ReviewerAttemptObservation[] = [
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-2', 3, 'seat-busy'),
      row('seat-a', 'run-3', 6, 'review-no-receipt/seat-none'),
      row('seat-a', 'run-4', 9, 'review-unknown-empty'),
      row('seat-a', 'run-5', 15, 'seat-busy'),
      { seat: 'seat-a', runId: 'run-6', atIso: at(20), outcome: 'answered?' } as unknown as ReviewerAttemptObservation,
      { seat: 'seat b', runId: 'run-7', atIso: at(25), outcome: 'seat-busy' } as unknown as ReviewerAttemptObservation,
    ];

    const [summary] = summarizeReviewerSilence(rows);
    expect(summary).toEqual({ seat: 'seat-a', noAnswer: 5, spanMinutes: 15, runs: 5 });
    expect(isReviewerSeatSilent(summary!)).toBe(true);
    expect(summarizeReviewerSilence(rows)).toHaveLength(1);
  });

  it('handles unsorted input timestamps without mutating the caller array', () => {
    const rows: ReviewerAttemptObservation[] = [
      row('seat-b', 'run-1', 30, 'seat-busy'),
      row('seat-a', 'run-2', 20, 'seat-busy'),
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-3', 10, 'seat-busy'),
    ];
    const snapshot = [...rows];

    expect(summarizeReviewerSilence(rows)).toEqual([
      { seat: 'seat-a', noAnswer: 3, spanMinutes: 20, runs: 3 },
      { seat: 'seat-b', noAnswer: 1, spanMinutes: 0, runs: 1 },
    ]);
    expect(rows).toEqual(snapshot);
    expect(rows.map((entry) => entry.runId)).toEqual(['run-1', 'run-2', 'run-1', 'run-3']);
  });
});
