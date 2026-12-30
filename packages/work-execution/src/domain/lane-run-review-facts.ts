/**
 * The review fact the conductor's decider reads for one review kind at one head
 * (plan §3.4, §3.5): pure over the keyed run journal, mirroring
 * `laneRunGateFact`. The review act's result entry carries one of the
 * `review-*` reason codes; the receipt itself stays in evidence. Pure: no
 * store, no clock; nothing throws; another run's entries never count.
 */

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import type { LaneRunReviewFact } from './lane-run-decider.js';

/** The review steps whose journal intents a review fact reads. */
export type LaneRunReviewKind = 'brief-check' | 'code-review' | 'pre-merge';

const NONE_FACT: LaneRunReviewFact = Object.freeze({ verdict: 'none', seatIndex: null, retries: 0 });

/** The final reason codes that are not a second verdict (RV4). */
const SKIPPED_REVIEW_FINAL_REASONS: ReadonlySet<string> = new Set(['seat-busy', 'review-superseded']);

/**
 * The `no-receipt` detail tokens that prove the reviewer seat was never
 * reached (U3/F189): the worktree was occupied before dispatch
 * (`seat-busy`), the SSH/HTTP/runner transport failed before reaching a
 * review reply (`transport`), its quota was used up (`quota-exhausted`), or the workspace base was not the run's
 * recorded base so no review ran (`review-base-mismatch`). All are exempt from spending the review-retry
 * budget; `timeout`, `route-no-auth-file` and null are not.
 */
export const LANE_RUN_REVIEW_UNREACHABLE_DETAILS: ReadonlySet<string> = new Set([
  'seat-busy', 'transport', 'quota-exhausted', 'review-base-mismatch',
]);

/** Type guard for `LANE_RUN_REVIEW_UNREACHABLE_DETAILS`. */
export function isLaneRunReviewUnreachableDetail(detail: string | null | undefined): detail is 'seat-busy' | 'transport' | 'quota-exhausted' | 'review-base-mismatch' {
  return detail !== null && detail !== undefined && LANE_RUN_REVIEW_UNREACHABLE_DETAILS.has(detail);
}

/**
 * The details of an answer the reviewer SEAT spoilt: it was empty, cut off or not parseable
 * (`review-unknown`), or the session was not proven read-only (`review-no-receipt`). The repeat goes to the
 * next usable seat. A FAIL that could be read is not here (`no-findings-on-fail`, `citation-invalid` and
 * `invalid-receipt` keep the seat): moving on from one would be shopping for a reviewer. An answer that broke
 * the format as a whole gave no verdict, whatever words it holds.
 */
const UNUSABLE_ANSWER_DETAILS: Readonly<Record<string, ReadonlySet<string>>> = {
  'review-unknown': new Set([
    'empty', 'unparseable-verdict',
    'unparseable-verdict-empty', 'unparseable-verdict-no-json', 'unparseable-verdict-no-fence',
    'unparseable-verdict-multiple-fences', 'unparseable-verdict-duplicate-keys', 'unparseable-verdict-extra-keys',
    'unparseable-verdict-bad-verdict-word', 'unparseable-verdict-bad-findings', 'unparseable-verdict-truncated',
    'unparseable-verdict-other',
  ]),
  'review-no-receipt': new Set(['not-read-only']),
};

/** Every detail an unusable answer is journalled with, for the views that name it. */
export const LANE_RUN_REVIEW_UNUSABLE_DETAILS: readonly string[] = Object.values(UNUSABLE_ANSWER_DETAILS).flatMap((details) => [...details]);

/** The detail of a review nobody was asked for, because its diff or brief could not be read: no seat's fault. */
export const LANE_RUN_REVIEW_INPUT_UNREADABLE_DETAIL = 'review-input-unreadable';

/** Consecutive unreadable inputs at one head after which the run parks instead of asking again. */
export const LANE_RUN_REVIEW_INPUT_UNREADABLE_MAX = 2;

