/**
 * WUO11: pure, deterministic park-loop and seat-quality suggestions for the suggest-only work-unit
 * optimizer (the doctor's park-loop check, ADV8). Pure: no I/O, no clock, no randomness, never
 * throws, never mutates its input.
 *
 * The untrusted input is read exactly once, through `snapshotPlainData`; every later read is of that
 * frozen snapshot. The units are derived through `buildUnitInventory` (WUO1), so every unit rule —
 * key shape, status, tier, venue, owned paths, duplicate and reserved ids — is decided there, not
 * here. Cost: `O(U + Hn)` after the snapshots, with `U <= 512` units and `Hn <= 512` history entries
 * of at most 16 seats each, all bounded up front by the snapshot limits before any scan.
 *
 * The output is data only: it never reroutes a unit, and seat names are opaque strings that are
 * never executed. Every refusal is the fixed typed result `{ ok: false, reason: 'invalid-input' }`;
 * no input string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { buildUnitInventory, compareUnitBytewise } from './unit-inventory.js';

export const SEAT_SUGGESTION_MAX_SEATS_PER_ENTRY = 16;
export const SEAT_SUGGESTION_MAX_SEAT_LENGTH = 64;
export const SEAT_SUGGESTION_HISTORY_MAX = 512;
export const SEAT_SUGGESTION_CRITICAL_PATH_MAX = 512;

export type SeatAction = 'split' | 'route-stronger-seat';
export type SeatSuggestionReason = 'park-loop' | 'repeated-no-op-fixes';

export interface SeatSuggestion {
  readonly unitId: string;
  readonly action: SeatAction;
  readonly reason: SeatSuggestionReason;
  readonly seat?: string;
  readonly hint?: 'sonnet-first';
}

export type SeatSuggestionResult =
  | { readonly ok: true; readonly suggestions: readonly SeatSuggestion[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const SEAT_SUGGESTION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: 512,
  maxNodes: 16384,
  maxStringLength: 256,
});

const ENVELOPE_KEYS: readonly string[] = ['units', 'history', 'criticalPath'];
const HISTORY_KEYS: readonly string[] = ['unitId', 'parkCount', 'noOpFixes'];
const NO_OP_FIX_KEYS: readonly string[] = ['seat', 'count'];
const PARK_LOOP_THRESHOLD = 3;
const REPEATED_NO_OP_FIX_THRESHOLD = 2;
const CONTROL_CHARACTER = /[\p{Cc}]/u;

const INVALID: SeatSuggestionResult = Object.freeze({ ok: false, reason: 'invalid-input' });

/** An action sorts `split` before `route-stronger-seat`. */
function actionOrder(action: SeatAction): number {
  return action === 'split' ? 0 : 1;
}

interface NoOpFix {
  readonly seat: string;
  readonly count: number;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isAcceptableSeat(seat: string): boolean {
  return seat.length > 0 && seat.length <= SEAT_SUGGESTION_MAX_SEAT_LENGTH && !CONTROL_CHARACTER.test(seat);
}

function readNoOpFix(value: unknown): NoOpFix | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== NO_OP_FIX_KEYS.length || keys.some((key) => !NO_OP_FIX_KEYS.includes(key))) {
    return null;
  }
  const { seat, count } = record;
  if (typeof seat !== 'string' || !isAcceptableSeat(seat) || !isNonNegativeInteger(count)) {
    return null;
  }
  return { seat, count };
}

/** One history entry, already known to name a unit of the inventory. */
interface HistoryEntry {
  readonly unitId: string;
  readonly parkCount: number;
  readonly noOpFixes: readonly NoOpFix[];
}

function readHistoryEntry(value: unknown, knownUnits: ReadonlySet<string>): HistoryEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== HISTORY_KEYS.length || keys.some((key) => !HISTORY_KEYS.includes(key))) {
    return null;
  }
  const { unitId, parkCount } = record;
  if (typeof unitId !== 'string' || !knownUnits.has(unitId)) {
    return null;
  }
  if (!isNonNegativeInteger(parkCount) || parkCount > SEAT_SUGGESTION_HISTORY_MAX) {
    return null;
  }
  const noOpFixes: unknown[] | null = Array.isArray(record.noOpFixes) ? [...(record.noOpFixes as unknown[])] : null;
  if (noOpFixes === null || noOpFixes.length > SEAT_SUGGESTION_MAX_SEATS_PER_ENTRY) {
    return null;
  }
  const fixes: NoOpFix[] = [];
  for (const item of noOpFixes) {
    const fix = readNoOpFix(item);
    if (fix === null) {
      return null;
    }
    fixes.push(fix);
  }
  return { unitId, parkCount, noOpFixes: Object.freeze(fixes) };
}

