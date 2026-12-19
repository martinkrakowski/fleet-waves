/**
 * Pure mapping from the `GET /v1/runs/:id/watch` wire envelope to the
 * Conductor watch panel's poll outcome.
 *
 * The envelope is untrusted: it is read through the bounded descriptor
 * snapshots in `../../lib/plain-snapshot`, so a getter is never run, a
 * polluting key refuses the whole envelope, a sparse or lying array is
 * refused and a batch above its bound is never walked. A malformed envelope
 * is never an `ok`: it is `null` (the caller reports an unexpected shape) or,
 * for a `404` without a typed envelope, `unavailable`.
 *
 * This module is browser code: it imports no `node:*` module and never reads
 * the web client token.
 */

import { snapshotPlainArray, snapshotPlainRecord } from "../../lib/plain-snapshot";

/**
 * A run id: `run-` plus a ULID (a 26 character Crockford base32 id whose
 * first character is at most `7`). The pattern is declared here and not
 * imported from the work-execution package: a browser module must not reach
 * into it.
 */
export const LANE_RUN_ID_PATTERN = /^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** How many lines the panel keeps in its retained window. */
export const WATCH_MAX_LINES = 2000;

/** The bound on one retained line. */
export const WATCH_MAX_LINE_CHARS = 16_384;

/** The bound on one batch of lines. */
export const WATCH_MAX_BATCH_LINES = 2000;

/**
 * The allowed own keys of a watch answer's `result` record: the line buffer
 * (`lines`) with the cursor state and the outcome metadata around it. A key
 * outside this set refuses the whole result.
 */
export const WATCH_LINE_BUFFER_KEYS = [
  "outcome",
  "exitCode",
  "lines",
  "nextCursor",
  "eof",
  "redactedCount",
  "reasonCode",
  "reason",
  "earliestCursor",
] as const;

/** The allowed own keys of the envelope itself. */
const WATCH_ENVELOPE_KEYS = ["operationId", "code", "result"] as const;

/** The reason an unavailable answer reports when it names no cause. */
const UNAVAILABLE_REASON = "the api boundary could not read the run stream";

/** The reason a refusal without a named cause reports. */
const REFUSED_REASON = "the api boundary refused the watch read";

/** The reason a `404` without a typed envelope reports. */
const TYPELESS_404_REASON =
  "the api boundary answered 404 without a typed envelope";

/** One batch of redacted lines with the cursor state that follows it. */
export interface WatchLineEntry {
  readonly lines: readonly string[];
  readonly nextCursor: number;
  readonly eof: boolean;
  readonly redactedCount: number;
}

/** The `ok` answer: the line buffer and nothing else. */
export interface WatchOkOutcome extends WatchLineEntry {
  readonly outcome: "ok";
}

/**
 * Every answer the watch panel can show. `unconfigured` is not a wire
 * answer: it is what the panel reports when the API boundary is not
 * configured at all, so no request was ever made.
 */
export type WatchPollOutcome =
  | WatchOkOutcome
  | { readonly outcome: "not-found" }
  | { readonly outcome: "cursor-expired"; readonly earliestCursor: number }
  | { readonly outcome: "unavailable"; readonly reason: string }
  | { readonly outcome: "budget-exhausted" }
  | { readonly outcome: "refused"; readonly reason: string }
  | { readonly outcome: "unconfigured" };

/** A cursor is a non-negative safe integer; `-0` is not one. */
function isBoundedCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  );
}

/** A non-empty string, or nothing. */
function readText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Reads a plain array of strings through the bounded snapshot.
 *
 * Cost: O(L) descriptor reads with L <= `maxLength`, plus one read per
 * element.
 */
function snapshotPlainStrings(
  value: unknown,
  maxLength: number,
): readonly string[] | null {
  const items = snapshotPlainArray(value, maxLength);
  if (items === null) {
    return null;
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") {
      return null;
    }
    out.push(item);
  }
  return out;
}

/**
 * Reads the line buffer of an `ok` answer: the bounded batch of lines and
 * the cursor state that follows it.
 *
 * Cost: O(L) descriptor reads with L <= WATCH_MAX_BATCH_LINES, plus O(1) per
 * line for the truncation at WATCH_MAX_LINE_CHARS.
 */
