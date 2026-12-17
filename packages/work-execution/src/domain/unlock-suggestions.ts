/**
 * WUO3: pure, suggest-only unlock proposals for hot-file conflicts. `suggestUnlocks` reads an envelope of
 * `{ units, hotFiles }` and emits, as DATA only, the amendments a human or the orchestrator could apply through
 * the existing brief tooling to stop two or more live units from holding the same hot file (a shared barrel,
 * manifest, script, route snapshot or `package.json`). Nothing here applies a proposal or edits a brief.
 * Pure: no I/O, no clock, no randomness, never throws, never mutates its input.
 *
 * The untrusted input is read exactly once, through `snapshotPlainData`; every later read is of that frozen
 * snapshot, and the units are validated through `buildUnitInventory`. A shared path that is not in `hotFiles`
 * produces nothing: the output stays silent rather than guessing. Cost: `O(U * P + H)` after the snapshot, with
 * `U <= 512` units, `P <= 256` paths per unit and `H <= 64` hot-file entries, all bounded up front by the
 * snapshot limits. Every refusal is the fixed typed result `{ ok: false, reason: 'invalid-input' }`; no input
 * string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { buildUnitInventory, compareUnitBytewise } from './unit-inventory.js';
import type { InventoryUnit } from './unit-inventory.js';

export const UNLOCK_MAX_HOT_FILES = 64;

export type HotFileKind = 'barrel' | 'file';

export interface HotFile {
  readonly path: string;
  readonly kind: HotFileKind;
}

export type UnlockReason = 'barrel-remove-owned' | 'assign-hot-file-to-one-unit';
export type UnlockNote = 'lowest-id-keeps-file';

export interface UnlockAmendment {
  readonly unitId: string;
  readonly field: 'ownedPaths';
  readonly oldValue: readonly string[];
  readonly newValue: readonly string[];
  readonly reason: UnlockReason;
  readonly note?: UnlockNote;
}

export interface UnlockBatch {
  readonly hotFile: string;
  readonly unitIds: readonly string[];
  readonly reason: 'batch-hot-file-unit';
}

export type UnlockResult =
  | { readonly ok: true; readonly amendments: readonly UnlockAmendment[]; readonly batches: readonly UnlockBatch[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const UNLOCK_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: 512,
  maxNodes: 16384,
  maxStringLength: 256,
});

const ENVELOPE_KEYS: readonly string[] = ['units', 'hotFiles'];
const HOT_FILE_KEYS: readonly string[] = ['path', 'kind'];
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const KINDS: readonly string[] = ['barrel', 'file'];

const INVALID: UnlockResult = Object.freeze({ ok: false, reason: 'invalid-input' });

/**
 * Whether a raw hot-file path is acceptable as stored. The path is matched after trimming, so the entry may be
 * padded by surrounding whitespace, but the trimmed form must be non-empty, free of `.` or `..` segments and of
 * any glob character.
 */
function trimmedHotFilePath(path: unknown): string | null {
  if (typeof path !== 'string') {
    return null;
  }
  const trimmed = path.trim();
  return trimmed !== '' &&
    !trimmed.split('/').some((segment) => segment === '.' || segment === '..') &&
    !trimmed.includes('*')
    ? trimmed
    : null;
}

function readHotFiles(value: unknown): Map<string, HotFileKind> | null {
  if (!Array.isArray(value) || value.length > UNLOCK_MAX_HOT_FILES) {
    return null;
  }
  const hot = new Map<string, HotFileKind>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }
    const record = item as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== HOT_FILE_KEYS.length || keys.some((key) => !HOT_FILE_KEYS.includes(key))) {
      return null;
    }
    const path = trimmedHotFilePath(record.path);
    const { kind } = record;
    if (path === null || typeof kind !== 'string' || !KINDS.includes(kind)) {
      return null;
    }
    if (hot.has(path)) {
      return null;
    }
    hot.set(path, kind as HotFileKind);
  }
  return hot;
}

/** The live units (status not `merged`) that own `path` exactly, in the inventory's sorted id order. */
function holdersOf(units: readonly InventoryUnit[], path: string, isLive: (unit: InventoryUnit) => boolean): InventoryUnit[] {
  const holders: InventoryUnit[] = [];
  for (const unit of units) {
    if (isLive(unit) && unit.ownedPaths.includes(path)) {
      holders.push(unit);
    }
  }
  return holders;
}

