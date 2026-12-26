/**
 * PT1a (SN2/SN3): the runs the conductor holds for longer than the stall
 * threshold — parked runs via the SN1 park rules, non-parked runs a driver is
 * not adopting via `driver-not-adopting` — derived from the run records and
 * their keyed journals by the SN1 rule set (`detectStalls`), never by a
 * second threshold check. The conductor pass raises one attention item per
 * stalled run, keyed `stall:<runId>`, and `conductor status --stalled` lists
 * the same views. Pure: no I/O and no clock (`nowIso` comes in); ids, codes
 * and counts only, never a finding text or a path. Total: never throws.
 *
 * `blockedReservationStallsOf` derives the held capacity reservations no run
 * lists past the same threshold. Its input is read once through
 * `snapshotPlainData`.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataRefusalReason } from '@fleet/shared';

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from './lane-run-journal.js';
import { isCanonicalIso } from './lane-activity-records.js';
import { parkClassOf } from './park-class.js';
import type { LaneRunParkClass } from './park-class.js';
import { DEFAULT_STALL_THRESHOLDS, detectStalls } from './stall-rules.js';
import type { StallRun } from './stall-rules.js';
import type { LaneRunPreMergeHold } from './lane-run-transitions.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** The attention kind every stall item carries. */
export const STALL_ATTENTION_KIND = 'conductor-stall';

/** The stable key of one run's stall item. */
export function stallAttentionKey(runId: string): string {
  return 'stall:' + runId;
}

/** One stalled run: ids, the park class and the park age in whole minutes. */
export interface StalledRunView {
  readonly runId: string;
  /** `stall:<runId>`. */
  readonly key: string;
  readonly workOrderId: string;
  readonly parkClass: LaneRunParkClass;
  readonly ageMinutes: number;
  readonly parkedAtIso: string;
}

/** One non-parked stalled run: ids, the journal state and the idle age in whole minutes. */
export interface IdleStallView {
  readonly runId: string;
  /** `stall:<runId>`. */
  readonly key: string;
  readonly workOrderId: string;
  readonly state: LaneRunStateValue;
  readonly ageMinutes: number;
  readonly lastAdvancedAtIso: string;
}

/** When the run's current park began: the recorded time of its latest `parked` conduct entry, else null. */
export function parkedAtIsoOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let parkedAt: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state === 'parked') {
      parkedAt = entry.recordedAtIso;
    }
  }
  return parkedAt;
}

/** When the run last advanced: the recorded time of its latest journal entry of any kind, else null. */
export function lastAdvancedAtIsoOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let lastAdvanced: string | null = null;
  for (const entry of entries) {
    if (entry.runId === runId) {
      lastAdvanced = entry.recordedAtIso;
    }
  }
  return lastAdvanced;
}

/**
 * Whether a run's long idle wait is legitimate and must not page: the
 * conductor polling the forge (`watching-ci`), a Tier 2 run holding for the
 * pre-merge review (`awaiting-premerge`, or `merging` with an open `premerge`
 * intent), or a `merging` run sat in the merge train (an open
 * `merge-enqueue` intent). Everything else is a stuck run and stays visible.
 * Never reads the clock; a malformed run id reads as `ready` and is false.
 * Never throws.
 */
export function isLegitimateIdleWait(record: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[]): boolean {
  const state = laneRunJournalState(entries, record.runId);
  const pending = laneRunJournalPendingIntent(entries, record.runId);
  if (state === 'watching-ci') {
    return true;
  }
  if (record.tier === 2 && isPreMergeHold(state)) {
    if (state === 'awaiting-premerge' || pending?.step === 'premerge') {
      return true;
    }
  }
  if (state === 'merging' && pending?.step === 'merge-enqueue') {
    return true;
  }
  return false;
}

/** The two conduct states of the pre-merge hold. */
function isPreMergeHold(state: string): state is LaneRunPreMergeHold {
  return state === 'awaiting-premerge' || state === 'merging';
}

/** The oldest-first order: larger age first, then run id bytewise. */
function compareViews(a: StalledRunView | IdleStallView, b: StalledRunView | IdleStallView): number {
  if (a.ageMinutes !== b.ageMinutes) {
    return a.ageMinutes > b.ageMinutes ? -1 : 1;
  }
  if (a.runId === b.runId) {
    return 0;
  }
  return a.runId < b.runId ? -1 : 1;
}

