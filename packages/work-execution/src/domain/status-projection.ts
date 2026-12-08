/**
 * SB2a: the status-event and compact snapshot index types and their readers.
 *
 * Untrusted input is decoded ONCE through `snapshotPlainData` with explicit
 * limits; every later read is ordinary property access on the frozen result.
 * Each reader refuses with a typed `{ ok: false, reason }` and never throws.
 * Guard order (first match wins): top-level null/undefined/string/boolean,
 * snapshot, record shape, prototype-polluting keys, `version`, exact keys,
 * field and cross-field checks, secret shape.
 */

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { parseBaseBranch } from './base-branch.js';
import type { BaseBranchValue } from './base-branch.js';
import { LANE_RUN_STOP_KEY_MODES } from './lane-run-keys.js';
import type { LaneRunStopKeyMode } from './lane-run-keys.js';
import { LANE_RUN_ID_PATTERN, LANE_RUN_MAX_ROUND, LANE_RUN_TIERS } from './lane-run-records.js';
import type { LaneRunTier } from './lane-run-records.js';
import { LANE_RUN_STATES } from './value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

export const STATUS_PROJECTION_VERSION = 1 as const;
export const STATUS_INDEX_MAX_RUNS = 4096 as const;
export const STATUS_REDUCE_MAX_EVENTS_PER_CHUNK = 1024 as const;
export const STATUS_EVENT_KINDS = [
  'run-created',
  'state-changed',
  'round-updated',
  'base-branch-updated',
  'stop-requested',
  'pr-updated',
  'run-removed',
] as const;
export type StatusEventKind = (typeof STATUS_EVENT_KINDS)[number];

export type StatusValidationReason =
  | 'missing-detector'
  | 'hostile-input'
  | 'too-large'
  | 'unknown-version'
  | 'secret-shape'
  | 'revision-overflow'
  | 'malformed';

export interface StatusEventRecord {
  readonly version: 1;
  readonly runId: string;
  readonly revision: number;
  readonly recordedAtMs: number;
  readonly kind: StatusEventKind;
  readonly state: LaneRunStateValue | null;
  readonly round: number | null;
  readonly tier: LaneRunTier | null;
  readonly baseBranch: BaseBranchValue | null;
  readonly stopMode: LaneRunStopKeyMode | null;
  readonly prNumber: number | null;
}

export interface StatusSnapshotEntry {
  readonly runId: string;
  readonly revision: number;
  readonly updatedAtMs: number;
  readonly state: LaneRunStateValue;
  readonly round: number;
  readonly tier: LaneRunTier;
  readonly baseBranch: BaseBranchValue;
  readonly stopMode: LaneRunStopKeyMode | null;
  readonly prNumber: number | null;
}

export interface StatusSnapshotIndex {
  readonly version: 1;
  readonly indexRevision: number;
  readonly updatedAtMs: number;
  readonly runs: Readonly<Record<string, StatusSnapshotEntry>>;
  readonly removedRevisions: Readonly<Record<string, number>>;
}

type StatusFailure = { readonly ok: false; readonly reason: StatusValidationReason };

export type StatusEventRead = { readonly ok: true; readonly value: StatusEventRecord } | StatusFailure;
export type StatusSnapshotEntryRead =
  | { readonly ok: true; readonly value: StatusSnapshotEntry }
  | StatusFailure;
export type StatusSnapshotIndexRead =
  | { readonly ok: true; readonly value: StatusSnapshotIndex }
  | StatusFailure;
export type StatusReduceResult =
  | {
      readonly ok: true;
      readonly value: StatusSnapshotIndex;
      readonly applied: number;
      readonly ignored: number;
    }
  | StatusFailure;
export type StatusIndexFreshnessResult =
  | {
      readonly ok: true;
      readonly status: 'fresh' | 'stale' | 'missing';
      readonly reason:
        | 'fresh'
        | 'missing'
        | 'invalid-index'
        | 'invalid-clock'
        | 'clock-skew'
        | 'revision-mismatch'
        | 'age-exceeded';
      readonly indexRevision: number | null;
      readonly indexAgeMs: number | null;
    }
  | StatusFailure;

type PlainRecord = Readonly<Record<string, unknown>>;

const EVENT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 64,
  maxStringLength: 256,
});

// maxKeys equals STATUS_INDEX_MAX_RUNS, so a `runs` or `removedRevisions` record
// over the run bound is refused by the snapshot itself as too-many-keys.
const INDEX_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 6,
  maxKeys: STATUS_INDEX_MAX_RUNS,
  maxArrayLength: 0,
  maxNodes: 131_072,
  maxStringLength: 256,
});