function amendment(unitId: string, oldValue: readonly string[], path: string, reason: UnlockReason, note?: UnlockNote): UnlockAmendment {
  const newValue = oldValue.filter((owned) => owned !== path);
  return Object.freeze({
    unitId,
    field: 'ownedPaths',
    oldValue: Object.freeze([...oldValue]),
    newValue: Object.freeze(newValue),
    reason,
    ...(note === undefined ? {} : { note }),
  }) as unknown as UnlockAmendment;
}

/**
 * The unlock proposals for `input`, deterministic and data-only. Refuses with `{ ok: false, reason:
 * 'invalid-input' }`: a null, undefined or non-object envelope, a missing or extra envelope key, a non-array,
 * hostile or oversized value (Proxy, accessor, hole, symbol or hidden key, over-bound size), a unit or hot-file
 * entry that fails its declared shape, a `kind` other than `barrel` or `file`, a hot-file path that is empty,
 * padded by surrounding whitespace, carries a `.` or `..` segment, or contains a glob, more than 64 hot-file
 * entries, a duplicate unit id or hot-file path — and the one-argument call (with no `isProxy` detector nothing
 * could vouch that the input is not a Proxy, so it refuses instead of walking it).
 *
 * Proposal rules: a `barrel` held by two or more live units yields one amendment per holder except the lowest
 * id (`barrel-remove-owned`); a `file` held by exactly two yields one amendment for the higher id
 * (`assign-hot-file-to-one-unit`, note `lowest-id-keeps-file`); a `file` held by three or more yields one batch
 * (`batch-hot-file-unit`) and no amendment. Amendments are sorted by `unitId` then path, batches by `hotFile`;
 * `oldValue` and `newValue` are fresh frozen copies and the input is never reordered. The amendments of one unit
 * form a chain in that order: each `oldValue` is the previous amendment's `newValue` (the first is the unit's
 * original `ownedPaths`), so applying them in order never reintroduces a removed path.
 */
export function suggestUnlocks(input: unknown, isProxy?: IsProxy): UnlockResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, UNLOCK_SNAPSHOT_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return INVALID;
  }
  const envelope = snapshot.value as Record<string, unknown>;
  const keys = Object.keys(envelope);
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((key) => !ENVELOPE_KEYS.includes(key))) {
    return INVALID;
  }
  if (keys.some((key) => RESERVED_KEYS.includes(key))) {
    return INVALID;
  }
  const hot = readHotFiles(envelope.hotFiles);
  if (hot === null) {
    return INVALID;
  }
  const built = buildUnitInventory(envelope.units, isProxy);
  if (!built.ok) {
    return INVALID;
  }
  const live = (unit: InventoryUnit): boolean => unit.status !== 'merged';
  const amendments: Array<{ readonly path: string; readonly amendment: UnlockAmendment }> = [];
  const batches: UnlockBatch[] = [];
  const currentPaths = new Map<string, readonly string[]>();
  const propose = (unit: InventoryUnit, path: string, reason: UnlockReason, note?: UnlockNote): void => {
    const next = amendment(unit.id, currentPaths.get(unit.id) ?? unit.ownedPaths, path, reason, note);
    currentPaths.set(unit.id, next.newValue);
    amendments.push({ path, amendment: next });
  };
  for (const path of [...hot.keys()].sort(compareUnitBytewise)) {
    const kind = hot.get(path) as HotFileKind;
    const holders = holdersOf(built.units, path, live);
    if (kind === 'barrel') {
      for (const holder of holders.slice(1)) {
        propose(holder, path, 'barrel-remove-owned');
      }
    } else if (holders.length === 2) {
      propose(holders[1], path, 'assign-hot-file-to-one-unit', 'lowest-id-keeps-file');
    } else if (holders.length >= 3) {
      batches.push(
        Object.freeze({
          hotFile: path,
          unitIds: Object.freeze(holders.map((holder) => holder.id)),
          reason: 'batch-hot-file-unit',
        }) as UnlockBatch,
      );
    }
  }
  amendments.sort(
    (left, right) => compareUnitBytewise(left.amendment.unitId, right.amendment.unitId) || compareUnitBytewise(left.path, right.path),
  );
  batches.sort((left, right) => compareUnitBytewise(left.hotFile, right.hotFile));
  return Object.freeze({ ok: true, amendments: Object.freeze(amendments.map((entry) => entry.amendment)), batches: Object.freeze(batches) });
}
