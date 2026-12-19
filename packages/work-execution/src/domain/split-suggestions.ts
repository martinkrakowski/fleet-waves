/**
 * WUO4: pure, deterministic split suggestions in FANOUT's declared-partition format.
 * No run, brief, configuration or state is changed here: the result is data for a later,
 * separately approved step.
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
  | 'partition-rejected'
  /** A declared part id (`<unit>a`, `<unit>b`, `<unit>c`) is already the id of another unit. */
  | 'part-id-collision'
  /** The bounded search for a partition reached its step limit: nobody has shown that none exists. */
  | 'split-undecided'
  /** The unit is in flight: a split is never suggested for work that is running. */
  | 'active-unit';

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
      /**
       * Ids of the non-merged units with no `parkCounts` entry, sorted bytewise. Their park history is unknown,
       * not zero: they were judged on owned-file count alone, and `repeated-parks` was never tested for them.
       */
      readonly parkCountUnknown: readonly string[];
    }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const MAX_UNITS = 512;
const MAX_PARTS = 3;
const DEFAULT_MAX_OWNED_FILES = 3;
const PARK_LOOP_THRESHOLD = 3;
/** Search steps one unit's partition search may take before it reports `split-undecided`. */
export const SPLIT_SEARCH_STEP_LIMIT = 20_000;

const SPLIT_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: MAX_UNITS,
  maxNodes: 16_384,
  maxStringLength: 256,
});

const INVALID: SplitResult = Object.freeze({ ok: false, reason: 'invalid-input' });

interface ParkCount {
  readonly unitId: string;
  readonly parkCount: number;
}

interface SplitEnvelope {
  readonly units: readonly unknown[];
  readonly parkCounts: readonly ParkCount[];
  readonly maxOwnedFiles: number;
}

export interface PathGroup {
  readonly firstPath: string;
  readonly paths: readonly string[];
}

/** One packing outcome: the parts, a proof that no partition into three parts exists, or the limit being reached. */
export type PackResult =
  | { readonly kind: 'ok'; readonly parts: readonly (readonly string[])[] }
  | { readonly kind: 'impossible' }
  | { readonly kind: 'undecided' };

function readEnvelope(value: unknown): SplitEnvelope | null {
  const envelope = readPlainRecordWithOptionalKeys(value, ['units', 'parkCounts', 'limits'], []);
  if (envelope === null) {
    return null;
  }

  const units = readBoundedDenseArray(envelope.units, MAX_UNITS);
  const parkCountValues = readBoundedDenseArray(envelope.parkCounts, MAX_UNITS);
  const limits = readPlainRecordWithOptionalKeys(envelope.limits, [], ['maxOwnedFiles']);
  if (units === null || parkCountValues === null || limits === null) {
    return null;
  }

  const declaredLimit = limits.maxOwnedFiles;
  let maxOwnedFiles = DEFAULT_MAX_OWNED_FILES;
  if (declaredLimit !== undefined) {
    if (
      typeof declaredLimit !== 'number'
      || !Number.isInteger(declaredLimit)
      || declaredLimit < 1
      || declaredLimit > 15
    ) {
      return null;
    }
    maxOwnedFiles = declaredLimit;
  }

  const parkCounts: ParkCount[] = [];
  const seenUnits = new Set<string>();
  for (const value of parkCountValues.array) {
    const record = readPlainRecordWithOptionalKeys(value, ['unitId', 'parkCount'], []);
    if (
      record === null
      || typeof record.unitId !== 'string'
      || record.unitId.length === 0
      || typeof record.parkCount !== 'number'
      || !Number.isSafeInteger(record.parkCount)
      || record.parkCount < 0
      || seenUnits.has(record.unitId)
    ) {
      return null;
    }
    seenUnits.add(record.unitId);
    parkCounts.push({ unitId: record.unitId, parkCount: record.parkCount });
  }

  return { units: units.array, parkCounts, maxOwnedFiles };
}

/** The source/test stem key for one repo-relative path. */
function stemKey(path: string): string {
  const separator = path.lastIndexOf('/');
  const rawDirectory = separator === -1 ? '' : path.slice(0, separator);
  const basename = separator === -1 ? path : path.slice(separator + 1);

  let directory = rawDirectory;
  if (directory.endsWith('/__tests__')) {
    directory = directory.slice(0, -'/__tests__'.length);
  } else if (directory === '__tests__') {
    directory = '';
  }

  const extension = basename.lastIndexOf('.');
  let stem = extension > 0 ? basename.slice(0, extension) : basename;
  if (stem.endsWith('.test')) {
    stem = stem.slice(0, -'.test'.length);
  } else if (stem.endsWith('.spec')) {
    stem = stem.slice(0, -'.spec'.length);
  }

  return directory.length === 0 ? stem : `${directory}/${stem}`;
}