function isUnusableAnswer(reasonCode: string | null | undefined, detail: unknown): boolean {
  return typeof reasonCode === 'string' && typeof detail === 'string' &&
    Object.hasOwn(UNUSABLE_ANSWER_DETAILS, reasonCode) && UNUSABLE_ANSWER_DETAILS[reasonCode]!.has(detail);
}

function isInputUnreadable(reasonCode: string | null | undefined, detail: unknown): boolean {
  return reasonCode === 'review-no-receipt' && detail === LANE_RUN_REVIEW_INPUT_UNREADABLE_DETAIL;
}

/** Consecutive `review-base-mismatch` results on one head after which the run parks `stale-base` (CRI C6). */
export const LANE_RUN_STALE_BASE_MAX_ATTEMPTS = 2;

/** The key's final result (any non-ambiguous outcome) reason code; `undefined` when it has none. */
function finalReasonCodeOf(
  entries: readonly LaneRunJournalEntryRecord[],
  key: string,
): string | null | undefined {
  let reason: string | null | undefined = undefined;
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous') {
      reason = entry.reasonCode;
    }
  }
  return reason;
}

/** The detail of the key's latest final result (any non-ambiguous outcome); null when it has none. */
function finalDetailOf(entries: readonly LaneRunJournalEntryRecord[], key: string): unknown {
  let detail: unknown = null;
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous') {
      detail = entry.detail;
    }
  }
  return detail;
}

/**
 * The latest `resumed` / `review-retry` generation boundary of `runId` —
 * the `recordedAtIso` of the newest `resumed` result with detail
 * `review-retry` — or null when there is none. Shared by the intent-ignored
 * predicate and the review fact so both agree on which generation an intent
 * belongs to. Pure; never throws.
 */
function latestReviewRetryBoundaryOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): { readonly iso: string; readonly index: number } | null {
  let latestIso: string | null = null;
  let lastIndex = -1;
  entries.forEach((entry, index) => {
    if (
      entry.kind === 'result' &&
      entry.runId === runId &&
      entry.reasonCode === 'resumed' &&
      entry.detail === 'review-retry'
    ) {
      if (latestIso === null || entry.recordedAtIso > latestIso) {
        latestIso = entry.recordedAtIso;
      }
      lastIndex = index;
    }
  });
  return latestIso === null ? null : { iso: latestIso, index: lastIndex };
}

/**
 * An intent belongs to an older generation when it is journalled before the
 * boundary entry (journal order, so equal timestamps cannot hide it) or is
 * stamped strictly earlier than it.
 */
function predatesBoundary(
  boundary: { readonly iso: string; readonly index: number } | null,
  intentIndex: number,
  intentIso: string,
): boolean {
  return boundary !== null && (intentIndex < boundary.index || intentIso < boundary.iso);
}

/**
 * CB43: how many review intents of `kind` at `head12` belong to the latest review-retry
 * generation (those after the latest `resumed` / `review-retry` boundary, every seat). A
 * generation is given a bounded key budget so one outage never spends the run's whole key
 * space and a resume always starts with keys left. Pure; never throws.
 */
export function laneRunReviewGenerationIntentCount(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
): number {
  if (typeof runId !== 'string' || head12 === null) {
    return 0;
  }
  const boundary = latestReviewRetryBoundaryOf(entries, runId);
  let count = 0;
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    if (!predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
      count += 1;
    }
  }
  return count;
}

/** CB43: review intents one generation may spend on one step and head before the run parks (about two hours at the capped backoff). */
export const LANE_RUN_REVIEW_GENERATION_KEY_BUDGET = 30;

/**
 * True when a review intent is ignored by the review fact (RV4): its final
 * reason is `seat-busy` or `review-superseded` (not a second verdict), or it
 * predates the latest `resumed` result with detail `review-retry` (an older
 * generation superseded by a resume). Read-only over the journal; never throws.
 */
