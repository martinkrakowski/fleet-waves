/**
 * WUO2: the deterministic wave plan of a work-unit inventory for the suggest-only work-unit optimizer. Pure: no
 * I/O, no clock, no randomness, never throws, never mutates its input; equal input gives an equal plan.
 *
 * The untrusted envelope is read exactly once, through `snapshotPlainData`; every later read is of that frozen
 * snapshot. Whether two units conflict is decided only by `buildConflictGraph` (which uses the conductor's own
 * `laneRunOwnedPathsOverlap`); nothing here re-derives path overlap. Cost: `O(U^2 * P^2 + W * U^2)` with
 * `U <= 512` units, `P <= 256` paths per unit and `W <= U` waves, all bounded up front by the snapshot limits
 * below and by the `freeSlots` range. Every refusal is the fixed typed result `{ ok: false, reason: 'invalid-input' }`;
 * no input string or key is ever echoed into a refusal.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { buildConflictGraph } from './conflict-graph.js';
import { compareUnitBytewise } from './unit-inventory.js';
import type { InventoryUnit } from './unit-inventory.js';

export const WAVE_PLANNER_MAX_SLOTS = 64;

export interface PlannedWave {
  readonly index: number;
  readonly unitIds: readonly string[];
  readonly prerequisites: readonly string[];
}

/**
 * `unknown-dependency`, `dependency-cycle` and `no-capacity` are the units that can never be placed.
 * `held-unit` is a unit that waits behind an active or parked unit (it depends on one, or conflicts with the
 * paths it holds): the plan assumes held units stay held, so it is not placed until the holder is gone.
 * `blockedBy` names the unit id behind the block: the missing, held or unplaced dependency, or the holder.
 */
export interface BlockedUnit {
  readonly unitId: string;
  readonly reason: 'unknown-dependency' | 'dependency-cycle' | 'no-capacity' | 'held-unit';
  readonly blockedBy?: string;
}

export interface WavePlan {
  readonly waves: readonly PlannedWave[];
  readonly held: readonly string[];
  readonly blocked: readonly BlockedUnit[];
  readonly assumedFreeSlots: number;
}

export type WavePlanResult =
  | { readonly ok: true; readonly plan: WavePlan }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const WAVE_PLANNER_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: 512,
  maxNodes: 16384,
  maxStringLength: 256,
});

const ENVELOPE_KEYS: readonly string[] = ['units', 'freeSlots', 'criticalPath', 'scores'];

const INVALID: WavePlanResult = Object.freeze({ ok: false, reason: 'invalid-input' });

type BlockReason = BlockedUnit['reason'];

interface Block {
  readonly reason: BlockReason;
  readonly blockedBy?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/** Unit id -> position in `criticalPath`; null on a non-array, a non-string or empty id, or a duplicate. */
function readCriticalPath(value: unknown): ReadonlyMap<string, number> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  const ranks = new Map<string, number>();
  for (const item of items) {
    if (typeof item !== 'string' || item.length === 0 || ranks.has(item)) {
      return null;
    }
    ranks.set(item, ranks.size);
  }
  return ranks;
}

/** Unit id -> score; null on a non-array, an entry that is not `{ unitId, score }` with a finite score, or a duplicate. */
function readScores(value: unknown): ReadonlyMap<string, number> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  const scores = new Map<string, number>();
  for (const item of items) {
    if (!isRecord(item) || !hasExactKeys(item, ['unitId', 'score'])) {
      return null;
    }
    const { unitId, score } = item;
    if (typeof unitId !== 'string' || unitId.length === 0 || typeof score !== 'number' || !Number.isFinite(score)) {
      return null;
    }
    if (scores.has(unitId)) {
      return null;
    }
    scores.set(unitId, score);
  }
  return scores;
}

function isHeld(unit: InventoryUnit): boolean {
  return unit.status === 'active' || unit.status === 'parked';
}

function sortedDependencies(unit: InventoryUnit): readonly string[] {
  return [...unit.dependsOn].sort(compareUnitBytewise);
}

