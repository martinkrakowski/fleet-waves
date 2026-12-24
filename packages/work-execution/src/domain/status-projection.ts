/**
 * SB2a/SB2b: the status-event and compact snapshot index types, their readers,
 * the status-event reducer and the index freshness check.
 *
 * Untrusted input is decoded ONCE through `snapshotPlainData` with explicit
 * limits; every later read is ordinary property access on the frozen result.
 * Each reader, `reduceStatusEvents` and `checkStatusIndexFreshness` refuse with
 * a typed `{ ok: false, reason }` and never throw.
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

// One chunk of events: an array of at most STATUS_REDUCE_MAX_EVENTS_PER_CHUNK
// records of at most 12 nodes each, so the node bound leaves headroom.
const REDUCE_EVENTS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  maxNodes: 16_384,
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
const FRESHNESS_INPUT_KEYS: readonly string[] = ['index', 'nowMs', 'maxAgeMs', 'expectedRevision'];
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

/** Guard steps 1-2: top-level refusals, then the one snapshot mapped to the outcome table. */
function snapshotOrFail(
  value: unknown,
  isProxy: IsProxy,
  limits: PlainDataLimits,
): { readonly ok: true; readonly value: unknown } | StatusFailure {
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
  return { ok: true, value: snapshot.value };
}

