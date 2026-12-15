/**
 * WO1: pure domain module for automatic work ordering (work-board plan,
 * ordering section). It validates untrusted ordering facts once through
 * `snapshotPlainData`, builds the dependency and overlap graph over work-order
 * units (every `WorkOrderStateValue`) and over planned
 * lanes (the plan sidecar's own records, `status: 'planned' | 'deferred' |
 * 'dropped'`), evaluates the hard constraints and refuses cycles.
 *
 * Hard constraints:
 * - H1 (dependencies and prerequisites): `after` targets, `exclusiveOrder`
 *   predecessors and registered `prerequisiteWorkOrderIds` must be merged
 *   before a unit is ready; an unresolved reference keeps the unit not ready
 *   with an explicit blocker code. Exclusive-order predecessors wait too: a
 *   unit whose exclusive-order predecessor is unmerged is never returned
 *   ready.
 * - H2 (path, shared-file and package-key overlap): two units in the same
 *   repository whose owned paths, shared files or package keys overlap form a
 *   deterministic serial group; serial exclusion, never a precedence edge.
 * - H3 (Tier 2 shared-file merge-to-merge serialization): two Tier 2 units in
 *   the same repository sharing an exact file add a strict dependency chain so
 *   the successor (greater id) is not ready until its predecessor is `merged`
 *   — not merely inactive or in flight.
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
 * snapshot, then `O(U + E)` graph construction and an iterative (explicit
 * stack) DFS over at most `MAX_ORDERING_UNITS` nodes and `MAX_ORDERING_EDGES`
 * edges. H2 never scans unit pairs: overlaps are found through per-repository
 * term indexes — exact shared-file buckets, package-key buckets with bare-tree
 * (`packages` / `apps`) expansion, and an owned-root prefix trie with
 * shared-append exemption — so construction stays linear in the number of
 * units and overlap terms, not quadratic in units.
 */