function parseLineEntry(result: Record<string, unknown>): WatchLineEntry | null {
  const lines = snapshotPlainStrings(result.lines, WATCH_MAX_BATCH_LINES);
  if (lines === null) {
    return null;
  }
  const bounded: string[] = [];
  for (const line of lines) {
    bounded.push(
      line.length > WATCH_MAX_LINE_CHARS
        ? line.slice(0, WATCH_MAX_LINE_CHARS)
        : line,
    );
  }
  const nextCursor = result.nextCursor;
  const redactedCount = result.redactedCount;
  const eof = result.eof;
  if (
    !isBoundedCount(nextCursor) ||
    !isBoundedCount(redactedCount) ||
    typeof eof !== "boolean"
  ) {
    return null;
  }
  return {
    lines: bounded,
    nextCursor,
    eof,
    redactedCount,
  };
}

/**
 * Reads a `cursor-expired` answer. Without a valid `earliestCursor` the
 * panel cannot resume the stream, so the answer reads as `unavailable`
 * rather than as a cursor it could act on.
 *
 * Cost: O(1) descriptor reads.
 */
function parseCursorExpired(
  result: Record<string, unknown>,
): WatchPollOutcome | null {
  const earliest = result.earliestCursor;
  if (earliest === undefined) {
    return { outcome: "unavailable", reason: UNAVAILABLE_REASON };
  }
  if (!isBoundedCount(earliest)) {
    return null;
  }
  return { outcome: "cursor-expired", earliestCursor: earliest };
}

/**
 * Reads the outcome inside an `OK` envelope.
 *
 * Cost: O(L) descriptor reads with L <= WATCH_MAX_BATCH_LINES for the line
 * buffer; O(1) for every other outcome.
 */
function parseOutcomeResult(
  result: Record<string, unknown>,
): WatchPollOutcome | null {
  const outcome = result.outcome;
  if (outcome === "ok") {
    if (result.exitCode !== 0) {
      return null;
    }
    const entry = parseLineEntry(result);
    if (entry === null) {
      return null;
    }
    return {
      outcome: "ok",
      lines: entry.lines,
      nextCursor: entry.nextCursor,
      eof: entry.eof,
      redactedCount: entry.redactedCount,
    };
  }
  if (result.exitCode !== 1) {
    return null;
  }
  if (outcome === "not-found") {
    return { outcome: "not-found" };
  }
  if (outcome === "cursor-expired") {
    return parseCursorExpired(result);
  }
  if (outcome === "unavailable") {
    return {
      outcome: "unavailable",
      reason: readText(result.reason) ?? UNAVAILABLE_REASON,
    };
  }
  if (outcome === "budget-exhausted") {
    return { outcome: "budget-exhausted" };
  }
  if (outcome === "refused") {
    return {
      outcome: "refused",
      reason:
        readText(result.reasonCode) ??
        readText(result.reason) ??
        REFUSED_REASON,
    };
  }
  return null;
}

/**
 * Whether a result agrees with the outcome a code names. A missing result or
 * one that carries no `outcome` (a reason-only answer) agrees; so does one
 * whose `outcome` is exactly the outcome the code names. Anything else — an
 * unknown or a mismatched `outcome` — is a malformed result, never an answer.
 *
 * Cost: O(1) descriptor reads.
 */
function resultMatchesCode(
  result: Record<string, unknown> | null,
  outcome: string,
): boolean {
  if (result === null || !Object.hasOwn(result, "outcome")) {
    return true;
  }
  return result.outcome === outcome;
}

/**
 * Reads an error envelope: the code alone names the outcome, and the result
 * adds the reason only after its `outcome` (when it names one) has been
 * checked against the code. An unknown code, or a result whose `outcome`
 * contradicts the code, is not an answer the panel may trust.
 *
 * Cost: O(1) descriptor reads.
 */
function parseErrorCode(
  code: string,
  result: Record<string, unknown> | null,
): WatchPollOutcome | null {
  switch (code) {
    case "NOT_FOUND":
      return resultMatchesCode(result, "not-found")
        ? { outcome: "not-found" }
        : null;
    case "CURSOR_EXPIRED":
      if (!resultMatchesCode(result, "cursor-expired")) {
        return null;
      }
      return result === null
        ? { outcome: "unavailable", reason: UNAVAILABLE_REASON }
        : parseCursorExpired(result);
    case "STORE_UNAVAILABLE":
    case "UNAVAILABLE":
      if (!resultMatchesCode(result, "unavailable")) {
        return null;
      }
      return {
        outcome: "unavailable",
        reason:
          result === null
            ? UNAVAILABLE_REASON
            : (readText(result.reason) ?? UNAVAILABLE_REASON),
      };
    case "RATE_LIMITED":
    case "BUSY":
    case "BUDGET_EXHAUSTED":
      return resultMatchesCode(result, "budget-exhausted")
        ? { outcome: "budget-exhausted" }
        : null;
    case "INVALID_REQUEST":
    case "REFUSED":
      if (!resultMatchesCode(result, "refused")) {
        return null;
      }
      return {
        outcome: "refused",
        reason:
          result === null
            ? REFUSED_REASON
            : (readText(result.reasonCode) ??
              readText(result.reason) ??
              REFUSED_REASON),
      };
    default:
      return null;
  }
}

