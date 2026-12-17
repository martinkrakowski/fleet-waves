/**
 * WUO1: the pairwise conflict graph of an inventory of work units. Whether two units conflict is decided only
 * by the conductor's admission predicate `laneRunOwnedPathsOverlap`; nothing here re-derives path overlap.
 * Pure: no I/O, no clock, no randomness, never throws, never mutates its input.
 *
 * Cost: `O(U * K + U^2 * P^2)` with `U <= 512` units, `K <= 12` keys and `P <= 256` paths per unit. The bounds
 * are enforced once, in `O(1)` per container, by the snapshot inside `buildUnitInventory` before any pair is
 * scanned. Every refusal is the fixed typed result `{ ok: false, reason: 'invalid-input' }`.
 */

import type { IsProxy } from '@fleet/shared';
import { isSharedAppendPath, laneRunOwnedPathsOverlap } from './lane-run-packages.js';
import { compareUnitBytewise, buildUnitInventory } from './unit-inventory.js';
import type { InventoryUnit } from './unit-inventory.js';

export type ConflictReason = 'owned-path-overlap' | 'held-by-active-run';

export interface ConflictEdge {
  readonly unitA: string;
  readonly unitB: string;
  readonly sharedPaths: readonly string[];
  readonly reason: ConflictReason;
}

export interface ConflictGraph {
  readonly units: readonly InventoryUnit[];
  readonly edges: readonly ConflictEdge[];
  readonly conflictsByUnit: Readonly<Record<string, readonly string[]>>;
}

export type ConflictGraphResult =
  | { readonly ok: true; readonly graph: ConflictGraph }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const INVALID: ConflictGraphResult = Object.freeze({ ok: false, reason: 'invalid-input' });

/** The literal tree root an owned path names: trimmed, trailing `/` and glob segment stripped; null when empty. */
function literalRoot(ownedPath: string): string | null {
  const root = ownedPath
    .trim()
    .replace(/\/+$/u, '')
    .replace(/\/\*\*$|\/\*$|\*$/u, '');
  return root === '' ? null : root;
}

/**
 * The roots a unit owns outright, for reporting only. A shared append file (such as `yarn.lock`) is never
 * listed, because it is not what makes two units conflict.
 */
function reportableRoots(unit: InventoryUnit): ReadonlySet<string> {
  const roots = new Set<string>();
  for (const ownedPath of unit.ownedPaths) {
    const root = literalRoot(ownedPath);
    if (root !== null && !isSharedAppendPath(ownedPath)) {
      roots.add(root);
    }
  }
  return roots;
}

function isHeld(unit: InventoryUnit): boolean {
  return unit.status === 'active' || unit.status === 'parked';
}

/**
 * The conflict graph of `unitsInput`. The units are validated and ordered by `buildUnitInventory`, so the
 * result does not depend on input order: `edges` follow the sorted pair order (`unitA` before `unitB`),
 * `conflictsByUnit` holds an entry for every unit (empty when it conflicts with none) listing its neighbours in
 * sorted order, and `sharedPaths` is the sorted intersection of the two units' literal path roots (empty when
 * the units overlap only through one root nesting inside another, or through a fail-closed rule).
 * A pair that involves an active or parked unit is `held-by-active-run`, any other `owned-path-overlap`.
 *
 * `isProxy` is passed to `buildUnitInventory` unchanged; see there for its contract.
 */
export function buildConflictGraph(unitsInput: unknown, isProxy?: IsProxy): ConflictGraphResult {
  const inventory = buildUnitInventory(unitsInput, isProxy);
  if (!inventory.ok) {
    return INVALID;
  }
  const units = inventory.units;
  const roots = units.map(reportableRoots);
  const edges: ConflictEdge[] = [];
  const neighbours: string[][] = units.map(() => []);
  for (let i = 0; i < units.length; i += 1) {
    const a = units[i] as InventoryUnit;
    for (let j = i + 1; j < units.length; j += 1) {
      const b = units[j] as InventoryUnit;
      if (
        !laneRunOwnedPathsOverlap(
          { repository: a.repository, ownedPaths: a.ownedPaths },
          { repository: b.repository, ownedPaths: b.ownedPaths },
        )
      ) {
        continue;
      }
      const rootsB = roots[j] as ReadonlySet<string>;
      const sharedPaths = [...(roots[i] as ReadonlySet<string>)].filter((root) => rootsB.has(root)).sort(compareUnitBytewise);
      edges.push(
        Object.freeze({
          unitA: a.id,
          unitB: b.id,
          sharedPaths: Object.freeze(sharedPaths),
          reason: isHeld(a) || isHeld(b) ? 'held-by-active-run' : 'owned-path-overlap',
        }),
      );
      (neighbours[i] as string[]).push(b.id);
      (neighbours[j] as string[]).push(a.id);
    }
  }
  const conflictsByUnit: Record<string, readonly string[]> = Object.create(null) as Record<string, readonly string[]>;
  units.forEach((unit, index) => {
    conflictsByUnit[unit.id] = Object.freeze(neighbours[index] as string[]);
  });
  return Object.freeze({
    ok: true,
    graph: Object.freeze({
      units,
      edges: Object.freeze(edges),
      conflictsByUnit: Object.freeze(conflictsByUnit),
    }),
  });
}
