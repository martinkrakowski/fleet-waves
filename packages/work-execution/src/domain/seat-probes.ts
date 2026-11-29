/**
 * Pure seat-probe availability and D-LB4 eligibility (plan §5.1, §8, D-LB4).
 *
 * Per-seat availability is derived from recorded runs, reviews and
 * observations FIRST; a one-word probe is eligible only when no recorded
 * outcome exists within `SEAT_PROBE_STALE_MS` (6 hours), the seat's billing
 * permits a free probe, and the seat is not within `SEAT_PROBE_COOLDOWN_MS`
 * (1 hour) of a prior probe. Availability is encoded as secret-scanned,
 * token-only `seat:<seatId>:<availability>:<source>:<epochSeconds>` snapshot
 * entries. `SNAPSHOT_SECTIONS` has no `'seats'` section yet, so these tokens
 * are not pushable via `parseSnapshotPush` in this unit.
 *
 * Every function reading untrusted input:
 * - takes a REQUIRED `isProxy` detector (no default) and refuses a missing or
 *   non-function one (`invalid-is-proxy`);
 * - reads the input through `snapshotPlainData` bounded by
 *   `SEAT_PROBE_INPUT_LIMITS` before any parsing or `Date.parse` call, so
 *   getters are never invoked (accessors are refused by descriptor), Proxies
 *   are refused by the detector, sparse arrays, array-likes, enormous
 *   lengths and non-plain objects are typed refusals;
 * - refuses prototype-polluting keys (`__proto__`, `constructor`,
 *   `prototype`) with one own-key enumeration, O(own keys);
 * - scans every accepted string for secret shape, O(nodes), one pass;
 * - returns a typed result or a named error, never throws.
 */

import {
  billingOf,
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
} from '@fleet/shared';
import { isCalendarDateTime } from './plain-record-reads.js';
import { parseTimeMs } from './work-board-facts.js';

/** The availability states a seat can be reported in. */
export const SEAT_AVAILABILITY_VALUES = ['available', 'unavailable', 'unknown'] as const;
export type SeatAvailability = (typeof SEAT_AVAILABILITY_VALUES)[number];

/** Where a seat's availability came from; recorded evidence precedes probes. */
export const SEAT_AVAILABILITY_SOURCES = [
  'recorded-run',
  'recorded-review',
  'recorded-observation',
  'probe',
  'unknown',
] as const;
export type SeatAvailabilitySource = (typeof SEAT_AVAILABILITY_SOURCES)[number];

/** Why a seat was not scheduled for a probe. */
export const SEAT_PROBE_SKIP_REASONS = [
  'recent-run-recorded',
  'cooldown-active',
  'paid-seat-skipped',
  'unknown-billing-skipped',
  'unhealthy-in-catalog',
] as const;
export type SeatProbeSkipReason = (typeof SEAT_PROBE_SKIP_REASONS)[number];

/** The recorded sources whose outcomes stand in for a probe (D-LB4 ordering). */
const RECORDED_SOURCES: readonly string[] = ['recorded-run', 'recorded-review', 'recorded-observation'];

/** Probe only when no recorded run/review/observation exists within this window. */
export const SEAT_PROBE_STALE_MS = 6 * 60 * 60 * 1000;

/** Never probe the same seat more than once per this window. */
export const SEAT_PROBE_COOLDOWN_MS = 60 * 60 * 1000;

/** This unit's own input bounds; every untrusted read is snapshotted under them. */
export const SEAT_PROBE_INPUT_LIMITS = Object.freeze({
  maxDepth: 6,
  maxKeys: 64,
  maxArrayLength: 256,
  maxNodes: 2048,
  maxStringLength: 256,
});

/**
 * Local copies of `snapshot-sections.ts`'s module-private token grammar. A
 * seat id uses the stricter pattern WITHOUT `:`, so `:` stays an unambiguous
 * field delimiter in `seat:<seatId>:...` tokens.
 */
const SNAPSHOT_TOKEN_PATTERN = /^[A-Za-z0-9]+(?:[-_.:][A-Za-z0-9]+)*$/;
const SNAPSHOT_TOKEN_MAX_LENGTH = 128;
const SEAT_ID_PATTERN = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/;

const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Typed refusal shared by every entry point of this unit. */
export interface SeatProbeFailure {
  readonly ok: false;
  readonly reason: 'invalid-is-proxy' | 'invalid-input' | 'invalid-now' | 'secret-shaped';
  readonly detail?: string;
}