/**
 * Reads one typed envelope. `null` means: not an envelope, or an envelope
 * this panel may not read.
 *
 * Cost: O(K) descriptor checks with K <= MAX_RECORD_KEYS (64) for the
 * envelope and for the result, plus O(L) with L <= WATCH_MAX_BATCH_LINES for
 * the line buffer.
 */
function parseTypedEnvelope(value: unknown): WatchPollOutcome | null {
  const envelope = snapshotPlainRecord(value, WATCH_ENVELOPE_KEYS);
  if (envelope === null) {
    return null;
  }
  const code = envelope.code;
  if (typeof code !== "string") {
    return null;
  }
  const envelopeResult = envelope.result;
  if (envelopeResult === null || envelopeResult === undefined) {
    return code === "OK" ? null : parseErrorCode(code, null);
  }
  const result = snapshotPlainRecord(envelopeResult, WATCH_LINE_BUFFER_KEYS);
  if (result === null) {
    return null;
  }
  if (code === "OK") {
    return parseOutcomeResult(result);
  }
  return parseErrorCode(code, result);
}

/**
 * Reads one watch answer.
 *
 * A typed envelope is read as its outcome. Anything else is `null`, except a
 * `404` without a typed envelope: that is `unavailable`, never `not-found`
 * (the boundary cannot tell a missing route from a missing run) and never
 * `ok`.
 *
 * Cost: O(K) descriptor checks with K <= MAX_RECORD_KEYS (64) for the
 * envelope and for the result, plus O(L) with L <= WATCH_MAX_BATCH_LINES for
 * the line buffer.
 */
export function parseWatchEnvelope(
  value: unknown,
  httpStatus?: number | null,
): WatchPollOutcome | null {
  const typed = parseTypedEnvelope(value);
  if (typed !== null) {
    return typed;
  }
  if (httpStatus === 404) {
    return { outcome: "unavailable", reason: TYPELESS_404_REASON };
  }
  return null;
}

/** The retained window never grows past `WATCH_MAX_LINES`. */
function clampLineLimit(maxLines: number): number {
  if (typeof maxLines !== "number" || !Number.isFinite(maxLines)) {
    return WATCH_MAX_LINES;
  }
  const whole = Math.trunc(maxLines);
  if (whole < 1) {
    return 1;
  }
  return whole > WATCH_MAX_LINES ? WATCH_MAX_LINES : whole;
}

/**
 * Appends a batch of lines to the retained window: the lines are capped at
 * `WATCH_MAX_LINE_CHARS`, the oldest lines are dropped from the front, and
 * the window never grows past `maxLines` (clamped to 1..WATCH_MAX_LINES).
 * An unreadable batch is ignored and the retained state is untouched.
 *
 * Cost: O(E) descriptor reads with E <= WATCH_MAX_LINES for the retained
 * window, plus O(L) with L <= WATCH_MAX_BATCH_LINES for the batch.
 */
export function appendRetainedWatchLines(
  existing: readonly string[],
  incoming: readonly string[],
  maxLines: number = WATCH_MAX_LINES,
): readonly string[] {
  const limit = clampLineLimit(maxLines);
  const kept = snapshotPlainStrings(existing, WATCH_MAX_LINES);
  const batch = snapshotPlainStrings(incoming, WATCH_MAX_BATCH_LINES);
  if (batch === null) {
    return kept === null ? [] : kept;
  }
  const merged: string[] = [...(kept ?? [])];
  for (const line of batch) {
    merged.push(
      line.length > WATCH_MAX_LINE_CHARS
        ? line.slice(0, WATCH_MAX_LINE_CHARS)
        : line,
    );
  }
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

/**
 * Joins the retained lines as plain text. No HTML transformation happens
 * here: the panel renders the result as text.
 *
 * Cost: O(E) descriptor reads with E <= WATCH_MAX_LINES, plus the join.
 */
export function formatPlainWatchText(lines: readonly string[]): string {
  const items = snapshotPlainStrings(lines, WATCH_MAX_LINES);
  return items === null ? "" : items.join("\n");
}
