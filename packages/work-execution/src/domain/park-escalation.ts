/**
 * The first park-escalation slice (CE1): escalating a `fix-no-progress` park
 * to a fix round with mode `commit-pending`, at most once per run. The
 * decision is pure domain data; the transition guard reuses
 * `checkLaneRunResume`'s check order so an escalation can never bypass a stop,
 * a stale revision or a one-way door. Pure: no port, no I/O, no clock; every
 * input is untrusted and read through the shared plain-record readers, so no
 * getter ever runs and every refusal is a typed value.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { LANE_RUN_PARK_REASONS } from './lane-run-records.js';
import { parseParkClass } from './park-class.js';
import {
  PARK_FINDINGS_MAX_COUNT,
  boundedFindingsView,
  copyParkFindings,
  type LaneRunParkFindingView,
} from './park-findings-view.js';
import {
  readBoundedDenseArray,
  readPlainRecordWithOptionalKeys,
  snapshotPlainDataRecord,
} from './plain-record-reads.js';
import { isPlainRecordObject } from './record-schema-version.js';

/** The escalation modes of the first slice; later slices add more (CE3). */
export const PARK_ESCALATION_MODES = ['commit-pending'] as const;
export type ParkEscalationMode = (typeof PARK_ESCALATION_MODES)[number];

/** Cost bound on the history scan: a longer history is refused, never scanned. */
export const PARK_ESCALATION_HISTORY_MAX = 256;

/** The observed fact that justifies an escalation: tracked files changed since the attempt's head. */
export interface DirtyWorktreeFact {
  readonly trackedFilesChanged: number;
  /**
   * Optional: the checked-out HEAD differs from the attempt's recorded head
   * commit. Absent means unknown (treated as `false`).
   */
  readonly headAdvanced?: boolean;
}

/** Why the run stays parked instead of escalating. */
export const PARK_ESCALATION_STAY_REASONS = [
  'malformed-parked-record',
  'malformed-history',
  'history-too-long',
  'missing-dirty-worktree-fact',
  'malformed-dirty-worktree-fact',
  'worktree-clean',
  'head-advanced',
  'park-reason-not-escalatable',
  'already-escalated',
] as const;
export type ParkEscalationStayReason = (typeof PARK_ESCALATION_STAY_REASONS)[number];

export type ParkEscalationDecision =
  | { readonly kind: 'escalate'; readonly mode: ParkEscalationMode }
  | { readonly kind: 'stay-parked'; readonly reason: ParkEscalationStayReason };

/** The mode of an escalation to the configured escalation seat (R7a); `PARK_ESCALATION_MODES` is unchanged. */
export const SEAT_ESCALATION_MODE = 'escalation-seat' as const;

/** The park reasons that may escalate to the escalation seat. `one-way-door` is never among them. */
export const SEAT_ESCALATION_ELIGIBLE_REASONS = ['blocker-after-round-2', 'fix-no-progress', 'seat-plan-exhausted'] as const;

/** Why a seat escalation stays parked; separate from `PARK_ESCALATION_STAY_REASONS` so CE1 callers keep compiling. */
export const SEAT_ESCALATION_STAY_REASONS = [
  'malformed-parked-record',
  'malformed-history',
  'history-too-long',
  'park-reason-not-escalatable',
  'already-escalated',
  'escalation-seat-equals-reviewer',
] as const;
export type SeatEscalationStayReason = (typeof SEAT_ESCALATION_STAY_REASONS)[number];

export type SeatEscalationDecision =
  | {
      readonly kind: 'escalate';
      readonly mode: typeof SEAT_ESCALATION_MODE;
      readonly seat: string;
      readonly freshSession: true;
      readonly findings: readonly LaneRunParkFindingView[];
    }
  | { readonly kind: 'stay-parked'; readonly reason: SeatEscalationStayReason };

/**
 * Whether one journal history entry records an escalation: any `park-escalated`
 * fact (whatever its `mode` or `detail`) or a `commit-pending` /
 * `escalation-seat` mode. An escalation of either kind is final, once per run.
 */
function isParkEscalationMarker(entry: Readonly<Record<string, unknown>>): boolean {
  return entry.reasonCode === 'park-escalated' || entry.mode === 'commit-pending' || entry.mode === SEAT_ESCALATION_MODE;
}

const STAY_MALFORMED_PARKED: ParkEscalationDecision = { kind: 'stay-parked', reason: 'malformed-parked-record' };
const STAY_MALFORMED_HISTORY: ParkEscalationDecision = { kind: 'stay-parked', reason: 'malformed-history' };
const STAY_MALFORMED_DIRTY: ParkEscalationDecision = { kind: 'stay-parked', reason: 'malformed-dirty-worktree-fact' };

/**
 * Reads findings[i] only through its own property descriptor: a hole or an
 * accessor (getter/setter) is refused, so no array element getter ever runs.
 */