/**
 * The suggestions for `input`. `input` is an envelope `{ units, history, criticalPath }`:
 * `units` is the WUO1 unit list, `history` an array of `{ unitId, parkCount, noOpFixes }` (a
 * `noOpFixes` item is `{ seat, count }`, repeated no-op fix rounds by one seat) and `criticalPath`
 * an array of unit ids. For each non-merged unit: a `parkCount` of 3 or more yields
 * `{ unitId, action: 'split', reason: 'park-loop' }`; a seat with a `count` of 2 or more no-op
 * fixes yields `{ unitId, action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat }`;
 * for a unit on `criticalPath` the stronger-seat suggestion carries the hint `sonnet-first`. A unit
 * that qualifies for both gets both suggestions, `split` first. A merged unit or a unit without a
 * history entry is skipped, not refused. Suggestions are sorted by `unitId`, then `split` before
 * `route-stronger-seat`, then seat.
 *
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the
 * domain may not import it). Refuses with `{ ok: false, reason: 'invalid-input' }`: omitted or
 * non-function detector, a hostile or oversized value (Proxy, accessor, hole, symbol or hidden
 * key, over-bound size), an envelope that is not exactly the three declared keys, a non-array
 * field, a history entry for an unknown unit, a negative or non-integer `parkCount` or `count`,
 * a seat name longer than 64 characters or with a control character, and more than 16 seats in
 * one entry. Never throws; a throwing getter or Proxy trap is never invoked.
 */
export function suggestSeatActions(input: unknown, isProxy?: IsProxy): SeatSuggestionResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, SEAT_SUGGESTION_SNAPSHOT_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return INVALID;
  }
  const envelope = snapshot.value as Record<string, unknown>;
  const envelopeKeys = Object.keys(envelope);
  if (envelopeKeys.length !== ENVELOPE_KEYS.length || envelopeKeys.some((key) => !ENVELOPE_KEYS.includes(key))) {
    return INVALID;
  }
  const inventory = buildUnitInventory(envelope.units, isProxy);
  if (!inventory.ok) {
    return INVALID;
  }
  const knownUnits = new Set<string>(inventory.units.map((unit) => unit.id));
  const criticalPath = Array.isArray(envelope.criticalPath) ? [...(envelope.criticalPath as unknown[])] : null;
  if (criticalPath === null || criticalPath.length > SEAT_SUGGESTION_CRITICAL_PATH_MAX) {
    return INVALID;
  }
  const onCriticalPath = new Set<string>();
  for (const id of criticalPath) {
    if (typeof id !== 'string' || id.length === 0) {
      return INVALID;
    }
    onCriticalPath.add(id);
  }
  const history = Array.isArray(envelope.history) ? [...(envelope.history as unknown[])] : null;
  if (history === null || history.length > SEAT_SUGGESTION_HISTORY_MAX) {
    return INVALID;
  }
  const entries: HistoryEntry[] = [];
  for (const item of history) {
    const entry = readHistoryEntry(item, knownUnits);
    if (entry === null) {
      return INVALID;
    }
    entries.push(entry);
  }
  const statusByUnit = new Map<string, string>(inventory.units.map((unit) => [unit.id, unit.status]));
  const suggestions: SeatSuggestion[] = [];
  for (const entry of entries) {
    const status = statusByUnit.get(entry.unitId);
    if (status === undefined || status === 'merged') {
      continue;
    }
    if (entry.parkCount >= PARK_LOOP_THRESHOLD) {
      suggestions.push(Object.freeze({ unitId: entry.unitId, action: 'split', reason: 'park-loop' }));
    }
    const sonnetFirst = onCriticalPath.has(entry.unitId);
    for (const fix of entry.noOpFixes) {
      if (fix.count >= REPEATED_NO_OP_FIX_THRESHOLD) {
        const suggestion: SeatSuggestion = {
          unitId: entry.unitId,
          action: 'route-stronger-seat',
          reason: 'repeated-no-op-fixes',
          seat: fix.seat,
          ...(sonnetFirst ? { hint: 'sonnet-first' as const } : {}),
        };
        suggestions.push(Object.freeze(suggestion));
      }
    }
  }
  suggestions.sort((left, right) => {
    const byUnit = compareUnitBytewise(left.unitId, right.unitId);
    if (byUnit !== 0) {
      return byUnit;
    }
    const byAction = actionOrder(left.action) - actionOrder(right.action);
    if (byAction !== 0) {
      return byAction;
    }
    return compareUnitBytewise(left.seat ?? '', right.seat ?? '');
  });
  return Object.freeze({ ok: true, suggestions: Object.freeze(suggestions) });
}