import { canonicalRepositorySlug, snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';
import {
  isSharedAppendPath,
  laneRunPackageKeys,
} from './lane-run-packages.js';
import { PLANNED_LANE_STATUSES, PLANNED_LANE_TIERS } from './lane-plan-records.js';
import type { PlannedLaneStatus, PlannedLaneTier } from './lane-plan-records.js';
import { WORK_ORDER_STATES } from './value-objects/WorkOrderState.vo.js';
import type { WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many units (work orders plus planned lanes) in one ordering graph. */
export const MAX_ORDERING_UNITS = 500;

/** At most this many dependency edges (H1 plus H3) in one ordering graph. */
export const MAX_ORDERING_EDGES = 5_000;

/** Longest unit, repository or lane id this unit reads. */
const MAX_ORDERING_ID_LENGTH = 200;

/** Longest owned path, shared file, package or source name this unit reads. */
const MAX_ORDERING_TERM_LENGTH = 1_024;

/**
 * The non-null owned roots of an owned-path list, in order. Mirrors the private
 * root reduction in `lane-run-packages.ts` (the module's internal helper is not
 * exported, and this unit owns no edits there).
 */
function ownedRootsOf(ownedPaths: readonly string[]): string[] {
  const roots: string[] = [];
  for (const ownedPath of ownedPaths) {
    if (typeof ownedPath !== 'string') {
      continue;
    }
    const trimmed = ownedPath.trim();
    if (trimmed === '' || trimmed === '..') {
      continue;
    }
    let root = trimmed.replace(/\/+$/u, '');
    root = root.replace(/\/\*\*$|\/\*$|\*$/u, '');
    if (root !== '') {
      roots.push(root);
    }
  }
  return roots;
}

/** Whether an owned path has a `.` or `..` segment, so its literal text does not name which tree it means. */
function ownedPathHasDotSegment(ownedPath: string): boolean {
  return ownedPath.trim().split('/').some((segment) => segment === '.' || segment === '..');
}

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

/** One source reading attached to a unit or planned lane. */
export interface WorkOrderingSourceReading {
  readonly source: string;
  readonly status: 'read' | 'not-read';
  readonly reason?: string | null;
}

/** One work-order unit's declared ordering facts, exactly as an untrusted caller may send them. */
export interface WorkOrderingUnitInput {
  readonly id: string;
  readonly repository: string;
  readonly state: WorkOrderStateValue;
  readonly tier: 0 | 1 | 2;
  /** Absent reads as unknown overlap coverage, never as an empty path set. */
  readonly ownedPaths?: readonly string[];
  readonly sharedFiles?: readonly string[];
  readonly packages?: readonly string[];
  /** Ids of other units or planned lanes in the same facts this unit waits on. */
  readonly after?: readonly string[];
  /** Serial orders: each entry orders its lanes; lane k waits on lane k-1. */
  readonly exclusiveOrder?: readonly { readonly lanes: readonly string[] }[];
  readonly prerequisiteWorkOrderIds?: readonly string[];
  readonly sources?: readonly WorkOrderingSourceReading[];
}

/**
 * One planned lane's declared ordering facts (plan sidecar §3.2): a lane that
 * is not yet a work order, named by its plan status instead of a
 * `WorkOrderStateValue`. A planned lane is never `merged`, so anything waiting
 * on it stays not ready, and it participates in `after` edges, overlap serial
 * groups and cycle refusal exactly like a unit.
 */
export interface WorkOrderingPlannedLaneInput {
  readonly id: string;
  readonly repository: string;
  readonly status: PlannedLaneStatus;
  readonly tier: PlannedLaneTier;
  /** Planned lanes carry no owned paths yet: their overlap coverage is unknown. */
  readonly ownedPaths?: readonly string[];
  readonly sharedFiles?: readonly string[];
  readonly packages?: readonly string[];
  readonly after?: readonly string[];
  readonly sources?: readonly WorkOrderingSourceReading[];
}

/** The validated, frozen ordering facts: every field present and typed. */
export interface WorkOrderingFacts {
  readonly units: readonly WorkOrderingUnitInput[];
  readonly plannedLanes: readonly WorkOrderingPlannedLaneInput[];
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

/** A node's state: a work-order state, or a planned lane's plan status. */
export type WorkOrderingUnitState = WorkOrderStateValue | PlannedLaneStatus;

/** One evaluated unit or planned lane in the built graph. */
export interface WorkOrderingUnitNode {
  readonly id: string;
  readonly repository: string;
  readonly state: WorkOrderingUnitState;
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
   * `ownedPaths` are absent in a repository with more than one node. Never an
   * unreadable source read as clear or zero.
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
const PLANNED_LANE_KEYS: readonly string[] = [
  'id', 'repository', 'status', 'tier', 'ownedPaths', 'sharedFiles', 'packages',
  'after', 'sources',
];
const EXCLUSIVE_KEYS: readonly string[] = ['lanes'];
const SOURCE_KEYS: readonly string[] = ['source', 'status', 'reason'];
const ROOT_KEYS: readonly string[] = ['units', 'plannedLanes'];

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const ORDERING_STATES: readonly string[] = WORK_ORDER_STATES;
const LANE_STATUSES: readonly string[] = PLANNED_LANE_STATUSES;
const LANE_TIERS: readonly number[] = PLANNED_LANE_TIERS;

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

function readTierField(record: Record<string, unknown>, path: string): { ok: true; value: 0 | 1 | 2 } | ValidationFailure {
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

function readStatus(record: Record<string, unknown>, path: string): { ok: true; value: PlannedLaneStatus } | ValidationFailure {
  const value = record.status;
  if (!isString(value) || !LANE_STATUSES.includes(value)) {
    return invalid(`${path}.status`);
  }
  return { ok: true, value: value as PlannedLaneStatus };
}

/** The overlap and dependency fields shared by units and planned lanes. */
interface CommonFields {
  readonly ownedPaths: string[] | undefined;
  readonly sharedFiles: string[] | undefined;
  readonly packages: string[] | undefined;
  readonly after: string[] | undefined;
  readonly sources: WorkOrderingSourceReading[] | undefined;
}

function readCommonFields(record: Record<string, unknown>, path: string): { ok: true; value: CommonFields } | ValidationFailure {
  const ownedPaths = record.ownedPaths === undefined
    ? undefined
    : readStringArray(record, 'ownedPaths', path, MAX_ORDERING_TERM_LENGTH);
  if (ownedPaths !== undefined && !ownedPaths.ok) {
    return ownedPaths;
  }
  const sharedFiles = record.sharedFiles === undefined
    ? undefined
    : readStringArray(record, 'sharedFiles', path, MAX_ORDERING_TERM_LENGTH);
  if (sharedFiles !== undefined && !sharedFiles.ok) {
    return sharedFiles;
  }
  const packages = record.packages === undefined
    ? undefined
    : readStringArray(record, 'packages', path, MAX_ORDERING_TERM_LENGTH);
  if (packages !== undefined && !packages.ok) {
    return packages;
  }
  const after = record.after === undefined ? undefined : readStringArray(record, 'after', path, MAX_ORDERING_ID_LENGTH);
  if (after !== undefined && !after.ok) {
    return after;
  }
  let sources: WorkOrderingSourceReading[] | undefined;
  if (record.sources !== undefined) {
    const rawSources = record.sources;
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
  return {
    ok: true,
    value: {
      ownedPaths: ownedPaths === undefined ? undefined : ownedPaths.value,
      sharedFiles: sharedFiles === undefined ? undefined : sharedFiles.value,
      packages: packages === undefined ? undefined : packages.value,
      after: after === undefined ? undefined : after.value,
      sources,
    },
  };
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
  const rawPlanned = snapshot.plannedLanes === undefined ? [] : snapshot.plannedLanes;
  if (!Array.isArray(rawPlanned)) {
    return invalid('plannedLanes');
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
    const tier = readTierField(unit, path);
    if (!tier.ok) {
      return tier;
    }
    const common = readCommonFields(unit, path);
    if (!common.ok) {
      return common;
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
    const prerequisite = unit.prerequisiteWorkOrderIds === undefined
      ? undefined
      : readStringArray(unit, 'prerequisiteWorkOrderIds', path, MAX_ORDERING_ID_LENGTH);
    if (prerequisite !== undefined && !prerequisite.ok) {
      return prerequisite;
    }
    units.push({
      id: id.value,
      repository: repository.value,
      state: state.value,
      tier: tier.value,
      ...(common.value.ownedPaths === undefined ? {} : { ownedPaths: common.value.ownedPaths }),
      ...(common.value.sharedFiles === undefined ? {} : { sharedFiles: common.value.sharedFiles }),
      ...(common.value.packages === undefined ? {} : { packages: common.value.packages }),
      ...(common.value.after === undefined ? {} : { after: common.value.after }),
      ...(exclusiveOrder === undefined ? {} : { exclusiveOrder }),
      ...(prerequisite === undefined ? {} : { prerequisiteWorkOrderIds: prerequisite.value }),
      ...(common.value.sources === undefined ? {} : { sources: common.value.sources }),
    });
  }
  const plannedLanes: WorkOrderingPlannedLaneInput[] = [];
  for (let index = 0; index < rawPlanned.length; index += 1) {
    const lane = rawPlanned[index] as unknown;
    const path = `plannedLanes[${index}]`;
    if (!isPlainObject(lane)) {
      return invalid(path);
    }
    const keyFailure = checkKeys(lane, PLANNED_LANE_KEYS, path);
    if (keyFailure !== null) {
      return keyFailure;
    }
    const id = readString(lane, 'id', path, MAX_ORDERING_ID_LENGTH);
    if (!id.ok) {
      return id;
    }
    const repository = readString(lane, 'repository', path, MAX_ORDERING_ID_LENGTH);
    if (!repository.ok) {
      return repository;
    }
    const status = readStatus(lane, path);
    if (!status.ok) {
      return status;
    }
    const rawTier = lane.tier;
    if (typeof rawTier !== 'number' || !Number.isInteger(rawTier) || !LANE_TIERS.includes(rawTier)) {
      return invalid(`${path}.tier`);
    }
    const common = readCommonFields(lane, path);
    if (!common.ok) {
      return common;
    }
    plannedLanes.push({
      id: id.value,
      repository: repository.value,
      status: status.value,
      tier: rawTier as PlannedLaneTier,
      ...(common.value.ownedPaths === undefined ? {} : { ownedPaths: common.value.ownedPaths }),
      ...(common.value.sharedFiles === undefined ? {} : { sharedFiles: common.value.sharedFiles }),
      ...(common.value.packages === undefined ? {} : { packages: common.value.packages }),
      ...(common.value.after === undefined ? {} : { after: common.value.after }),
      ...(common.value.sources === undefined ? {} : { sources: common.value.sources }),
    });
  }
  // Each id appears at most once across units and planned lanes: a duplicate
  // id would silently merge two nodes' edges and readiness.
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit.id)) {
      return invalid('units.id');
    }
    seen.add(unit.id);
  }
  for (const lane of plannedLanes) {
    if (seen.has(lane.id)) {
      return invalid('plannedLanes.id');
    }
    seen.add(lane.id);
  }
  return { ok: true, facts: { units, plannedLanes } };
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
  /** Outgoing edges per source, insertion order, deduplicated. */
  readonly bySource = new Map<string, WorkOrderingEdge[]>();

  add(from: string, to: string, kind: WorkOrderingEdgeKind): boolean {
    if (this.edges.length >= MAX_ORDERING_EDGES) {
      return false;
    }
    const list = this.bySource.get(from);
    if (list !== undefined && list.some((edge) => edge.kind === kind && edge.to === to)) {
      return true;
    }
    this.edges.push({ from, to, kind });
    if (list === undefined) {
      this.bySource.set(from, [{ from, to, kind }]);
    } else {
      list.push({ from, to, kind });
    }
    return true;
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** One node in the combined graph: a work order or a planned lane. */
interface OrderingNode {
  readonly id: string;
  readonly repository: string;
  readonly state: WorkOrderingUnitState;
  readonly tier: 0 | 1 | 2;
  readonly ownedPaths: readonly string[] | undefined;
  readonly sharedFiles: readonly string[];
  readonly packages: readonly string[] | undefined;
  readonly after: readonly string[];
  readonly exclusiveOrder: readonly { readonly lanes: readonly string[] }[];
  readonly prerequisite: readonly string[];
  readonly sources: readonly WorkOrderingSourceReading[];
}

function toOrderingNode(unit: WorkOrderingUnitInput): OrderingNode {
  return {
    id: unit.id,
    repository: canonicalRepositorySlug(unit.repository),
    state: unit.state,
    tier: unit.tier,
    ownedPaths: unit.ownedPaths,
    sharedFiles: unit.sharedFiles ?? [],
    packages: unit.packages,
    after: unit.after ?? [],
    exclusiveOrder: unit.exclusiveOrder ?? [],
    prerequisite: unit.prerequisiteWorkOrderIds ?? [],
    sources: unit.sources ?? [],
  };
}

function toOrderingNodeFromLane(lane: WorkOrderingPlannedLaneInput): OrderingNode {
  return {
    id: lane.id,
    repository: canonicalRepositorySlug(lane.repository),
    state: lane.status,
    tier: lane.tier,
    ownedPaths: lane.ownedPaths,
    sharedFiles: lane.sharedFiles ?? [],
    packages: lane.packages,
    after: lane.after ?? [],
    exclusiveOrder: [],
    prerequisite: [],
    sources: lane.sources ?? [],
  };
}

/** Separator for composite index keys; unit ids never contain it. */
const KEY_SEPARATOR = '\u0000';

/**
 * Builds the ordering graph from already-validated, snapshotted facts.
 * Returns a refusal when the edge cap is exceeded or a cycle is found.
 */
function buildGraph(facts: WorkOrderingFacts): WorkOrderingGraphResult {
  const nodes = [
    ...facts.units.map(toOrderingNode),
    ...facts.plannedLanes.map(toOrderingNodeFromLane),
  ];
  const byId = new Map<string, OrderingNode>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  const idsSorted = nodes.map((node) => node.id).sort((a, b) => (a < b ? -1 : 1));

  // --- H1 edges ---
  const collector = new EdgeCollector();
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    for (const target of node.after) {
      if (byId.has(target)) {
        if (!collector.add(id, target, 'after')) {
          return tooManyEdges();
        }
      }
    }
    for (const target of node.prerequisite) {
      if (byId.has(target)) {
        if (!collector.add(id, target, 'prerequisite')) {
          return tooManyEdges();
        }
      }
    }
    for (const entry of node.exclusiveOrder) {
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

  // --- H2 serial groups (overlap, same repository), O(U + E) via term indexes ---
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
  const chainUnion = (ids: readonly string[]): void => {
    for (let k = 1; k < ids.length; k += 1) {
      union(ids[k - 1] as string, ids[k] as string);
    }
  };

  // R1: exact shared-file overlap — one bucket per (repository, file).
  const fileBuckets = new Map<string, string[]>();
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    for (const file of node.sharedFiles) {
      const key = `${node.repository}${KEY_SEPARATOR}${file}`;
      const bucket = fileBuckets.get(key);
      if (bucket === undefined) {
        fileBuckets.set(key, [id]);
      } else {
        bucket.push(id);
      }
    }
  }
  for (const ids of fileBuckets.values()) {
    if (ids.length >= 2) {
      chainUnion(ids);
    }
  }

  // R2: package-key overlap over the declared `packages` (both sides must
  // declare packages): one bucket per (repository, key), with a bare
  // `packages` / `apps` tree key overlapping its own child keys.
  const packageKeyBuckets = new Map<string, string[]>();
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    if (node.packages === undefined) {
      continue;
    }
    for (const key of laneRunPackageKeys(node.packages)) {
      const composite = `${node.repository}${KEY_SEPARATOR}${key}`;
      const bucket = packageKeyBuckets.get(composite);
      if (bucket === undefined) {
        packageKeyBuckets.set(composite, [id]);
      } else {
        bucket.push(id);
      }
    }
  }
  for (const ids of packageKeyBuckets.values()) {
    chainUnion(ids);
  }
  // Index each child bucket under every ancestor key prefix once, so the bare
  // `packages` / `apps` expansion below is a lookup per bare bucket, not a
  // nested scan over every bucket: construction stays O(own keys) + O(E).
  const childBucketsByPrefix = new Map<string, string[]>();
  // Membership sets mirroring each indexed bucket, so deduplication is a
  // constant-time check instead of a scan of a growing bucket.
  const childBucketSeen = new Map<string, Set<string>>();
  for (const [childComposite, childIds] of packageKeyBuckets) {
    const separatorAt = childComposite.indexOf(KEY_SEPARATOR);
    const key = childComposite.slice(separatorAt + KEY_SEPARATOR.length);
    let slashAt = key.indexOf('/');
    while (slashAt !== -1) {
      const prefix = childComposite.slice(0, separatorAt + KEY_SEPARATOR.length + slashAt);
      const first = childIds[0] as string;
      const indexed = childBucketsByPrefix.get(prefix);
      if (indexed === undefined) {
        childBucketsByPrefix.set(prefix, [first]);
        childBucketSeen.set(prefix, new Set([first]));
      } else {
        const seen = childBucketSeen.get(prefix) as Set<string>;
        if (!seen.has(first)) {
          seen.add(first);
          indexed.push(first);
        }
      }
      slashAt = key.indexOf('/', slashAt + 1);
    }
  }
  for (const [composite, ids] of packageKeyBuckets) {
    const [key] = composite.split(KEY_SEPARATOR).reverse() as [string];
    if (key !== 'packages' && key !== 'apps') {
      continue;
    }
    const bare = ids[0] as string;
    const childBuckets = childBucketsByPrefix.get(composite);
    if (childBuckets === undefined) {
      continue;
    }
    const bareUnion = parent.get(bare) ?? bare;
    for (const child of childBuckets) {
      union(bareUnion, child);
    }
  }

  // R3: owned-path overlap, per repository, over the `laneRunOwnedPathsOverlap`
  // relation classified per node so no pair scan is needed:
  // - a node whose owned paths carry a `.` or `..` segment, or a node with no
  //   usable root and no package key, overlaps (fails closed) every
  //   owned-path-bearing node of the repository: all of them union through a
  //   per-repository anchor;
  // - nodes with usable roots (A) overlap through a prefix trie of their roots
  //   (ancestor or equal, with the shared-append exemption at equal roots);
  // - nodes without roots but with package keys (B) overlap A and B nodes
  //   through the same package-key buckets, never A through A.
  const byRepository = new Map<string, OrderingNode[]>();
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    const members = byRepository.get(node.repository);
    if (members === undefined) {
      byRepository.set(node.repository, [node]);
    } else {
      members.push(node);
    }
  }
  /** Repositories with more than one node where some node names no owned paths. */
  const reposWithUnknownOverlap = new Set<string>();
  interface OwnedKeyBucket { readonly a: string[]; readonly b: string[] }
  for (const [repository, members] of byRepository) {
    if (members.length < 2) {
      continue;
    }
    const dotOrClosed: OrderingNode[] = [];
    const withRoots: OrderingNode[] = [];
    const keyOnly: OrderingNode[] = [];
    let anyWithoutOwnedPaths = false;
    for (const node of members) {
      if (node.ownedPaths === undefined) {
        anyWithoutOwnedPaths = true;
        continue;
      }
      if (node.ownedPaths.some(ownedPathHasDotSegment)) {
        dotOrClosed.push(node);
        continue;
      }
      if (ownedRootsOf(node.ownedPaths).length > 0) {
        withRoots.push(node);
      } else if (laneRunPackageKeys(node.ownedPaths).length > 0) {
        keyOnly.push(node);
      } else {
        dotOrClosed.push(node);
      }
    }
    if (anyWithoutOwnedPaths) {
      reposWithUnknownOverlap.add(repository);
    }
    if (dotOrClosed.length > 0) {
      // Fails closed against every owned-path-bearing node of the repository.
      const anchor = `${KEY_SEPARATOR}anchor${KEY_SEPARATOR}${repository}`;
      parent.set(anchor, anchor);
      for (const node of members) {
        if (node.ownedPaths !== undefined) {
          union(anchor, node.id);
        }
      }
      continue;
    }
    if (withRoots.length > 0) {
      // Prefix trie over owned roots; a terminal node records the units that
      // end there and which of them use the root from a non-shared path.
      interface TrieNode {
        readonly children: Map<string, TrieNode>;
        readonly ids: string[];
        readonly nonSharedIds: string[];
        /** Set once the terminal's constant-work union plan has been applied. */
        ancestorsChained: boolean;
      }
      const trieRoot: TrieNode = {
        children: new Map(),
        ids: [],
        nonSharedIds: [],
        ancestorsChained: false,
      };
      const nodeAt = (segments: readonly string[]): TrieNode => {
        let current = trieRoot;
        for (const segment of segments) {
          let child = current.children.get(segment);
          if (child === undefined) {
            child = { children: new Map(), ids: [], nonSharedIds: [], ancestorsChained: false };
            current.children.set(segment, child);
          }
          current = child;
        }
        return current;
      };
      /**
       * Joins every unit recorded at a trie node once, so a later visitor
       * overlaps the whole terminal for a single union instead of scanning
       * (and re-unioning) every recorded id each time it passes through.
       */
      const joinTerminal = (terminal: TrieNode): void => {
        if (terminal.ids.length > 1 && !terminal.ancestorsChained) {
          terminal.ancestorsChained = true;
          chainUnion(terminal.ids);
        }
      };
      const nonSharedRootsOf = (node: OrderingNode): ReadonlySet<string> =>
        new Set(ownedRootsOf((node.ownedPaths ?? []).filter((path) => !isSharedAppendPath(path))));
      // A unit's roots are deduplicated and distinct roots end at distinct trie
      // nodes, so each list receives an id at most once without a membership test.
      for (const node of withRoots) {
        const nonShared = nonSharedRootsOf(node);
        for (const root of new Set(ownedRootsOf(node.ownedPaths as readonly string[]))) {
          const terminal = nodeAt(root.split('/'));
          terminal.ids.push(node.id);
          if (nonShared.has(root)) {
            terminal.nonSharedIds.push(node.id);
          }
        }
      }
      for (const node of withRoots) {
        for (const root of new Set(ownedRootsOf(node.ownedPaths as readonly string[]))) {
          // A shared-only use of `root` (named only through a shared-append
          // path) is exempt from equal-root unions only; the terminal's
          // nonSharedIds record carries that below.
          const segments = root.split('/');
          let current: TrieNode = trieRoot;
          for (let depth = 0; depth < segments.length; depth += 1) {
            current = current.children.get(segments[depth] as string) as TrieNode;
            if (current.ids.length === 0) {
              continue;
            }
            const isTerminal = depth === segments.length - 1;
            if (!isTerminal) {
              // A strict ancestor terminal: the roots differ, so the visitor
              // overlaps every unit recorded there. Chain the terminal's ids
              // once and join through one representative: constant work per
              // visit, the same partition the pairwise unions produced.
              joinTerminal(current);
              union(node.id, current.ids[0] as string);
              continue;
            }
            // Equal roots: the shared-append exemption — a pair whose uses are
            // both shared-only never overlaps, anything else does. Every
            // terminal member visits its own terminal, so joining each visitor
            // to one non-shared representative reproduces the pairwise unions
            // for constant work per visit; with no non-shared member present,
            // every pair is shared-only and exempt.
            if (current.nonSharedIds.length > 0) {
              union(node.id, current.nonSharedIds[0] as string);
            }
          }
        }
      }
    }
    if (keyOnly.length > 0) {
      // Package-key rule between root-less nodes (B) and rooted nodes (A);
      // two rooted nodes never union through keys.
      const ownedKeyBuckets = new Map<string, OwnedKeyBucket>();
      for (const node of withRoots) {
        for (const key of laneRunPackageKeys(node.ownedPaths as readonly string[])) {
          const composite = `${repository}${KEY_SEPARATOR}${key}`;
          const bucket = ownedKeyBuckets.get(composite);
          if (bucket === undefined) {
            ownedKeyBuckets.set(composite, { a: [node.id], b: [] });
          } else {
            bucket.a.push(node.id);
          }
        }
      }
      for (const node of keyOnly) {
        for (const key of laneRunPackageKeys(node.ownedPaths as readonly string[])) {
          const composite = `${repository}${KEY_SEPARATOR}${key}`;
          const bucket = ownedKeyBuckets.get(composite);
          if (bucket === undefined) {
            ownedKeyBuckets.set(composite, { a: [], b: [node.id] });
          } else {
            bucket.b.push(node.id);
          }
        }
      }
      for (const [composite, bucket] of ownedKeyBuckets) {
        if (bucket.b.length > 0) {
          chainUnion(bucket.b);
          for (const id of bucket.a) {
            union(id, bucket.b[0] as string);
          }
        }
        const [repositoryKey, key] = composite.split(KEY_SEPARATOR) as [string, string];
        if (key !== 'packages' && key !== 'apps') {
          continue;
        }
        // A bare tree key overlaps its child keys when either side is a
        // root-less (B) node; the bare bucket's own members are already
        // connected above when a B is present.
        const bareFirst = bucket.b[0] ?? bucket.a[0];
        if (bareFirst === undefined) {
          continue;
        }
        for (const [childComposite, childBucket] of ownedKeyBuckets) {
          if (!childComposite.startsWith(`${repositoryKey}${KEY_SEPARATOR}${key}/`)) {
            continue;
          }
          if (bucket.b.length > 0) {
            for (const id of [...childBucket.a, ...childBucket.b]) {
              union(bareFirst, id);
            }
          } else {
            // Bare side is rooted (A): only the child's root-less members overlap.
            for (const id of childBucket.b) {
              union(bareFirst, id);
            }
          }
        }
      }
    }
  }

  // --- H3 Tier 2 shared-file merge-to-merge edges (exact file buckets) ---
  const tier2Buckets = new Map<string, string[]>();
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    if (node.tier !== 2) {
      continue;
    }
    // Deduplicate the unit's own shared-file entries first: a repeated entry
    // must not put the unit's id in its bucket twice (which would chain the
    // unit to itself and refuse the input as a cycle).
    for (const file of new Set(node.sharedFiles)) {
      const composite = `${node.repository}${KEY_SEPARATOR}${file}`;
      const bucket = tier2Buckets.get(composite);
      if (bucket === undefined) {
        tier2Buckets.set(composite, [id]);
      } else {
        bucket.push(id);
      }
    }
  }
  for (const ids of tier2Buckets.values()) {
    // A strict chain, lesser id first: every unit in the bucket waits on its
    // predecessor, so the last (greatest id) is not ready until the first is
    // `merged` — the same transitive serialization the pairwise edges gave.
    for (let k = 1; k < ids.length; k += 1) {
      if (ids[k] === ids[k - 1]) {
        continue;
      }
      if (!collector.add(ids[k] as string, ids[k - 1] as string, 'tier2-shared-file')) {
        return tooManyEdges();
      }
    }
  }

  // --- Cycle detection (H1 and H3 edges, iterative DFS, explicit stack) ---
  const color = new Map<string, number>();
  const path: string[] = [];
  const frames: DfsFrame[] = [];
  const dfsNeighborOf = (node: string): readonly string[] =>
    (collector.bySource.get(node) ?? []).map((edge) => edge.to);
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
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    if (node.ownedPaths === undefined && reposWithUnknownOverlap.has(node.repository)) {
      unknownTerms.add(`overlap-unknown:${node.id}`);
    }
  }
  // A not-read source leaves every evaluation that could depend on it unknown:
  // overlap for every unit sharing its repository, readiness for the unit
  // itself and for every unit that waits on it, directly or transitively.
  const notReadIds = new Set<string>();
  const notReadRepos = new Set<string>();
  for (const node of nodes) {
    if (node.sources.some((reading) => reading.status === 'not-read')) {
      notReadIds.add(node.id);
      notReadRepos.add(node.repository);
    }
  }
  const dependentsOf = new Map<string, string[]>();
  const addDependent = (target: string, waiter: string): void => {
    const list = dependentsOf.get(target);
    if (list === undefined) {
      dependentsOf.set(target, [waiter]);
    } else {
      list.push(waiter);
    }
  };
  for (const node of nodes) {
    for (const target of node.after) {
      addDependent(target, node.id);
    }
    for (const target of node.prerequisite) {
      addDependent(target, node.id);
    }
    for (const edge of collector.bySource.get(node.id) ?? []) {
      addDependent(edge.to, node.id);
    }
  }
  const unknownReadiness = new Set<string>(notReadIds);
  const pending = [...notReadIds];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    for (const waiter of dependentsOf.get(current) ?? []) {
      if (!unknownReadiness.has(waiter)) {
        unknownReadiness.add(waiter);
        pending.push(waiter);
      }
    }
  }
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    if (notReadRepos.has(node.repository)) {
      unknownTerms.add(`overlap-unknown:${node.id}`);
    }
  }
  const mergedIds = new Set<string>();
  for (const node of nodes) {
    if (node.state === 'merged') {
      mergedIds.add(node.id);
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
    .sort((a, b) => ((a.members[0] as string) < (b.members[0] as string) ? -1 : 1));
  const serialGroups: WorkOrderingSerialGroup[] = [];
  const groupIdsByUnit = new Map<string, string[]>();
  for (let index = 0; index < groupRoots.length; index += 1) {
    const group = groupRoots[index] as { root: string; members: string[] };
    const repository = (byId.get(group.members[0] as string) as OrderingNode).repository;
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
  const nodesOut: WorkOrderingUnitNode[] = [];
  for (const id of idsSorted) {
    const node = byId.get(id) as OrderingNode;
    const blockers: string[] = [];
    for (const target of node.after) {
      if (!byId.has(target)) {
        blockers.push('after-unresolved');
      } else if (!mergedIds.has(target)) {
        blockers.push('after-not-merged');
      }
    }
    for (const target of node.prerequisite) {
      if (!byId.has(target)) {
        blockers.push('prerequisite-unresolved');
      } else if (!mergedIds.has(target)) {
        blockers.push('prerequisite-not-merged');
      }
    }
    // H1 exclusive order and H3 shared file: any outgoing edge whose target
    // is not `merged` blocks readiness (predecessor-wait).
    for (const edge of collector.bySource.get(id) ?? []) {
      if ((edge.kind === 'exclusive-order' || edge.kind === 'tier2-shared-file') && !mergedIds.has(edge.to)) {
        blockers.push(edge.kind === 'exclusive-order' ? 'exclusive-order-not-merged' : 'tier2-shared-file-not-merged');
      }
    }
    for (const reading of node.sources) {
      if (reading.status === 'not-read') {
        unknownTerms.add(`source-not-read:${reading.source}`);
      }
    }
    const readyKnown = !unknownReadiness.has(id);
    nodesOut.push({
      id,
      repository: node.repository,
      state: node.state,
      tier: node.tier,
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
      units: nodesOut,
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
  if (facts.units.length + facts.plannedLanes.length > MAX_ORDERING_UNITS) {
    return { ok: false, reason: 'input-too-large', path: 'units' };
  }
  return buildGraph(facts);
}