function failure(
  reason: SeatProbeFailure['reason'],
  detail?: string,
): SeatProbeFailure {
  return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };
}

/** True when a string matches the shared secret-shape check or any canonical pattern. */
function isSecretShaped(text: string): boolean {
  if (containsSecretShape(text)) {
    return true;
  }
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return true;
    }
  }
  return false;
}

/** One own-key enumeration, O(own keys); the snapshot already froze the copy. */
function hasPollutingKeys(value: object): boolean {
  for (const key of Object.keys(value)) {
    if (POLLUTING_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

/**
 * One pass over the snapshotted value, O(nodes): any string carrying secret
 * shape refuses the whole input, so no credential-shaped text survives.
 */
function scanSnapshotForSecrets(value: unknown): boolean {
  if (typeof value === 'string') {
    return isSecretShaped(value);
  }
  if (Array.isArray(value)) {
    return value.some(scanSnapshotForSecrets);
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (scanSnapshotForSecrets((value as Record<string, unknown>)[key])) {
        return true;
      }
    }
  }
  return false;
}

function isTokenString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= SNAPSHOT_TOKEN_MAX_LENGTH &&
    SNAPSHOT_TOKEN_PATTERN.test(value)
  );
}

/** A seat id: a token without `:`, so `:` stays the token field delimiter. */
function isSeatId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SNAPSHOT_TOKEN_MAX_LENGTH &&
    SEAT_ID_PATTERN.test(value)
  );
}

function isCalendarIso(value: unknown): value is string {
  return typeof value === 'string' && isCalendarDateTime(value) && parseTimeMs(value) !== null;
}

/** A catalog seat entry: `{ seatId, tool, free?, health? }`. */
export interface SeatProbeSeat {
  readonly seatId: string;
  readonly tool: string;
  readonly free?: boolean;
  readonly health?: string;
}

/** A recorded run/review/observation outcome for a seat. */
export interface RecordedSeatOutcome {
  readonly seatId: string;
  readonly source: 'recorded-run' | 'recorded-review' | 'recorded-observation';
  readonly outcome: string;
  readonly observedAtIso: string;
}

/** A previously recorded probe for a seat. */
export interface PriorSeatProbe {
  readonly seatId: string;
  readonly availability: SeatAvailability;
  readonly probedAtIso: string;
  readonly reason?: string;
}

export type ParsedSeatProbeInput =
  | {
      readonly ok: true;
      readonly nowIso: string;
      readonly nowMs: number;
      readonly seats: readonly SeatProbeSeat[];
      readonly recordedOutcomes: readonly RecordedSeatOutcome[];
      readonly priorProbes: readonly PriorSeatProbe[];
    }
  | SeatProbeFailure;

function parsePlainRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (hasPollutingKeys(record)) {
    return null;
  }
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      return null;
    }
  }
  return record;
}

const SEAT_FIELDS: ReadonlySet<string> = new Set(['seatId', 'tool', 'free', 'health']);
const RECORDED_FIELDS: ReadonlySet<string> = new Set(['seatId', 'source', 'outcome', 'observedAtIso']);
const PRIOR_FIELDS: ReadonlySet<string> = new Set(['seatId', 'availability', 'probedAtIso', 'reason']);

function parseSeatEntry(value: unknown): SeatProbeSeat | null {
  const record = parsePlainRecord(value, SEAT_FIELDS);
  if (record === null) {
    return null;
  }
  const seatId = record['seatId'];
  const tool = record['tool'];
  if (!isSeatId(seatId) || !isTokenString(tool)) {
    return null;
  }
  const free = record['free'];
  if (free !== undefined && typeof free !== 'boolean') {
    return null;
  }
  const health = record['health'];
  if (health !== undefined && !isTokenString(health)) {
    return null;
  }
  const seat: SeatProbeSeat = { seatId, tool };
  if (free !== undefined) {
    (seat as { free?: boolean }).free = free;
  }
  if (health !== undefined) {
    (seat as { health?: string }).health = health;
  }
  return seat;
}

function parseRecordedEntry(value: unknown): RecordedSeatOutcome | null {
  const record = parsePlainRecord(value, RECORDED_FIELDS);
  if (record === null) {
    return null;
  }
  const seatId = record['seatId'];
  const source = record['source'];
  const outcome = record['outcome'];
  const observedAtIso = record['observedAtIso'];
  if (
    !isSeatId(seatId) ||
    typeof source !== 'string' ||
    !RECORDED_SOURCES.includes(source) ||
    !isTokenString(outcome) ||
    !isCalendarIso(observedAtIso)
  ) {
    return null;
  }
  return { seatId, source: source as RecordedSeatOutcome['source'], outcome, observedAtIso };
}