function groupOwnedPaths(paths: readonly string[]): readonly PathGroup[] {
  const pathsByStem = new Map<string, string[]>();
  for (const path of [...paths].sort(compareUnitBytewise)) {
    const key = stemKey(path);
    const group = pathsByStem.get(key);
    if (group === undefined) {
      pathsByStem.set(key, [path]);
    } else {
      group.push(path);
    }
  }

  return [...pathsByStem.values()]
    .map((group) =>
      Object.freeze({
        firstPath: group[0] as string,
        paths: Object.freeze([...group].sort(compareUnitBytewise)),
      }),
    )
    .sort((left, right) => compareUnitBytewise(left.firstPath, right.firstPath));
}

/** The exact search for `groupSizes` (largest first) in `bins` non-empty bins of at most `cap`; null when there is none. */
function searchBins(
  sizes: readonly number[],
  bins: number,
  cap: number,
  budget: { remaining: number },
): number[] | 'budget' | null {
  const loads = new Array<number>(bins).fill(0);
  const assignment = new Array<number>(sizes.length).fill(-1);
  const place = (index: number): 'found' | 'budget' | 'none' => {
    if (index === sizes.length) {
      return loads.every((load) => load > 0) ? 'found' : 'none';
    }
    const tried = new Set<number>();
    for (let bin = 0; bin < bins; bin += 1) {
      const size = sizes[index] as number;
      if (loads[bin] as number + size > cap || tried.has(loads[bin] as number)) {
        continue;
      }
      tried.add(loads[bin] as number);
      if (budget.remaining <= 0) {
        return 'budget';
      }
      budget.remaining -= 1;
      loads[bin] = (loads[bin] as number) + size;
      assignment[index] = bin;
      const outcome = place(index + 1);
      if (outcome !== 'none') {
        return outcome;
      }
      loads[bin] = (loads[bin] as number) - size;
      assignment[index] = -1;
    }
    return 'none';
  };
  const outcome = place(0);
  if (outcome === 'found') {
    return assignment;
  }
  return outcome === 'budget' ? 'budget' : null;
}

/**
 * Packs whole stem groups into at most three parts of at most `maxOwnedFiles` paths each. The groups are taken
 * largest first (ties by their first path, so the result never depends on input order). The fewest parts win,
 * then the most even split (the smallest largest part); within one shape the first assignment of the search
 * wins, which is first-fit decreasing. The search spends at most `stepLimit` steps in all: finding nothing
 * inside the limit is `undecided`, never `impossible`. Pure and deterministic.
 */
export function packStemGroups(
  groups: readonly PathGroup[],
  maxOwnedFiles: number,
  stepLimit: number = SPLIT_SEARCH_STEP_LIMIT,
): PackResult {
  const ordered = [...groups].sort(
    (left, right) => right.paths.length - left.paths.length || compareUnitBytewise(left.firstPath, right.firstPath),
  );
  const sizes = ordered.map((group) => group.paths.length);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxOwnedFiles) {
    return { kind: 'ok', parts: [ordered.flatMap((group) => group.paths)].map((part) => Object.freeze(part)) };
  }
  if (total > MAX_PARTS * maxOwnedFiles) {
    return { kind: 'impossible' };
  }
  const budget = { remaining: stepLimit };
  for (let bins = Math.max(2, Math.ceil(total / maxOwnedFiles)); bins <= MAX_PARTS; bins += 1) {
    for (let cap = Math.ceil(total / bins); cap <= maxOwnedFiles; cap += 1) {
      const found = searchBins(sizes, bins, cap, budget);
      if (found === 'budget') {
        return { kind: 'undecided' };
      }
      if (found !== null) {
        const parts = Array.from({ length: bins }, () => [] as PathGroup[]);
        found.forEach((bin, index) => parts[bin]?.push(ordered[index] as PathGroup));
        const built = parts
          .map((part) => [...part].sort((left, right) => compareUnitBytewise(left.firstPath, right.firstPath)))
          .sort((left, right) => compareUnitBytewise(left[0]?.firstPath ?? '', right[0]?.firstPath ?? ''))
          .map((part) => Object.freeze(part.flatMap((group) => group.paths)));
        return { kind: 'ok', parts: built };
      }
    }
  }
  return { kind: 'impossible' };
}

/** The unsplittable code of a packing that did not give two or three parts, or null when it did. */
function packRefusal(packed: PackResult): UnsplittableReason | null {
  if (packed.kind === 'impossible') {
    return 'exceeds-sub-lane-cap';
  }
  if (packed.kind === 'undecided') {
    return 'split-undecided';
  }
  return packed.parts.length < 2 ? 'fewer-than-two-parts' : null;
}

function splitReasons(unit: InventoryUnit, parkCount: number, maxOwnedFiles: number): readonly SplitReason[] {
  const reasons: SplitReason[] = [];
  if (unit.ownedPaths.length > maxOwnedFiles) {
    reasons.push('too-many-owned-files');
  }
  if (parkCount >= PARK_LOOP_THRESHOLD) {
    reasons.push('repeated-parks');
  }
  return Object.freeze(reasons);
}

