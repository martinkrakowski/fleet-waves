/**
 * WO1: pure domain module for automatic work ordering (work-board plan,
 * ordering section). It validates untrusted ordering facts once through
 * `snapshotPlainData`, builds the dependency and overlap graph over queued,
 * held and planned units, evaluates the hard constraints and refuses cycles.
 *
 * Hard constraints:
 * - H1 (dependencies and prerequisites): `after` targets, `exclusiveOrder`
 *   predecessors and registered `prerequisiteWorkOrderIds` must be merged
 *   before a unit is ready; an unresolved reference keeps the unit not ready
 *   with an explicit blocker code.
 * - H2 (path, shared-file and package-key overlap): two units in the same
 *   repository whose owned paths, shared files or package keys overlap form a
 *   deterministic serial group; serial exclusion, never a precedence edge.
 * - H3 (Tier 2 shared-file merge-to-merge serialization): two Tier 2 units in
 *   the same repository sharing an exact file add a strict dependency edge so
 *   the successor (greater id) is not ready until the predecessor (lesser id)
 *   is `merged` — not merely inactive or in flight.
 *
 * Pure: no model calls, no clock, no I/O, never throws. Every failure path
 * returns a typed refusal; untrusted input is read exactly once through
 * `snapshotPlainData` with a caller-supplied `isProxy` detector, so a Proxy is
 * refused with zero traps invoked and an own getter never runs. No offending
 * value is ever echoed into a refusal.
 *
 * Cost bounds: one bounded snapshot pass over the input (`O(own keys)` per
 * object: one `for...in` walk bounded by `maxKeys` plus one `Reflect.ownKeys`
 * enumeration inside `snapshotPlainData`), strict validation over the frozen
 * snapshot, `O(U + E)` graph construction and an iterative (explicit-stack)
 * DFS over at most `MAX_ORDERING_UNITS` nodes and `MAX_ORDERING_EDGES` edges.
 * H2 pair checks are `O(U^2)` bounded overlap calls over at most
 * `MAX_ORDERING_UNITS` units, each call linear in the pair's own paths.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';
import {
  laneRunOwnedPathsOverlap,
  laneRunPackagesOverlap,
} from './lane-run-packages.js';
import { WORK_ORDER_STATES } from './value-objects/WorkOrderState.vo.js';
import type { WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many units in one ordering graph. */
export const MAX_ORDERING_UNITS = 500;

/** At most this many dependency edges (H1 plus H3) in one ordering graph. */
export const MAX_ORDERING_EDGES = 5_000;

/** Longest unit or repository id this unit reads. */
const MAX_ORDERING_ID_LENGTH = 200;

/** Longest owned path, shared file, package or source name this unit reads. */
const MAX_ORDERING_TERM_LENGTH = 1_024;

/**
 * The snapshot limits every input is read through. Depths and key counts match
 * the shared defaults; `maxArrayLength` covers `MAX_ORDERING_UNITS` units with
 * their bounded arrays, and `maxNodes` bounds the whole walk so a hostile
 * oversized input aborts at the cap rather than being walked in full.
 */
export const WORK_ORDERING_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 16,
  maxKeys: 128,
  maxArrayLength: 64_000,
  maxNodes: 400_000,
  maxStringLength: 16_384,
});

// --- Input facts ----------------------------------------------------------

/** One source reading attached to a unit (same shape as a board source reading). */
export interface WorkOrderingSourceReading {
  readonly source: string;
  readonly status: 'read' | 'not-read';
  readonly reason?: string | null;
}

/** One unit's declared ordering facts, exactly as an untrusted caller may send them. */
export interface WorkOrderingUnitInput {
  readonly id: string;
  readonly repository: string;
  readonly state: WorkOrderStateValue;
  readonly tier: 0 | 1 | 2;
  /** Absent reads as unknown overlap coverage, never as an empty path set. */
  readonly ownedPaths?: readonly string[];
  readonly sharedFiles?: readonly string[];
  readonly packages?: readonly string[];
  /** Ids of other units in the same facts this unit waits on. */
  readonly after?: readonly string[];
  /** Serial orders: each entry orders its lanes; lane k waits on lane k-1. */
  readonly exclusiveOrder?: readonly { readonly lanes: readonly string[] }[];
  readonly prerequisiteWorkOrderIds?: readonly string[];
  readonly sources?: readonly WorkOrderingSourceReading[];
}