function readFindingsElement(findings: readonly unknown[], index: number): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const descriptor = Object.getOwnPropertyDescriptor(findings, index);
  if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
    return { ok: false };
  }
  return { ok: true, value: descriptor.value };
}

/**
 * Validates the optional `findings` key's shape: absent, null, or a bounded
 * array whose every element is read through its own descriptor and must be a
 * plain record. A hole or an accessor element refuses the whole record.
 */
function validateFindingsShape(findings: unknown): boolean {
  if (findings === undefined || findings === null) {
    return true;
  }
  if (!Array.isArray(findings) || findings.length > PARK_FINDINGS_MAX_COUNT) {
    return false;
  }
  for (let i = 0; i < findings.length; i += 1) {
    const element = readFindingsElement(findings, i);
    if (!element.ok || !isPlainRecordObject(element.value)) {
      return false;
    }
  }
  return true;
}

/**
 * The pure park-escalation decision (CE1). Checks in this order: the parked
 * record's shape, `class` and `reason`, then the run's journal history (an
 * earlier `commit-pending` escalation is final — once per run), then the
 * observed dirty-worktree fact. `fix-no-progress` is the only escalatable
 * park reason. The history walk is `readBoundedDenseArray` at
 * `PARK_ESCALATION_HISTORY_MAX`: an `O(1)` length check refuses a longer
 * history before any element is read, and the bounded reader then refuses a
 * subclass, a hole, an accessor, a symbol key or an extra own key in `O(K)`
 * own keys plus `O(cap)` descriptor checks. Total: any throw (a hostile
 * Proxy trap) reads as `malformed-parked-record`.
 */
export function decideParkEscalation(parked: unknown, history: unknown, dirtyWorktree?: unknown): ParkEscalationDecision {
  try {
    const parkedRecord = readPlainRecordWithOptionalKeys(
      parked,
      ['reason', 'qualifier', 'parkedFrom', 'questionId'],
      ['findings', 'class'],
    );
    if (parkedRecord === null) {
      return STAY_MALFORMED_PARKED;
    }
    const reason = parkedRecord.reason;
    if (typeof reason !== 'string' || !(LANE_RUN_PARK_REASONS as readonly string[]).includes(reason)) {
      return STAY_MALFORMED_PARKED;
    }
    if (!validateFindingsShape(parkedRecord.findings)) {
      return STAY_MALFORMED_PARKED;
    }
    // Optional `class`: absent is the pre-PT1a shape; a present value that is
    // not a declared park class is malformed. `parseParkClass` is a fixed-list
    // membership test, so this check is O(1) and never runs a getter (the
    // value was copied from the record's own data descriptor).
    if (parkedRecord.class !== undefined && parseParkClass(parkedRecord.class) === undefined) {
      return STAY_MALFORMED_PARKED;
    }
    if (reason !== 'fix-no-progress') {
      return { kind: 'stay-parked', reason: 'park-reason-not-escalatable' };
    }
    // O(1) shape and cap gates. They stay ahead of `readBoundedDenseArray` so
    // a history longer than the cap is `history-too-long` (one `.length` read,
    // no element scan) rather than the bounded reader's generic null.
    if (!Array.isArray(history)) {
      return STAY_MALFORMED_HISTORY;
    }
    if (history.length > PARK_ESCALATION_HISTORY_MAX) {
      return { kind: 'stay-parked', reason: 'history-too-long' };
    }
    // The bounded reader refuses a subclassed array, a hole, an accessor
    // element, a non-enumerable index, a symbol key and an extra own key
    // (`01`, `__proto__`) without running a getter. Cost: O(K) own keys, then
    // O(cap) descriptor checks, cap = PARK_ESCALATION_HISTORY_MAX.
    const bounded = readBoundedDenseArray(history, PARK_ESCALATION_HISTORY_MAX);
    if (bounded === null) {
      return STAY_MALFORMED_HISTORY;
    }
    // Validate EVERY entry before looking for the marker, so a malformed later
    // entry is never skipped behind an earlier escalation marker. Each
    // snapshot is O(keys of that entry); the entry count is at most the cap.
    const snapshots: NonNullable<ReturnType<typeof snapshotPlainDataRecord>>[] = [];
    for (const entry of bounded.array) {
      const snapshot = snapshotPlainDataRecord(entry);
      if (snapshot === null) {
        return STAY_MALFORMED_HISTORY;
      }
      // An entry with no own enumerable data (e.g. a null-prototype empty
      // record) carries no journal content and is malformed, so it can never
      // be skipped behind an earlier marker.
      if (Object.keys(snapshot).length === 0) {
        return STAY_MALFORMED_HISTORY;
      }
      snapshots.push(snapshot);
    }
    if (snapshots.some(isParkEscalationMarker)) {
      return { kind: 'stay-parked', reason: 'already-escalated' };
    }
    if (dirtyWorktree === undefined || dirtyWorktree === null) {
      return { kind: 'stay-parked', reason: 'missing-dirty-worktree-fact' };
    }
    const fact = readPlainRecordWithOptionalKeys(dirtyWorktree, ['trackedFilesChanged'], ['headAdvanced']);
    if (fact === null) {
      return STAY_MALFORMED_DIRTY;
    }
    const trackedFilesChanged = fact.trackedFilesChanged;
    if (typeof trackedFilesChanged !== 'number' || !Number.isSafeInteger(trackedFilesChanged) || trackedFilesChanged < 0) {
      return STAY_MALFORMED_DIRTY;
    }
    // Optional `headAdvanced`: absent means unknown (treated as `false`). A
    // present key that is not a boolean is malformed — presence is an own-key
    // test, not an `undefined` comparison, because `readPlainRecordWithOptionalKeys`
    // copies an enumerable accessor's value as `undefined` without invoking it:
    // an own `headAdvanced: undefined` must be refused, never read as absent.
    if (Object.hasOwn(fact, 'headAdvanced') && typeof fact.headAdvanced !== 'boolean') {
      return STAY_MALFORMED_DIRTY;
    }
    const headAdvanced = fact.headAdvanced;
    if (trackedFilesChanged === 0) {
      // A clean worktree is only "nothing to do" when the head has not moved.
      // A clean worktree whose HEAD advanced past the attempt's recorded head
      // commit is a distinct typed reason (CE2): the work landed as commits.
      if (headAdvanced === true) {
        return { kind: 'stay-parked', reason: 'head-advanced' };
      }
      return { kind: 'stay-parked', reason: 'worktree-clean' };
    }
    return { kind: 'escalate', mode: 'commit-pending' };
  } catch {
    return STAY_MALFORMED_PARKED;
  }
}

