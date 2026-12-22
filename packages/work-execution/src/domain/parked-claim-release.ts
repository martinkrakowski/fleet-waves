/**
 * The pure decision for when one parked run may release its owned path claim.
 * The untrusted input is read once through `snapshotPlainData` with a required
 * injected proxy detector; every later read uses the frozen copy, and every
 * refusal is a typed `{ releasable: false, reason }`. No clock, no I/O, no
 * Node builtin, and nothing calls this decision yet.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';
import { isCanonicalIso } from './lane-activity-records.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** One day, used when the caller names no threshold. */
export const DEFAULT_PARKED_CLAIM_RELEASE_AFTER_MINUTES = 1440;
const MIN_THRESHOLD_MINUTES = 1;
const MAX_THRESHOLD_MINUTES = 525600;

/**
 * A live journal of one run has over 300 entries of about 15 fields, so both
 * the default array length (1024) and the default node count (4096) are too small.
 */
const SNAPSHOT_LIMITS: Partial<PlainDataLimits> = Object.freeze({
  maxArrayLength: 4096,
  maxNodes: 131072,
});

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export type ParkedClaimReleaseRefusalReason =
  | 'malformed-input'
  | 'invalid-threshold'
  | 'invalid-now-iso'
  | 'no-run'
  | 'foreign-entry'
  | 'not-parked'
  | 'missing-parked-at'
  | 'resume-intent-recorded'
  | 'within-threshold';

export type ParkedClaimReleaseDecision =
  | { readonly releasable: false; readonly reason: ParkedClaimReleaseRefusalReason }
  | {
      readonly releasable: true;
      readonly runId: string;
      readonly parkedAtIso: string;
      readonly elapsedMinutes: number;
    };

