/**
 * WUO4: pure split suggestions in FANOUT's declared-partition format.
 * Pure: no I/O, no clock, no randomness, never throws, never mutates its input.
 *
 * The untrusted envelope is read exactly once through `snapshotPlainData`; every later read is of that
 * frozen snapshot. The units are then validated by `buildUnitInventory`, and every proposed partition is
 * checked by `planAutoSplit`. Cost is `O(U * P log P)` after the snapshots, with `U <= 512` units and
 * `P <= 256` paths per unit. Every refusal is the fixed typed result
 * `{ ok: false, reason: 'invalid-input' }`; no input string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { planAutoSplit } from './fan-out.js';
import { readBoundedDenseArray, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';
import { buildUnitInventory, compareUnitBytewise } from './unit-inventory.js';
import type { InventoryUnit } from './unit-inventory.js';

export type SplitReason = 'too-many-owned-files' | 'repeated-parks';

export type UnsplittableReason =
  | 'fewer-than-two-parts'
  | 'stem-group-too-large'
  | 'exceeds-sub-lane-cap'
  | 'partition-rejected';

export interface SplitPart {
  readonly partId: string;
  readonly ownedPaths: readonly string[];
  readonly landsAfter: readonly string[];
}

export interface SplitSuggestion {
  readonly unitId: string;
  readonly reasons: readonly SplitReason[];
  readonly parts: readonly SplitPart[];
  readonly mergeOrder: readonly string[];
}

export interface UnsplittableUnit {
  readonly unitId: string;
  readonly reasons: readonly SplitReason[];
  readonly unsplittable: UnsplittableReason;
}

export type SplitResult =
  | {
      readonly ok: true;
      readonly suggestions: readonly SplitSuggestion[];
      readonly unsplittable: readonly UnsplittableUnit[];
    }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const SPLIT_SUGGESTIONS_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: 512,
  maxNodes: 16_384,
  maxStringLength: 256,
});

const DEFAULT_MAX_OWNED_FILES = 3;
const REPEATED_PARK_THRESHOLD = 3;
const MAX_OWNED_FILES_LIMIT = 15;
const MAX_SUB_LANES = 3;
const PART_SUFFIXES: readonly string[] = ['a', 'b', 'c'];

const INVALID: SplitResult = Object.freeze({ ok: false, reason: 'invalid-input' });

interface ParsedParkCount {
  readonly unitId: string;
  readonly parkCount: number;
}

interface StemGroup {
  readonly paths: readonly string[];
}

interface ChunkedParts {
  readonly kind: 'ok';
  readonly parts: readonly (readonly string[])[];
}

function readLimits(value: unknown): number | null {
  if (value === undefined) {
    return DEFAULT_MAX_OWNED_FILES;
  }
  const record = readPlainRecordWithOptionalKeys(value, [], ['maxOwnedFiles']);
  if (record === null) {
    return null;
  }
  const maxOwnedFiles = record.maxOwnedFiles;
  if (maxOwnedFiles === undefined) {
    return DEFAULT_MAX_OWNED_FILES;
  }
  if (
    typeof maxOwnedFiles !== 'number'
    || !Number.isInteger(maxOwnedFiles)
    || maxOwnedFiles < 1
    || maxOwnedFiles > MAX_OWNED_FILES_LIMIT
  ) {
    return null;
  }
  return maxOwnedFiles;
}

function readParkCounts(value: unknown): readonly ParsedParkCount[] | null {
  const bounded = readBoundedDenseArray(value, 512);
  if (bounded === null) {
    return null;
  }
  const parkCounts: ParsedParkCount[] = [];
  const seen = new Set<string>();
  for (const item of bounded.array) {
    const record = readPlainRecordWithOptionalKeys(item, ['unitId', 'parkCount'], []);
    if (record === null || typeof record.unitId !== 'string' || record.unitId.length === 0) {
      return null;
    }
    const parkCount = record.parkCount;
    if (typeof parkCount !== 'number' || !Number.isInteger(parkCount) || parkCount < 0) {
      return null;
    }
    if (seen.has(record.unitId)) {
      return null;
    }
    seen.add(record.unitId);
    parkCounts.push({ unitId: record.unitId, parkCount });
  }
  return parkCounts;
}

/** The stem key of a path: its directory, without a trailing `__tests__`, plus its test-neutral basename. */
function stemKey(path: string): string {
  const separator = path.lastIndexOf('/');
  const directory = separator === -1 ? '' : path.slice(0, separator);
  const basename = separator === -1 ? path : path.slice(separator + 1);

  const directorySegments = directory.split('/');
  while (
    directorySegments.length > 0
    && directorySegments[directorySegments.length - 1] === '__tests__'
  ) {
    directorySegments.pop();
  }
  const normalizedDirectory = directorySegments.join('/');

  const extensionAt = basename.lastIndexOf('.');
  let stem = extensionAt > 0 ? basename.slice(0, extensionAt) : basename;
  if (stem.endsWith('.test')) {
    stem = stem.slice(0, -'.test'.length);
  } else if (stem.endsWith('.spec')) {
    stem = stem.slice(0, -'.spec'.length);
  }

  if (normalizedDirectory.length === 0) {
    return stem;
  }
  if (stem.length === 0) {
    return normalizedDirectory;
  }
  return `${normalizedDirectory}/${stem}`;
}