export function laneRunReviewIntentIgnored(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  key: string,
  recordedAtIso: string,
): boolean {
  const finalReason = finalReasonCodeOf(entries, key);
  if (finalReason !== undefined && finalReason !== null && SKIPPED_REVIEW_FINAL_REASONS.has(finalReason)) {
    return true;
  }
  const intentIndex = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === key);
  return predatesBoundary(latestReviewRetryBoundaryOf(entries, runId), intentIndex, recordedAtIso);
}

/**
 * PF7: the journal details that prove a reviewer SEAT could not be used, as
 * opposed to a review outcome. `seat-busy` and `transport` are the unreachable
 * details above (a 429/402 or provider refusal the transport classifies as
 * unreachable arrives as one of them); `timeout`, `transport-failed`,
 * `transport-missing` and `seat-none` are the other seat-level failures. A
 * verdict, `not-read-only`, `invalid-receipt` or a parse failure is NOT in this
 * set: falling through on those would be shopping for a reviewer.
 */
export const LANE_RUN_REVIEW_SEAT_UNAVAILABLE_DETAILS: ReadonlySet<string> = new Set([
  'seat-busy', 'transport', 'quota-exhausted', 'timeout', 'transport-missing', 'seat-none',
]);

/** Unavailable results one seat may give at one head before the next seat is tried (PF7). */
export const LANE_RUN_REVIEW_SEAT_UNAVAILABLE_LIMIT = 1;

/**
 * Per-seat unavailable-result counts at one head, ascending by seat;
 * `excludedSeatIndexes` are the seats at the limit and `seatNoneSeatIndexes`
 * the seats at the limit whose final result says the seat no longer exists
 * (`review-no-receipt` with detail `seat-none`), ascending.
 */
export interface LaneRunReviewSeatAvailability {
  readonly unavailableBySeat: readonly { readonly seatIndex: number; readonly count: number }[];
  readonly excludedSeatIndexes: readonly number[];
  readonly seatNoneSeatIndexes: readonly number[];
}

const ALL_SEATS_AVAILABLE: LaneRunReviewSeatAvailability = Object.freeze({
  unavailableBySeat: Object.freeze([]) as LaneRunReviewSeatAvailability['unavailableBySeat'],
  excludedSeatIndexes: Object.freeze([]) as readonly number[],
  seatNoneSeatIndexes: Object.freeze([]) as readonly number[],
});

/**
 * PF7: how many unavailable results each review seat has given at `head12`
 * for `kind` (the journal is the per-seat attempt record: the step key names
 * the seat). An intent counts when its final result is `seat-busy`, or
 * `review-no-receipt` with a detail in the unavailable set, after the latest
 * `review-retry` boundary. Read-only over a snapshot; never throws; a hostile
 * or malformed input, a bad run id, a null head or a kind other than
 * `brief-check` / `code-review` / `pre-merge` reads as every seat available
 * (a typed result, never an error). Cost O(entries x fields): one pass
 * indexes each key's latest non-ambiguous final result, one pass counts the
 * matching intents.
 */