function declaredParts(unit: InventoryUnit, ownedPathParts: readonly (readonly string[])[]): readonly SplitPart[] {
  const partIds = ['a', 'b', 'c'] as const;
  // The parts array is frozen like its members: a JavaScript caller must not be able to
  // drop a part and then serialize a suggestion whose parts no longer match its merge order.
  return Object.freeze(
    ownedPathParts.map((ownedPaths, index) =>
      Object.freeze({
        partId: `${unit.id}${partIds[index] as 'a' | 'b' | 'c'}`,
        ownedPaths: Object.freeze([...ownedPaths]),
        landsAfter: Object.freeze(index === 0 ? [] : [`${unit.id}${partIds[index - 1] as 'a' | 'b' | 'c'}`]),
      }),
    ),
  );
}

/**
 * Suggest deterministic partitions for units that exceed the owned-file limit or were parked repeatedly.
 *
 * The untrusted envelope is read once through `snapshotPlainData`; the plain copy of `units` is then
 * validated by `buildUnitInventory`. `isProxy` is required: a JavaScript caller that omits it, or passes a
 * non-function, gets the refusal below. Every refusal is the fixed typed result
 * `{ ok: false, reason: 'invalid-input' }`, and no input value is echoed. On success the result contains
 * suggestions and eligible-but-unsplittable units, both ordered by unit id.
 */
export function suggestSplits(input: unknown, isProxy: IsProxy): SplitResult {
  if (typeof isProxy !== 'function') {
    return INVALID;
  }

  try {
    const snapshot = snapshotPlainData(input, isProxy, SPLIT_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return INVALID;
    }
    const envelope = readEnvelope(snapshot.value);
    if (envelope === null) {
      return INVALID;
    }

    const inventory = buildUnitInventory(envelope.units, isProxy);
    if (!inventory.ok) {
      return INVALID;
    }

    const knownUnitIds = new Set(inventory.units.map((unit) => unit.id));
    const parkCounts = new Map<string, number>();
    for (const entry of envelope.parkCounts) {
      if (!knownUnitIds.has(entry.unitId)) {
        return INVALID;
      }
      parkCounts.set(entry.unitId, entry.parkCount);
    }

    const suggestions: SplitSuggestion[] = [];
    const unsplittable: UnsplittableUnit[] = [];
    const parkCountUnknown: string[] = [];
    for (const unit of inventory.units) {
      if (unit.status === 'merged') {
        continue;
      }
      // No entry is "unknown", never "none": the unit is judged on owned files alone and reported as such.
      const knownParks = parkCounts.get(unit.id);
      if (knownParks === undefined) {
        parkCountUnknown.push(unit.id);
      }

      const reasons = splitReasons(unit, knownParks ?? 0, envelope.maxOwnedFiles);
      if (reasons.length === 0) {
        continue;
      }
      if (unit.status === 'active') {
        unsplittable.push(Object.freeze({ unitId: unit.id, reasons, unsplittable: 'active-unit' as const }));
        continue;
      }

      const groups = groupOwnedPaths(unit.ownedPaths);
      if (groups.some((group) => group.paths.length > envelope.maxOwnedFiles)) {
        unsplittable.push(Object.freeze({ unitId: unit.id, reasons, unsplittable: 'stem-group-too-large' as const }));
        continue;
      }
      const packed = packStemGroups(groups, envelope.maxOwnedFiles);
      const refusal = packRefusal(packed);
      if (packed.kind !== 'ok' || refusal !== null) {
        unsplittable.push(Object.freeze({ unitId: unit.id, reasons, unsplittable: refusal as NonNullable<typeof refusal> }));
        continue;
      }

      const parts = declaredParts(unit, packed.parts);
      if (parts.some((part) => knownUnitIds.has(part.partId))) {
        unsplittable.push(Object.freeze({ unitId: unit.id, reasons, unsplittable: 'part-id-collision' as const }));
        continue;
      }
      const checked = planAutoSplit(
        {
          parentOwnedPaths: unit.ownedPaths,
          parts: parts.map((part) => ({
            partId: part.partId,
            ownedPaths: part.ownedPaths,
            landsAfter: part.landsAfter,
          })),
        },
        isProxy,
      );
      if (checked.kind !== 'ok') {
        unsplittable.push(
          Object.freeze({
            unitId: unit.id,
            reasons,
            unsplittable: 'partition-rejected' as const,
          }),
        );
        continue;
      }

      suggestions.push(
        Object.freeze({
          unitId: unit.id,
          reasons,
          parts,
          mergeOrder: Object.freeze([...checked.mergeOrder]),
        }),
      );
    }

    return Object.freeze({
      ok: true,
      suggestions: Object.freeze(suggestions),
      unsplittable: Object.freeze(unsplittable),
      parkCountUnknown: Object.freeze(parkCountUnknown),
    });
  } catch {
    return INVALID;
  }
}
