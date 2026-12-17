/**
 * ADV9 (B6): the pure collect-dead-ends invariant check.
 *
 * One bounded snapshot of advisory-attempt readings goes in, one typed result
 * comes out. The check opens when there are at least
 * `editOnlyRefusalMinCount` refused `edit-only` attempts with no head, or
 * when the oldest collect is older than `collectMaxAgeMinutes`. A separate
 * stop-matching predicate matches ONLY an attempt that is `edit-only`, has
 * no head, and whose age is strictly over the bound; age over the bound
 * alone never matches.
 *
 * Untrusted input is read ONCE through `snapshotPlainData`, so no getter and
 * no Proxy trap ever runs and no refusal ever echoes the rejected value.
 * Every failure or unknown path is a typed refusal (`ok: false`, `status:
 * 'unknown'`, `matches: false`); unknown is never treated as `ok`/`clear`
 * and nothing here ever throws.
 *
 * The doctor safety model is unchanged: nothing here mutates state, and any
 * suggested action stays within the closed `DOCTOR_ACTION_MENU`
 * (`'DA-inspect-host'` when open, `'none'` otherwise).
 *
 * Cost bound: input and thresholds are each copied once through
 * `snapshotPlainData` with `COLLECT_DEAD_END_LIMITS`, so the detector below
 * runs in `O(maxKeys + maxArrayLength)` after one bounded enumeration that
 * rejects over-cap arrays before full traversal.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import type { DoctorSuggestedAction } from './invariant-doctor.js';

/** Thresholds of the collect-dead-ends check. */
export interface CollectDeadEndThresholds {
  /** Open the advisory at this many refused `edit-only` attempts with no head. */
  readonly editOnlyRefusalMinCount: number;
  /** Age in minutes after which an unheaded collect is itself over the bound. */
  readonly collectMaxAgeMinutes: number;
}

export const DEFAULT_COLLECT_DEAD_END_THRESHOLDS: CollectDeadEndThresholds = Object.freeze({
  editOnlyRefusalMinCount: 3,
  collectMaxAgeMinutes: 30,
});

/** The bounded-snapshot limits of every read this module makes. */
export const COLLECT_DEAD_END_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 512,
  maxNodes: 2048,
  maxStringLength: 256,
});

/** The expected shape of one advisory attempt reading. */
export interface CollectDeadEndAttempt {
  /** Caller-chosen attempt id; each eligible id is reported at most once. */
  readonly attemptId: string;
  /** The attempt's dispatch mode; only `'edit-only'` ever counts or stops. */
  readonly mode: string;
  /** Whether the attempt was refused. */
  readonly refused: boolean;
  /** Whether the attempt produced a head. */
  readonly hasHead: boolean;
  /** When the collect started; a zoned ISO time, never in the future. */
  readonly collectStartedAtIso: string;
}

export type CollectDeadEndRefusalReason =
  | 'invalid-clock'
  | 'invalid-input'
  | 'invalid-thresholds'
  | 'probe-unavailable'
  | 'malformed-record'
  | 'hostile-input';

export type CollectDeadEndCheckResult =
  | {
      readonly ok: true;
      readonly status: 'open' | 'clear';
      readonly open: boolean;
      readonly observedAt: string;
      readonly evidence: readonly string[];
      readonly editOnlyNoHeadRefusalCount: number;
      readonly oldestCollectAgeMinutes: number | null;
      readonly stopEligibleAttemptIds: readonly string[];
      readonly suggestedAction: DoctorSuggestedAction;
    }
  | {
      readonly ok: false;
      readonly status: 'unknown';
      readonly open: false;
      readonly reason: CollectDeadEndRefusalReason;
      readonly observedAt: string;
      readonly evidence: readonly string[];
      readonly editOnlyNoHeadRefusalCount: 0;
      readonly oldestCollectAgeMinutes: null;
      readonly stopEligibleAttemptIds: readonly string[];
      readonly suggestedAction: DoctorSuggestedAction;
    };

export type CollectDeadEndStopMatchResult =
  | { readonly ok: true; readonly matches: boolean; readonly ageMinutes: number }
  | { readonly ok: false; readonly matches: false; readonly reason: CollectDeadEndRefusalReason };