/**
 * The stalled runs at `nowIso`: every parked run the journal projects as
 * `parked` for more than `stallAfterMinutes`, as the SN1 `unowned-park` rule
 * (no PR) or its `owned-park` sibling (a PR is open) decides, plus every
 * non-parked, non-terminal run the `driver-not-adopting` rule finds past the
 * same operator threshold, unless it is a legitimate long wait
 * (`isLegitimateIdleWait`). A parked run without a usable park time is left
 * out (unknown stays unknown; SN1 names the missing field), and a non-parked
 * run with no usable last-advanced time never appears.
 */
export function stalledRunsOf(input: {
  readonly records: readonly LaneRunRecord[];
  readonly journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly stallAfterMinutes: number;
  readonly nowIso: string;
}): (StalledRunView | IdleStallView)[] {
  try {
    const byId = new Map<string, LaneRunRecord>();
    const runs: StallRun[] = [];
    for (const record of input.records) {
      const entries = input.journals.get(record.runId) ?? [];
      const state = laneRunJournalState(entries, record.runId);
      if (record.parked !== null && state === 'parked') {
        byId.set(record.runId, record);
        const parkedAtIso = parkedAtIsoOf(entries, record.runId);
        runs.push({
          id: record.runId,
          state: 'parked',
          ...(parkedAtIso === null ? {} : { parkedAtIso }),
          ...(record.prNumber === null ? {} : { prNumber: record.prNumber }),
          handOwned: false,
        });
        continue;
      }
      if (
        record.parked === null &&
        state !== 'parked' &&
        state !== 'merged' &&
        state !== 'stopped'
      ) {
        const lastAdvancedAtIso = lastAdvancedAtIsoOf(entries, record.runId);
        if (
          lastAdvancedAtIso !== null &&
          isCanonicalIso(lastAdvancedAtIso) &&
          !isLegitimateIdleWait(record, entries)
        ) {
          byId.set(record.runId, record);
          runs.push({
            id: record.runId,
            state,
            lastAdvancedAtIso,
            handOwned: false,
          });
        }
      }
    }
    if (runs.length === 0) {
      return [];
    }
    // `unadvancedMinutes` defaults to 15 (`DEFAULT_STALL_THRESHOLDS`, `stall-rules.ts` lines 96-98)
    // and `driver-not-adopting` compares against it (`stall-rules.ts` line 508). The conductor's
    // operator threshold is the `stallAfterMinutes` argument, already used for parks, and it is
    // `policy.daemon.stallAfterMinutes`. Leaving 15 would list a non-park run inside a window that
    // policy tells the parked view to ignore. The rule body and the default stay unchanged.
    const findings = detectStalls(
      { runs, driverLease: { present: true } },
      { ...DEFAULT_STALL_THRESHOLDS, parkedMinutes: input.stallAfterMinutes, unadvancedMinutes: input.stallAfterMinutes },
      input.nowIso,
    );
    const views: (StalledRunView | IdleStallView)[] = [];
    for (const finding of findings) {
      const runId =
        finding.rule === 'unowned-park' ||
        finding.rule === 'owned-park' ||
        finding.rule === 'driver-not-adopting'
          ? finding.subjectIds[0]
          : undefined;
      const record = runId === undefined ? undefined : byId.get(runId);
      const minutes = finding.evidence.minutes;
      if (finding.rule === 'driver-not-adopting') {
        const lastAdvancedAtIso = finding.evidence.lastAdvancedAtIso;
        if (
          runId === undefined ||
          record === undefined ||
          typeof minutes !== 'number' ||
          typeof lastAdvancedAtIso !== 'string'
        ) {
          continue;
        }
        views.push({
          runId,
          key: stallAttentionKey(runId),
          workOrderId: record.workOrderId,
          state: laneRunJournalState(input.journals.get(runId) ?? [], runId),
          ageMinutes: minutes,
          lastAdvancedAtIso,
        });
        continue;
      }
      const parkedAtIso = finding.evidence.parkedAtIso;
      if (
        runId === undefined ||
        record === undefined ||
        typeof minutes !== 'number' ||
        typeof parkedAtIso !== 'string'
      ) {
        continue;
      }
      views.push({
        runId,
        key: stallAttentionKey(runId),
        workOrderId: record.workOrderId,
        parkClass: parkClassOf(record.parked),
        ageMinutes: minutes,
        parkedAtIso,
      });
    }
    return views.sort(compareViews);
  } catch {
    return [];
  }
}

/** The attention kind of a held reservation no run lists. */
export const RESERVATION_STALL_ATTENTION_KIND = 'reservation-stall';

export const RESERVATION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: 1000,
  maxNodes: 35_000,
  maxStringLength: 1024,
});

export const RUN_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 1000,
  maxNodes: 100_000,
  maxStringLength: 4096,
});