export function laneRunReviewSeatAvailability(
  entries: unknown,
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
): LaneRunReviewSeatAvailability {
  if (
    typeof runId !== 'string' ||
    !LANE_RUN_ID_PATTERN.test(runId) ||
    head12 === null ||
    (kind !== 'brief-check' && kind !== 'code-review' && kind !== 'pre-merge')
  ) {
    return ALL_SEATS_AVAILABLE;
  }
  const journal = snapshotLaneRunJournalForSeats(entries);
  if (journal === null) {
    return ALL_SEATS_AVAILABLE;
  }
  const boundary = latestReviewRetryBoundaryOf(journal, runId);
  const latestFinalByKey = new Map<string, { reasonCode: string | null; detail: unknown }>();
  for (const entry of journal) {
    if (entry.kind === 'result' && entry.key !== null && entry.outcome !== 'ambiguous') {
      latestFinalByKey.set(entry.key, { reasonCode: entry.reasonCode, detail: entry.detail });
    }
  }
  const counts = new Map<number, number>();
  const seatNoneCounts = new Map<number, number>();
  for (const [entryIndex, entry] of journal.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    if (parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    if (predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
      continue;
    }
    const final = latestFinalByKey.get(entry.key);
    const finalReason = final === undefined ? undefined : final.reasonCode;
    const finalDetail = final === undefined ? null : final.detail;
    const unavailable =
      finalReason === 'seat-busy' ||
      (finalReason === 'review-no-receipt' &&
        typeof finalDetail === 'string' &&
        LANE_RUN_REVIEW_SEAT_UNAVAILABLE_DETAILS.has(finalDetail));
    if (unavailable) {
      counts.set(parsed.seatIndex, (counts.get(parsed.seatIndex) ?? 0) + 1);
    }
    if (finalReason === 'review-no-receipt' && finalDetail === 'seat-none') {
      seatNoneCounts.set(parsed.seatIndex, (seatNoneCounts.get(parsed.seatIndex) ?? 0) + 1);
    }
  }
  if (counts.size === 0) {
    return ALL_SEATS_AVAILABLE;
  }
  const bySeat = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seatIndex, count]) => Object.freeze({ seatIndex, count }));
  return Object.freeze({
    unavailableBySeat: Object.freeze(bySeat),
    excludedSeatIndexes: Object.freeze(
      bySeat.filter((seat) => seat.count >= LANE_RUN_REVIEW_SEAT_UNAVAILABLE_LIMIT).map((seat) => seat.seatIndex),
    ),
    seatNoneSeatIndexes: Object.freeze(
      [...seatNoneCounts.entries()]
        .filter(([, count]) => count >= LANE_RUN_REVIEW_SEAT_UNAVAILABLE_LIMIT)
        .map(([seatIndex]) => seatIndex)
        .sort((a, b) => a - b),
    ),
  });
}

/**
 * The review fact for `kind` at `head12` (plan §3.4): `head12 === null` → `none`.
 * Considers the run's step intents of exactly `kind` at `head12`, ignoring an
 * intent whose final reason is `seat-busy`/`review-superseded` or that predates
 * the latest `resumed`/`review-retry` generation boundary; the LATEST remaining
 * intent (journal order) decides — no final result → `pending`; a final
 * `review-passed` → `passed`; `review-failed` → `failed`; `review-no-receipt` →
 * `no-receipt`; any other final (`review-refused`, `review-unknown`,
 * `assessment-unavailable`, anything else) → `unknown`; no remaining intent →
 * `none`. `seatIndex` is that intent's seat; `retries` is how many remaining
 * intents are not the earliest one, so the first real review of a generation
 * counts as 0 even when its key had to use `/retryN`; an intent whose input could
 * not be read asked no seat and is not counted. `unusableAnswer` and
 * `inputUnreadable` are present only when the latest intent ended that way.
 *
 * CB43: `seat-busy` and `review-superseded` intents never reach `matching` and are never
 * counted here: the busy retry schedule and its window live on the run record
 * (`reviewTransportRetry`), so no count of busy intents turns into a verdict.
 */