function parsePriorEntry(value: unknown): PriorSeatProbe | null {
  const record = parsePlainRecord(value, PRIOR_FIELDS);
  if (record === null) {
    return null;
  }
  const seatId = record['seatId'];
  const availability = record['availability'];
  const probedAtIso = record['probedAtIso'];
  const reason = record['reason'];
  if (
    !isSeatId(seatId) ||
    typeof availability !== 'string' ||
    !(SEAT_AVAILABILITY_VALUES as readonly string[]).includes(availability) ||
    !isCalendarIso(probedAtIso) ||
    (reason !== undefined && !isTokenString(reason))
  ) {
    return null;
  }
  const prior: PriorSeatProbe = {
    seatId,
    availability: availability as SeatAvailability,
    probedAtIso,
  };
  if (reason !== undefined) {
    (prior as { reason?: string }).reason = reason;
  }
  return prior;
}

function parseArrayField(
  value: unknown,
  parseEntry: (entry: unknown) => unknown,
): { ok: true; entries: readonly unknown[] } | { ok: false } {
  // A missing array field is a refusal, not an empty array: the caller must
  // state every collection explicitly, so `undefined` is a non-iterable here.
  if (value === undefined || !Array.isArray(value)) {
    return { ok: false };
  }
  for (const item of value) {
    if (parseEntry(item) === null) {
      return { ok: false };
    }
  }
  return { ok: true, entries: value };
}

/**
 * Parses and validates the untrusted planning input. Every read goes through
 * `snapshotPlainData` first, so accessors are never invoked and Proxies never
 * observed; validation is O(own keys) per record plus one O(nodes) secret pass.
 */