/** One held reservation past the threshold that no run lists. */
export interface BlockedReservationStall {
  readonly reservationId: string;
  readonly slotIndex: number;
  readonly attemptId: string;
  readonly blockedMinutes: number;
  readonly reservedAtIso: string;
  readonly workOrderId: string | null;
}

export type BlockedReservationStallsRefusalReason = 'invalid-clock' | 'invalid-input' | 'too-large' | 'hostile';

export type BlockedReservationStallsResult =
  | {
      readonly outcome: 'listed';
      readonly stalls: readonly BlockedReservationStall[];
      readonly unknownIds: readonly string[];
    }
  | { readonly outcome: 'refused'; readonly reason: BlockedReservationStallsRefusalReason };

export type NarrowRunsForReservationsResult =
  | {
      readonly outcome: 'narrowed';
      readonly reservations: readonly unknown[];
      readonly runs: readonly { readonly attemptIds: readonly string[] }[];
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-input' | 'too-large' | 'hostile' };

type InputRefusalReason = 'invalid-input' | 'too-large' | 'hostile';

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: InputRefusalReason };

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ATTEMPT_IDS_PER_RUN = 64;
const MAX_SLOT_INDEX = 100_000;
const MAX_THRESHOLD_MINUTES = 1440;

function mapSnapshotRefusal(reason: PlainDataRefusalReason): InputRefusalReason {
  switch (reason) {
    case 'not-plain':
    case 'unsupported-type':
    case 'non-finite-number':
    case 'negative-zero':
    case 'invalid-limits':
      return 'invalid-input';
    case 'too-many-items':
    case 'too-many-nodes':
    case 'too-many-keys':
    case 'too-deep':
    case 'too-long':
      return 'too-large';
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'sparse-array':
    case 'cycle':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
      return 'hostile';
  }
}

function snapshotList(value: unknown, isProxy: IsProxy, limits: PlainDataLimits): Checked<readonly unknown[]> {
  const snapshot = snapshotPlainData(value, isProxy, limits);
  if (!snapshot.ok) {
    return { ok: false, reason: mapSnapshotRefusal(snapshot.reason) };
  }
  return Array.isArray(snapshot.value)
    ? { ok: true, value: snapshot.value as readonly unknown[] }
    : { ok: false, reason: 'invalid-input' };
}

function isObjectEntry(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_PATTERN.test(value) && !RESERVED_KEYS.has(value);
}

function heldAttemptIdsOf(reservations: readonly unknown[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of reservations) {
    if (isObjectEntry(entry) && typeof entry['attemptId'] === 'string') {
      ids.add(entry['attemptId']);
    }
  }
  return ids;
}

function matchedAttemptIdsOf(runs: readonly unknown[], wanted: ReadonlySet<string>): ReadonlySet<string> {
  const matched = new Set<string>();
  for (const run of runs) {
    const attemptIds = isObjectEntry(run) ? run['attemptIds'] : undefined;
    if (!Array.isArray(attemptIds)) {
      continue;
    }
    for (const id of attemptIds as readonly unknown[]) {
      if (typeof id === 'string' && wanted.has(id)) {
        matched.add(id);
      }
    }
  }
  return matched;
}

/**
 * Cuts the stored runs down to the attempt ids a reservation names, so any
 * number of stored runs stays inside the snapshot bounds of
 * `blockedReservationStallsOf`. `reservations` is read once through
 * `snapshotPlainData`; `runs` is the run store's own list. Never throws.
 */
export function narrowRunsForReservations(
  reservations: unknown,
  runs: readonly Pick<LaneRunRecord, 'attemptIds'>[],
  isProxy: IsProxy = () => false,
): NarrowRunsForReservationsResult {
  try {
    const held = snapshotList(reservations, isProxy, RESERVATION_SNAPSHOT_LIMITS);
    if (!held.ok) {
      return { outcome: 'refused', reason: held.reason };
    }
    if (!Array.isArray(runs)) {
      return { outcome: 'refused', reason: 'invalid-input' };
    }
    const matched = matchedAttemptIdsOf(runs, heldAttemptIdsOf(held.value));
    return {
      outcome: 'narrowed',
      reservations: held.value,
      runs: [...matched].map((attemptId) => ({ attemptIds: [attemptId] })),
    };
  } catch {
    return { outcome: 'refused', reason: 'hostile' };
  }
}

function runAttemptIdsOf(runs: readonly unknown[]): Checked<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const run of runs) {
    const attemptIds = isObjectEntry(run) ? run['attemptIds'] : undefined;
    if (!Array.isArray(attemptIds)) {
      return { ok: false, reason: 'hostile' };
    }
    if (attemptIds.length > MAX_ATTEMPT_IDS_PER_RUN) {
      return { ok: false, reason: 'too-large' };
    }
    for (const id of attemptIds as readonly unknown[]) {
      if (typeof id === 'string') {
        ids.add(id);
      }
    }
  }
  return { ok: true, value: ids };
}

