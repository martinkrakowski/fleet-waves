/**
 * WUO1: the deterministic inventory of work units (queued, briefed, active, parked, merged) the suggest-only
 * work-unit optimizer reasons over. Pure: no I/O, no clock, no randomness, never throws, never mutates its input.
 *
 * The untrusted input is read exactly once, through `snapshotPlainData`; every later read is of that frozen
 * snapshot. Cost: `O(U * K + U * P)` after the snapshot, with `U <= 512` units, `K = 9` keys per unit and
 * `P <= 256` paths per unit, all bounded up front by the snapshot limits below. Every refusal is the fixed
 * typed result `{ ok: false, reason: 'invalid-input' }`; no input string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

export const UNIT_INVENTORY_MAX_UNITS = 512;
export const UNIT_INVENTORY_MAX_PATHS = 256;
export const UNIT_INVENTORY_MAX_DEPS = 64;
export const UNIT_INVENTORY_MAX_SEAT_HINTS = 16;

export type UnitStatus = 'queued' | 'briefed' | 'active' | 'parked' | 'merged';
export type UnitTier = 0 | 1 | 2;
export type UnitVenue = 'fleet-v2' | 'fleet-waves' | 'fleet';

export interface InventoryUnit {
  readonly id: string;
  readonly repository: string;
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly tier: UnitTier;
  readonly venue: UnitVenue;
  readonly seatHints: readonly string[];
  readonly status: UnitStatus;
  readonly briefFile: string;
}

export type UnitInventoryResult =
  | { readonly ok: true; readonly units: readonly InventoryUnit[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const UNIT_INVENTORY_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: UNIT_INVENTORY_MAX_UNITS,
  maxNodes: 8192,
  maxStringLength: 256,
});

const UNIT_KEYS: readonly string[] = [
  'id',
  'repository',
  'ownedPaths',
  'dependsOn',
  'tier',
  'venue',
  'seatHints',
  'status',
  'briefFile',
];
const STATUSES: readonly string[] = ['queued', 'briefed', 'active', 'parked', 'merged'];
const VENUES: readonly string[] = ['fleet-v2', 'fleet-waves', 'fleet'];
const RESERVED_IDS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const INVALID: UnitInventoryResult = Object.freeze({ ok: false, reason: 'invalid-input' });

/** Whether any `/`-separated segment of the path is `.` or `..`. */
function hasDotSegment(path: string): boolean {
  return path.split('/').some((segment) => segment === '.' || segment === '..');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readStringList(value: unknown, cap: number, accept: (item: string) => boolean): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  if (items.length > cap) {
    return null;
  }
  const out: string[] = [];
  for (const item of items) {
    if (!nonEmptyString(item) || !accept(item)) {
      return null;
    }
    out.push(item);
  }
  return Object.freeze(out);
}

/**
 * Whether a raw owned-path entry is acceptable as stored. The raw string is what the inventory freezes and what
 * every downstream comparison sees, so the entry itself must be free of surrounding whitespace: validating the
 * trimmed form would accept `"packages/shared/src/x.ts "` and store a string that no longer matches the same
 * file spelled without the space. The entry is also non-empty and has no `.` or `..` segment.
 */
function isOwnedPathEntry(path: string): boolean {
  return path.trim() === path && !hasDotSegment(path);
}

function readUnit(value: unknown): InventoryUnit | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== UNIT_KEYS.length || keys.some((key) => !UNIT_KEYS.includes(key))) {
    return null;
  }
  const { id, repository, tier, venue, status, briefFile } = record;
  if (!nonEmptyString(id) || RESERVED_IDS.includes(id) || !nonEmptyString(repository) || !nonEmptyString(briefFile)) {
    return null;
  }
  if (tier !== 0 && tier !== 1 && tier !== 2) {
    return null;
  }
  if (typeof venue !== 'string' || !VENUES.includes(venue)) {
    return null;
  }
  if (typeof status !== 'string' || !STATUSES.includes(status)) {
    return null;
  }
  const ownedPaths = readStringList(record.ownedPaths, UNIT_INVENTORY_MAX_PATHS, isOwnedPathEntry);
  const dependsOn = readStringList(record.dependsOn, UNIT_INVENTORY_MAX_DEPS, () => true);
  const seatHints = readStringList(record.seatHints, UNIT_INVENTORY_MAX_SEAT_HINTS, () => true);
  if (ownedPaths === null || dependsOn === null || seatHints === null) {
    return null;
  }
  return Object.freeze({
    id,
    repository,
    ownedPaths,
    dependsOn,
    tier,
    venue: venue as UnitVenue,
    seatHints,
    status: status as UnitStatus,
    briefFile,
  });
}

/** Bytewise order of the UTF-8 encodings, which equals code point order. Total for strings. */
export function compareUnitBytewise(left: string, right: string): number {
  const leftPoints = Array.from(left, (char) => char.codePointAt(0) ?? 0);
  const rightPoints = Array.from(right, (char) => char.codePointAt(0) ?? 0);
  const shared = Math.min(leftPoints.length, rightPoints.length);
  for (let i = 0; i < shared; i += 1) {
    const delta = (leftPoints[i] as number) - (rightPoints[i] as number);
    if (delta !== 0) {
      return delta;
    }
  }
  return leftPoints.length - rightPoints.length;
}

/**
 * The inventory of `input`, sorted by `id` bytewise. Refuses with `{ ok: false, reason: 'invalid-input' }`:
 * a non-array, a hostile or oversized value (Proxy, accessor, hole, symbol or hidden key, over-bound size), a
 * unit that is not exactly the nine declared keys with the declared types, a duplicate or reserved `id`, an
 * unknown `status`, `tier` or `venue`, and an owned path that is empty, has a `.` or `..` segment, or is
 * padded by surrounding whitespace.
 *
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the domain may
 * not import it). A Proxy is invalid input, and the zero-trap guarantee holds only with an accurate detector:
 * omitted, nothing could vouch that the input is not a Proxy, so the one-argument call refuses instead of
 * walking it; a value that is present but not a function, or a detector that throws, is also a refusal.
 */
export function buildUnitInventory(input: unknown, isProxy?: IsProxy): UnitInventoryResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, UNIT_INVENTORY_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return INVALID;
  }
  const items: readonly unknown[] = snapshot.value;
  const units: InventoryUnit[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const unit = readUnit(item);
    if (unit === null || seen.has(unit.id)) {
      return INVALID;
    }
    seen.add(unit.id);
    units.push(unit);
  }
  units.sort((left, right) => compareUnitBytewise(left.id, right.id));
  return Object.freeze({ ok: true, units: Object.freeze(units) });
}