export function laneRunReviewFact(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
): LaneRunReviewFact {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || head12 === null) {
    return NONE_FACT;
  }

  const boundary = latestReviewRetryBoundaryOf(entries, runId);

  const matching: Array<{ readonly key: string; readonly seatIndex: number }> = [];

  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    if (parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    if (predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
      continue;
    }
    const finalReason = finalReasonCodeOf(entries, entry.key);
    if (finalReason === 'review-superseded') {
      continue;
    }
    if (finalReason === 'seat-busy') {
      continue;
    }
    matching.push({ key: entry.key, seatIndex: parsed.seatIndex });
  }

  if (matching.length === 0) {
    return NONE_FACT;
  }

  const latest = matching[matching.length - 1]!;

  const finalReasonCode = finalReasonCodeOf(entries, latest.key);

  let verdict: LaneRunReviewFact['verdict'];
  // No final result is pending; a final result with no reason code is still final, and unknown.
  if (finalReasonCode === undefined) {
    verdict = 'pending';
  } else if (finalReasonCode === 'review-passed') {
    verdict = 'passed';
  } else if (finalReasonCode === 'review-failed') {
    verdict = 'failed';
  } else if (finalReasonCode === 'review-no-receipt') {
    verdict = 'no-receipt';
  } else {
    verdict = 'unknown';
  }

  const inputUnreadable = matching.map(({ key }) => isInputUnreadable(finalReasonCodeOf(entries, key), finalDetailOf(entries, key)));
  const retries = inputUnreadable.slice(0, -1).filter((unreadable) => !unreadable).length;

  if (inputUnreadable.at(-1) === true) {
    return Object.freeze({
      verdict, seatIndex: latest.seatIndex, retries,
      inputUnreadable: inputUnreadable.length - 1 - inputUnreadable.lastIndexOf(false),
    });
  }
  if (isUnusableAnswer(finalReasonCode, finalDetailOf(entries, latest.key))) {
    return Object.freeze({ verdict, seatIndex: latest.seatIndex, retries, unusableAnswer: true as const });
  }
  if (finalReasonCode === 'review-no-receipt' && finalDetailOf(entries, latest.key) === 'seat-none') {
    return Object.freeze({ verdict, seatIndex: latest.seatIndex, retries, seatNone: true as const });
  }
  return Object.freeze({ verdict, seatIndex: latest.seatIndex, retries });
}

/**
 * The latest counted review intent of `kind` at `head12` — exactly the intents
 * `laneRunReviewFact` counts (after the latest `review-retry` boundary,
 * ignoring `review-superseded` and `seat-busy` finals), journal order — or
 * null when none remains, so an ignored intent never carries a request (RV4).
 * Pure over the journal; never throws.
 */
export function laneRunReviewLatestIntent(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
): LaneRunJournalEntryRecord | null {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || head12 === null) {
    return null;
  }
  const boundary = latestReviewRetryBoundaryOf(entries, runId);
  let latest: LaneRunJournalEntryRecord | null = null;
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    if (parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    if (predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
      continue;
    }
    const finalReason = finalReasonCodeOf(entries, entry.key);
    if (finalReason === 'review-superseded' || finalReason === 'seat-busy') {
      continue;
    }
    latest = entry;
  }
  return latest;
}

/**
 * CRI C7b: whether `key` is the seat's first counted review intent at `head12` and the latest counted
 * intent of `kind`, i.e. its verdict is the seat's first one. A `seat-busy`/`review-superseded` intent
 * (a busy reopen under `/retryN`, or a second-review seat's own retry keys) is never counted, so the
 * key's retry suffix says nothing; the intent order and results decide. Fail closed: a key that is not
 * the latest counted intent, or an unreadable input, reads false. Pure; never throws.
 */
export function laneRunReviewKeyIsSeatFirstVerdict(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
  key: string,
): boolean {
  try {
    const latest = laneRunReviewLatestIntent(entries, runId, kind, head12);
    if (latest === null || latest.key !== key) {
      return false;
    }
    const parsed = parseLaneRunKey(key);
    if (parsed === null || parsed.kind !== 'step') {
      return false;
    }
    const boundary = latestReviewRetryBoundaryOf(entries, runId);
    let sameSeat = 0;
    for (const [entryIndex, entry] of entries.entries()) {
      if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
        continue;
      }
      const other = parseLaneRunKey(entry.key);
      if (other === null || other.kind !== 'step' || other.runId !== runId || other.step !== kind || other.head12 !== head12) {
        continue;
      }
      if (other.seatIndex !== parsed.seatIndex || predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
        continue;
      }
      const finalReason = finalReasonCodeOf(entries, entry.key);
      if (finalReason === 'review-superseded' || finalReason === 'seat-busy' || isInputUnreadable(finalReason, finalDetailOf(entries, entry.key))) {
        continue;
      }
      sameSeat += 1;
    }
    return sameSeat === 1;
  } catch {
    return false;
  }
}

/** The longest journal the seat-usage reader accepts; a longer one reads as no usage (O(1) refusal). */
export const LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES = 100_000;

