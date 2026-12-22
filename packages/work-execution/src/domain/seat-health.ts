/**
 * Pure seat-health facts: a provider credential key, the refusal window that
 * makes that key unhealthy, and the plan seats that key would skip.
 *
 * No clock, port, file or other I/O is involved. The caller supplies the
 * current instant and resolves every journal row to a credential key before
 * calling this module. Caller data is copied once before use: the top-level
 * record and bounded list use the shared safe readers, and every row, seat and
 * key object is independently copied through `snapshotPlainData`. Only those
 * frozen copies are parsed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { PARK_CAUSE_PROVIDER_CODES } from './park-causes.js';
import {
  isCalendarDateTime,
  readBoundedDenseArray,
  readPlainRecordWithOptionalKeys,
} from './plain-record-reads.js';

export const SEAT_HEALTH_THRESHOLD = 2 as const;
export const SEAT_HEALTH_WINDOW_MINUTES = 30 as const;

/** At most this many refusal rows or plan seats are read in one call. */
export const SEAT_HEALTH_LIST_CAP = 10_000;

/** Tight bounds for the plain-data snapshot; every list is bounded before a loop. */
export const SEAT_HEALTH_INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: SEAT_HEALTH_LIST_CAP,
  maxNodes: 50_000,
  maxStringLength: 512,
});

const REFUSAL_ROW_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 4,
  maxArrayLength: 4,
  maxNodes: 16,
  maxStringLength: 512,
});

const UNHEALTHY_PROVIDER_CODES: ReadonlySet<string> = new Set(
  PARK_CAUSE_PROVIDER_CODES.filter((code) => code !== 'rate-limit'),
);
const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const REFUSAL_KEYS: readonly string[] = ['key', 'code', 'atIso'];
const CREDENTIAL_KEY_SEAT_KEYS: readonly string[] = ['id', 'credentialKey'];
const SHORT_KEY_SEAT_KEYS: readonly string[] = ['id', 'key'];

export interface SeatHealthRefusal {
  readonly ok: false;
  readonly reason: 'invalid-input';
}

export type SeatCredentialKeyResult =
  | { readonly ok: true; readonly key: string | null }
  | SeatHealthRefusal;

export interface SeatHealthEvaluation {
  readonly ok: true;
  /** Keys whose in-window billing or auth refusal count reached the threshold. */
  readonly unhealthyKeys: readonly string[];
  /** In-window billing or auth refusal counts, keyed by credential key. */
  readonly countsByKey: Readonly<Record<string, number>>;
  /** Rows that did not count: malformed, transient, outside the window or future-dated. */
  readonly ignored: number;
}

export type SeatHealthEvaluationResult = SeatHealthEvaluation | SeatHealthRefusal;

/**
 * One plan seat after the caller has resolved its credential key. `key` is
 * accepted as the short spelling; `credentialKey` is the canonical spelling.
 */
export type SeatCredentialPlanSeat =
  | { readonly id: string; readonly credentialKey: string | null }
  | { readonly id: string; readonly key: string | null };

export type SeatCredentialIdsResult =
  | { readonly ok: true; readonly seatIds: readonly string[] }
  | SeatHealthRefusal;

interface ParsedInstant {
  readonly epochSeconds: number;
  readonly nanoseconds: number;
}

interface InstantAge {
  readonly seconds: number;
  readonly nanoseconds: number;
}

interface RefusalFact {
  readonly key: string;
  readonly code: string;
  readonly at: ParsedInstant;
}

interface PreparedRefusal {
  readonly fact: RefusalFact | null;
}

interface EvaluationInput {
  readonly refusals: readonly PreparedRefusal[];
  readonly now: ParsedInstant;
  readonly windowMinutes: number;
  readonly threshold: number;
}

function refusal(): SeatHealthRefusal {
  return Object.freeze({ ok: false, reason: 'invalid-input' });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function hasPollutingKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasPollutingKey(item));
  }
  if (!isRecord(value)) {
    return false;
  }
  return Object.keys(value).some((key) => POLLUTING_KEYS.has(key) || hasPollutingKey(value[key]));
}