/** The validated, frozen ordering facts: every field present and typed. */
export interface WorkOrderingFacts {
  readonly units: readonly WorkOrderingUnitInput[];
}

// --- Graph ----------------------------------------------------------------

/** Why an edge exists: its hard constraint. */
export type WorkOrderingEdgeKind =
  | 'after'
  | 'exclusive-order'
  | 'prerequisite'
  | 'tier2-shared-file';

/**
 * One dependency edge, from the dependent unit to the unit it waits on
 * (predecessor first when the edge is read backwards).
 */
export interface WorkOrderingEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: WorkOrderingEdgeKind;
}

/** One H2 serial group: same repository, overlapping coverage. */
export interface WorkOrderingSerialGroup {
  readonly id: string;
  readonly repository: string;
  readonly unitIds: readonly string[];
}

/** One evaluated unit in the built graph. */
export interface WorkOrderingUnitNode {
  readonly id: string;
  readonly repository: string;
  readonly state: WorkOrderStateValue;
  readonly tier: 0 | 1 | 2;
  /** True when no H1 or H3 blocker stands; false also when unknown. */
  readonly ready: boolean;
  /** False when a not-read source leaves the readiness evaluation unknown. */
  readonly readyKnown: boolean;
  /** Sorted, deduplicated blocker codes; empty only with `readyKnown`. */
  readonly blockers: readonly string[];
  readonly serialGroupIds: readonly string[];
}

/** The built ordering graph: nodes, H1/H3 edges, H2 groups and unknown terms. */
export interface WorkOrderingGraph {
  readonly units: readonly WorkOrderingUnitNode[];
  readonly edges: readonly WorkOrderingEdge[];
  readonly serialGroups: readonly WorkOrderingSerialGroup[];
  /**
   * Every term this unit could not evaluate: `source-not-read:<source>` for an
   * unreadable source and `overlap-unknown:<unitId>` for a unit whose
   * `ownedPaths` are absent. Never an unreadable source read as clear or zero.
   */
  readonly unknownTerms: readonly string[];
}

// --- Refusals -------------------------------------------------------------

export type WorkOrderingRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'input-too-large'
  | 'cycle-in-records';

export interface WorkOrderingRefusal {
  readonly ok: false;
  readonly reason: WorkOrderingRefusalReason;
  readonly path: string | null;
  /** Set only for `cycle-in-records`: the cycle named in dependency order. */
  readonly cycle?: string;
}

export type WorkOrderingGraphResult =
  | { readonly ok: true; readonly graph: WorkOrderingGraph }
  | WorkOrderingRefusal;

// --- Snapshot refusal mapping ---------------------------------------------

function mapSnapshotReason(reason: PlainDataRefusalReason): WorkOrderingRefusalReason {
  switch (reason) {
    case 'proxy':
    case 'accessor':
    case 'sparse-array':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
    case 'hostile':
    case 'detector-threw':
      return 'hostile-input';
    case 'too-deep':
    case 'too-many-keys':
    case 'too-many-items':
    case 'too-many-nodes':
    case 'too-long':
      return 'input-too-large';
    default:
      // `not-plain`, `unsupported-type`, `non-finite-number`, `negative-zero`,
      // `invalid-limits`: malformed input, not a hostile runtime value.
      return 'invalid-input';
  }
}

// --- Strict validation ----------------------------------------------------

/** Keys an object shape allows; anything else (including `__proto__`,
 * `constructor`, `prototype`) is a refusal, checked against the frozen
 * snapshot's own keys. */
const UNIT_KEYS: readonly string[] = [
  'id', 'repository', 'state', 'tier', 'ownedPaths', 'sharedFiles', 'packages',
  'after', 'exclusiveOrder', 'prerequisiteWorkOrderIds', 'sources',
];
const EXCLUSIVE_KEYS: readonly string[] = ['lanes'];
const SOURCE_KEYS: readonly string[] = ['source', 'status', 'reason'];
const ROOT_KEYS: readonly string[] = ['units'];

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