/** Unusable answers (`review-unknown`, or not read-only) one seat may give at one head before it is spent (RM2). */
export const LANE_RUN_REVIEW_UNPARSEABLE_SEAT_LIMIT = 2;

/** What the journal says about review-seat use at one head for one kind (RM2). */
export interface LaneRunReviewSeatUsage {
  /** Counted intents (`matching`) on the latest counted intent's seat; 0 when none. */
  readonly latestSeatIntents: number;
  /** Spent seats: at least two counted intents ended `review-unknown` or not read-only, ascending. */
  readonly exhaustedSeatIndexes: readonly number[];
  /** Seats that gave at least one unusable answer (spent ones included), ascending; absent when none did. */
  readonly unusableSeatIndexes?: readonly number[];
}

const NO_SEAT_USAGE: LaneRunReviewSeatUsage = Object.freeze({
  latestSeatIntents: 0,
  exhaustedSeatIndexes: Object.freeze([]) as readonly number[],
});

const SEAT_USAGE_ENTRY_FIELDS = ['kind', 'runId', 'key', 'outcome', 'reasonCode', 'detail', 'recordedAtIso'] as const;

/**
 * Copies the fields the seat-usage reader needs out of an untrusted journal
 * array through own data descriptors only: a getter is never run, a hole, a
 * non-array, an array-like, a non-object entry or an own `__proto__` key
 * refuses the whole read (null). Cost O(entries x fields), entries bounded by
 * `LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES`; a non-array or oversized input
 * is refused in O(1).
 */
function snapshotJournalForSeatUsage(entries: unknown): readonly LaneRunJournalEntryRecord[] | null {
  if (!Array.isArray(entries)) {
    return null;
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(entries, 'length');
  const length: unknown = lengthDescriptor === undefined ? undefined : lengthDescriptor.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > LANE_RUN_REVIEW_SEAT_USAGE_MAX_ENTRIES) {
    return null;
  }
  const snapshot: LaneRunJournalEntryRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    const slot = Object.getOwnPropertyDescriptor(entries, String(index));
    if (slot === undefined || !('value' in slot)) {
      return null;
    }
    const entry: unknown = slot.value;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return null;
    }
    if (Object.getOwnPropertyDescriptor(entry, '__proto__') !== undefined) {
      return null;
    }
    const copy: Record<string, unknown> = {};
    for (const field of SEAT_USAGE_ENTRY_FIELDS) {
      const descriptor = Object.getOwnPropertyDescriptor(entry, field);
      if (descriptor === undefined) {
        copy[field] = null;
      } else if ('value' in descriptor) {
        copy[field] = descriptor.value;
      } else {
        return null;
      }
    }
    const isText = (value: unknown): boolean => value === null || typeof value === 'string';
    if (
      !isText(copy.key) ||
      !isText(copy.runId) ||
      !isText(copy.reasonCode) ||
      !isText(copy.outcome) ||
      typeof copy.kind !== 'string' ||
      typeof copy.recordedAtIso !== 'string'
    ) {
      return null;
    }
    snapshot.push(copy as unknown as LaneRunJournalEntryRecord);
  }
  return snapshot;
}

/**
 * One guarded snapshot of an untrusted journal for the seat readers: the
 * `snapshotJournalForSeatUsage` copy, with a throwing Proxy trap or
 * descriptor read refused as null, never thrown. The result is a plain array
 * of plain records, so a caller that reads it more than once cannot see a
 * stateful input change between reads.
 */
export function snapshotLaneRunJournalForSeats(entries: unknown): readonly LaneRunJournalEntryRecord[] | null {
  try {
    return snapshotJournalForSeatUsage(entries);
  } catch {
    return null;
  }
}

/**
 * RM2: how many of the review's counted intents each seat has used at `head12`.
 * Counts exactly the intents `laneRunReviewFact` counts (`matching`): this
 * run's step intents of `kind` at `head12`, after the latest `review-retry`
 * boundary, excluding `seat-busy` and `review-superseded` ones, so a resume
 * starts a clean count. An intent whose input could not be read is no use of a
 * seat. Read-only over a snapshot of the journal; never throws; a hostile or
 * malformed input, a bad run id, a null head or a kind other than
 * `brief-check` / `code-review` / `pre-merge` reads as no usage.
 */