export function parseSeatProbeInput(raw: unknown, isProxy: IsProxy): ParsedSeatProbeInput {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const snap = snapshotPlainData(raw, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (!snap.ok) {
    return failure('invalid-input', snap.reason);
  }
  if (scanSnapshotForSecrets(snap.value)) {
    return failure('secret-shaped');
  }
  const record = parsePlainRecord(snap.value, new Set(['nowIso', 'seats', 'recordedOutcomes', 'priorProbes']));
  if (record === null) {
    return failure('invalid-input');
  }
  const nowIso = record['nowIso'];
  if (typeof nowIso !== 'string' || !isCalendarDateTime(nowIso) || parseTimeMs(nowIso) === null) {
    return failure('invalid-now');
  }
  const seats = parseArrayField(record['seats'], parseSeatEntry);
  const recordedOutcomes = parseArrayField(record['recordedOutcomes'], parseRecordedEntry);
  const priorProbes = parseArrayField(record['priorProbes'], parsePriorEntry);
  if (!seats.ok || !recordedOutcomes.ok || !priorProbes.ok) {
    return failure('invalid-input');
  }
  return {
    ok: true,
    nowIso,
    nowMs: parseTimeMs(nowIso) as number,
    seats: seats.entries as readonly SeatProbeSeat[],
    recordedOutcomes: recordedOutcomes.entries as readonly RecordedSeatOutcome[],
    priorProbes: priorProbes.entries as readonly PriorSeatProbe[],
  };
}

/** One planned seat: either a decided availability or a scheduled probe. */
export interface SeatProbePlanEntry {
  readonly seatId: string;
  readonly availability: SeatAvailability;
  readonly source: SeatAvailabilitySource;
  readonly observedAtIso: string | null;
  readonly skipReason: SeatProbeSkipReason | null;
  readonly probeScheduled: boolean;
}

export type SeatProbePlan =
  | { readonly ok: true; readonly entries: readonly SeatProbePlanEntry[]; readonly probesToRun: readonly string[] }
  | SeatProbeFailure;

/**
 * Plans per-seat availability and D-LB4 probe eligibility. Recorded
 * run/review/observation outcomes within `SEAT_PROBE_STALE_MS` win first;
 * paid (metered) and unknown-billing seats are skipped without a probe; the
 * 1-hour per-seat cooldown then suppresses repeat probes.
 */
export function planSeatProbes(input: unknown, isProxy: IsProxy): SeatProbePlan {
  const parsed = parseSeatProbeInput(input, isProxy);
  if (!parsed.ok) {
    return parsed;
  }
  const entries: SeatProbePlanEntry[] = [];
  const probesToRun: string[] = [];
  for (const seat of parsed.seats) {
    // 1. An unhealthy seat is unavailable without any probe.
    if (seat.health === 'unhealthy') {
      entries.push({
        seatId: seat.seatId,
        availability: 'unavailable',
        source: 'unknown',
        observedAtIso: null,
        skipReason: 'unhealthy-in-catalog',
        probeScheduled: false,
      });
      continue;
    }
    // 2. The latest recorded outcome at or before now within the stale window wins.
    let latest: RecordedSeatOutcome | null = null;
    let latestMs = -1;
    for (const recorded of parsed.recordedOutcomes) {
      if (recorded.seatId !== seat.seatId) {
        continue;
      }
      const observedMs = parseTimeMs(recorded.observedAtIso);
      if (observedMs === null || observedMs > parsed.nowMs || parsed.nowMs - observedMs > SEAT_PROBE_STALE_MS) {
        continue;
      }
      if (observedMs > latestMs) {
        latest = recorded;
        latestMs = observedMs;
      }
    }
    if (latest !== null) {
      const availability: SeatAvailability =
        latest.outcome === 'ok'
          ? 'available'
          : latest.outcome === 'rate-limited' || latest.outcome === 'timeout' || latest.outcome === 'provider-error'
            ? 'unavailable'
            : 'unknown';
      entries.push({
        seatId: seat.seatId,
        availability,
        source: latest.source,
        observedAtIso: latest.observedAtIso,
        skipReason: 'recent-run-recorded',
        probeScheduled: false,
      });
      continue;
    }
    // 3. D-LB4 billing gate: a probe costs a word, never spend. Fail closed.
    if (seat.free !== true) {
      const billing = billingOf(seat.tool);
      if (billing === 'metered') {
        entries.push({
          seatId: seat.seatId,
          availability: 'unknown',
          source: 'unknown',
          observedAtIso: null,
          skipReason: 'paid-seat-skipped',
          probeScheduled: false,
        });
        continue;
      }
      if (billing === 'unknown') {
        entries.push({
          seatId: seat.seatId,
          availability: 'unknown',
          source: 'unknown',
          observedAtIso: null,
          skipReason: 'unknown-billing-skipped',
          probeScheduled: false,
        });
        continue;
      }
    }
    // 4. The 1-hour per-seat cooldown: a prior probe inside the window stands.
    let latestPrior: PriorSeatProbe | null = null;
    let latestPriorMs = -1;
    for (const prior of parsed.priorProbes) {
      if (prior.seatId !== seat.seatId) {
        continue;
      }
      const probedMs = parseTimeMs(prior.probedAtIso);
      if (probedMs === null || probedMs > parsed.nowMs || parsed.nowMs - probedMs > SEAT_PROBE_COOLDOWN_MS) {
        continue;
      }
      if (probedMs > latestPriorMs) {
        latestPrior = prior;
        latestPriorMs = probedMs;
      }
    }
    if (latestPrior !== null) {
      entries.push({
        seatId: seat.seatId,
        availability: latestPrior.availability,
        source: 'probe',
        observedAtIso: latestPrior.probedAtIso,
        skipReason: 'cooldown-active',
        probeScheduled: false,
      });
      continue;
    }
    // 5. One-word probe eligible.
    entries.push({
      seatId: seat.seatId,
      availability: 'unknown',
      source: 'unknown',
      observedAtIso: null,
      skipReason: null,
      probeScheduled: true,
    });
    if (!probesToRun.includes(seat.seatId)) {
      probesToRun.push(seat.seatId);
    }
  }
  return { ok: true, entries, probesToRun };
}

const RESULT_FIELDS: ReadonlySet<string> = new Set(['seatId', 'outcome']);

/** A probe result as observed: `{ seatId, outcome }`. */
export interface SeatProbeResult {
  readonly seatId: string;
  readonly outcome: string;
}

export type ParsedSeatProbeResult =
  | { readonly ok: true; readonly result: SeatProbeResult }
  | SeatProbeFailure;

/** Parses a probe result with the same hostile-input discipline as the input. */
export function parseSeatProbeResult(raw: unknown, isProxy: IsProxy): ParsedSeatProbeResult {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const snap = snapshotPlainData(raw, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (!snap.ok) {
    return failure('invalid-input', snap.reason);
  }
  if (scanSnapshotForSecrets(snap.value)) {
    return failure('secret-shaped');
  }
  const record = parsePlainRecord(snap.value, RESULT_FIELDS);
  if (record === null) {
    return failure('invalid-input');
  }
  const seatId = record['seatId'];
  const outcome = record['outcome'];
  if (!isSeatId(seatId) || !isTokenString(outcome)) {
    return failure('invalid-input');
  }
  return { ok: true, result: { seatId, outcome } };
}

/**
 * Maps a probe outcome to availability, fail closed: only an explicit `ok`
 * reads as `available`; an explicit refusal, rate limit or timeout reads as
 * `unavailable`; a failed, empty, unreadable or budget-exhausted probe — and
 * anything unrecognised — reads as `unknown`, never `available`.
 */
export type SeatAvailabilityOfOutcome =
  | { readonly ok: true; readonly availability: SeatAvailability }
  | SeatProbeFailure;

/**
 * Maps a caller-supplied probe outcome (untrusted: read through
 * `snapshotPlainData` bounded by `SEAT_PROBE_INPUT_LIMITS`, with the required
 * `isProxy` detector and no default) to availability, fail closed: only an
 * explicit `ok` reads as `available`; an explicit refusal, rate limit or
 * timeout reads as `unavailable`; a failed, empty, unreadable or
 * budget-exhausted probe — and anything unrecognised — reads as `unknown`,
 * never `available`.
 */
export function seatAvailabilityOfOutcome(raw: unknown, isProxy: IsProxy): SeatAvailabilityOfOutcome {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const snap = snapshotPlainData(raw, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (!snap.ok) {
    return failure('invalid-input', snap.reason);
  }
  const outcome = snap.value;
  if (typeof outcome !== 'string') {
    return failure('invalid-input');
  }
  if (isSecretShaped(outcome)) {
    return failure('secret-shaped');
  }
  if (outcome === 'ok') {
    return { ok: true, availability: 'available' };
  }
  if (outcome === 'rate-limited' || outcome === 'timeout' || outcome === 'provider-error') {
    return { ok: true, availability: 'unavailable' };
  }
  return { ok: true, availability: 'unknown' };
}

/** Maps an already snapshotted outcome through the fail-closed mapping. */
function availabilityOf(outcome: unknown, isProxy: IsProxy): SeatAvailability {
  const mapped = seatAvailabilityOfOutcome(outcome, isProxy);
  return mapped.ok ? mapped.availability : 'unknown';
}

export type SeatProbeRecordResult =
  | {
      readonly ok: true;
      readonly record: {
        readonly seatId: string;
        readonly availability: SeatAvailability;
        readonly source: 'probe';
        readonly observedAtIso: string;
      };
    }
  | SeatProbeFailure;

/**
 * Records one probe outcome at `nowIso`. `nowIso` is snapshotted through
 * `snapshotPlainData` BEFORE any `Date.parse`/`parseTimeMs` call, so an
 * over-long or non-string `nowIso` is refused without ever being parsed.
 */
export function recordSeatProbeOutcome(
  rawOutcome: unknown,
  nowIso: unknown,
  isProxy: IsProxy,
): SeatProbeRecordResult {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const nowSnap = snapshotPlainData(nowIso, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (
    !nowSnap.ok ||
    typeof nowSnap.value !== 'string' ||
    !isCalendarDateTime(nowSnap.value) ||
    parseTimeMs(nowSnap.value) === null
  ) {
    return failure('invalid-now');
  }
  const parsed = parseSeatProbeResult(rawOutcome, isProxy);
  if (!parsed.ok) {
    return parsed;
  }
  return {
    ok: true,
    record: {
      seatId: parsed.result.seatId,
      availability: availabilityOf(parsed.result.outcome, isProxy),
      source: 'probe',
      observedAtIso: nowSnap.value,
    },
  };
}

/** A decided seat entry ready for token encoding. */
export interface SeatSnapshotEntry {
  readonly seatId: string;
  readonly availability: SeatAvailability;
  readonly source: SeatAvailabilitySource;
  readonly observedAtIso: string;
}

export type SeatsSnapshotEncoding =
  | { readonly ok: true; readonly tokens: readonly string[] }
  | SeatProbeFailure;

/**
 * Encodes seat entries as compact `seat:<seatId>:<availability>:<source>:<epochSeconds>`
 * tokens, each within the token grammar and the secret-shape scan. Refuses any
 * `seatId` containing `:`, any non-token field, and any secret-shaped value.
 * `SNAPSHOT_SECTIONS` has no `'seats'` section yet, so these tokens are not
 * pushable via `parseSnapshotPush` yet.
 */
export function encodeSeatsSnapshotTokens(
  entries: unknown,
  isProxy: IsProxy,
): SeatsSnapshotEncoding {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const snap = snapshotPlainData(entries, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (!snap.ok) {
    return failure('invalid-input', snap.reason);
  }
  if (!Array.isArray(snap.value)) {
    return failure('invalid-input');
  }
  if (scanSnapshotForSecrets(snap.value)) {
    return failure('secret-shaped');
  }
  const tokens: string[] = [];
  for (const raw of snap.value) {
    const record = parsePlainRecord(raw, new Set(['seatId', 'availability', 'source', 'observedAtIso']));
    if (record === null) {
      return failure('invalid-input');
    }
    const seatId = record['seatId'];
    const availability = record['availability'];
    const source = record['source'];
    const observedAtIso = record['observedAtIso'];
    if (
      !isSeatId(seatId) ||
      typeof availability !== 'string' ||
      !(SEAT_AVAILABILITY_VALUES as readonly string[]).includes(availability) ||
      typeof source !== 'string' ||
      !(SEAT_AVAILABILITY_SOURCES as readonly string[]).includes(source) ||
      !isCalendarIso(observedAtIso)
    ) {
      return failure('invalid-input');
    }
    const seconds = Math.floor((parseTimeMs(observedAtIso) as number) / 1000);
    const token = `seat:${seatId}:${availability}:${source}:${seconds}`;
    if (
      token.length > SNAPSHOT_TOKEN_MAX_LENGTH ||
      !SNAPSHOT_TOKEN_PATTERN.test(token) ||
      isSecretShaped(token)
    ) {
      return failure('secret-shaped');
    }
    tokens.push(token);
  }
  return { ok: true, tokens };
}

/** A decoded seat entry: the token fields with the epoch resolved to ms. */
export interface DecodedSeatEntry {
  readonly seatId: string;
  readonly availability: SeatAvailability;
  readonly source: SeatAvailabilitySource;
  readonly observedAtMs: number;
}

export type SeatsSnapshotDecoding =
  | { readonly ok: true; readonly entries: readonly DecodedSeatEntry[] }
  | SeatProbeFailure;

/**
 * Decodes `seat:<seatId>:<availability>:<source>:<epochSeconds>` tokens.
 * Malformed, secret-shaped, or non-token arrays are refused; a `seatId`
 * containing `:` cannot appear because the split would yield extra fields.
 */
export function decodeSeatsSnapshotTokens(
  tokens: unknown,
  isProxy: IsProxy,
): SeatsSnapshotDecoding {
  if (typeof isProxy !== 'function') {
    return failure('invalid-is-proxy');
  }
  const snap = snapshotPlainData(tokens, isProxy, SEAT_PROBE_INPUT_LIMITS);
  if (!snap.ok) {
    return failure('invalid-input', snap.reason);
  }
  if (!Array.isArray(snap.value)) {
    return failure('invalid-input');
  }
  if (scanSnapshotForSecrets(snap.value)) {
    return failure('secret-shaped');
  }
  const entries: DecodedSeatEntry[] = [];
  for (const raw of snap.value) {
    if (!isTokenString(raw) || !raw.startsWith('seat:')) {
      return failure('invalid-input');
    }
    const parts = raw.split(':');
    if (parts.length !== 5 || parts[0] !== 'seat' || parts[1].length === 0) {
      return failure('invalid-input');
    }
    const seatId = parts[1];
    const availability = parts[2];
    const source = parts[3];
    const seconds = parts[4];
    if (
      !SEAT_ID_PATTERN.test(seatId) ||
      !(SEAT_AVAILABILITY_VALUES as readonly string[]).includes(availability) ||
      !(SEAT_AVAILABILITY_SOURCES as readonly string[]).includes(source) ||
      !/^(0|[1-9][0-9]{0,11})$/.test(seconds)
    ) {
      return failure('invalid-input');
    }
    entries.push({
      seatId,
      availability: availability as SeatAvailability,
      source: source as SeatAvailabilitySource,
      observedAtMs: Number(seconds) * 1000,
    });
  }
  return { ok: true, entries };
}
