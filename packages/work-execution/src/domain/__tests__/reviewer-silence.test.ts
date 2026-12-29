import { describe, expect, it } from 'vitest';

import {
  isReviewerSeatSilent,
  REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
  REVIEWER_SILENCE_THRESHOLDS,
  summarizeReviewerSilence as summarize,
  type ReviewerAttemptObservation,
  type ReviewerObservationOutcome,
  type ReviewerSilenceSummary,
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

/** The summaries of a reading that must be accepted. */
function summarizeReviewerSilence(rows: readonly ReviewerAttemptObservation[]): readonly ReviewerSilenceSummary[] {
  const summaries = summarize(rows);
  if (summaries === null) throw new Error('the reading was refused');
  return summaries;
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

  it('handles unsorted input timestamps without mutating the caller array', () => {
    const rows = [
      row('seat-a', 'run-3', 20, 'seat-busy'),
      row('seat-a', 'run-1', 0, 'answered'),
      row('seat-a', 'run-2', 10, 'seat-busy'),
    ];
    const before = structuredClone(rows);
    expect(summarizeReviewerSilence(rows)).toEqual([{ seat: 'seat-a', noAnswer: 2, spanMinutes: 10, runs: 2 }]);
    expect(rows).toEqual(before);
  });

  it('lets an answer end the streak of the same instant in either input order', () => {
    const busy = row('seat-a', 'run-1', 5, 'seat-busy');
    const answered = row('seat-a', 'run-2', 5, 'answered');
    const none = [{ seat: 'seat-a', noAnswer: 0, spanMinutes: 0, runs: 0 }];
    expect(summarizeReviewerSilence([busy, answered])).toEqual(none);
    expect(summarizeReviewerSilence([answered, busy])).toEqual(none);
  });

  it('accepts an empty reading and any non-blank seat id, and refuses a reading that is not a list', () => {
    expect(summarize([])).toEqual([]);
    expect(summarizeReviewerSilence([row('vendor/model:tag', 'run-1', 0, 'seat-busy')])[0]?.seat).toBe('vendor/model:tag');
    for (const reading of [null, undefined, 'rows', {}, { length: 1, 0: row('seat-a', 'run-1', 0, 'seat-busy') }]) {
      expect(summarize(reading)).toBeNull();
    }
  });

  it('ignores base-mismatch and other inside an active streak without extending span', () => {
    const summaries = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-2', 5, 'seat-busy'),
      row('seat-a', 'run-3', 7, 'review-base-mismatch'),
      row('seat-a', 'run-4', 9, 'other'),
      row('seat-a', 'run-5', 15, 'seat-busy'),
      row('seat-a', 'run-6', 20, 'seat-busy'),
      row('seat-a', 'run-7', 25, 'seat-busy'),
      row('seat-a', 'run-8', 30, 'seat-busy'),
      row('seat-a', 'run-9', 35, 'seat-busy'),
    ]);
    expect(summaries).toEqual([{ seat: 'seat-a', noAnswer: 7, spanMinutes: 35, runs: 7 }]);
    expect(isReviewerSeatSilent(summaries[0]!)).toBe(true);
  });

  it('parses a non-Z zoned offset chronologically', () => {
    const summaries = summarizeReviewerSilence([
      { seat: 'seat-a', runId: 'run-1', atIso: '2026-12-29T12:00:00+02:00', outcome: 'seat-busy' },
      { seat: 'seat-a', runId: 'run-2', atIso: '2026-12-29T12:20:00+02:00', outcome: 'seat-busy' },
      { seat: 'seat-a', runId: 'run-3', atIso: '2026-12-29T12:40:00+02:00', outcome: 'seat-busy' },
      { seat: 'seat-a', runId: 'run-4', atIso: '2026-12-29T12:59:00+02:00', outcome: 'seat-busy' },
      { seat: 'seat-a', runId: 'run-5', atIso: '2026-12-29T13:15:00+02:00', outcome: 'seat-busy' },
    ]);
    expect(summaries).toEqual([{ seat: 'seat-a', noAnswer: 5, spanMinutes: 75, runs: 5 }]);
    expect(isReviewerSeatSilent(summaries![0]!)).toBe(true);
  });

  it('flags silence at exactly 2 distinct runs with 5 no-answer rows and 15 minutes span', () => {
    const summaries = summarizeReviewerSilence([
      row('seat-a', 'run-1', 0, 'seat-busy'),
      row('seat-a', 'run-1', 4, 'seat-busy'),
      row('seat-a', 'run-1', 8, 'seat-busy'),
      row('seat-a', 'run-2', 12, 'review-no-receipt/seat-none'),
      row('seat-a', 'run-2', 15, 'review-unknown-empty'),
    ]);
    expect(summaries).toEqual([{ seat: 'seat-a', noAnswer: 5, spanMinutes: 15, runs: 2 }]);
    expect(isReviewerSeatSilent(summaries[0]!)).toBe(true);
  });

  it('refuses a sparse array or getter row in summarizeReviewerSilence', () => {
    const good = row('seat-a', 'run-1', 0, 'seat-busy');
    const withHole: unknown[] = [good];
    withHole.length = 2; // hole at index 1
    expect(summarize(withHole)).toBeNull();

    const getterRow = {
      get seat() {
        return 'seat-a';
      },
      runId: 'run-1',
      atIso: at(0),
      outcome: 'seat-busy',
    };
    expect(summarize([good, getterRow])).toBeNull();
  });

  it('refuses a list longer than the cap', () => {
    const tooLong: unknown[] = [];
    for (let i = 0; i < 20_001; i += 1) tooLong.push(row('seat-a', 'run-1', 0, 'seat-busy'));
    expect(summarize(tooLong)).toBeNull();
    expect(summarize([row('seat-a', 'run-1', 0, 'seat-busy')])).not.toBeNull();
  });

  it.each([
    ['a missing field', { seat: 'seat-a', runId: 'run-1', atIso: at(0) }],
    ['an extra field', { ...row('seat-a', 'run-1', 0, 'seat-busy'), schemaVersion: '2' }],
    ['a blank seat', { ...row('seat-a', 'run-1', 0, 'seat-busy'), seat: ' ' }],
    ['an overlong run id', { ...row('seat-a', 'run-1', 0, 'seat-busy'), runId: 'r'.repeat(257) }],
    ['a time without a zone', { ...row('seat-a', 'run-1', 0, 'seat-busy'), atIso: '2026-12-29T10:00:00' }],
    ['an impossible time', { ...row('seat-a', 'run-1', 0, 'seat-busy'), atIso: 'bad' }],
    ['an unknown outcome', { ...row('seat-a', 'run-1', 0, 'seat-busy'), outcome: 'constructor' }],
    ['no record', null],
  ])('refuses the whole reading when one row has %s', (_name, bad) => {
    const good = row('seat-a', 'run-1', 1, 'seat-busy');
    expect(summarize([good])).not.toBeNull();
    expect(summarize([good, bad])).toBeNull();
  });
});
