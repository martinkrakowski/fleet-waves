/**
 * WUO5: the findings that mark a work unit as stale: already merged, an active run of a merged unit, or replaced
 * by its split parts. Pure: no I/O, no clock, no randomness, never throws, never mutates its input. A finding is
 * data for the orchestrator; nothing here closes a run or edits a brief.
 *
 * The untrusted envelope is read exactly once, through `snapshotPlainData`; every later read is of that frozen
 * snapshot, and the unit list is validated by `buildUnitInventory`. Cost: `O(U + E + S * P)` after the snapshot,
 * with `U <= 512` units, `E <= 512` evidence entries and `S <= 128` splits of `P <= 16` parts, all bounded up
 * front by the snapshot limits and the explicit split bounds below. Every refusal is the fixed typed result
 * `{ ok: false, reason: 'invalid-input' }`; no input string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { buildUnitInventory, compareUnitBytewise } from './unit-inventory.js';
import type { InventoryUnit } from './unit-inventory.js';

export const STALE_DETECTION_MAX_EVIDENCE = 512;
export const STALE_DETECTION_MAX_SPLITS = 128;
export const STALE_DETECTION_MAX_SPLIT_PARTS = 16;

export type StaleCode = 'already-merged' | 'active-run-of-merged-unit' | 'superseded-by-split';
export type StaleSeverity = 'close' | 'stop';

export interface StaleFinding {
  readonly unitId: string;
  readonly code: StaleCode;
  readonly severity: StaleSeverity;
}

export type StaleResult =
  | { readonly ok: true; readonly findings: readonly StaleFinding[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const STALE_DETECTION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: 512,
  maxNodes: 16384,
  maxStringLength: 256,
});

const ENVELOPE_KEYS: readonly string[] = ['units', 'mergedEvidence', 'splits'];
const EVIDENCE_KEYS: readonly string[] = ['unitId', 'source'];
const SPLIT_KEYS: readonly string[] = ['parent', 'parts'];
const EVIDENCE_SOURCES: readonly string[] = ['pr-title', 'commit'];

const INVALID: StaleResult = Object.freeze({ ok: false, reason: 'invalid-input' });

interface Split {
  readonly parent: string;
  readonly parts: readonly string[];
}

/** The record behind a snapshot value when it has exactly the given keys; null otherwise. */
function readExactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const own = Object.keys(record);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    return null;
  }
  return record;
}

function readArray(value: unknown, cap: number): readonly unknown[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  return items.length <= cap ? items : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readEvidenceIds(value: unknown): ReadonlySet<string> | null {
  const entries = readArray(value, STALE_DETECTION_MAX_EVIDENCE);
  if (entries === null) {
    return null;
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    const record = readExactKeys(entry, EVIDENCE_KEYS);
    if (record === null) {
      return null;
    }
    const { unitId, source } = record;
    if (!nonEmptyString(unitId) || typeof source !== 'string' || !EVIDENCE_SOURCES.includes(source)) {
      return null;
    }
    ids.add(unitId);
  }
  return ids;
}

function readSplits(value: unknown): readonly Split[] | null {
  const entries = readArray(value, STALE_DETECTION_MAX_SPLITS);
  if (entries === null) {
    return null;
  }
  const splits: Split[] = [];
  for (const entry of entries) {
    const record = readExactKeys(entry, SPLIT_KEYS);
    if (record === null) {
      return null;
    }
    const parts = readArray(record.parts, STALE_DETECTION_MAX_SPLIT_PARTS);
    const parent = record.parent;
    // A split with no parts replaces nothing, so it is malformed rather than vacuously complete.
    if (!nonEmptyString(parent) || parts === null || parts.length === 0) {
      return null;
    }
    const names: string[] = [];
    for (const part of parts) {
      if (!nonEmptyString(part) || part === parent) {
        return null;
      }
      names.push(part);
    }
    splits.push({ parent, parts: names });
  }
  return splits;
}

function compareFindings(left: StaleFinding, right: StaleFinding): number {
  return compareUnitBytewise(left.unitId, right.unitId) || compareUnitBytewise(left.code, right.code);
}

/**
 * The stale findings of `input`: `{ units, mergedEvidence, splits }`. Refuses with
 * `{ ok: false, reason: 'invalid-input' }`: a non-object envelope or one with other than those three keys, a
 * hostile or oversized value (Proxy, accessor, hole, symbol or hidden key, over-bound size), an invalid unit list
 * (see `buildUnitInventory`), an evidence entry that is not exactly `{ unitId, source }` with a known `source`,
 * and a split that is not exactly `{ parent, parts }` with one to 16 parts, none of them the parent.
 *
 * Findings, sorted by `unitId` then `code`, each emitted once:
 * - `already-merged` (`close`): a unit that is not `merged` and has merged evidence;
 * - `active-run-of-merged-unit` (`stop`): such a unit whose status is `active` or `parked`, so it carries both
 *   this finding and `already-merged`;
 * - `superseded-by-split` (`close`): the parent of a split whose parts all exist in `units`, whatever the
 *   parent's own status, a `merged` parent included.
 * Evidence or a split naming a unit that is not in `units` is ignored. A `merged` unit yields no merged-evidence
 * finding.
 *
 * `isProxy` is the detector; see `buildUnitInventory` for its contract. Omitted, the call refuses.
 */
export function detectStaleUnits(input: unknown, isProxy?: IsProxy): StaleResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, STALE_DETECTION_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return INVALID;
  }
  const envelope = readExactKeys(snapshot.value, ENVELOPE_KEYS);
  if (envelope === null) {
    return INVALID;
  }
  const inventory = buildUnitInventory(envelope.units, isProxy);
  const mergedIds = readEvidenceIds(envelope.mergedEvidence);
  const splits = readSplits(envelope.splits);
  if (!inventory.ok || mergedIds === null || splits === null) {
    return INVALID;
  }
  const byId = new Map<string, InventoryUnit>();
  for (const unit of inventory.units) {
    byId.set(unit.id, unit);
  }
  const keyed = new Map<string, StaleFinding>();
  const add = (unitId: string, code: StaleCode, severity: StaleSeverity): void => {
    keyed.set(`${code}\u0000${unitId}`, Object.freeze({ unitId, code, severity }));
  };
  for (const id of mergedIds) {
    const unit = byId.get(id);
    if (unit === undefined || unit.status === 'merged') {
      continue;
    }
    add(id, 'already-merged', 'close');
    if (unit.status === 'active' || unit.status === 'parked') {
      add(id, 'active-run-of-merged-unit', 'stop');
    }
  }
  for (const split of splits) {
    const parent = byId.get(split.parent);
    if (parent !== undefined && split.parts.every((part) => byId.has(part))) {
      add(parent.id, 'superseded-by-split', 'close');
    }
  }
  return Object.freeze({ ok: true, findings: Object.freeze([...keyed.values()].sort(compareFindings)) });
}