// eslint-disable-next-line no-control-regex -- rejecting control characters is this validator's job, not matching text that contains them
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u;

function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER_PATTERN.test(value);
}

const ORDERING_STATES: readonly string[] = WORK_ORDER_STATES;

interface ValidationFailure {
  readonly ok: false;
  readonly reason: 'invalid-input';
  readonly path: string;
}

function invalid(path: string): ValidationFailure {
  return { ok: false, reason: 'invalid-input', path };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own keys only: a polluted prototype never supplies an allowed key. */
function ownKeysOf(record: Record<string, unknown>): readonly string[] {
  return Object.getOwnPropertyNames(record);
}

function checkKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): ValidationFailure | null {
  for (const key of ownKeysOf(record)) {
    if (!allowed.includes(key) || POLLUTING_KEYS.includes(key)) {
      return invalid(`${path}.${key}`);
    }
  }
  return null;
}

function readString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  maxLength: number,
): { ok: true; value: string } | ValidationFailure {
  const value = record[key];
  if (!isString(value) || value.length === 0 || value.length > maxLength || hasControlCharacter(value)) {
    return invalid(`${path}.${key}`);
  }
  return { ok: true, value };
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
  maxLength: number,
): { ok: true; value: string[] } | ValidationFailure {
  const value = record[key];
  if (!Array.isArray(value)) {
    return invalid(`${path}.${key}`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (!isString(item) || item.length === 0 || item.length > maxLength || hasControlCharacter(item)) {
      return invalid(`${path}.${key}`);
    }
    out.push(item);
  }
  return { ok: true, value: out };
}

function readTier(record: Record<string, unknown>, path: string): { ok: true; value: 0 | 1 | 2 } | ValidationFailure {
  const value = record.tier;
  if (typeof value !== 'number' || !Number.isInteger(value) || (value !== 0 && value !== 1 && value !== 2)) {
    return invalid(`${path}.tier`);
  }
  return { ok: true, value };
}

function readState(record: Record<string, unknown>, path: string): { ok: true; value: WorkOrderStateValue } | ValidationFailure {
  const value = record.state;
  if (!isString(value) || !ORDERING_STATES.includes(value)) {
    return invalid(`${path}.state`);
  }
  return { ok: true, value: value as WorkOrderStateValue };
}

function validateFacts(snapshot: Record<string, unknown>): { ok: true; facts: WorkOrderingFacts } | ValidationFailure {
  const rootKeys = checkKeys(snapshot, ROOT_KEYS, '');
  if (rootKeys !== null) {
    return rootKeys;
  }
  const rawUnits = snapshot.units;
  if (!Array.isArray(rawUnits)) {
    return invalid('units');
  }
  // Size over `MAX_ORDERING_UNITS` is the caller's `input-too-large` refusal,
  // not a shape failure; here only well-formedness is checked.
  const units: WorkOrderingUnitInput[] = [];
  for (let index = 0; index < rawUnits.length; index += 1) {
    const unit = rawUnits[index] as unknown;
    const path = `units[${index}]`;
    if (!isPlainObject(unit)) {
      return invalid(path);
    }
    const keyFailure = checkKeys(unit, UNIT_KEYS, path);
    if (keyFailure !== null) {
      return keyFailure;
    }
    const id = readString(unit, 'id', path, MAX_ORDERING_ID_LENGTH);
    if (!id.ok) {
      return id;
    }
    const repository = readString(unit, 'repository', path, MAX_ORDERING_ID_LENGTH);
    if (!repository.ok) {
      return repository;
    }
    const state = readState(unit, path);
    if (!state.ok) {
      return state;
    }
    const tier = readTier(unit, path);
    if (!tier.ok) {
      return tier;
    }
    const ownedPaths = unit.ownedPaths === undefined
      ? undefined
      : readStringArray(unit, 'ownedPaths', path, MAX_ORDERING_TERM_LENGTH);
    if (ownedPaths !== undefined && !ownedPaths.ok) {
      return ownedPaths;
    }
    const sharedFiles = unit.sharedFiles === undefined
      ? undefined
      : readStringArray(unit, 'sharedFiles', path, MAX_ORDERING_TERM_LENGTH);
    if (sharedFiles !== undefined && !sharedFiles.ok) {
      return sharedFiles;
    }
    const packages = unit.packages === undefined
      ? undefined
      : readStringArray(unit, 'packages', path, MAX_ORDERING_TERM_LENGTH);
    if (packages !== undefined && !packages.ok) {
      return packages;
    }
    const after = unit.after === undefined ? undefined : readStringArray(unit, 'after', path, MAX_ORDERING_ID_LENGTH);
    if (after !== undefined && !after.ok) {
      return after;
    }
    const prerequisite = unit.prerequisiteWorkOrderIds === undefined
      ? undefined
      : readStringArray(unit, 'prerequisiteWorkOrderIds', path, MAX_ORDERING_ID_LENGTH);
    if (prerequisite !== undefined && !prerequisite.ok) {
      return prerequisite;
    }
    let exclusiveOrder: { lanes: string[] }[] | undefined;
    if (unit.exclusiveOrder !== undefined) {
      const rawEntries = unit.exclusiveOrder;
      if (!Array.isArray(rawEntries)) {
        return invalid(`${path}.exclusiveOrder`);
      }
      exclusiveOrder = [];
      for (let entryIndex = 0; entryIndex < rawEntries.length; entryIndex += 1) {
        const entryPath = `${path}.exclusiveOrder[${entryIndex}]`;
        const entry = rawEntries[entryIndex] as unknown;
        if (!isPlainObject(entry)) {
          return invalid(entryPath);
        }
        const entryKeys = checkKeys(entry, EXCLUSIVE_KEYS, entryPath);
        if (entryKeys !== null) {
          return entryKeys;
        }
        const lanes = readStringArray(entry, 'lanes', entryPath, MAX_ORDERING_ID_LENGTH);
        if (!lanes.ok) {
          return lanes;
        }
        exclusiveOrder.push({ lanes: lanes.value });
      }
    }
    let sources: WorkOrderingSourceReading[] | undefined;
    if (unit.sources !== undefined) {
      const rawSources = unit.sources;
      if (!Array.isArray(rawSources)) {
        return invalid(`${path}.sources`);
      }
      sources = [];
      for (let sourceIndex = 0; sourceIndex < rawSources.length; sourceIndex += 1) {
        const sourcePath = `${path}.sources[${sourceIndex}]`;
        const source = rawSources[sourceIndex] as unknown;
        if (!isPlainObject(source)) {
          return invalid(sourcePath);
        }
        const sourceKeys = checkKeys(source, SOURCE_KEYS, sourcePath);
        if (sourceKeys !== null) {
          return sourceKeys;
        }
        const name = readString(source, 'source', sourcePath, MAX_ORDERING_TERM_LENGTH);
        if (!name.ok) {
          return name;
        }
        const status = source.status;
        if (status !== 'read' && status !== 'not-read') {
          return invalid(`${sourcePath}.status`);
        }
        const reason = source.reason;
        if (reason !== undefined && reason !== null && !isString(reason)) {
          return invalid(`${sourcePath}.reason`);
        }
        sources.push({
          source: name.value,
          status,
          ...(reason === undefined ? {} : { reason }),
        });
      }
    }
    units.push({
      id: id.value,
      repository: repository.value,
      state: state.value,
      tier: tier.value,
      ...(ownedPaths === undefined ? {} : { ownedPaths: ownedPaths.value }),
      ...(sharedFiles === undefined ? {} : { sharedFiles: sharedFiles.value }),
      ...(packages === undefined ? {} : { packages: packages.value }),
      ...(after === undefined ? {} : { after: after.value }),
      ...(exclusiveOrder === undefined ? {} : { exclusiveOrder }),
      ...(prerequisite === undefined ? {} : { prerequisiteWorkOrderIds: prerequisite.value }),
      ...(sources === undefined ? {} : { sources }),
    });
  }
  // Each id appears at most once: a duplicate id would silently merge two
  // units' edges and readiness.
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit.id)) {
      return invalid('units.id');
    }
    seen.add(unit.id);
  }
  return { ok: true, facts: { units } };
}

