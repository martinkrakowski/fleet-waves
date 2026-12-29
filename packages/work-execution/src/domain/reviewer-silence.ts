/**
 * Pure reviewer-silence streak aggregation by reviewer seat id.
 * No I/O, no clock read, no input mutation and no throws on typed input.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';

export const REVIEWER_SILENCE_NO_ANSWER_OUTCOMES = [
  'seat-busy',
  'review-no-receipt/seat-none',
  'review-unknown-empty',
] as const;

export type ReviewerObservationOutcome =
  | 'answered'
  | 'seat-busy'
  | 'review-no-receipt/seat-none'
  | 'review-unknown-empty'
  | 'review-base-mismatch'
  | 'other';

export interface ReviewerAttemptObservation {
  readonly seat: string;
  readonly runId: string;
  readonly atIso: string;
  readonly outcome: ReviewerObservationOutcome;
}

export interface ReviewerSilenceSummary {
  readonly seat: string;
  readonly noAnswer: number;
  readonly spanMinutes: number;
  readonly runs: number;
}

export const REVIEWER_SILENCE_THRESHOLDS = Object.freeze({
  minNoAnswer: 5,
  minSpanMinutes: 15,
  minRuns: 2,
});

const NO_ANSWER_OUTCOMES: ReadonlySet<ReviewerObservationOutcome> = new Set(
  REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
);

function compareSeats(a: ReviewerSilenceSummary, b: ReviewerSilenceSummary): number {
  if (a.seat < b.seat) return -1;
  if (a.seat > b.seat) return 1;
  return 0;
}

function summarizeSeat(
  seat: string,
  observations: readonly ReviewerAttemptObservation[],
): ReviewerSilenceSummary {
  const ordered = observations
    .filter((row) => isZonedIsoDateTime(row.atIso))
    .sort((a, b) => Date.parse(a.atIso) - Date.parse(b.atIso));
  let noAnswer = 0;
  let earliestMs = 0;
  let latestMs = 0;
  const runs = new Set<string>();
  for (const row of ordered) {
    if (row.outcome === 'answered') {
      noAnswer = 0;
      earliestMs = 0;
      latestMs = 0;
      runs.clear();
      continue;
    }
    if (!NO_ANSWER_OUTCOMES.has(row.outcome)) continue;
    const ms = Date.parse(row.atIso);
    if (noAnswer === 0) earliestMs = ms;
    latestMs = ms;
    noAnswer += 1;
    runs.add(row.runId);
  }
  const spanMinutes =
    noAnswer < 2 ? 0 : Math.floor((latestMs - earliestMs) / 60_000);
  return {
    seat,
    noAnswer,
    spanMinutes,
    runs: noAnswer === 0 ? 0 : runs.size,
  };
}

export function summarizeReviewerSilence(
  rows: readonly ReviewerAttemptObservation[],
): readonly ReviewerSilenceSummary[] {
  const bySeat = new Map<string, ReviewerAttemptObservation[]>();
  for (const row of rows) {
    const observations = bySeat.get(row.seat);
    if (observations === undefined) {
      bySeat.set(row.seat, [row]);
    } else {
      observations.push(row);
    }
  }
  const summaries: ReviewerSilenceSummary[] = [];
  for (const [seat, observations] of bySeat) {
    summaries.push(summarizeSeat(seat, observations));
  }
  summaries.sort(compareSeats);
  return summaries;
}

export function isReviewerSeatSilent(summary: ReviewerSilenceSummary): boolean {
  return (
    summary.noAnswer >= REVIEWER_SILENCE_THRESHOLDS.minNoAnswer &&
    summary.spanMinutes >= REVIEWER_SILENCE_THRESHOLDS.minSpanMinutes &&
    summary.runs >= REVIEWER_SILENCE_THRESHOLDS.minRuns
  );
}