const INPUT_KEYS: readonly string[] = ['attempts'];
const ATTEMPT_KEYS: readonly string[] = ['attemptId', 'mode', 'refused', 'hasHead', 'collectStartedAtIso'];
const THRESHOLD_KEYS: readonly string[] = ['editOnlyRefusalMinCount', 'collectMaxAgeMinutes'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const DISPATCH_MODES: readonly string[] = ['edit-only', 'full'];

const EVIDENCE_MAX_ITEMS = 8;
const EVIDENCE_MAX_CHARS = 200;

/** The shape one caller feeds in: a batch of attempts, or one attempt for the stop predicate. */
type InputKind = 'batch' | 'attempt';

interface ParsedAttempt {
  readonly attemptId: string;
  readonly mode: string;
  readonly refused: boolean;
  readonly hasHead: boolean;
  readonly collectMs: number;
}

type ParsedInput =
  | {
      readonly ok: true;
      readonly attempts: readonly ParsedAttempt[];
      readonly thresholds: CollectDeadEndThresholds;
      readonly nowMs: number;
    }
  | { readonly ok: false; readonly reason: CollectDeadEndRefusalReason; readonly observedAt: string };

function refusalAt(reason: CollectDeadEndRefusalReason, observedAt: string): ParsedInput {
  return { ok: false, reason, observedAt };
}

/** Whether a snapshot refusal is hostile input (never merely malformed). */
function snapshotIsHostile(reason: PlainDataRefusalReason): boolean {
  switch (reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return true;
    default:
      return false;
  }
}

/** Whether a snapshotted value carries a prototype-polluting key at any depth. */
function hasPollutingKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasPollutingKey(item));
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.includes(key)) {
      return true;
    }
    if (hasPollutingKey(record[key])) {
      return true;
    }
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates thresholds already snapshotted; null for invalid or unknown keys. */
function readThresholds(value: unknown): CollectDeadEndThresholds | null {
  if (value === null) {
    return { ...DEFAULT_COLLECT_DEAD_END_THRESHOLDS };
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!THRESHOLD_KEYS.includes(key)) {
      return null;
    }
  }
  let editOnlyRefusalMinCount = DEFAULT_COLLECT_DEAD_END_THRESHOLDS.editOnlyRefusalMinCount;
  let collectMaxAgeMinutes = DEFAULT_COLLECT_DEAD_END_THRESHOLDS.collectMaxAgeMinutes;
  if (Object.hasOwn(value, 'editOnlyRefusalMinCount')) {
    const raw = value['editOnlyRefusalMinCount'];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
      return null;
    }
    editOnlyRefusalMinCount = raw;
  }
  if (Object.hasOwn(value, 'collectMaxAgeMinutes')) {
    const raw = value['collectMaxAgeMinutes'];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    collectMaxAgeMinutes = raw;
  }
  return { editOnlyRefusalMinCount, collectMaxAgeMinutes };
}

/** Validates one snapshotted attempt record; a typed reason when malformed. */
function parseAttempt(
  raw: unknown,
  nowMs: number,
): { readonly ok: true; readonly attempt: ParsedAttempt } | { readonly ok: false; readonly reason: 'malformed-record' } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: 'malformed-record' };
  }
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (!ATTEMPT_KEYS.includes(key)) {
      return { ok: false, reason: 'malformed-record' };
    }
  }
  for (const key of ATTEMPT_KEYS) {
    if (!keys.includes(key)) {
      return { ok: false, reason: 'malformed-record' };
    }
  }
  const attemptId = raw['attemptId'];
  const mode = raw['mode'];
  const refused = raw['refused'];
  const hasHead = raw['hasHead'];
  const collectStartedAtIso = raw['collectStartedAtIso'];
  if (typeof attemptId !== 'string' || attemptId.length === 0) {
    return { ok: false, reason: 'malformed-record' };
  }
  if (typeof mode !== 'string' || !DISPATCH_MODES.includes(mode)) {
    return { ok: false, reason: 'malformed-record' };
  }
  if (typeof refused !== 'boolean' || typeof hasHead !== 'boolean') {
    return { ok: false, reason: 'malformed-record' };
  }
  if (typeof collectStartedAtIso !== 'string' || !isZonedIsoDateTime(collectStartedAtIso)) {
    return { ok: false, reason: 'malformed-record' };
  }
  const collectMs = Date.parse(collectStartedAtIso);
  if (collectMs > nowMs) {
    return { ok: false, reason: 'malformed-record' };
  }
  return {
    ok: true,
    attempt: { attemptId, mode, refused, hasHead, collectMs },
  };
}

