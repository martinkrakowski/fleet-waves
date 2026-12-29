/**
 * Pure reviewer-silence streak aggregation by reviewer seat id.
 * No I/O, no clock read, no input mutation and no throws.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';
import { readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';

export const REVIEWER_SILENCE_NO_ANSWER_OUTCOMES = [
  'seat-busy',
  'review-no-receipt/seat-none',
  'review-unknown-empty',
] as const;

/** Every outcome a reviewer observation may carry, the no-answer ones included. */
export const REVIEWER_OBSERVATION_OUTCOMES = [
  'answered',
  ...REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
  'review-base-mismatch',
  'other',
] as const;

export type ReviewerObservationOutcome = (typeof REVIEWER_OBSERVATION_OUTCOMES)[number];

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

const ROW_KEYS = ['seat', 'runId', 'atIso', 'outcome'] as const;
const MAX_ID_LENGTH = 256;
/** One real day holds about 150 review results; the cap is a hostile-input bound, not a workload one. */
export const MAX_REVIEWER_SILENCE_OBSERVATIONS = 20_000;
const NO_ANSWER_OUTCOMES: ReadonlySet<ReviewerObservationOutcome> = new Set(
  REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
);

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_ID_LENGTH;
}

/** One row with exactly the four declared fields, or null. The row itself is never echoed. */
function readRow(value: unknown): ReviewerAttemptObservation | null {
  const fields = readExactPlainRecord(value, ROW_KEYS);
  if (fields === null) return null;
  const { seat, runId, atIso, outcome: rawOutcome } = fields;
  const outcome = REVIEWER_OBSERVATION_OUTCOMES.find((known) => known === rawOutcome);
  if (!isId(seat) || !isId(runId) || !isZonedIsoDateTime(atIso) || outcome === undefined) return null;
  return { seat, runId, atIso, outcome };
}

/** Oldest first. An answer sorts after other rows of the same instant, so the input order never decides a streak. */
function compareRows(a: ReviewerAttemptObservation, b: ReviewerAttemptObservation): number {
  return (
    Date.parse(a.atIso) - Date.parse(b.atIso) ||
    Number(a.outcome === 'answered') - Number(b.outcome === 'answered')
  );
}

function compareSeats(a: ReviewerSilenceSummary, b: ReviewerSilenceSummary): number {
  if (a.seat < b.seat) return -1;
  if (a.seat > b.seat) return 1;
  return 0;
}

function summarizeSeat(
  seat: string,
  observations: readonly ReviewerAttemptObservation[],
): ReviewerSilenceSummary {
  const ordered = [...observations].sort(compareRows);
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

/**
 * The trailing unanswered streak of every seat, sorted by seat id, or null when the reading is not a
 * list of well-formed rows. One bad row refuses the whole reading: a dropped row could hide an answer
 * or a silence, and the caller must be able to say "unknown" instead of "fine". Never throws.
 */
export function summarizeReviewerSilence(rows: unknown): readonly ReviewerSilenceSummary[] | null {
  try {
    const reading = readBoundedDenseArray(rows, MAX_REVIEWER_SILENCE_OBSERVATIONS);
    if (reading === null) return null;
    const bySeat = new Map<string, ReviewerAttemptObservation[]>();
    for (const value of reading.array) {
      const row = readRow(value);
      if (row === null) return null;
      const observations = bySeat.get(row.seat);
      if (observations === undefined) bySeat.set(row.seat, [row]);
      else observations.push(row);
    }
    return [...bySeat].map(([seat, observations]) => summarizeSeat(seat, observations)).sort(compareSeats);
  } catch {
    return null;
  }
}

export function isReviewerSeatSilent(summary: ReviewerSilenceSummary): boolean {
  return (
    summary.noAnswer >= REVIEWER_SILENCE_THRESHOLDS.minNoAnswer &&
    summary.spanMinutes >= REVIEWER_SILENCE_THRESHOLDS.minSpanMinutes &&
    summary.runs >= REVIEWER_SILENCE_THRESHOLDS.minRuns
  );
}