export function laneRunReviewSeatUsage(
  entries: unknown,
  runId: string,
  kind: LaneRunReviewKind,
  head12: string | null,
): LaneRunReviewSeatUsage {
  if (
    typeof runId !== 'string' ||
    !LANE_RUN_ID_PATTERN.test(runId) ||
    head12 === null ||
    (kind !== 'brief-check' && kind !== 'code-review' && kind !== 'pre-merge')
  ) {
    return NO_SEAT_USAGE;
  }
  const journal = snapshotJournalForSeatUsage(entries);
  if (journal === null) {
    return NO_SEAT_USAGE;
  }
  const boundary = latestReviewRetryBoundaryOf(journal, runId);
  const matching: Array<{ readonly key: string; readonly seatIndex: number }> = [];
  for (const [entryIndex, entry] of journal.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    if (parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    if (predatesBoundary(boundary, entryIndex, entry.recordedAtIso)) {
      continue;
    }
    const finalReason = finalReasonCodeOf(journal, entry.key);
    if (finalReason !== undefined && finalReason !== null && SKIPPED_REVIEW_FINAL_REASONS.has(finalReason)) {
      continue;
    }
    if (finalReason === 'seat-busy' || isInputUnreadable(finalReason, finalDetailOf(journal, entry.key))) {
      continue;
    }
    matching.push({ key: entry.key, seatIndex: parsed.seatIndex });
  }
  if (matching.length === 0) {
    return NO_SEAT_USAGE;
  }
  const latestSeatIndex = matching[matching.length - 1]!.seatIndex;
  let latestSeatIntents = 0;
  const unknownBySeat = new Map<number, number>();
  const unusable = new Set<number>();
  let failedHere = false;
  for (const intent of matching) {
    if (intent.seatIndex === latestSeatIndex) {
      latestSeatIntents += 1;
    }
    const finalReason = finalReasonCodeOf(journal, intent.key);
    const unusableAnswer = isUnusableAnswer(finalReason, finalDetailOf(journal, intent.key));
    if (unusableAnswer) {
      unusable.add(intent.seatIndex);
    }
    failedHere ||= finalReason === 'review-failed';
    if (finalReason === 'review-unknown' || unusableAnswer) {
      unknownBySeat.set(intent.seatIndex, (unknownBySeat.get(intent.seatIndex) ?? 0) + 1);
    }
  }
  const exhausted: number[] = [];
  for (const [seatIndex, count] of unknownBySeat) {
    if (count >= LANE_RUN_REVIEW_UNPARSEABLE_SEAT_LIMIT) {
      exhausted.push(seatIndex);
    }
  }
  exhausted.sort((a, b) => a - b);
  return Object.freeze({
    latestSeatIntents,
    exhaustedSeatIndexes: Object.freeze(exhausted),
    // While a FAIL stands at this very head its seat keeps the review: another seat would judge the same code
    // without those findings, and its PASS would replace the FAIL.
    ...(unusable.size > 0 && !failedHere ? { unusableSeatIndexes: Object.freeze([...unusable].sort((a, b) => a - b)) } : {}),
  });
}

type FreshReviewStep = 'brief-check' | 'code-review';

interface CountedReview {
  readonly index: number;
  readonly step: FreshReviewStep;
  readonly failed: boolean;
}

/** The counted brief-check / code-review intents of `runId` at `head12`, in journal order. */
function countedReviewsAt(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string,
): CountedReview[] {
  const boundary = latestReviewRetryBoundaryOf(entries, runId);
  const counted: CountedReview[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId || parsed.head12 !== head12) {
      continue;
    }
    if ((parsed.step !== 'brief-check' && parsed.step !== 'code-review') || predatesBoundary(boundary, index, entry.recordedAtIso)) {
      continue;
    }
    const finalReason = finalReasonCodeOf(entries, entry.key);
    if (finalReason === 'review-superseded' || finalReason === 'seat-busy') {
      continue;
    }
    counted.push({ index, step: parsed.step, failed: finalReason === 'review-failed' });
  }
  return counted;
}