const STAY_SEAT_MALFORMED_PARKED: SeatEscalationDecision = { kind: 'stay-parked', reason: 'malformed-parked-record' };
const STAY_SEAT_MALFORMED_HISTORY: SeatEscalationDecision = { kind: 'stay-parked', reason: 'malformed-history' };
const STAY_SEAT_NOT_ESCALATABLE: SeatEscalationDecision = { kind: 'stay-parked', reason: 'park-reason-not-escalatable' };

/** Bounds of the single snapshot read: O(maxNodes), one enumeration per record. */
const SEAT_ESCALATION_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: PARK_ESCALATION_HISTORY_MAX,
  maxNodes: 8192,
});

const SEAT_INPUT_KEYS: readonly string[] = ['parked', 'history', 'round', 'escalationSeat', 'reviewerModel'];
const SEAT_PARKED_REQUIRED_KEYS: readonly string[] = ['reason', 'qualifier', 'parkedFrom', 'questionId'];
const SEAT_PARKED_OPTIONAL_KEYS: readonly string[] = ['findings', 'class'];
const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

type SnapshotRecord = Readonly<Record<string, unknown>>;

/** A record read from the snapshot: a non-array object (the snapshot copies records onto a null prototype). */
function isSnapshotRecord(value: unknown): value is SnapshotRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPollutingKey(record: SnapshotRecord): boolean {
  return Object.keys(record).some((key) => PROTOTYPE_POLLUTING_KEYS.includes(key));
}