/**
 * The wave plan of `input`: `{ units, freeSlots, criticalPath, scores }` where `units` is the WUO1 unit list,
 * `freeSlots` an integer `0..64`, `criticalPath` the unit ids ranked first (in order) and `scores` a list of
 * `{ unitId, score }` (a missing score is 0; an id that names no unit is ignored).
 *
 * Wave 1 is every `queued` or `briefed` unit whose dependencies are all `merged`, that does not conflict with an
 * `active` or `parked` unit and not with an already chosen unit of the same wave, up to `freeSlots`, taken in
 * rank order: critical path first (as given), then higher score, then `id` bytewise. Each later wave repeats
 * with the previous waves' units treated as merged and the cap reset; its `prerequisites` are the earlier-wave
 * unit ids its units depend on or were deferred behind (a conflicting unit chosen first). Units that can never
 * be placed are under `blocked` with a fixed reason code, active and parked units are under `held`.
 *
 * Refuses with `{ ok: false, reason: 'invalid-input' }`: a missing or non-function `isProxy` (nothing could vouch
 * that the input is not a Proxy), a hostile or oversized envelope, a malformed or duplicate id in `units`,
 * `criticalPath` or `scores`, a score that is not finite, and a `freeSlots` that is not an integer in `0..64`.
 */
export function planWaves(input: unknown, isProxy?: IsProxy): WavePlanResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, WAVE_PLANNER_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !isRecord(snapshot.value) || !hasExactKeys(snapshot.value, ENVELOPE_KEYS)) {
    return INVALID;
  }
  const envelope = snapshot.value;
  const freeSlots = envelope.freeSlots;
  if (typeof freeSlots !== 'number' || !Number.isInteger(freeSlots) || freeSlots < 0 || freeSlots > WAVE_PLANNER_MAX_SLOTS) {
    return INVALID;
  }
  const critical = readCriticalPath(envelope.criticalPath);
  const scores = readScores(envelope.scores);
  if (critical === null || scores === null) {
    return INVALID;
  }
  const built = buildConflictGraph(envelope.units, isProxy);
  if (!built.ok) {
    return INVALID;
  }
  return Object.freeze({ ok: true, plan: buildPlan(built.graph.units, built.graph.edges, freeSlots, critical, scores) });
}

