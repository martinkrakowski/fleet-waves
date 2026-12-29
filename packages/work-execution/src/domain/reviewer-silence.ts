/**
 * Pure reviewer-silence streak aggregation by reviewer seat id.
 * No I/O, no clock read, no input mutation and no throws on typed input.
 *
 * A row is decoded before it is counted. A row that is not a plain record
 * with the four declared fields, or whose seat, run id, timestamp or outcome
 * is malformed, is rejected: it can neither open a seat group nor extend,
 * reset or break a streak, so a malformed row never makes a seat silent.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';
import { snapshotPlainDataRecord } from './plain-record-reads.js';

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

/** A platform id (a seat id or a run id): letters, digits and `-_.` separators, at most 128 characters. */
const PLATFORM_ID_PATTERN = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/;
const PLATFORM_ID_MAX_LENGTH = 128;

const NO_ANSWER_OUTCOMES: ReadonlySet<ReviewerObservationOutcome> = new Set(
  REVIEWER_SILENCE_NO_ANSWER_OUTCOMES,
);
const OUTCOMES: ReadonlySet<string> = new Set(REVIEWER_OBSERVATION_OUTCOMES);

/** The outcome of decoding a list of rows: the well-formed rows and how many were rejected. */
export interface ReviewerObservationDecode {
  readonly rows: readonly ReviewerAttemptObservation[];
  readonly rejected: number;
}

/** True when the value is one of the known reviewer observation outcomes. */
export function isReviewerObservationOutcome(value: unknown): value is ReviewerObservationOutcome {
  return typeof value === 'string' && OUTCOMES.has(value);
}

/** True when the value is a platform id: the id grammar every seat id and run id follows. */
function isPlatformId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= PLATFORM_ID_MAX_LENGTH &&
    PLATFORM_ID_PATTERN.test(value)
  );
}

/** True when the value is a reviewer seat id: the platform's id grammar. */
export function isReviewerSeatId(value: unknown): value is string {
  return isPlatformId(value);
}

/** True when the value is a run id: the platform's id grammar. */
function isRunId(value: unknown): value is string {
  return isPlatformId(value);
}

/**
 * Decode one row of reviewer observations. A row that is not a plain record,
 * or whose seat, run id, timestamp or outcome is malformed, is rejected: the
 * decoder answers null, never throws and never echoes the rejected row.
 */
export function decodeReviewerAttemptObservation(value: unknown): ReviewerAttemptObservation | null {
  try {
    const fields = snapshotPlainDataRecord(value);
    if (fields === null) {
      return null;
    }
    const seat = fields['seat'];
    const runId = fields['runId'];
    const atIso = fields['atIso'];
    const outcome = fields['outcome'];
    if (
      !isReviewerSeatId(seat) ||
      !isRunId(runId) ||
      !isZonedIsoDateTime(atIso) ||
      !isReviewerObservationOutcome(outcome)
    ) {
      return null;
    }
    return { seat, runId, atIso, outcome };
  } catch {
    return null;
  }
}

/**
 * Decode a list of rows: every malformed row is dropped and counted, and the
 * well-formed rows keep the order they arrived in. Never throws.
 */
export function decodeReviewerAttemptObservations(rows: readonly unknown[]): ReviewerObservationDecode {
  const decoded: ReviewerAttemptObservation[] = [];
  let rejected = 0;
  for (const row of rows) {
    const observation = decodeReviewerAttemptObservation(row);
    if (observation === null) {
      rejected += 1;
      continue;
    }
    decoded.push(observation);
  }
  return { rows: decoded, rejected };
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
  const ordered = [...observations].sort((a, b) => Date.parse(a.atIso) - Date.parse(b.atIso));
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
 * The trailing unanswered streak of every seat, sorted by seat id. Rows are
 * decoded first, so a malformed row is rejected instead of aggregated.
 */
export function summarizeReviewerSilence(
  rows: readonly ReviewerAttemptObservation[],
): readonly ReviewerSilenceSummary[] {
  const bySeat = new Map<string, ReviewerAttemptObservation[]>();
  for (const row of rows) {
    const observation = decodeReviewerAttemptObservation(row);
    if (observation === null) {
      continue;
    }
    const observations = bySeat.get(observation.seat);
    if (observations === undefined) {
      bySeat.set(observation.seat, [observation]);
    } else {
      observations.push(observation);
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