function refuse(reason: ParkedClaimReleaseRefusalReason): ParkedClaimReleaseDecision {
  return { releasable: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when any record of the frozen snapshot carries an own prototype-polluting key. */
function hasPollutingKey(value: unknown, depth: number): boolean {
  if (depth > 16) {
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasPollutingKey(item, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  if (!isRecord(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.includes(key) || hasPollutingKey(record[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function readThreshold(record: Record<string, unknown>): number | null {
  const raw = Object.hasOwn(record, 'thresholdMinutes')
    ? record['thresholdMinutes']
    : DEFAULT_PARKED_CLAIM_RELEASE_AFTER_MINUTES;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    return null;
  }
  return raw >= MIN_THRESHOLD_MINUTES && raw <= MAX_THRESHOLD_MINUTES ? raw : null;
}

interface ParkFacts {
  readonly state: LaneRunStateValue | null;
  readonly stopRequested: boolean;
  readonly parkedAtIso: unknown;
  readonly resumeAfterPark: boolean;
  readonly foreign: boolean;
}

function entryNamesForeignRun(entry: Record<string, unknown>, runId: string): boolean {
  const parsed = parseLaneRunKey(entry['key']);
  return parsed !== null && 'runId' in parsed && parsed.runId !== runId;
}

function isForeignEntry(entry: Record<string, unknown>, runId: string): boolean {
  return entry['runId'] !== runId || entryNamesForeignRun(entry, runId);
}

function conductStateOf(entry: Record<string, unknown>): LaneRunStateValue | null {
  return entry['kind'] === 'conduct' && typeof entry['state'] === 'string'
    ? (entry['state'] as LaneRunStateValue)
    : null;
}

function isStopIntent(entry: Record<string, unknown>): boolean {
  return entry['kind'] === 'intent' && (entry['mode'] === 'graceful' || entry['mode'] === 'force');
}

function isResumeIntent(entry: Record<string, unknown>): boolean {
  return entry['kind'] === 'intent' && parseLaneRunKey(entry['key'])?.kind === 'resume';
}

/** One pass over the journal in append order. */
function parkFactsOf(entries: readonly unknown[], runId: string): ParkFacts {
  let state: LaneRunStateValue | null = null;
  let stopRequested = false;
  let parkedAtIso: unknown = null;
  let latestParkIndex = -1;
  let resumeAfterPark = false;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isRecord(entry) || isForeignEntry(entry, runId)) {
      return { state, stopRequested, parkedAtIso, resumeAfterPark, foreign: true };
    }
    const stateNow = conductStateOf(entry);
    if (stateNow !== null) {
      state = stateNow;
      if (stateNow === 'parked') {
        latestParkIndex = index;
        parkedAtIso = entry['recordedAtIso'];
        resumeAfterPark = false;
      }
    }
    if (isStopIntent(entry)) {
      stopRequested = true;
    }
    if (index > latestParkIndex && isResumeIntent(entry)) {
      resumeAfterPark = true;
    }
  }
  return { state, stopRequested, parkedAtIso, resumeAfterPark, foreign: false };
}

function isParkedRun(run: Record<string, unknown>, facts: ParkFacts): boolean {
  if (run['parked'] === null || run['parked'] === undefined) {
    return false;
  }
  return facts.state === 'parked' && !facts.stopRequested;
}

function decideForRun(
  run: Record<string, unknown>,
  runId: string,
  journalEntries: readonly unknown[],
  threshold: number,
  nowIso: string,
): ParkedClaimReleaseDecision {
  const facts = parkFactsOf(journalEntries, runId);
  if (facts.foreign) {
    return refuse('foreign-entry');
  }
  if (!isParkedRun(run, facts)) {
    return refuse('not-parked');
  }
  const parkedAtIso = facts.parkedAtIso;
  if (!isCanonicalIso(parkedAtIso)) {
    return refuse('missing-parked-at');
  }
  const nowMs = Date.parse(nowIso);
  const parkedMs = Date.parse(parkedAtIso);
  if (parkedMs > nowMs) {
    return refuse('missing-parked-at');
  }
  if (facts.resumeAfterPark) {
    return refuse('resume-intent-recorded');
  }
  const elapsedMinutes = Math.floor((nowMs - parkedMs) / 60_000);
  return elapsedMinutes <= threshold
    ? refuse('within-threshold')
    : { releasable: true, runId, parkedAtIso, elapsedMinutes };
}

function decideFromSnapshot(record: Record<string, unknown>): ParkedClaimReleaseDecision {
  const run = record['run'];
  const journalEntries = record['journalEntries'];
  if (!Array.isArray(journalEntries) || (run !== null && run !== undefined && !isRecord(run))) {
    return refuse('malformed-input');
  }
  const threshold = readThreshold(record);
  if (threshold === null) {
    return refuse('invalid-threshold');
  }
  if (!isCanonicalIso(record['nowIso'])) {
    return refuse('invalid-now-iso');
  }
  if (!isRecord(run) || typeof run['runId'] !== 'string' || !LANE_RUN_ID_PATTERN.test(run['runId'])) {
    return refuse('no-run');
  }
  return decideForRun(run, run['runId'], journalEntries, threshold, record['nowIso'] as string);
}

const VALUE_SNAPSHOT_REASONS: readonly string[] = [
  'unsupported-type',
  'non-finite-number',
  'negative-zero',
];

/**
 * `snapshotPlainData` refuses a field whose value is not plain data (such as
 * `undefined`, a function, `NaN` or `Infinity`) before field validation. A
 * leaf refusal at a named field's exact path belongs to that field's own
 * refusal reason; every other snapshot refusal stays `malformed-input`.
 */
function fieldRefusalOf(
  snapshot: Extract<ReturnType<typeof snapshotPlainData>, { ok: false }>,
): ParkedClaimReleaseRefusalReason | null {
  if (!VALUE_SNAPSHOT_REASONS.includes(snapshot.reason)) {
    return null;
  }
  switch (snapshot.path) {
    case 'thresholdMinutes':
      return 'invalid-threshold';
    case 'nowIso':
      return 'invalid-now-iso';
    case 'run':
    case 'run.runId':
      return 'no-run';
    case 'run.parked':
      return 'not-parked';
    default:
      return null;
  }
}

export function decideParkedClaimRelease(input: unknown, isProxy: IsProxy): ParkedClaimReleaseDecision {
  const snap = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return refuse(fieldRefusalOf(snap) ?? 'malformed-input');
  }
  if (!isRecord(snap.value) || hasPollutingKey(snap.value, 0)) {
    return refuse('malformed-input');
  }
  return decideFromSnapshot(snap.value);
}