function isStringOrNull(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

/** The parked record when it is exactly the declared shape, else `null`. Reads only snapshot data. */
function readSeatParked(parked: unknown): SnapshotRecord | null {
  if (!isSnapshotRecord(parked)) {
    return null;
  }
  const keys = Object.keys(parked);
  const allowed = [...SEAT_PARKED_REQUIRED_KEYS, ...SEAT_PARKED_OPTIONAL_KEYS];
  if (!keys.every((key) => allowed.includes(key)) || !SEAT_PARKED_REQUIRED_KEYS.every((key) => Object.hasOwn(parked, key))) {
    return null;
  }
  if (typeof parked.reason !== 'string' || !(LANE_RUN_PARK_REASONS as readonly string[]).includes(parked.reason)) {
    return null;
  }
  if (!isStringOrNull(parked.qualifier) || typeof parked.parkedFrom !== 'string' || !isStringOrNull(parked.questionId)) {
    return null;
  }
  const findings = parked.findings;
  if (findings !== undefined && findings !== null) {
    if (!Array.isArray(findings) || findings.length > PARK_FINDINGS_MAX_COUNT) {
      return null;
    }
    for (const finding of findings as readonly unknown[]) {
      if (!isSnapshotRecord(finding) || hasPollutingKey(finding)) {
        return null;
      }
    }
  }
  if (Object.hasOwn(parked, 'class') && parseParkClass(parked.class) === undefined) {
    return null;
  }
  return parked;
}

/**
 * The pure seat-escalation decision (R7a): whether a park may escalate to the
 * configured `escalationSeat` in a fresh session. It decides domain
 * eligibility only. `history` is supplied by the caller and this function does
 * NOT prove the stop, stale-revision or one-way-door guard: R7b must route
 * every seat escalation through `checkParkEscalation`.
 *
 * `input` is `{ parked, history, round, escalationSeat?, reviewerModel? }` and
 * is read ONCE through `snapshotPlainData`, so no getter or Proxy trap ever
 * runs and every later read is of the frozen copy. Every refusal is a typed
 * `stay-parked` value; the function never throws:
 * - a snapshot refusal on a `history` path is `malformed-history`
 *   (`history-too-long` for `too-many-items`), any other refusal (null or
 *   undefined input, a Proxy, a getter, a sparse `parked.findings`, an own
 *   key set to `undefined`, a wrong shape) is `malformed-parked-record`;
 * - checks run in order: parked shape, feature off (`escalationSeat` absent
 *   or `null`: `park-reason-not-escalatable`), seat and reviewer model types,
 *   seat equals reviewer, `round >= 2`, eligible reason, then `history`
 *   (every entry validated before the escalation marker search).
 *
 * Cost: `O(maxNodes)`, bounded by the snapshot limits (depth 8, 32 keys, at
 * most `PARK_ESCALATION_HISTORY_MAX` items, 8192 nodes).
 */
export function decideSeatEscalation(input: unknown, isProxy: IsProxy): SeatEscalationDecision {
  try {
    const snapshot = snapshotPlainData(input, isProxy, SEAT_ESCALATION_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      const path = snapshot.path;
      if (path !== null && (path === 'history' || path.startsWith('history.') || path.startsWith('history['))) {
        return snapshot.reason === 'too-many-items' && path === 'history'
          ? { kind: 'stay-parked', reason: 'history-too-long' }
          : STAY_SEAT_MALFORMED_HISTORY;
      }
      return STAY_SEAT_MALFORMED_PARKED;
    }
    const root = snapshot.value;
    if (!isSnapshotRecord(root) || !Object.keys(root).every((key) => SEAT_INPUT_KEYS.includes(key))) {
      return STAY_SEAT_MALFORMED_PARKED;
    }
    const parked = readSeatParked(root.parked);
    if (parked === null) {
      return STAY_SEAT_MALFORMED_PARKED;
    }
    const escalationSeat = root.escalationSeat;
    if (escalationSeat === undefined || escalationSeat === null) {
      return STAY_SEAT_NOT_ESCALATABLE;
    }
    const reviewerModel = root.reviewerModel;
    if (
      typeof escalationSeat !== 'string' ||
      escalationSeat.trim().length === 0 ||
      !(reviewerModel === undefined || reviewerModel === null || typeof reviewerModel === 'string')
    ) {
      return STAY_SEAT_MALFORMED_PARKED;
    }
    if (typeof reviewerModel === 'string' && escalationSeat.trim().toLowerCase() === reviewerModel.trim().toLowerCase()) {
      return { kind: 'stay-parked', reason: 'escalation-seat-equals-reviewer' };
    }
    const round = root.round;
    if (typeof round !== 'number' || !Number.isSafeInteger(round) || round < 0) {
      return STAY_SEAT_MALFORMED_PARKED;
    }
    if (round < 2) {
      return STAY_SEAT_NOT_ESCALATABLE;
    }
    if (!(SEAT_ESCALATION_ELIGIBLE_REASONS as readonly unknown[]).includes(parked.reason)) {
      return STAY_SEAT_NOT_ESCALATABLE;
    }
    const history = root.history;
    if (!Array.isArray(history)) {
      return STAY_SEAT_MALFORMED_HISTORY;
    }
    if (history.length > PARK_ESCALATION_HISTORY_MAX) {
      return { kind: 'stay-parked', reason: 'history-too-long' };
    }
    const entries = history as readonly unknown[];
    for (const entry of entries) {
      if (!isSnapshotRecord(entry) || Object.keys(entry).length === 0 || hasPollutingKey(entry)) {
        return STAY_SEAT_MALFORMED_HISTORY;
      }
    }
    if ((entries as readonly SnapshotRecord[]).some(isParkEscalationMarker)) {
      return { kind: 'stay-parked', reason: 'already-escalated' };
    }
    const findings = Object.freeze(
      copyParkFindings(
        boundedFindingsView(parked.findings as Parameters<typeof boundedFindingsView>[0]),
      ) ?? [],
    );
    return {
      kind: 'escalate',
      mode: SEAT_ESCALATION_MODE,
      seat: escalationSeat.trim(),
      freshSession: true,
      findings,
    };
  } catch {
    return STAY_SEAT_MALFORMED_PARKED;
  }
}