function hasDetector(value: unknown): value is IsProxy {
  return typeof value === 'function';
}

function snapshotOf(
  value: unknown,
  isProxy: IsProxy,
  limits: PlainDataLimits = SEAT_HEALTH_INPUT_LIMITS,
): { readonly ok: true; readonly value: unknown } | SeatHealthRefusal {
  const snapshot = snapshotPlainData(value, isProxy, limits);
  if (!snapshot.ok || hasPollutingKey(snapshot.value)) {
    return refusal();
  }
  return { ok: true, value: snapshot.value };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const ISO_INSTANT_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

function wholeInstantOf(match: RegExpExecArray): string | null {
  const second = match[3] ?? '00';
  const calendarValue = `${match[1]}T${match[2]}:${second}.000${match[5]}`;
  if (!isCalendarDateTime(calendarValue)) {
    return null;
  }
  return `${match[1]}T${match[2]}:${second}${match[5]}`;
}

function fractionNanosecondsOf(fraction: string | undefined): number {
  if (fraction === undefined) {
    return 0;
  }
  return Number(fraction.padEnd(9, '0'));
}

/** Parse an explicit-zone ISO instant without losing sub-millisecond precision. */
function parseInstant(value: unknown): ParsedInstant | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = ISO_INSTANT_PATTERN.exec(value);
  if (match === null) {
    return null;
  }
  const whole = wholeInstantOf(match);
  if (whole === null) {
    return null;
  }
  const parsed = Date.parse(whole);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return {
    epochSeconds: parsed / 1_000,
    nanoseconds: fractionNanosecondsOf(match[4]),
  };
}

function credentialKeyParts(
  seat: Readonly<Record<string, unknown>>,
  host: unknown,
): { readonly provider: string; readonly tool: string; readonly host: string } | null {
  if (typeof seat['model'] !== 'string') {
    return null;
  }
  const model = seat['model'].trim();
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    return null;
  }
  const provider = model.slice(0, slash).trim();
  const modelRoute = model.slice(slash + 1).trim();
  if (provider.length === 0 || modelRoute.length === 0) {
    return null;
  }
  const tool = Object.hasOwn(seat, 'tool') ? seat['tool'] : 'opencode';
  if (typeof tool !== 'string' || tool.trim().length === 0) {
    return null;
  }
  if (host === null || host === undefined) {
    return null;
  }
  if (typeof host !== 'string' || host.trim().length === 0) {
    return null;
  }
  return { provider, tool: tool.trim(), host: host.trim() };
}

function credentialKeyOf(seat: Readonly<Record<string, unknown>>, host: unknown): string | null {
  const parts = credentialKeyParts(seat, host);
  if (parts === null) {
    return null;
  }
  return parts.provider + '|' + parts.tool + '@' + parts.host;
}

/**
 * The required seat fields, read from the frozen snapshot. `model` is
 * required by `SeatPlanSeat`: a seat without one is malformed input and is
 * refused, never a silently unkeyed seat.
 */
function seatFieldsAreValid(seat: Readonly<Record<string, unknown>>, host: unknown): boolean {
  if (Object.hasOwn(seat, 'length')) {
    return false;
  }
  if (!Object.hasOwn(seat, 'model') || typeof seat['model'] !== 'string') {
    return false;
  }
  if (Object.hasOwn(seat, 'tool') && (typeof seat['tool'] !== 'string' || seat['tool'].trim().length === 0)) {
    return false;
  }
  return host === null || typeof host === 'string';
}

/**
 * The credential key for one seat. The provider is the part of its model
 * before the first slash, the tool defaults to `opencode`, and the host is the
 * lane host supplied by the caller. A model without a provider route or a
 * missing host has no key, never a shared empty key; a seat without a model
 * is malformed input and is refused.
 */