function buildPlan(
  units: readonly InventoryUnit[],
  edges: readonly { readonly unitA: string; readonly unitB: string }[],
  freeSlots: number,
  critical: ReadonlyMap<string, number>,
  scores: ReadonlyMap<string, number>,
): WavePlan {
  const byId = new Map<string, InventoryUnit>(units.map((unit) => [unit.id, unit]));
  const conflicts = new Map<string, string[]>(units.map((unit) => [unit.id, []]));
  for (const edge of edges) {
    conflicts.get(edge.unitA)?.push(edge.unitB);
    conflicts.get(edge.unitB)?.push(edge.unitA);
  }
  const held = units.filter(isHeld).map((unit) => unit.id);
  const blocks = new Map<string, Block>();

  const candidates = units.filter((unit) => unit.status === 'queued' || unit.status === 'briefed');
  const pool: InventoryUnit[] = [];
  for (const unit of candidates) {
    const root = rootBlock(unit, byId, conflicts);
    if (root !== null) {
      blocks.set(unit.id, root);
    } else if (freeSlots === 0) {
      blocks.set(unit.id, { reason: 'no-capacity' });
    } else {
      pool.push(unit);
    }
  }

  const rankOf = (unit: InventoryUnit): number => critical.get(unit.id) ?? Number.POSITIVE_INFINITY;
  const scoreOf = (unit: InventoryUnit): number => scores.get(unit.id) ?? 0;
  pool.sort((left, right) => {
    const leftRank = rankOf(left);
    const rightRank = rankOf(right);
    if (leftRank !== rightRank) {
      return leftRank < rightRank ? -1 : 1;
    }
    const leftScore = scoreOf(left);
    const rightScore = scoreOf(right);
    if (leftScore !== rightScore) {
      return rightScore < leftScore ? -1 : 1;
    }
    return compareUnitBytewise(left.id, right.id);
  });

  const merged = new Set(units.filter((unit) => unit.status === 'merged').map((unit) => unit.id));
  const placed = new Set<string>();
  const deferredBehind = new Map<string, Set<string>>();
  const waves: PlannedWave[] = [];
  let remaining = pool;
  while (remaining.length > 0) {
    const chosen: InventoryUnit[] = [];
    const chosenIds = new Set<string>();
    const rest: InventoryUnit[] = [];
    for (const unit of remaining) {
      if (!unit.dependsOn.every((dep) => merged.has(dep) || placed.has(dep))) {
        rest.push(unit);
        continue;
      }
      const ahead = (conflicts.get(unit.id) ?? []).filter((other) => chosenIds.has(other));
      if (ahead.length > 0) {
        const behind = deferredBehind.get(unit.id) ?? new Set<string>();
        ahead.forEach((other) => behind.add(other));
        deferredBehind.set(unit.id, behind);
        rest.push(unit);
      } else if (chosen.length >= freeSlots) {
        rest.push(unit);
      } else {
        chosen.push(unit);
        chosenIds.add(unit.id);
      }
    }
    if (chosen.length === 0) {
      break;
    }
    const prerequisites = new Set<string>();
    for (const unit of chosen) {
      unit.dependsOn.filter((dep) => placed.has(dep)).forEach((dep) => prerequisites.add(dep));
      deferredBehind.get(unit.id)?.forEach((other) => prerequisites.add(other));
    }
    waves.push(
      Object.freeze({
        index: waves.length + 1,
        unitIds: Object.freeze(chosen.map((unit) => unit.id)),
        prerequisites: Object.freeze([...prerequisites].sort(compareUnitBytewise)),
      }),
    );
    chosenIds.forEach((id) => placed.add(id));
    remaining = rest;
  }

  inheritBlocks(remaining, blocks);

  const blocked: BlockedUnit[] = [...blocks.entries()]
    .sort(([left], [right]) => compareUnitBytewise(left, right))
    .map(([unitId, block]) =>
      Object.freeze(block.blockedBy === undefined ? { unitId, reason: block.reason } : { unitId, reason: block.reason, blockedBy: block.blockedBy }),
    );
  return Object.freeze({
    waves: Object.freeze(waves),
    held: Object.freeze(held),
    blocked: Object.freeze(blocked),
    assumedFreeSlots: freeSlots,
  });
}

/** The block a unit has on its own: an unknown dependency, a held dependency or a conflict with a held unit. */
function rootBlock(
  unit: InventoryUnit,
  byId: ReadonlyMap<string, InventoryUnit>,
  conflicts: ReadonlyMap<string, readonly string[]>,
): Block | null {
  for (const dep of sortedDependencies(unit)) {
    const target = byId.get(dep);
    if (target === undefined) {
      return { reason: 'unknown-dependency', blockedBy: dep };
    }
    if (isHeld(target)) {
      return { reason: 'held-unit', blockedBy: dep };
    }
  }
  for (const other of conflicts.get(unit.id) ?? []) {
    const target = byId.get(other);
    if (target !== undefined && isHeld(target)) {
      return { reason: 'held-unit', blockedBy: other };
    }
  }
  return null;
}

/**
 * The units no wave could take, given the blocks already known: a unit behind a blocked dependency inherits that
 * dependency's reason; whatever is left only waits on itself or on another leftover, so it is a cycle.
 */
function inheritBlocks(unplaced: readonly InventoryUnit[], blocks: Map<string, Block>): void {
  const open = new Map<string, InventoryUnit>(unplaced.map((unit) => [unit.id, unit]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const unit of unplaced) {
      if (blocks.has(unit.id)) {
        continue;
      }
      for (const dep of sortedDependencies(unit)) {
        const inherited = blocks.get(dep);
        if (inherited !== undefined) {
          blocks.set(unit.id, { reason: inherited.reason, blockedBy: dep });
          changed = true;
          break;
        }
      }
    }
  }
  for (const unit of unplaced) {
    if (!blocks.has(unit.id)) {
      const waitingOn = sortedDependencies(unit).find((dep) => open.has(dep));
      blocks.set(unit.id, waitingOn === undefined ? { reason: 'dependency-cycle' } : { reason: 'dependency-cycle', blockedBy: waitingOn });
    }
  }
}
