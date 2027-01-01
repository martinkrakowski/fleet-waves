/**
 * The conductor's halt marker (plan §3.7): one record per state directory,
 * `conductor-halt.json`, that says whether the driver is halted and when the
 * marker last changed. The reader is pure: it never throws, never echoes a
 * value and never reads a clock. An unreadable marker reads as a halt (fail
 * closed); halting never fails on a bad file, lifting does.
 *
 * Beside the marker the driver keeps the changes of the marker in
 * `conductor-halt-history.json`, so the time an approved order waited without a
 * halt can be told from the time it waited through one. The history is derived
 * data: the marker alone decides whether the conductor is halted.
 */

import { isCalendarDateTime, readExactPlainRecord } from './plain-record-reads.js';

export const CONDUCTOR_HALT_RECORD_VERSION = 1 as const;

/** The kill switch of a state directory (plan §3.7). */
export interface ConductorHaltRecord {
  readonly version: typeof CONDUCTOR_HALT_RECORD_VERSION;
  readonly halted: boolean;
  /** When the marker last changed; a zoned ISO time, normalised with toISOString(). */
  readonly changedAtIso: string;
}

export type ConductorHaltRead =
  | { readonly ok: true; readonly record: ConductorHaltRecord }
  | { readonly ok: false; readonly error: string };

const HALT_KEYS: readonly string[] = ['version', 'halted', 'changedAtIso'];