export function seatCredentialKeyOf(
  seat: unknown,
  host: unknown,
  isProxy: IsProxy,
): SeatCredentialKeyResult {
  if (!hasDetector(isProxy)) {
    return refusal();
  }
  const seatSnapshot = snapshotOf(seat, isProxy);
  if (!seatSnapshot.ok || !isRecord(seatSnapshot.value)) {
    return refusal();
  }
  const hostSnapshot = snapshotOf(host === undefined ? null : host, isProxy);
  if (!hostSnapshot.ok || !seatFieldsAreValid(seatSnapshot.value, hostSnapshot.value)) {
    return refusal();
  }
  const key = credentialKeyOf(seatSnapshot.value, hostSnapshot.value);
  return Object.freeze({ ok: true, key });
}

function snapshotEvaluationRoot(
  value: unknown,
  isProxy: IsProxy,
): { readonly ok: true; readonly value: Readonly<Record<string, unknown>> } | SeatHealthRefusal {
  try {
    if (isProxy(value)) {
      return refusal();
    }
    const record = readPlainRecordWithOptionalKeys(
      value,
      ['refusals', 'nowIso'],
      ['windowMinutes', 'threshold'],
    );
    if (record === null) {
      return refusal();
    }
    return { ok: true, value: Object.freeze(record) };
  } catch {
    return refusal();
  }
}

function readRefusalRows(value: unknown, isProxy: IsProxy): readonly unknown[] | null {
  try {
    if (isProxy(value)) {
      return null;
    }
    const rows = readBoundedDenseArray(value, SEAT_HEALTH_LIST_CAP);
    return rows === null ? null : Object.freeze(rows.array);
  } catch {
    return null;
  }
}

function prepareRefusal(value: unknown, isProxy: IsProxy): PreparedRefusal {
  const snapshot = snapshotPlainData(value, isProxy, REFUSAL_ROW_LIMITS);
  if (!snapshot.ok || hasPollutingKey(snapshot.value) || !isRecord(snapshot.value)) {
    return { fact: null };
  }
  const record = snapshot.value;
  if (!hasExactKeys(record, REFUSAL_KEYS)) {
    return { fact: null };
  }
  const key = record['key'];
  const code = record['code'];
  const at = parseInstant(record['atIso']);
  if (!nonEmptyString(key) || !nonEmptyString(code) || at === null) {
    return { fact: null };
  }
  return { fact: { key, code, at } };
}

function readPositiveInteger(
  record: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  isProxy: IsProxy,
): number | null {
  if (!Object.hasOwn(record, key)) {
    return fallback;
  }
  const snapshot = snapshotOf(record[key], isProxy);
  if (!snapshot.ok || !positiveSafeInteger(snapshot.value)) {
    return null;
  }
  return snapshot.value;
}

function readEvaluationInput(value: unknown, isProxy: IsProxy): EvaluationInput | null {
  const root = snapshotEvaluationRoot(value, isProxy);
  if (!root.ok) {
    return null;
  }
  const rawRefusals = readRefusalRows(root.value['refusals'], isProxy);
  const nowSnapshot = snapshotOf(root.value['nowIso'], isProxy);
  const now = nowSnapshot.ok ? parseInstant(nowSnapshot.value) : null;
  if (rawRefusals === null || now === null) {
    return null;
  }
  const refusals = rawRefusals.map((row) => prepareRefusal(row, isProxy));
  const windowMinutes = readPositiveInteger(
    root.value,
    'windowMinutes',
    SEAT_HEALTH_WINDOW_MINUTES,
    isProxy,
  );
  const threshold = readPositiveInteger(
    root.value,
    'threshold',
    SEAT_HEALTH_THRESHOLD,
    isProxy,
  );
  if (windowMinutes === null || threshold === null) {
    return null;
  }
  return { refusals, now, windowMinutes, threshold };
}

function ageBetween(now: ParsedInstant, earlier: ParsedInstant): InstantAge | null {
  let seconds = now.epochSeconds - earlier.epochSeconds;
  let nanoseconds = now.nanoseconds - earlier.nanoseconds;
  if (nanoseconds < 0) {
    seconds -= 1;
    nanoseconds += 1_000_000_000;
  }
  if (seconds < 0) {
    return null;
  }
  return { seconds, nanoseconds };
}

function isOutsideWindow(age: InstantAge, windowMinutes: number): boolean {
  const windowSeconds = windowMinutes * 60;
  if (!Number.isSafeInteger(windowSeconds)) {
    return false;
  }
  if (age.seconds !== windowSeconds) {
    return age.seconds > windowSeconds;
  }
  return age.nanoseconds > 0;
}