const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const NULLABLE_FIELDS = ['state', 'round', 'tier', 'baseBranch', 'stopMode', 'prNumber'] as const;
type NullableField = (typeof NULLABLE_FIELDS)[number];

const EVENT_KEYS: readonly string[] = [
  'version',
  'runId',
  'revision',
  'recordedAtMs',
  'kind',
  ...NULLABLE_FIELDS,
];
const ENTRY_KEYS: readonly string[] = [
  'runId',
  'revision',
  'updatedAtMs',
  'state',
  'round',
  'tier',
  'baseBranch',
  'stopMode',
  'prNumber',
];
const INDEX_KEYS: readonly string[] = [
  'version',
  'indexRevision',
  'updatedAtMs',
  'runs',
  'removedRevisions',
];

const REQUIRED_BY_KIND: Readonly<Record<StatusEventKind, readonly NullableField[]>> = {
  'run-created': ['state', 'round', 'tier', 'baseBranch'],
  'state-changed': ['state'],
  'round-updated': ['round'],
  'base-branch-updated': ['baseBranch'],
  'stop-requested': ['stopMode'],
  'pr-updated': ['prNumber'],
  'run-removed': [],
};

function isSafeIntAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function isMember<T extends string | number>(list: readonly T[], value: unknown): value is T {
  return list.includes(value as T);
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && LANE_RUN_ID_PATTERN.test(value);
}

const NULLABLE_VALID: Readonly<Record<NullableField, (value: unknown) => boolean>> = {
  state: (value) => isMember(LANE_RUN_STATES, value),
  round: (value) => isSafeIntAtLeast(value, 0) && value <= LANE_RUN_MAX_ROUND,
  tier: (value) => isMember(LANE_RUN_TIERS, value),
  baseBranch: (value) => parseBaseBranch(value) !== undefined,
  stopMode: (value) => isMember(LANE_RUN_STOP_KEY_MODES, value),
  prNumber: (value) => isSafeIntAtLeast(value, 1),
};

function fail(reason: StatusValidationReason): StatusFailure {
  return { ok: false, reason };
}

function isRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPollutingKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (POLLUTING_KEYS.has(key) || hasPollutingKey((value as PlainRecord)[key])) {
      return true;
    }
  }
  return false;
}

function hasExactKeys(record: PlainRecord, keys: readonly string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function hasUnknownVersion(record: PlainRecord): boolean {
  if (!Object.hasOwn(record, 'version')) {
    return false;
  }
  const version = record['version'];
  return typeof version === 'number' && Number.isSafeInteger(version) && version !== STATUS_PROJECTION_VERSION;
}

function isSecretShaped(baseBranch: unknown): boolean {
  return typeof baseBranch === 'string' && containsSecretShape(baseBranch);
}

/** Guard steps 1-4: the one boundary decode, mapped to the outcome table. */
function decodeRecord(
  value: unknown,
  isProxy: IsProxy,
  limits: PlainDataLimits,
): { readonly ok: true; readonly record: PlainRecord } | StatusFailure {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') {
    return fail('malformed');
  }
  const snapshot = snapshotPlainData(value, isProxy, limits);
  if (!snapshot.ok) {
    return fail(
      snapshot.reason === 'too-many-items' ||
        snapshot.reason === 'too-many-keys' ||
        snapshot.reason === 'too-many-nodes'
        ? 'too-large'
        : 'hostile-input',
    );
  }
  if (!isRecord(snapshot.value)) {
    return fail('malformed');
  }
  if (hasPollutingKey(snapshot.value)) {
    return fail('hostile-input');
  }
  return { ok: true, record: snapshot.value };
}

/** Guard steps 6-7 for one entry; the secret scan (step 8) is the caller's. */
function parseEntryFields(record: PlainRecord): StatusSnapshotEntry | undefined {
  if (!hasExactKeys(record, ENTRY_KEYS)) {
    return undefined;
  }
  const { runId, revision, updatedAtMs, state, round, tier, baseBranch, stopMode, prNumber } = record;
  if (
    !isRunId(runId) ||
    !isSafeIntAtLeast(revision, 1) ||
    !isSafeIntAtLeast(updatedAtMs, 0) ||
    !NULLABLE_VALID.state(state) ||
    !NULLABLE_VALID.round(round) ||
    !NULLABLE_VALID.tier(tier) ||
    !NULLABLE_VALID.baseBranch(baseBranch) ||
    (stopMode !== null && !NULLABLE_VALID.stopMode(stopMode)) ||
    (prNumber !== null && !NULLABLE_VALID.prNumber(prNumber))
  ) {
    return undefined;
  }
  return Object.freeze({
    runId,
    revision,
    updatedAtMs,
    state: state as LaneRunStateValue,
    round: round as number,
    tier: tier as LaneRunTier,
    baseBranch: baseBranch as BaseBranchValue,
    stopMode: stopMode as LaneRunStopKeyMode | null,
    prNumber: prNumber as number | null,
  });
}