/**
 * Reads every input exactly once through `snapshotPlainData` and validates the
 * batch or single-attempt shape. Never throws; every problem is a typed
 * refusal reason with the observed-at time it should be reported at.
 */
function parseCollectDeadEndInput(
  input: unknown,
  thresholds: unknown,
  nowIso: string,
  isProxy: IsProxy,
  kind: InputKind,
): ParsedInput {
  // Amendment 1217: a non-function detector fails closed before any read.
  if (typeof isProxy !== 'function') {
    return refusalAt('hostile-input', '');
  }
  if (!isZonedIsoDateTime(nowIso)) {
    return refusalAt('invalid-clock', '');
  }
  const nowMs = Date.parse(nowIso);

  const inputSnapshot = snapshotPlainData(input, isProxy, COLLECT_DEAD_END_LIMITS);
  if (!inputSnapshot.ok) {
    return refusalAt(
      snapshotIsHostile(inputSnapshot.reason) ? 'hostile-input' : 'invalid-input',
      nowIso,
    );
  }
  if (hasPollutingKey(inputSnapshot.value)) {
    return refusalAt('hostile-input', nowIso);
  }

  const thresholdsSnapshot = snapshotPlainData(
    thresholds === undefined || thresholds === null ? null : thresholds,
    isProxy,
    COLLECT_DEAD_END_LIMITS,
  );
  if (!thresholdsSnapshot.ok) {
    return refusalAt(
      snapshotIsHostile(thresholdsSnapshot.reason) ? 'hostile-input' : 'invalid-thresholds',
      nowIso,
    );
  }
  if (hasPollutingKey(thresholdsSnapshot.value)) {
    return refusalAt('hostile-input', nowIso);
  }
  const resolvedThresholds = readThresholds(thresholdsSnapshot.value);
  if (resolvedThresholds === null) {
    return refusalAt('invalid-thresholds', nowIso);
  }

  let rawAttempts: unknown;
  if (kind === 'batch') {
    const record = inputSnapshot.value;
    if (!isPlainRecord(record)) {
      return refusalAt('invalid-input', nowIso);
    }
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === 'unavailable') {
      if (record['unavailable'] === true) {
        return refusalAt('probe-unavailable', nowIso);
      }
      return refusalAt('invalid-input', nowIso);
    }
    for (const key of keys) {
      if (!INPUT_KEYS.includes(key)) {
        return refusalAt('invalid-input', nowIso);
      }
    }
    if (!keys.includes('attempts')) {
      return refusalAt('invalid-input', nowIso);
    }
    rawAttempts = record['attempts'];
  } else {
    rawAttempts = [inputSnapshot.value];
  }

  if (!Array.isArray(rawAttempts)) {
    return refusalAt('invalid-input', nowIso);
  }
  const attempts: ParsedAttempt[] = [];
  const seenAttemptIds = new Set<string>();
  for (const raw of rawAttempts) {
    if (kind === 'attempt' && !isPlainRecord(raw)) {
      return refusalAt('invalid-input', nowIso);
    }
    const parsed = parseAttempt(raw, nowMs);
    if (!parsed.ok) {
      return refusalAt(parsed.reason, nowIso);
    }
    if (seenAttemptIds.has(parsed.attempt.attemptId)) {
      return refusalAt('malformed-record', nowIso);
    }
    seenAttemptIds.add(parsed.attempt.attemptId);
    attempts.push(parsed.attempt);
  }
  return { ok: true, attempts, thresholds: resolvedThresholds, nowMs };
}

function boundEvidence(entries: readonly string[]): readonly string[] {
  return entries
    .slice(0, EVIDENCE_MAX_ITEMS)
    .map((entry) => entry.slice(0, EVIDENCE_MAX_CHARS));
}

function formatMinutes(minutes: number): string {
  return `${Math.round(minutes * 1000) / 1000}`;
}