/** Whether the run entered `fixing` (a conduct entry) after journal position `index`. */
function fixingConductAfter(entries: readonly LaneRunJournalEntryRecord[], runId: string, index: number): boolean {
  return entries.some(
    (entry, position) =>
      position > index && entry.kind === 'conduct' && entry.runId === runId && entry.state === 'fixing',
  );
}

/**
 * CB30: the fresh-review fact of a head whose last review failed. `kind` is the
 * review kind of the latest failed intent at `head12`; `failedCount` how many
 * counted intents of that kind ended `review-failed` there (1 = only the
 * original finding). A review of that kind requested after the latest failure
 * is the head's one fresh review: `issued` while the run has not entered
 * `fixing` since (the review is the current round's), `used` once it has, so
 * the allowance is spent for the head's whole life. `null` when no kind has a
 * failed intent at the head. Pure over the journal; bad input reads `null`.
 */
export function laneRunFreshReviewFact(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): {
  readonly kind: FreshReviewStep;
  readonly failedCount: number;
  readonly issued: boolean;
  readonly used: boolean;
} | null {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || head12 === null) {
    return null;
  }
  const counted = countedReviewsAt(entries, runId, head12);
  const lastFailed = counted.map((item) => item.failed).lastIndexOf(true);
  if (lastFailed < 0) {
    return null;
  }
  const kind = counted[lastFailed]!.step;
  const failedCount = counted.filter((item) => item.step === kind && item.failed).length;
  // A fresh review is any intent, wherever it sits and whatever its own receipt, that follows an
  // earlier failed intent of its own kind. Scanning every intent keeps a fresh review that itself
  // failed (and so is the latest failure) from reading as absent.
  const fresh = counted.filter((item, position) =>
    counted.slice(0, position).some((earlier) => earlier.step === item.step && earlier.failed),
  );
  const freshOfKind = fresh.filter((item) => item.step === kind);
  const latestFresh = freshOfKind[freshOfKind.length - 1];
  const issued = latestFresh !== undefined && !fixingConductAfter(entries, runId, latestFresh.index);
  // The allowance is per head across both kinds: a fresh review of the other kind, or one the run
  // has since left through `fixing`, spends it.
  const used = fresh.some((item) => item.step !== kind || fixingConductAfter(entries, runId, item.index));
  return Object.freeze({ kind, failedCount, issued, used });
}

/**
 * Whether a review key already has a final result (any non-ambiguous outcome). Such a key is spent: a
 * decision that names it again (the decider counts only the latest seat intents, so a seat-busy base key
 * followed by an unparseable `/retry1` names `/retry1` again) must open the next free retry key instead of
 * being refused as a duplicate. Pure; never throws.
 */
export function laneRunReviewKeyFinalized(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  return finalReasonCodeOf(entries, key) !== undefined;
}

/**
 * CB30: whether a review key's intent already ended `review-failed`. Such a key
 * is spent: a fresh review of the same head at the same round and seat (the
 * escalation round repeats the failed review's round) must take the next free
 * retry key instead of reusing it. Pure; never throws.
 */
export function laneRunReviewKeyFailed(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  return finalReasonCodeOf(entries, key) === 'review-failed';
}

/**
 * CRI C7b: whether a review key's intent already ended as the citation re-review request
 * (`review-unknown` with detail `citation-invalid`). Such a key is spent for the decider's one retry,
 * which names the same key whenever the asking verdict itself sat under a retry key, so the re-review
 * must open the next free retry key instead. Pure; never throws.
 */
export function laneRunReviewKeyCitationRequested(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  return finalReasonCodeOf(entries, key) === 'review-unknown' && finalDetailOf(entries, key) === 'citation-invalid';
}