/** Refuses with a typed reason, never throws; hostile input is `hostile-input`. */
export function readStatusEvent(value: unknown, isProxy: IsProxy): StatusEventRead {
  const decoded = decodeRecord(value, isProxy, EVENT_LIMITS);
  if (!decoded.ok) {
    return decoded;
  }
  const record = decoded.record;
  if (hasUnknownVersion(record)) {
    return fail('unknown-version');
  }
  if (!hasExactKeys(record, EVENT_KEYS)) {
    return fail('malformed');
  }
  const { version, runId, revision, recordedAtMs, kind } = record;
  if (
    version !== STATUS_PROJECTION_VERSION ||
    !isRunId(runId) ||
    !isSafeIntAtLeast(revision, 1) ||
    !isSafeIntAtLeast(recordedAtMs, 0) ||
    !isMember(STATUS_EVENT_KINDS, kind)
  ) {
    return fail('malformed');
  }
  const required = REQUIRED_BY_KIND[kind];
  for (const field of NULLABLE_FIELDS) {
    const valid = required.includes(field) ? NULLABLE_VALID[field](record[field]) : record[field] === null;
    if (!valid) {
      return fail('malformed');
    }
  }
  if (isSecretShaped(record['baseBranch'])) {
    return fail('secret-shape');
  }
  return {
    ok: true,
    value: Object.freeze({
      version: STATUS_PROJECTION_VERSION,
      runId,
      revision,
      recordedAtMs,
      kind,
      state: record['state'] as LaneRunStateValue | null,
      round: record['round'] as number | null,
      tier: record['tier'] as LaneRunTier | null,
      baseBranch: record['baseBranch'] as BaseBranchValue | null,
      stopMode: record['stopMode'] as LaneRunStopKeyMode | null,
      prNumber: record['prNumber'] as number | null,
    }),
  };
}

/** Refuses with a typed reason, never throws; hostile input is `hostile-input`. */
export function readStatusSnapshotEntry(value: unknown, isProxy: IsProxy): StatusSnapshotEntryRead {
  const decoded = decodeRecord(value, isProxy, EVENT_LIMITS);
  if (!decoded.ok) {
    return decoded;
  }
  const entry = parseEntryFields(decoded.record);
  if (entry === undefined) {
    return fail('malformed');
  }
  if (isSecretShaped(entry.baseBranch)) {
    return fail('secret-shape');
  }
  return { ok: true, value: entry };
}

/** Refuses with a typed reason, never throws; cost is O(runs) with runs <= STATUS_INDEX_MAX_RUNS. */
export function readStatusSnapshotIndex(value: unknown, isProxy: IsProxy): StatusSnapshotIndexRead {
  const decoded = decodeRecord(value, isProxy, INDEX_LIMITS);
  if (!decoded.ok) {
    return decoded;
  }
  const record = decoded.record;
  if (hasUnknownVersion(record)) {
    return fail('unknown-version');
  }
  if (!hasExactKeys(record, INDEX_KEYS)) {
    return fail('malformed');
  }
  const { version, indexRevision, updatedAtMs, runs, removedRevisions } = record;
  if (
    version !== STATUS_PROJECTION_VERSION ||
    !isSafeIntAtLeast(indexRevision, 0) ||
    !isSafeIntAtLeast(updatedAtMs, 0) ||
    !isRecord(runs) ||
    !isRecord(removedRevisions)
  ) {
    return fail('malformed');
  }
  const entries: Record<string, StatusSnapshotEntry> = {};
  for (const key of Object.keys(runs)) {
    const raw = runs[key];
    const entry = isRecord(raw) ? parseEntryFields(raw) : undefined;
    if (entry === undefined || entry.runId !== key) {
      return fail('malformed');
    }
    entries[key] = entry;
  }
  const removed: Record<string, number> = {};
  for (const key of Object.keys(removedRevisions)) {
    const revision = removedRevisions[key];
    if (!isRunId(key) || !isSafeIntAtLeast(revision, 0) || Object.hasOwn(entries, key)) {
      return fail('malformed');
    }
    removed[key] = revision;
  }
  for (const key of Object.keys(entries)) {
    if (isSecretShaped(entries[key]?.baseBranch)) {
      return fail('secret-shape');
    }
  }
  return {
    ok: true,
    value: Object.freeze({
      version: STATUS_PROJECTION_VERSION,
      indexRevision,
      updatedAtMs,
      runs: Object.freeze(entries),
      removedRevisions: Object.freeze(removed),
    }),
  };
}