/**
 * The collect-dead-ends check: opens the advisory when there are at least
 * `editOnlyRefusalMinCount` refused `edit-only` attempts with no head, or
 * when the oldest collect is strictly over `collectMaxAgeMinutes` old.
 * Never throws; every malformed, hostile or unavailable reading is a typed
 * `unknown` refusal.
 */
export function evaluateCollectDeadEnds(
  input: unknown,
  thresholds: unknown,
  nowIso: string,
  isProxy: IsProxy,
): CollectDeadEndCheckResult {
  const parsed = parseCollectDeadEndInput(input, thresholds, nowIso, isProxy, 'batch');
  if (!parsed.ok) {
    return {
      ok: false,
      status: 'unknown',
      open: false,
      reason: parsed.reason,
      observedAt: parsed.observedAt,
      evidence: [`refusal:${parsed.reason}`],
      editOnlyNoHeadRefusalCount: 0,
      oldestCollectAgeMinutes: null,
      stopEligibleAttemptIds: [],
      suggestedAction: 'none',
    };
  }

  const boundMs = parsed.thresholds.collectMaxAgeMinutes * 60_000;
  let editOnlyNoHeadRefusalCount = 0;
  let oldestCollectMs: number | null = null;
  const stopEligibleAttemptIds: string[] = [];
  for (const attempt of parsed.attempts) {
    if (attempt.mode === 'edit-only' && attempt.refused && !attempt.hasHead) {
      editOnlyNoHeadRefusalCount += 1;
    }
    if (oldestCollectMs === null || attempt.collectMs < oldestCollectMs) {
      oldestCollectMs = attempt.collectMs;
    }
    const ageMs = parsed.nowMs - attempt.collectMs;
    if (attempt.mode === 'edit-only' && !attempt.hasHead && ageMs > boundMs) {
      stopEligibleAttemptIds.push(attempt.attemptId);
    }
  }
  const oldestCollectAgeMinutes =
    oldestCollectMs === null ? null : (parsed.nowMs - oldestCollectMs) / 60_000;
  const open =
    editOnlyNoHeadRefusalCount >= parsed.thresholds.editOnlyRefusalMinCount ||
    (oldestCollectAgeMinutes !== null && oldestCollectAgeMinutes > parsed.thresholds.collectMaxAgeMinutes);

  return {
    ok: true,
    status: open ? 'open' : 'clear',
    open,
    observedAt: nowIso,
    evidence: boundEvidence([
      `edit-only-no-head-refusals:${editOnlyNoHeadRefusalCount}`,
      `min:${parsed.thresholds.editOnlyRefusalMinCount}`,
      ...(oldestCollectAgeMinutes === null
        ? []
        : [`oldest-collect-age-minutes:${formatMinutes(oldestCollectAgeMinutes)}`]),
      `stop-eligible:${stopEligibleAttemptIds.length}`,
    ]),
    editOnlyNoHeadRefusalCount,
    oldestCollectAgeMinutes,
    stopEligibleAttemptIds,
    suggestedAction: open ? 'DA-inspect-host' : 'none',
  };
}

/**
 * The stop-matching predicate for ONE attempt: matches ONLY an `edit-only`
 * attempt with no head whose age is strictly over `collectMaxAgeMinutes`.
 * Age over the bound alone (a full mode, or a head present) is a clear
 * `{ ok: true, matches: false, ageMinutes }`, never a stop. Never throws;
 * every malformed, hostile or invalid reading is a typed refusal.
 */
export function isCollectDeadEndStopMatch(
  input: unknown,
  thresholds: unknown,
  nowIso: string,
  isProxy: IsProxy,
): CollectDeadEndStopMatchResult {
  const parsed = parseCollectDeadEndInput(input, thresholds, nowIso, isProxy, 'attempt');
  if (!parsed.ok) {
    return { ok: false, matches: false, reason: parsed.reason };
  }
  const attempt = parsed.attempts[0];
  const ageMs = parsed.nowMs - attempt.collectMs;
  const ageMinutes = ageMs / 60_000;
  const matches =
    attempt.mode === 'edit-only' && !attempt.hasHead && ageMs > parsed.thresholds.collectMaxAgeMinutes * 60_000;
  return { ok: true, matches, ageMinutes };
}