// --- Graph construction ---------------------------------------------------

const WHITE = 0;
const GREY = 1;
const BLACK = 2;

interface DfsFrame {
  readonly node: string;
  readonly neighbors: readonly string[];
  index: number;
}

/** Adds an edge, refusing (false) when the cap is exceeded. */
class EdgeCollector {
  readonly edges: WorkOrderingEdge[] = [];
  readonly bySource = new Map<string, string[]>();

  add(from: string, to: string, kind: WorkOrderingEdgeKind): boolean {
    if (this.edges.length >= MAX_ORDERING_EDGES) {
      return false;
    }
    this.edges.push({ from, to, kind });
    const list = this.bySource.get(from);
    if (list === undefined) {
      this.bySource.set(from, [to]);
    } else if (!list.includes(to)) {
      list.push(to);
    }
    return true;
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Builds the ordering graph from already-validated, snapshotted facts.
 * Returns a refusal when the edge cap is exceeded or a cycle is found.
 */
function buildGraph(facts: WorkOrderingFacts): WorkOrderingGraphResult {
  const units = facts.units;
  const byId = new Map<string, WorkOrderingUnitInput>();
  for (const unit of units) {
    byId.set(unit.id, unit);
  }
  const idsSorted = units.map((unit) => unit.id).sort((a, b) => (a < b ? -1 : 1));

  // --- H1 edges ---
  const collector = new EdgeCollector();
  for (const id of idsSorted) {
    const unit = byId.get(id) as WorkOrderingUnitInput;
    const after = unit.after ?? [];
    for (const target of after) {
      if (byId.has(target)) {
        if (!collector.add(id, target, 'after')) {
          return tooManyEdges();
        }
      }
    }
    const prerequisite = unit.prerequisiteWorkOrderIds ?? [];
    for (const target of prerequisite) {
      if (byId.has(target)) {
        if (!collector.add(id, target, 'prerequisite')) {
          return tooManyEdges();
        }
      }
    }
    const exclusiveOrder = unit.exclusiveOrder ?? [];
    for (const entry of exclusiveOrder) {
      const lanes = entry.lanes;
      for (let k = 1; k < lanes.length; k += 1) {
        const from = lanes[k] as string;
        const to = lanes[k - 1] as string;
        if (byId.has(from) && byId.has(to)) {
          if (!collector.add(from, to, 'exclusive-order')) {
            return tooManyEdges();
          }
        }
      }
    }
  }

  // --- H2 serial groups (overlap, same repository) ---
  const serialGroups: WorkOrderingSerialGroup[] = [];
  const groupIdsByUnit = new Map<string, string[]>();
  // Union-find over overlap pairs; groups later named deterministically.
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    let root = node;
    while (parent.get(root) !== root) {
      root = parent.get(root) as string;
    }
    let current = node;
    while (parent.get(current) !== root) {
      const next = parent.get(current) as string;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  for (const id of idsSorted) {
    parent.set(id, id);
  }
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(ra < rb ? ra : rb, ra < rb ? rb : ra);
    }
  };
  let overlapUnknown = false;
  for (let i = 0; i < idsSorted.length; i += 1) {
    const left = byId.get(idsSorted[i] as string) as WorkOrderingUnitInput;
    for (let j = i + 1; j < idsSorted.length; j += 1) {
      const right = byId.get(idsSorted[j] as string) as WorkOrderingUnitInput;
      if (left.repository !== right.repository) {
        continue;
      }
      const filesOverlap = (left.sharedFiles ?? []).some((file) => (right.sharedFiles ?? []).includes(file));
      const packagesOverlap = left.packages !== undefined && right.packages !== undefined && laneRunPackagesOverlap(
        { repository: left.repository, ownedPaths: left.packages },
        { repository: right.repository, ownedPaths: right.packages },
      );
      let ownedOverlap = false;
      if (left.ownedPaths === undefined || right.ownedPaths === undefined) {
        overlapUnknown = true;
      } else {
        ownedOverlap = laneRunOwnedPathsOverlap(
          { repository: left.repository, ownedPaths: left.ownedPaths },
          { repository: right.repository, ownedPaths: right.ownedPaths },
        );
      }
      if (filesOverlap || packagesOverlap || ownedOverlap) {
        union(left.id, right.id);
      }
    }
  }
  const membersByRoot = new Map<string, string[]>();
  for (const id of idsSorted) {
    const root = find(id);
    const members = membersByRoot.get(root);
    if (members === undefined) {
      membersByRoot.set(root, [id]);
    } else {
      members.push(id);
    }
  }
  // Groups hold at least two units (a single unit is never serialized against
  // itself), named `serial:<repository>:<index>` in ascending unit-id order.
  const groupRoots = [...membersByRoot.entries()]
    .filter(([, members]) => members.length >= 2)
    .map(([root, members]) => ({ root, members }))
    .sort((a, b) => (a.members[0] as string < (b.members[0] as string) ? -1 : 1));
  for (let index = 0; index < groupRoots.length; index += 1) {
    const group = groupRoots[index] as { root: string; members: string[] };
    const repository = (byId.get(group.members[0] as string) as WorkOrderingUnitInput).repository;
    const groupId = `serial:${repository}:${index}`;
    serialGroups.push({ id: groupId, repository, unitIds: [...group.members] });
    for (const member of group.members) {
      const ids = groupIdsByUnit.get(member);
      if (ids === undefined) {
        groupIdsByUnit.set(member, [groupId]);
      } else {
        ids.push(groupId);
      }
    }
  }

  // --- H3 Tier 2 shared-file merge-to-merge edges ---
  for (let i = 0; i < idsSorted.length; i += 1) {
    const left = byId.get(idsSorted[i] as string) as WorkOrderingUnitInput;
    if (left.tier !== 2 || (left.sharedFiles ?? []).length === 0) {
      continue;
    }
    for (let j = i + 1; j < idsSorted.length; j += 1) {
      const right = byId.get(idsSorted[j] as string) as WorkOrderingUnitInput;
      if (right.tier !== 2 || left.repository !== right.repository) {
        continue;
      }
      const shared = (left.sharedFiles ?? []).some((file) => (right.sharedFiles ?? []).includes(file));
      if (!shared) {
        continue;
      }
      // Deterministic direction: the lesser id merges first; the successor
      // (greater id) is not ready until the predecessor is `merged`.
      const predecessor = left.id < right.id ? left.id : right.id;
      const successor = left.id < right.id ? right.id : left.id;
      if (!collector.add(successor, predecessor, 'tier2-shared-file')) {
        return tooManyEdges();
      }
    }
  }

  // --- Cycle detection (H1 and H3 edges, iterative DFS, explicit stack) ---
  const color = new Map<string, number>();
  const path: string[] = [];
  const frames: DfsFrame[] = [];
  const dfsNeighborOf = (node: string): readonly string[] => collector.bySource.get(node) ?? [];
  const cycleOf = (greyNode: string): string => {
    const start = path.indexOf(greyNode);
    const rendered: string[] = [];
    for (let k = start; k < path.length; k += 1) {
      rendered.push(path[k] as string);
    }
    rendered.push(greyNode);
    return rendered.join(' -> ');
  };
  for (const id of idsSorted) {
    const startColor = color.get(id);
    if (startColor !== undefined && startColor !== WHITE) {
      continue;
    }
    color.set(id, GREY);
    path.push(id);
    frames.push({ node: id, neighbors: dfsNeighborOf(id), index: 0 });
    while (frames.length > 0) {
      const top = frames[frames.length - 1] as DfsFrame;
      if (top.index < top.neighbors.length) {
        const next = top.neighbors[top.index] as string;
        top.index += 1;
        const nextColor = color.get(next);
        if (nextColor === undefined || nextColor === WHITE) {
          color.set(next, GREY);
          path.push(next);
          frames.push({ node: next, neighbors: dfsNeighborOf(next), index: 0 });
        } else if (nextColor === GREY) {
          return {
            ok: false,
            reason: 'cycle-in-records',
            path: null,
            cycle: cycleOf(next),
          };
        }
      } else {
        color.set(top.node, BLACK);
        path.pop();
        frames.pop();
      }
    }
  }

  // --- Readiness (H1 and H3 blockers) and unknown terms ---
  const unknownTerms = new Set<string>();
  if (overlapUnknown) {
    for (const unit of units) {
      if (unit.ownedPaths === undefined) {
        unknownTerms.add(`overlap-unknown:${unit.id}`);
      }
    }
  }
  const mergedIds = new Set<string>();
  for (const unit of units) {
    if (unit.state === 'merged') {
      mergedIds.add(unit.id);
    }
  }
  const nodes: WorkOrderingUnitNode[] = [];
  for (const id of idsSorted) {
    const unit = byId.get(id) as WorkOrderingUnitInput;
    const blockers: string[] = [];
    for (const target of unit.after ?? []) {
      if (!byId.has(target)) {
        blockers.push('after-unresolved');
      } else if (!mergedIds.has(target)) {
        blockers.push('after-not-merged');
      }
    }
    for (const target of unit.prerequisiteWorkOrderIds ?? []) {
      if (!byId.has(target)) {
        blockers.push('prerequisite-unresolved');
      } else if (!mergedIds.has(target)) {
        blockers.push('prerequisite-not-merged');
      }
    }
    // H3: any Tier 2 shared-file predecessor that is not `merged` blocks.
    const tier2Edges = collector.edges.filter(
      (edge) => edge.kind === 'tier2-shared-file' && edge.from === id,
    );
    for (const edge of tier2Edges) {
      if (!mergedIds.has(edge.to)) {
        blockers.push('tier2-shared-file-not-merged');
      }
    }
    for (const reading of unit.sources ?? []) {
      if (reading.status === 'not-read') {
        unknownTerms.add(`source-not-read:${reading.source}`);
      }
    }
    const readyKnown = !(unit.sources ?? []).some((reading) => reading.status === 'not-read');
    nodes.push({
      id,
      repository: unit.repository,
      state: unit.state,
      tier: unit.tier,
      // Unknown readiness is never clear: `ready` stays false when a not-read
      // source leaves the evaluation unknown.
      ready: readyKnown && blockers.length === 0,
      readyKnown,
      blockers: sortedUnique(blockers),
      serialGroupIds: sortedUnique(groupIdsByUnit.get(id) ?? []),
    });
  }

  return {
    ok: true,
    graph: {
      units: nodes,
      edges: collector.edges,
      serialGroups,
      unknownTerms: sortedUnique([...unknownTerms]),
    },
  };
}

function tooManyEdges(): WorkOrderingRefusal {
  return { ok: false, reason: 'input-too-large', path: 'edges' };
}

// --- Entry point ----------------------------------------------------------

/**
 * Builds the work-ordering graph from untrusted ordering facts. `input` is
 * read exactly once through `snapshotPlainData` with the caller-supplied
 * `isProxy` detector; every later read uses the frozen snapshot. Never
 * throws; every failure path is a typed refusal that never echoes an
 * offending value.
 */
export function buildWorkOrderingGraph(input: unknown, isProxy: IsProxy): WorkOrderingGraphResult {
  if (input === null || input === undefined) {
    return { ok: false, reason: 'invalid-input', path: null };
  }
  const snapshot = snapshotPlainData(input, isProxy, WORK_ORDERING_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return {
      ok: false,
      reason: mapSnapshotReason(snapshot.reason),
      path: snapshot.path,
    };
  }
  const root = snapshot.value;
  if (!isPlainObject(root)) {
    return { ok: false, reason: 'invalid-input', path: null };
  }
  const validated = validateFacts(root as Record<string, unknown>);
  if (!validated.ok) {
    return validated;
  }
  const facts = validated.facts;
  if (facts.units.length > MAX_ORDERING_UNITS) {
    return { ok: false, reason: 'input-too-large', path: 'units' };
  }
  return buildGraph(facts);
}