interface ReservationClock {
  readonly nowMs: number;
  readonly thresholdMs: number;
}

/** One reservation's verdict: a stall, unknown, or neither (null). */
function judgeReservation(
  reservationId: string,
  entry: Readonly<Record<string, unknown>>,
  runAttempts: ReadonlySet<string>,
  clock: ReservationClock,
): BlockedReservationStall | 'unknown' | null {
  const { held, releasedAtIso, slotIndex, attemptId, reservedAtIso, workOrderId } = entry;
  if (held === false) {
    return null;
  }
  if (held !== true || (releasedAtIso !== null && releasedAtIso !== undefined) || !isSlotIndex(slotIndex)) {
    return 'unknown';
  }
  if (!isSlug(attemptId) || !isCanonicalIso(reservedAtIso)) {
    return 'unknown';
  }
  const blockedMs = clock.nowMs - Date.parse(reservedAtIso);
  if (runAttempts.has(attemptId) || blockedMs <= clock.thresholdMs) {
    return null;
  }
  return {
    reservationId,
    slotIndex,
    attemptId,
    blockedMinutes: Math.floor(blockedMs / 60_000),
    reservedAtIso,
    workOrderId: isSlug(workOrderId) ? workOrderId : null,
  };
}

function isSlotIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SLOT_INDEX;
}

function isThresholdMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_THRESHOLD_MINUTES;
}

function compareIds(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** The reservations carrying a usable id, and the ids more than one of them carries. */
function reservationsById(reservations: readonly unknown[]): {
  readonly byId: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly duplicates: ReadonlySet<string>;
} {
  const byId = new Map<string, Readonly<Record<string, unknown>>>();
  const duplicates = new Set<string>();
  for (const entry of reservations) {
    if (!isObjectEntry(entry)) {
      continue;
    }
    const id = entry['id'];
    if (!isSlug(id)) {
      continue;
    }
    if (byId.has(id)) {
      duplicates.add(id);
    }
    byId.set(id, entry);
  }
  return { byId, duplicates };
}

function judgeReservations(
  reservations: readonly unknown[],
  runAttempts: ReadonlySet<string>,
  clock: ReservationClock,
): BlockedReservationStallsResult {
  const { byId, duplicates } = reservationsById(reservations);
  const stalls: BlockedReservationStall[] = [];
  const unknownIds: string[] = [...duplicates];
  for (const [id, entry] of byId) {
    if (duplicates.has(id)) {
      continue;
    }
    const verdict = judgeReservation(id, entry, runAttempts, clock);
    if (verdict === 'unknown') {
      unknownIds.push(id);
    } else if (verdict !== null) {
      stalls.push(verdict);
    }
  }
  stalls.sort((a, b) => b.blockedMinutes - a.blockedMinutes || compareIds(a.reservationId, b.reservationId));
  unknownIds.sort(compareIds);
  return { outcome: 'listed', stalls, unknownIds };
}

/**
 * The held reservations older than the stall threshold whose attempt no run
 * lists, oldest first. A record whose state cannot be decided is reported in
 * `unknownIds`, never as a stall. A threshold outside 1..1440 minutes reads as
 * the parked default. Never throws.
 */
export function blockedReservationStallsOf(
  reservations: unknown,
  runs: unknown,
  stallAfterMinutes: unknown,
  nowIso: unknown,
  isProxy: IsProxy = () => false,
): BlockedReservationStallsResult {
  try {
    if (!isCanonicalIso(nowIso)) {
      return { outcome: 'refused', reason: 'invalid-clock' };
    }
    const minutes = isThresholdMinutes(stallAfterMinutes) ? stallAfterMinutes : DEFAULT_STALL_THRESHOLDS.parkedMinutes;
    const held = snapshotList(reservations, isProxy, RESERVATION_SNAPSHOT_LIMITS);
    if (!held.ok) {
      return { outcome: 'refused', reason: held.reason };
    }
    const runList = snapshotList(runs, isProxy, RUN_SNAPSHOT_LIMITS);
    if (!runList.ok) {
      return { outcome: 'refused', reason: runList.reason };
    }
    const runAttempts = runAttemptIdsOf(runList.value);
    if (!runAttempts.ok) {
      return { outcome: 'refused', reason: runAttempts.reason };
    }
    return judgeReservations(held.value, runAttempts.value, {
      nowMs: Date.parse(nowIso),
      thresholdMs: minutes * 60_000,
    });
  } catch {
    return { outcome: 'refused', reason: 'hostile' };
  }
}