/** Guard steps 1-4: the one boundary decode of a record. */
function decodeRecord(
  value: unknown,
  isProxy: IsProxy,
  limits: PlainDataLimits,
): { readonly ok: true; readonly record: PlainRecord } | StatusFailure {
  const snapshot = snapshotOrFail(value, isProxy, limits);
  if (!snapshot.ok) {
    return snapshot;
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

/**
 * Guard steps 5-8 over an already-decoded event record (the caller decoded the
 * input once through `decodeRecord` or holds a nested record of an outer
 * snapshot); no second `snapshotPlainData` pass.
 */
function parseEventRecord(record: PlainRecord): StatusEventRead {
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
export function readStatusEvent(value: unknown, isProxy: IsProxy): StatusEventRead {
  const decoded = decodeRecord(value, isProxy, EVENT_LIMITS);
  if (!decoded.ok) {
    return decoded;
  }
  return parseEventRecord(decoded.record);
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
  return parseIndexRecord(decoded.record);
}

/** Guard steps 5-8 over an already-decoded index record; no second snapshot pass. */
function parseIndexRecord(record: PlainRecord): StatusSnapshotIndexRead {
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

const EMPTY_INDEX: StatusSnapshotIndex = Object.freeze({
  version: STATUS_PROJECTION_VERSION,
  indexRevision: 0,
  updatedAtMs: 0,
  runs: Object.freeze({}),
  removedRevisions: Object.freeze({}),
});

const UPDATED_FIELD = {
  'state-changed': 'state',
  'round-updated': 'round',
  'base-branch-updated': 'baseBranch',
  'stop-requested': 'stopMode',
  'pr-updated': 'prNumber',
} as const;

type Decision = StatusSnapshotEntry | 'remove' | 'ignore' | 'unknown-run';

/**
 * The revision floor of a run is its entry revision, else its tombstone, else 0;
 * an event applies only above it. `current` and `tombstone` are the run's entry
 * and removal revision, if any.
 */
function decide(
  event: StatusEventRecord,
  current: StatusSnapshotEntry | undefined,
  tombstone: number | undefined,
): Decision {
  if (event.kind === 'run-created') {
    if (current !== undefined || (tombstone !== undefined && event.revision <= tombstone)) {
      return 'ignore';
    }
    return Object.freeze({
      runId: event.runId,
      revision: event.revision,
      updatedAtMs: event.recordedAtMs,
      state: event.state as LaneRunStateValue,
      round: event.round as number,
      tier: event.tier as LaneRunTier,
      baseBranch: event.baseBranch as BaseBranchValue,
      stopMode: null,
      prNumber: null,
    });
  }
  if (event.kind === 'run-removed') {
    return current === undefined || event.revision <= current.revision ? 'ignore' : 'remove';
  }
  if (current === undefined) {
    return tombstone === undefined ? 'unknown-run' : 'ignore';
  }
  if (event.revision <= current.revision) {
    return 'ignore';
  }
  const field = UPDATED_FIELD[event.kind];
  return Object.freeze({
    ...current,
    revision: event.revision,
    updatedAtMs: event.recordedAtMs,
    [field]: event[field],
  } as StatusSnapshotEntry);
}

function applyEvents(
  base: StatusSnapshotIndex,
  events: readonly StatusEventRecord[],
  onApplied?: (position: number) => void,
): StatusReduceResult {
  const runs = new Map(Object.entries(base.runs));
  const removed = new Map(Object.entries(base.removedRevisions));
  let indexRevision = base.indexRevision;
  let updatedAtMs = base.updatedAtMs;
  let applied = 0;
  let ignored = 0;
  for (const [position, event] of events.entries()) {
    const decision = decide(event, runs.get(event.runId), removed.get(event.runId));
    if (decision === 'unknown-run') {
      return fail('malformed');
    }
    if (decision === 'ignore') {
      ignored += 1;
      continue;
    }
    if (indexRevision === Number.MAX_SAFE_INTEGER) {
      return fail('revision-overflow');
    }
    indexRevision += 1;
    applied += 1;
    onApplied?.(position);
    updatedAtMs = Math.max(updatedAtMs, event.recordedAtMs);
    if (decision === 'remove') {
      runs.delete(event.runId);
      removed.set(event.runId, event.revision);
    } else {
      runs.set(event.runId, decision);
      removed.delete(event.runId);
    }
    if (runs.size > STATUS_INDEX_MAX_RUNS || removed.size > STATUS_INDEX_MAX_RUNS) {
      return fail('too-large');
    }
  }
  return {
    ok: true,
    value: Object.freeze({
      version: STATUS_PROJECTION_VERSION,
      indexRevision,
      updatedAtMs,
      runs: Object.freeze(Object.fromEntries(runs)),
      removedRevisions: Object.freeze(Object.fromEntries(removed)),
    }),
    applied,
    ignored,
  };
}

/**
 * Folds one chunk of at most STATUS_REDUCE_MAX_EVENTS_PER_CHUNK events onto `baseIndex`
 * (or the empty index) in array order; callers with more events thread `baseIndex`
 * through successive chunks. Refuses with a typed reason, never throws, and a
 * refusal refuses the whole chunk. `onApplied` is told the position of each event
 * that changes the index; a later refusal still refuses the chunk. Cost is O(R + E),
 * R <= STATUS_INDEX_MAX_RUNS.
 */
export function reduceStatusEvents(
  events: unknown,
  isProxy: IsProxy,
  baseIndex?: unknown,
  onApplied?: (position: number) => void,
): StatusReduceResult {
  let base = EMPTY_INDEX;
  if (baseIndex !== undefined) {
    const read = readStatusSnapshotIndex(baseIndex, isProxy);
    if (!read.ok) {
      return read;
    }
    base = read.value;
  }
  const snapshot = snapshotOrFail(events, isProxy, REDUCE_EVENTS_LIMITS);
  if (!snapshot.ok) {
    return snapshot;
  }
  const list: unknown = snapshot.value;
  if (!Array.isArray(list)) {
    return fail('malformed');
  }
  if (hasPollutingKey(list)) {
    return fail('hostile-input');
  }
  const parsed: StatusEventRecord[] = [];
  for (const raw of list as readonly unknown[]) {
    // The chunk was decoded once above; its elements are frozen plain data, so
    // each element is validated without a second `snapshotPlainData` pass.
    if (!isRecord(raw)) {
      return fail('malformed');
    }
    const read = parseEventRecord(raw);
    if (!read.ok) {
      return read;
    }
    parsed.push(read.value);
  }
  return applyEvents(base, parsed, onApplied);
}

function stale(
  reason: 'invalid-index' | 'invalid-clock' | 'clock-skew' | 'revision-mismatch' | 'age-exceeded',
  indexRevision: number | null,
  indexAgeMs: number | null,
): StatusIndexFreshnessResult {
  return { ok: true, status: 'stale', reason, indexRevision, indexAgeMs };
}

/**
 * Whether `input` (`{ index, nowMs, maxAgeMs, expectedRevision }`, `index` null when
 * absent) holds a fresh index. Refuses a malformed or hostile `input` with a typed
 * reason, never throws; a bad `index` is a stale result, not a refusal. Cost is O(R).
 */
export function checkStatusIndexFreshness(isProxy: IsProxy, input: unknown): StatusIndexFreshnessResult {
  if (typeof isProxy !== 'function') {
    return fail('missing-detector');
  }
  const decoded = decodeRecord(input, isProxy, INDEX_LIMITS);
  if (!decoded.ok) {
    return decoded;
  }
  if (!hasExactKeys(decoded.record, FRESHNESS_INPUT_KEYS)) {
    return fail('malformed');
  }
  const { index, nowMs, maxAgeMs, expectedRevision } = decoded.record;
  if (index === null) {
    return { ok: true, status: 'missing', reason: 'missing', indexRevision: null, indexAgeMs: null };
  }
  // `index` is a nested value of the already-decoded input snapshot, so it is
  // validated without a second `snapshotPlainData` pass.
  const read = isRecord(index) ? parseIndexRecord(index) : fail('malformed');
  if (!read.ok) {
    return stale('invalid-index', null, null);
  }
  const { indexRevision, updatedAtMs } = read.value;
  if (!isSafeIntAtLeast(nowMs, 0) || !isSafeIntAtLeast(maxAgeMs, 0) || !isSafeIntAtLeast(expectedRevision, 0)) {
    return stale('invalid-clock', indexRevision, null);
  }
  if (nowMs < updatedAtMs) {
    return stale('clock-skew', indexRevision, null);
  }
  const indexAgeMs = nowMs - updatedAtMs;
  if (indexRevision !== expectedRevision) {
    return stale('revision-mismatch', indexRevision, indexAgeMs);
  }
  if (indexAgeMs > maxAgeMs) {
    return stale('age-exceeded', indexRevision, indexAgeMs);
  }
  return { ok: true, status: 'fresh', reason: 'fresh', indexRevision, indexAgeMs };
}