function countsEvaluation(input: EvaluationInput): {
  readonly unhealthyKeys: readonly string[];
  readonly countsByKey: Readonly<Record<string, number>>;
  readonly ignored: number;
} {
  const counts = new Map<string, number>();
  let ignored = 0;
  for (const row of input.refusals) {
    const fact = row.fact;
    if (fact === null || !UNHEALTHY_PROVIDER_CODES.has(fact.code)) {
      ignored += 1;
      continue;
    }
    const age = ageBetween(input.now, fact.at);
    if (age === null || isOutsideWindow(age, input.windowMinutes)) {
      ignored += 1;
      continue;
    }
    counts.set(fact.key, (counts.get(fact.key) ?? 0) + 1);
  }
  const unhealthyKeys = Array.from(counts.entries())
    .filter(([, count]) => count >= input.threshold)
    .map(([key]) => key);
  return {
    unhealthyKeys: Object.freeze(unhealthyKeys),
    countsByKey: Object.freeze(Object.fromEntries(counts.entries())),
    ignored,
  };
}

/**
 * Evaluate typed provider-refusal facts for the current instant. A malformed
 * row is skipped and counted as ignored; malformed top-level input is refused.
 */
export function evaluateSeatHealth(input: unknown, isProxy: IsProxy): SeatHealthEvaluationResult {
  if (!hasDetector(isProxy)) {
    return refusal();
  }
  const parsed = readEvaluationInput(input, isProxy);
  if (parsed === null) {
    return refusal();
  }
  return Object.freeze({ ok: true, ...countsEvaluation(parsed) });
}

interface NormalizedSeatCredential {
  readonly id: string;
  readonly credentialKey: string | null;
}

function readKeyedSeat(value: unknown): NormalizedSeatCredential | null {
  if (!isRecord(value)) {
    return null;
  }
  const usesCanonicalKey = hasExactKeys(value, CREDENTIAL_KEY_SEAT_KEYS);
  const usesShortKey = hasExactKeys(value, SHORT_KEY_SEAT_KEYS);
  if (!usesCanonicalKey && !usesShortKey) {
    return null;
  }
  const id = value['id'];
  const credentialKey = usesCanonicalKey ? value['credentialKey'] : value['key'];
  if (!nonEmptyString(id)) {
    return null;
  }
  if (credentialKey !== null && !nonEmptyString(credentialKey)) {
    return null;
  }
  return { id, credentialKey };
}

/**
 * Return the plan seat ids whose already-resolved credential key is in the
 * unhealthy-key set. The first argument is the caller's projection of plan
 * seats as `{ id, credentialKey }` (or `{ id, key }`); plan order is preserved
 * and each seat id appears once.
 */
export function seatIdsOfKeys(
  planSeats: unknown,
  keys: unknown,
  isProxy: IsProxy,
): SeatCredentialIdsResult {
  if (!hasDetector(isProxy)) {
    return refusal();
  }
  const seatSnapshot = snapshotOf(planSeats, isProxy);
  if (!seatSnapshot.ok || !Array.isArray(seatSnapshot.value)) {
    return refusal();
  }
  const keySnapshot = snapshotOf(keys, isProxy);
  if (!keySnapshot.ok || !Array.isArray(keySnapshot.value)) {
    return refusal();
  }
  const unhealthy = new Set<string>();
  for (const key of keySnapshot.value) {
    if (!nonEmptyString(key)) {
      return refusal();
    }
    unhealthy.add(key);
  }
  const seatIds: string[] = [];
  const seen = new Set<string>();
  for (const value of seatSnapshot.value) {
    const seat = readKeyedSeat(value);
    if (seat === null) {
      return refusal();
    }
    if (seat.credentialKey !== null && unhealthy.has(seat.credentialKey) && !seen.has(seat.id)) {
      seen.add(seat.id);
      seatIds.push(seat.id);
    }
  }
  return Object.freeze({ ok: true, seatIds: Object.freeze(seatIds) });
}