const HALT_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A zoned, calendar-valid ISO-8601 time: the shape of every halt timestamp. */
export function isZonedIsoDateTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    HALT_ISO_PATTERN.test(value) &&
    isCalendarDateTime(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

/** Never throws, never echoes: exactly the three keys; version 1; halted a boolean; changedAtIso zoned and calendar-valid. */
export function readConductorHaltRecord(input: unknown): ConductorHaltRead {
  try {
    const snapshot = readExactPlainRecord(input, HALT_KEYS);
    if (snapshot === null) {
      return {
        ok: false,
        error: 'ConductorHalt must be a record with exactly version, halted and changedAtIso',
      };
    }
    if (snapshot.version !== CONDUCTOR_HALT_RECORD_VERSION) {
      return { ok: false, error: 'ConductorHalt version must be 1' };
    }
    if (typeof snapshot.halted !== 'boolean') {
      return { ok: false, error: 'ConductorHalt halted must be a boolean' };
    }
    if (!isZonedIsoDateTime(snapshot.changedAtIso)) {
      return { ok: false, error: 'ConductorHalt changedAtIso must be an ISO-8601 time with a zone' };
    }
    return {
      ok: true,
      record: {
        version: CONDUCTOR_HALT_RECORD_VERSION,
        halted: snapshot.halted,
        changedAtIso: snapshot.changedAtIso,
      },
    };
  } catch {
    return { ok: false, error: 'ConductorHalt input could not be read' };
  }
}

/** What the driver and status read. `unreadable` is a halt (fail closed). */
export type ConductorHaltState =
  | { readonly state: 'clear'; readonly record: ConductorHaltRecord | null }
  | { readonly state: 'halted'; readonly record: ConductorHaltRecord }
  | { readonly state: 'unreadable' };

/** True for `halted` and `unreadable`. */
export function isConductorHalted(state: ConductorHaltState): boolean {
  return state.state === 'halted' || state.state === 'unreadable';
}

/** How many changes of the halt marker the list beside it keeps. */
export const MAX_HALT_HISTORY_ENTRIES = 256;

/**
 * The changes of the halt marker, read from the list beside it. `absent` is no
 * list; `unreadable` is one that is there but cannot be read as a list of
 * changes, which is never mistaken for an absent one.
 */
export type ConductorHaltHistoryRead =
  | { readonly outcome: 'read'; readonly records: readonly ConductorHaltRecord[] }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unreadable' };

/**
 * True when `history` ends with exactly this marker. Every change of the marker
 * has a later stamp than the one it replaced, so an equal stamp names the same
 * change and nothing is missing between the two. Any other end proves nothing:
 * one change behind and three changes behind look the same.
 */
function endsWithMarker(history: readonly ConductorHaltRecord[], marker: ConductorHaltRecord): boolean {
  const last = history.at(-1);
  return (
    last !== undefined &&
    last.halted === marker.halted &&
    Date.parse(last.changedAtIso) === Date.parse(marker.changedAtIso)
  );
}

/**
 * The list of changes to store after the marker went from `previous` to
 * `record`, oldest change first. `history` is the list as it was read: null
 * when it is absent or unreadable. A list that does not end with `previous`
 * misses changes, so the list starts again with the marker that changed.
 *
 * The newest changes win: the cap drops the oldest ones. A list that started
 * again or was cut at the cap never starts with a halt (that halt is dropped):
 * its first entry is a lift, which says that the time before it is not known.
 * Only a list that starts with the first change there was starts with a halt.
 */
export function nextHaltHistory(
  history: readonly ConductorHaltRecord[] | null,
  previous: ConductorHaltRecord | null,
  record: ConductorHaltRecord,
): readonly ConductorHaltRecord[] {
  if (previous === null) {
    return [record];
  }
  const follows = history !== null && endsWithMarker(history, previous);
  const all = follows ? [...history, record] : [previous, record];
  const kept = all.slice(-MAX_HALT_HISTORY_ENTRIES);
  const incomplete = !follows || kept.length < all.length;
  return incomplete && kept[0].halted ? kept.slice(1) : kept;
}

/** One change of the halt marker as the wait calculation reads it. */
interface HaltTransition {
  readonly ms: number;
  readonly halted: boolean;
}

/** The changes the wait calculation reads: the history when it ends with the marker, else null. */
function haltTransitions(
  history: readonly ConductorHaltRecord[] | null,
  marker: ConductorHaltRecord,
): readonly HaltTransition[] | null {
  if (history === null || !endsWithMarker(history, marker)) {
    return null;
  }
  return history.map((entry) => ({ ms: Date.parse(entry.changedAtIso), halted: entry.halted }));
}

/**
 * The instant the unhalted wait of an approved order began: the time before now
 * that the conductor was not halted. Null when that wait is not known, never a
 * wait of zero or a shorter one: a time is not finite, or the order is older
 * than the oldest recorded change and the recorded part alone does not reach
 * `limitMs`.
 *
 * The recorded changes are the history when it ends with the marker, else
 * the marker alone. Only the time without a halt counts. What came before the
 * oldest change:
 * - a history that starts with a halt starts with the first change there was:
 *   the conductor ran until then, and that time counts;
 * - a history that starts with a lift was cut there or started again, and the
 *   marker alone says nothing about earlier halts: that time is not known.
 *
 * A credit block is not in the history, so the wait counts from the last
 * blocked pass, and a credit block that halts the conductor answers now. A
 * change or a start later than now (the clock stepped back) is the answer
 * itself, which INV24 calls unknown.
 */
export function unhaltedWaitStartMs(input: {
  readonly startMs: number;
  readonly nowMs: number;
  /** The wait from which the order counts as stranded: a part of the wait that reaches it is enough to know. */
  readonly limitMs: number;
  readonly currentState: Exclude<ConductorHaltState, { readonly state: 'unreadable' }>;
  readonly history: readonly ConductorHaltRecord[] | null;
  readonly creditBlockAtMs: number | null;
}): number | null {
  const { startMs, nowMs, limitMs, currentState, history, creditBlockAtMs } = input;
  const marker = currentState.record;
  const markerMs = marker === null ? null : Date.parse(marker.changedAtIso);
  const stamps = history === null ? [] : history.map((entry) => Date.parse(entry.changedAtIso));
  const times: readonly (number | null)[] = [startMs, nowMs, limitMs, markerMs, creditBlockAtMs, ...stamps];
  if (times.some((time) => time !== null && !Number.isFinite(time))) {
    return null;
  }
  const from = creditBlockAtMs === null ? startMs : Math.max(startMs, creditBlockAtMs);
  if (marker === null || markerMs === null) {
    return from;
  }
  if (marker.halted && markerMs === creditBlockAtMs) {
    return nowMs;
  }
  const recorded = haltTransitions(history, marker);
  const transitions = recorded ?? [{ ms: markerMs, halted: marker.halted }];
  const first = transitions[0];
  const lastMs = transitions[transitions.length - 1].ms;
  if (from > nowMs || lastMs > nowMs) {
    return Math.max(from, lastMs);
  }
  let waited = 0;
  for (const [index, transition] of transitions.entries()) {
    const end = index + 1 < transitions.length ? transitions[index + 1].ms : nowMs;
    if (!transition.halted) {
      waited += Math.max(0, end - Math.max(from, transition.ms));
    }
  }
  if (from < first.ms) {
    if (recorded !== null && first.halted) {
      waited += first.ms - from;
    } else if (waited < limitMs) {
      return null;
    }
  }
  return nowMs - waited;
}