/** Owned paths grouped by stem and ordered by the bytewise-first path in each group. */
function groupOwnedPaths(paths: readonly string[]): readonly StemGroup[] {
  const sortedPaths = [...paths].sort(compareUnitBytewise);
  const groupsByStem = new Map<string, string[]>();
  for (const path of sortedPaths) {
    const key = stemKey(path);
    const group = groupsByStem.get(key);
    if (group === undefined) {
      groupsByStem.set(key, [path]);
    } else {
      group.push(path);
    }
  }
  return [...groupsByStem.values()].map((groupPaths) => ({ paths: groupPaths }));
}

/** Greedily chunk whole stem groups into parts of at most `maxOwnedFiles` paths. */
function chunkGroups(
  groups: readonly StemGroup[],
  maxOwnedFiles: number,
): ChunkedParts | { readonly kind: 'unsplittable'; readonly reason: UnsplittableReason } {
  for (const group of groups) {
    if (group.paths.length > maxOwnedFiles) {
      return { kind: 'unsplittable', reason: 'stem-group-too-large' };
    }
  }

  const parts: string[][] = [];
  let current: string[] = [];
  for (const group of groups) {
    if (current.length === 0) {
      current = [...group.paths];
    } else if (current.length + group.paths.length <= maxOwnedFiles) {
      current.push(...group.paths);
    } else {
      parts.push(current);
      current = [...group.paths];
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  if (parts.length < 2) {
    return { kind: 'unsplittable', reason: 'fewer-than-two-parts' };
  }
  if (parts.length > MAX_SUB_LANES) {
    return { kind: 'unsplittable', reason: 'exceeds-sub-lane-cap' };
  }
  return { kind: 'ok', parts };
}

function splitReasons(unit: InventoryUnit, parkCount: number, maxOwnedFiles: number): readonly SplitReason[] {
  const reasons: SplitReason[] = [];
  if (unit.ownedPaths.length > maxOwnedFiles) {
    reasons.push('too-many-owned-files');
  }
  if (parkCount >= REPEATED_PARK_THRESHOLD) {
    reasons.push('repeated-parks');
  }
  return reasons;
}

function declaredParts(unitId: string, pathParts: readonly (readonly string[])[]): readonly SplitPart[] {
  return pathParts.map((paths, index) => {
    const suffix = PART_SUFFIXES[index] as string;
    const previousSuffix = index === 0 ? null : (PART_SUFFIXES[index - 1] as string);
    return Object.freeze({
      partId: `${unitId}${suffix}`,
      ownedPaths: Object.freeze([...paths]),
      landsAfter: Object.freeze(previousSuffix === null ? [] : [`${unitId}${previousSuffix}`]),
    });
  });
}

function unsplittable(
  unitId: string,
  reasons: readonly SplitReason[],
  reason: UnsplittableReason,
): UnsplittableUnit {
  return Object.freeze({
    unitId,
    reasons: Object.freeze([...reasons]),
    unsplittable: reason,
  });
}

/**
 * Suggest deterministic split partitions for eligible units. A non-merged unit is eligible when it owns
 * more than `maxOwnedFiles` paths or has at least three recorded parks. Suggestions and unsplittable units
 * are sorted by unit id bytewise. A suggested partition is exactly the record passed to `planAutoSplit`, and
 * its merge order is copied from that check's output.
 *
 * `isProxy` is required and passed to every snapshot. With an omitted or non-function detector the input
 * cannot be trusted and is refused as `{ ok: false, reason: 'invalid-input' }`.
 */
export function suggestSplits(input: unknown, isProxy: IsProxy): SplitResult {
  if (typeof isProxy !== 'function') {
    return INVALID;
  }
  try {
    const snapshot = snapshotPlainData(input, isProxy, SPLIT_SUGGESTIONS_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return INVALID;
    }

    const envelope = readPlainRecordWithOptionalKeys(snapshot.value, ['units', 'parkCounts'], ['limits']);
    if (envelope === null) {
      return INVALID;
    }
    const units = readBoundedDenseArray(envelope.units, 512);
    if (units === null) {
      return INVALID;
    }
    const parkCounts = readParkCounts(envelope.parkCounts);
    if (parkCounts === null) {
      return INVALID;
    }
    const maxOwnedFiles = readLimits(envelope.limits);
    if (maxOwnedFiles === null) {
      return INVALID;
    }

    const inventory = buildUnitInventory(units.array, isProxy);
    if (!inventory.ok) {
      return INVALID;
    }
    const knownUnits = new Set(inventory.units.map((unit) => unit.id));
    const parkCountByUnit = new Map<string, number>();
    for (const entry of parkCounts) {
      if (!knownUnits.has(entry.unitId)) {
        return INVALID;
      }
      parkCountByUnit.set(entry.unitId, entry.parkCount);
    }

    const suggestions: SplitSuggestion[] = [];
    const unsplittableUnits: UnsplittableUnit[] = [];
    for (const unit of inventory.units) {
      if (unit.status === 'merged') {
        continue;
      }
      const reasons = splitReasons(unit, parkCountByUnit.get(unit.id) ?? 0, maxOwnedFiles);
      if (reasons.length === 0) {
        continue;
      }

      const groups = groupOwnedPaths(unit.ownedPaths);
      const chunked = chunkGroups(groups, maxOwnedFiles);
      if (chunked.kind === 'unsplittable') {
        unsplittableUnits.push(unsplittable(unit.id, reasons, chunked.reason));
        continue;
      }

      const parts = declaredParts(unit.id, chunked.parts);
      const checked = planAutoSplit(
        {
          parentOwnedPaths: unit.ownedPaths,
          parts,
        },
        isProxy,
      );
      if (checked.kind !== 'ok') {
        unsplittableUnits.push(unsplittable(unit.id, reasons, 'partition-rejected'));
        continue;
      }
      suggestions.push(
        Object.freeze({
          unitId: unit.id,
          reasons: Object.freeze([...reasons]),
          parts: Object.freeze([...parts]),
          mergeOrder: Object.freeze([...checked.mergeOrder]),
        }),
      );
    }

    suggestions.sort((left, right) => compareUnitBytewise(left.unitId, right.unitId));
    unsplittableUnits.sort((left, right) => compareUnitBytewise(left.unitId, right.unitId));
    return Object.freeze({
      ok: true,
      suggestions: Object.freeze(suggestions),
      unsplittable: Object.freeze(unsplittableUnits),
    });
  } catch {
    return INVALID;
  }
}
