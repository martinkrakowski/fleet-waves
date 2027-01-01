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
 * The changes the next list of changes is built on: the ones before this
 * change of the marker. The marker that changed is the last change of the
 * marker, so a list that ends with it is kept as it is; a list that is one
 * change behind gets the missing change back; a list that does not follow from
 * the marker (an older build, a restore) cannot be repaired and the list
 * starts again with the marker that changed.
 */
function haltHistoryBase(
  history: readonly ConductorHaltRecord[] | null,
  previous: ConductorHaltRecord | null,
): readonly ConductorHaltRecord[] {
  if (previous === null) {
    return [];
  }
  if (history === null || history.length === 0) {
    return [previous];
  }
  const last = history[history.length - 1];
  const lastMs = Date.parse(last.changedAtIso);
  const previousMs = Date.parse(previous.changedAtIso);
  if (lastMs === previousMs && last.halted === previous.halted) {
    return history;
  }
  if (lastMs < previousMs && last.halted !== previous.halted) {
    return [...history, previous];
  }
  return [previous];
}

/**
 * The list of changes to store after the marker went from `previous` to
 * `record`, oldest change first. `history` is the list as it was read: null
 * when it is absent or unreadable, and then the list starts again with the
 * marker that changed.
 *
 * The newest changes win: the cap drops the oldest ones. A trimmed list starts
 * with a lift, so the time before that boundary is not counted as running. If
 * the newest full window starts with a halt, that halt is dropped too; the
 * lift after it becomes the boundary. This keeps an omitted halt/lift pair
 * from being mistaken for an unhalted stretch before the first retained halt.
 */
export function nextHaltHistory(
  history: readonly ConductorHaltRecord[] | null,
  previous: ConductorHaltRecord | null,
  record: ConductorHaltRecord,
): readonly ConductorHaltRecord[] {
  const all = [...haltHistoryBase(history, previous), record];
  const dropped = all.length > MAX_HALT_HISTORY_ENTRIES;
  const kept = dropped ? all.slice(all.length - MAX_HALT_HISTORY_ENTRIES) : all;
  return dropped && kept.length > 0 && kept[0].halted ? kept.slice(1) : kept;
}

/** One change of the halt marker as the wait calculation reads it. */
interface HaltTransition {
  readonly ms: number;
  readonly halted: boolean;
}

/**
 * The changes of the marker the wait calculation reads: the history when the
 * marker follows from it, the history plus the marker when one change was
 * lost, and null when the marker does not follow from the history or when there
 * is no history at all.
 */
function haltTransitions(
  history: readonly ConductorHaltRecord[] | null,
  marker: ConductorHaltRecord | null,
  markerMs: number | null,
): readonly HaltTransition[] | null {
  if (history === null || history.length === 0 || marker === null || markerMs === null) {
    return null;
  }
  const transitions = history.map((entry) => ({ ms: Date.parse(entry.changedAtIso), halted: entry.halted }));
  const last = transitions[transitions.length - 1];
  if (last.ms === markerMs && last.halted === marker.halted) {
    return transitions;
  }
  if (last.ms < markerMs && last.halted !== marker.halted) {
    return [...transitions, { ms: markerMs, halted: marker.halted }];
  }
  return null;
}

/**
 * The instant the unhalted wait of an approved order began: the time before it
 * that the conductor was not halted. Null when a time is not finite, never a
 * wait of zero.
 *
 * A credit block is not in the history, so the wait counts from the last
 * blocked pass, and a credit block that halts the conductor answers now. The
 * history decides the rest: only the time without a halt counts, and the time
 * before the first change counts when that change is a halt, because the
 * conductor ran until then. Without a history, an order that was already
 * waiting before the current halt has an unknown wait: the missing changes
 * could have halted it before then. An order approved during the current halt
 * has no unhalted wait yet. When the marker does not follow from the history,
 * the marker-alone rule applies; without a current halt, the later of the
 * wait's start and the change of the marker applies.
 */
export function unhaltedWaitStartMs(input: {
  readonly startMs: number;
  readonly nowMs: number;
  readonly currentState: Exclude<ConductorHaltState, { readonly state: 'unreadable' }>;
  readonly history: readonly ConductorHaltRecord[] | null;
  readonly creditBlockAtMs: number | null;
}): number | null {
  const { startMs, nowMs, currentState, history, creditBlockAtMs } = input;
  const marker = currentState.record;
  const markerMs = marker === null ? null : Date.parse(marker.changedAtIso);
  const stamps = history === null ? [] : history.map((entry) => Date.parse(entry.changedAtIso));
  // A time that is not finite is never a wait of zero.
  const times: readonly (number | null)[] = [startMs, nowMs, markerMs, creditBlockAtMs, ...stamps];
  if (times.some((time) => time !== null && !Number.isFinite(time))) {
    return null;
  }
  // The credit block is not in the history, so the wait counts from the last blocked pass.
  const from = creditBlockAtMs === null ? startMs : Math.max(startMs, creditBlockAtMs);
  // A credit block that halts the conductor is a halt of today: nothing waits while it holds.
  const blocked = currentState.state === 'halted' && markerMs !== null && creditBlockAtMs !== null;
  if (blocked && markerMs === creditBlockAtMs) {
    return nowMs;
  }
  const transitions = haltTransitions(history, marker, markerMs);
  if (transitions === null) {
    // The marker alone cannot say whether the order waited through an earlier halt.
    if (currentState.state === 'halted') {
      const historyMissing = history === null || history.length === 0;
      return historyMissing && markerMs !== null && from < markerMs ? null : nowMs;
    }
    return markerMs === null ? from : Math.max(from, markerMs);
  }
  // The clock stepped back: the later of the two is the start of the wait, and INV24 calls it unknown.
  const lastMs = transitions[transitions.length - 1].ms;
  if (from > nowMs || lastMs > nowMs) {
    return Math.max(from, lastMs);
  }
  let waited = 0;
  const first = transitions[0];
  // Before the first change the conductor ran when that change is a halt: that time counts.
  if (first.halted && first.ms > from) {
    waited += first.ms - from;
  }
  for (const [index, transition] of transitions.entries()) {
    const segmentEnd = index + 1 < transitions.length ? transitions[index + 1].ms : nowMs;
    const start = Math.max(from, transition.ms);
    const end = Math.min(segmentEnd, nowMs);
    // A lift means the conductor ran: that time counts, a halt does not.
    if (!transition.halted && end > start) {
      waited += end - start;
    }
  }
  return nowMs - waited;
}
