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

import { snapshotPlainData, type IsProxy, type PlainDataLimits, type PlainDataRefusalReason } from '@fleet/shared';
import {
  isSharedAppendPath,
  laneRunPackageKeys,
} from './lane-run-packages.js';
import { PLANNED_LANE_STATUSES, PLANNED_LANE_TIERS } from './lane-plan-records.js';
import { isZonedIsoDateTime } from './conductor-halt.js';
import { isOwnedPath, LANE_RUN_PARK_CLASSES } from './park-class.js';
import type { LaneRunParkClass } from './park-class.js';
import type { PlannedLaneStatus, PlannedLaneTier } from './lane-plan-records.js';
import { WORK_ORDER_STATES } from './value-objects/WorkOrderState.vo.js';
import type { WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many units (work orders plus planned lanes) in one ordering graph. */
export const MAX_ORDERING_UNITS = 500;

/** At most this many dependency edges (H1 plus H3) in one ordering graph. */
export const MAX_ORDERING_EDGES = 5_000;

/** At most this many held units (work orders blocked by active holds) in one ordering graph. */
export const MAX_ORDERING_HELD_UNITS = 1_000;

/** At most this many parked runs in one ordering graph. */
export const MAX_ORDERING_PARKED_RUNS = 500;

/** At most this many free slots available in a single wave. */
export const MAX_ORDERING_SLOTS = 1_000;

/** At most this many relieved unit ids per unit (deduplicated). */
export const MAX_ORDERING_RELIEVES = 64;

/**
 * Largest expected minutes for one unit or lane, known or derived from tier
 * rates. Keeps every critical-path sum (at most `MAX_ORDERING_UNITS` terms)
 * finite; a larger value is refused rather than read as infinite cost.
 */
const MAX_ORDERING_MINUTES = 1_000_000_000;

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

/** Bounds for the WO2 work-ordering policy, mirroring `ORDERING_BOUNDS` in `packages/installation/src/ordering-policy.ts`. */
export const WORK_ORDERING_POLICY_BOUNDS = Object.freeze({
  weights: Object.freeze({ relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }),
  bands: Object.freeze({ reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }),
  throttle: Object.freeze({ slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 }),
});

/** Default WO2 work-ordering policy (mirrors `DEFAULT_PROJECT_ORDERING_POLICY`). */
export const DEFAULT_WORK_ORDERING_POLICY: WorkOrderingPolicy = Object.freeze({
  weights: Object.freeze({ relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }),
  bands: Object.freeze({ reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }),
  throttle: Object.freeze({ slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 }),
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

/** WO2 ordering policy: weights, bands, and throttle, mirroring `DEFAULT_PROJECT_ORDERING_POLICY`. */
export interface WorkOrderingPolicy {
  readonly weights: Readonly<{ readonly relief: number; readonly criticalPath: number; readonly unblocks: number; readonly cost: number; readonly age: number }>;
  readonly bands: Readonly<{ readonly reliefStep: number; readonly criticalPathMinutes: number; readonly unblocksStep: number; readonly costMinutes: number; readonly maxWavesPassedOver: number }>;
  readonly throttle: Readonly<{ readonly slowPassSeconds: number; readonly gateQueueDepth: number; readonly maxStartsWhenThrottled: number }>;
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

/** WO2 scoring keys accepted only by `deriveWorkOrdering`; WO1's strict key checks stay unchanged. */
const DERIVE_UNIT_KEYS: readonly string[] = [...UNIT_KEYS, 'relieves', 'featureSetPriority', 'registeredAtIso', 'expectedMinutes'];
const DERIVE_LANE_KEYS: readonly string[] = [...PLANNED_LANE_KEYS, 'relieves', 'featureSetPriority', 'registeredAtIso', 'expectedMinutes'];
const DERIVE_ROOT_KEYS: readonly string[] = [
  'nowIso', 'freeSlots', 'slotBudget', 'units', 'plannedLanes', 'heldUnits', 'parkedRuns', 'tierRates', 'policy', 'sources',
];
const HELD_UNIT_KEYS: readonly string[] = ['workOrderId', 'blockerKind', 'blockerId', 'pathCode'];
const PARKED_RUN_KEYS: readonly string[] = ['workOrderId', 'parkClass', 'gateFailingFile'];
const TIER_RATE_KEYS: readonly string[] = ['medianMinutes', 'fixRoundRate', 'parkRate', 'medianParkDelayMinutes'];
const TIER_RATE_NOT_READ_KEYS: readonly string[] = ['status', 'reason'];
const POLICY_BLOCK_KEYS: readonly string[] = ['weights', 'bands', 'throttle'];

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
  readonly reason: 'invalid-input' | 'input-too-large';
  readonly path: string;
}

function invalid(path: string): ValidationFailure {
  return { ok: false, reason: 'invalid-input', path };
}

function tooLarge(path: string): ValidationFailure {
  return { ok: false, reason: 'input-too-large', path };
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
  const rawSources = record.sources;
  if (rawSources !== undefined) {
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

/** Optional WO2 scoring fields on a unit or planned lane. */
export interface WorkOrderingScoringFields {
  /** Declared relief targets: park classes or unit/lane ids. Derived proofs win over these. */
  readonly relieves?: readonly string[];
  /** Integer feature priority `-1000..1000`; absent reads as `0`. */
  readonly featureSetPriority?: number;
  /** Registration time; absent reads as age `0`. */
  readonly registeredAtIso?: string;
  /** Known expected minutes; absent reads as unknown cost, never as `0`. */
  readonly expectedMinutes?: number;
}

/** A unit with optional scoring fields (`deriveWorkOrdering` input). */
export interface WorkOrderingScoringUnitInput extends WorkOrderingUnitInput, WorkOrderingScoringFields {}
/** A planned lane with optional scoring fields (`deriveWorkOrdering` input). */
export interface WorkOrderingScoringPlannedLaneInput extends WorkOrderingPlannedLaneInput, WorkOrderingScoringFields {}

function readScoringFields(
  record: Record<string, unknown>,
  path: string,
): { ok: true; value: WorkOrderingScoringFields } | ValidationFailure {
  let relieves: string[] | undefined;
  if (record.relieves !== undefined) {
    if (Array.isArray(record.relieves) && record.relieves.length > MAX_ORDERING_RELIEVES) {
      return tooLarge(`${path}.relieves`);
    }
    const read = readStringArray(record, 'relieves', path, MAX_ORDERING_ID_LENGTH);
    if (!read.ok) {
      return read;
    }
    relieves = read.value;
  }
  let featureSetPriority: number | undefined;
  if (record.featureSetPriority !== undefined) {
    const value = record.featureSetPriority;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < -1000 || value > 1000 || Object.is(value, -0)) {
      return invalid(`${path}.featureSetPriority`);
    }
    featureSetPriority = value;
  }
  let registeredAtIso: string | undefined;
  if (record.registeredAtIso !== undefined) {
    const value = record.registeredAtIso;
    if (!isZonedIsoDateTime(value)) {
      return invalid(`${path}.registeredAtIso`);
    }
    registeredAtIso = value;
  }
  let expectedMinutes: number | undefined;
  if (record.expectedMinutes !== undefined) {
    const value = record.expectedMinutes;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_ORDERING_MINUTES || Object.is(value, -0)) {
      return invalid(`${path}.expectedMinutes`);
    }
    expectedMinutes = value;
  }
  return {
    ok: true,
    value: {
      ...(relieves === undefined ? {} : { relieves }),
      ...(featureSetPriority === undefined ? {} : { featureSetPriority }),
      ...(registeredAtIso === undefined ? {} : { registeredAtIso }),
      ...(expectedMinutes === undefined ? {} : { expectedMinutes }),
    },
  };
}

function validateFacts(
  snapshot: Record<string, unknown>,
  scoring: boolean,
): { ok: true; facts: WorkOrderingFacts; scoringFields: Map<string, WorkOrderingScoringFields> } | ValidationFailure {
  const rootKeys = checkKeys(snapshot, scoring ? DERIVE_ROOT_KEYS : ROOT_KEYS, '');
  if (rootKeys !== null) {
    return rootKeys;
  }
  const scoringFields = new Map<string, WorkOrderingScoringFields>();
  const rawUnits = snapshot.units;
  if (!Array.isArray(rawUnits)) {
    return invalid('units');
  }
  const rawPlanned = snapshot.plannedLanes === undefined ? [] : snapshot.plannedLanes;
  if (!Array.isArray(rawPlanned)) {
    return invalid('plannedLanes');
  }
  if (scoring && rawUnits.length + rawPlanned.length > MAX_ORDERING_UNITS) {
    return tooLarge('units');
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
    const keyFailure = checkKeys(unit, scoring ? DERIVE_UNIT_KEYS : UNIT_KEYS, path);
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
    if (scoring) {
      const scored = readScoringFields(unit, path);
      if (!scored.ok) {
        return scored;
      }
      scoringFields.set(id.value, scored.value);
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
    const keyFailure = checkKeys(lane, scoring ? DERIVE_LANE_KEYS : PLANNED_LANE_KEYS, path);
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
    if (scoring) {
      const scored = readScoringFields(lane, path);
      if (!scored.ok) {
        return scored;
      }
      scoringFields.set(id.value, scored.value);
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
  return { ok: true, facts: { units, plannedLanes }, scoringFields };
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
    repository: unit.repository,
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
    repository: lane.repository,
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
  const validated = validateFacts(root as Record<string, unknown>, false);
  if (!validated.ok) {
    return validated;
  }
  const facts = validated.facts;
  if (facts.units.length + facts.plannedLanes.length > MAX_ORDERING_UNITS) {
    return { ok: false, reason: 'input-too-large', path: 'units' };
  }
  return buildGraph(facts);
}

// ===========================================================================
// WO2: scoring bands and wave-based list scheduling (`deriveWorkOrdering`)
// ===========================================================================

/** One held work-order hold: `workOrderId` is blocked by `blockerId` (`active-work-order` or `open-pr`). */
export interface WorkOrderingHeldUnitInput {
  readonly workOrderId: string;
  readonly blockerKind: 'active-work-order' | 'open-pr';
  readonly blockerId: string;
  readonly pathCode?: string | null;
}

/** One parked run: `workOrderId` is parked with the class and the screened failing file, when known. */
export interface WorkOrderingParkedRunInput {
  readonly workOrderId: string;
  readonly parkClass: LaneRunParkClass;
  readonly gateFailingFile?: string | null;
}

/** Per-tier cost rates, or a marker that the tier's rates could not be read (never read as zero). */
export type WorkOrderingTierRateInput =
  | {
      readonly medianMinutes: number;
      readonly fixRoundRate: number;
      readonly parkRate: number;
      readonly medianParkDelayMinutes: number;
    }
  | { readonly status: 'not-read'; readonly reason?: string | null };

/** The full `deriveWorkOrdering` input contract (scoring fields on units and lanes). */
export interface WorkOrderingInput {
  readonly nowIso: string;
  readonly freeSlots: number;
  readonly slotBudget?: number;
  readonly units: readonly WorkOrderingScoringUnitInput[];
  readonly plannedLanes?: readonly WorkOrderingScoringPlannedLaneInput[];
  readonly heldUnits?: readonly WorkOrderingHeldUnitInput[];
  readonly parkedRuns?: readonly WorkOrderingParkedRunInput[];
  readonly tierRates?: Readonly<Partial<Record<'0' | '1' | '2', WorkOrderingTierRateInput>>>;
  readonly policy?: WorkOrderingPolicy;
  readonly sources?: readonly WorkOrderingSourceReading[];
}

/** One bounded number attached to a wave row. */
export interface WorkOrderingNumber {
  readonly code: string;
  readonly value: number;
}

/** One placed unit or planned lane in one wave. */
export interface WorkOrderingWaveRow {
  readonly unitId: string;
  readonly kind: 'work-order' | 'planned-lane';
  readonly wave: number;
  readonly position: number;
  readonly placementKind: 'critical-chain' | 'scored' | 'starvation-promoted';
  readonly reasonCodes: readonly string[];
  readonly numbers: readonly WorkOrderingNumber[];
}

/** One wave of placements. */
export interface WorkOrderingWave {
  readonly wave: number;
  readonly rows: readonly WorkOrderingWaveRow[];
}

/** One candidate skipped inside a wave because its H2 serial group was already occupied. */
export interface WorkOrderingSkippedUnit {
  readonly unitId: string;
  readonly wave: number;
  readonly reasonCode: 'overlap-with-critical-path' | 'overlap-with-higher-score';
  readonly blockedByUnitId: string;
}

/** One unit that never started. */
export interface WorkOrderingUnscheduledUnit {
  readonly unitId: string;
  readonly kind: 'work-order' | 'planned-lane';
  readonly blockers: readonly string[];
  readonly reasonCodes: readonly string[];
}

/** The derived ordering: waves, skips, never-starting units, the graph and unknown terms. */
export interface WorkOrderingDerivation {
  readonly computedAtIso: string;
  readonly freeSlots: number;
  readonly waves: readonly WorkOrderingWave[];
  readonly flatRows: readonly WorkOrderingWaveRow[];
  readonly skippedInWaves: readonly WorkOrderingSkippedUnit[];
  readonly unscheduled: readonly WorkOrderingUnscheduledUnit[];
  readonly graph: WorkOrderingGraph;
  readonly unknownTerms: readonly string[];
}

export type WorkOrderingResult =
  | { readonly ok: true; readonly ordering: WorkOrderingDerivation }
  | WorkOrderingRefusal;

// --- Derive-input validation ----------------------------------------------

const HELD_BLOCKER_KINDS: readonly string[] = ['active-work-order', 'open-pr'];

/** Integer bounds mirrored read-only from `ORDERING_BOUNDS` in `@fleet/installation` (never imported). */
const DERIVE_POLICY_BOUNDS: Readonly<Record<string, Readonly<{ min: number; max: number }>>> = Object.freeze({
  'weights.relief': Object.freeze({ min: 0, max: 100 }),
  'weights.criticalPath': Object.freeze({ min: 0, max: 100 }),
  'weights.unblocks': Object.freeze({ min: 0, max: 100 }),
  'weights.cost': Object.freeze({ min: 0, max: 100 }),
  'weights.age': Object.freeze({ min: 0, max: 100 }),
  'bands.reliefStep': Object.freeze({ min: 1, max: 100 }),
  'bands.criticalPathMinutes': Object.freeze({ min: 1, max: 1440 }),
  'bands.unblocksStep': Object.freeze({ min: 1, max: 100 }),
  'bands.costMinutes': Object.freeze({ min: 1, max: 1440 }),
  'bands.maxWavesPassedOver': Object.freeze({ min: 0, max: 100 }),
  'throttle.slowPassSeconds': Object.freeze({ min: 1, max: 86_400 }),
  'throttle.gateQueueDepth': Object.freeze({ min: 1, max: 1000 }),
  'throttle.maxStartsWhenThrottled': Object.freeze({ min: 1, max: 64 }),
});

/** A safe integer with no `-0`: `-0` is refused wherever a count or weight is read. */
function isSafeCount(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= min &&
    value <= max
  );
}

/** A finite non-negative number, `-0` refused. */
function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0) && value >= 0;
}

/** Code-unit order, so a sort never depends on the host's locale. */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * A repo-relative path a parked run's gate may name: no `..` segment, no
 * leading `/`, no control characters, non-empty and bounded.
 */
function isRelativeGatePath(value: unknown): value is string {
  if (!isString(value) || value.length === 0 || value.length > MAX_ORDERING_TERM_LENGTH) {
    return false;
  }
  // A backslash is a path separator on some hosts: `..\\x` must not pass as a
  // single harmless segment.
  if (hasControlCharacter(value) || value.startsWith('/') || value.includes('\\')) {
    return false;
  }
  return !value.split('/').some((segment) => segment === '..');
}

interface ParsedTierRates {
  readonly known: boolean;
  readonly medianMinutes: number;
  readonly fixRoundRate: number;
  readonly parkRate: number;
  readonly medianParkDelayMinutes: number;
}

interface ParsedHeldUnit {
  readonly workOrderId: string;
  readonly blockerKind: 'active-work-order' | 'open-pr';
  readonly blockerId: string;
}

interface ParsedParkedRun {
  readonly workOrderId: string;
  readonly parkClass: LaneRunParkClass;
  readonly gateFailingFile: string | null;
}

interface ParsedDeriveInput {
  readonly nowIso: string;
  readonly nowMs: number;
  readonly freeSlots: number;
  readonly slotBudget: number | undefined;
  readonly facts: WorkOrderingFacts;
  readonly scoringFields: Map<string, WorkOrderingScoringFields>;
  readonly heldUnits: readonly ParsedHeldUnit[];
  readonly parkedRuns: readonly ParsedParkedRun[];
  readonly tierRates: Readonly<Partial<Record<'0' | '1' | '2', ParsedTierRates>>> | undefined;
  readonly policy: WorkOrderingPolicy;
  readonly topSources: readonly WorkOrderingSourceReading[];
}

function readTierRates(snapshot: Record<string, unknown>): { ok: true; value: ParsedDeriveInput['tierRates'] } | ValidationFailure {
  const raw = snapshot.tierRates;
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(raw)) {
    return invalid('tierRates');
  }
  const tierKeys = checkKeys(raw, ['0', '1', '2'], 'tierRates');
  if (tierKeys !== null) {
    return tierKeys;
  }
  const rates: Partial<Record<'0' | '1' | '2', ParsedTierRates>> = {};
  for (const tierKey of ownKeysOf(raw)) {
    const tierPath = `tierRates.${tierKey}`;
    const value = raw[tierKey] as unknown;
    if (!isPlainObject(value)) {
      return invalid(tierPath);
    }
    if (value.status !== undefined) {
      // A not-read marker: the tier's rates are unknown, never zero.
      const notReadKeys = checkKeys(value, TIER_RATE_NOT_READ_KEYS, tierPath);
      if (notReadKeys !== null) {
        return notReadKeys;
      }
      if (value.status !== 'not-read') {
        return invalid(`${tierPath}.status`);
      }
      const reason = value.reason;
      if (reason !== undefined && reason !== null && !isString(reason)) {
        return invalid(`${tierPath}.reason`);
      }
      rates[tierKey as '0' | '1' | '2'] = {
        known: false,
        medianMinutes: 0,
        fixRoundRate: 0,
        parkRate: 0,
        medianParkDelayMinutes: 0,
      };
      continue;
    }
    const rateKeys = checkKeys(value, TIER_RATE_KEYS, tierPath);
    if (rateKeys !== null) {
      return rateKeys;
    }
    const medianMinutes = value.medianMinutes as unknown;
    const fixRoundRate = value.fixRoundRate as unknown;
    const parkRate = value.parkRate as unknown;
    const medianParkDelayMinutes = value.medianParkDelayMinutes as unknown;
    if (
      !isFiniteNonNegative(medianMinutes) ||
      !isFiniteNonNegative(fixRoundRate) ||
      !isFiniteNonNegative(parkRate) ||
      !isFiniteNonNegative(medianParkDelayMinutes)
    ) {
      return invalid(tierPath);
    }
    const derivedMinutes = medianMinutes * (1 + fixRoundRate) + parkRate * medianParkDelayMinutes;
    if (!(derivedMinutes <= MAX_ORDERING_MINUTES)) {
      return invalid(tierPath);
    }
    rates[tierKey as '0' | '1' | '2'] = {
      known: true,
      medianMinutes,
      fixRoundRate,
      parkRate,
      medianParkDelayMinutes,
    };
  }
  return { ok: true, value: rates };
}

type PolicyBlockName = 'weights' | 'bands' | 'throttle';

function readPolicyBlock(
  record: Record<string, unknown>,
  block: PolicyBlockName,
): { ok: true; value: Record<string, number> } | ValidationFailure {
  const raw = record[block];
  if (!isPlainObject(raw)) {
    return invalid(`policy.${block}`);
  }
  const allowed = Object.keys(DERIVE_POLICY_BOUNDS)
    .filter((key) => key.startsWith(`${block}.`))
    .map((key) => key.slice(block.length + 1));
  const keyFailure = checkKeys(raw, allowed, `policy.${block}`);
  if (keyFailure !== null) {
    return keyFailure;
  }
  const present = ownKeysOf(raw);
  for (const field of allowed) {
    if (!present.includes(field)) {
      return invalid(`policy.${block}.${field}`);
    }
  }
  const out: Record<string, number> = {};
  for (const field of present) {
    const boundsKey = `${block}.${field}`;
    const value = raw[field];
    if (!isSafeCount(value, DERIVE_POLICY_BOUNDS[boundsKey]!.min, DERIVE_POLICY_BOUNDS[boundsKey]!.max)) {
      return invalid(`policy.${boundsKey}`);
    }
    out[field] = value;
  }
  return { ok: true, value: out };
}

function validateDeriveParts(snapshot: Record<string, unknown>): { ok: true; value: ParsedDeriveInput } | ValidationFailure {
  const nowIso = snapshot.nowIso;
  if (!isZonedIsoDateTime(nowIso)) {
    return invalid('nowIso');
  }
  const nowMs = Date.parse(nowIso);
  const freeSlots = snapshot.freeSlots;
  if (!isSafeCount(freeSlots, 0, MAX_ORDERING_SLOTS)) {
    return invalid('freeSlots');
  }
  let slotBudget: number | undefined;
  if (snapshot.slotBudget !== undefined) {
    if (!isSafeCount(snapshot.slotBudget, 1, MAX_ORDERING_SLOTS)) {
      return invalid('slotBudget');
    }
    slotBudget = snapshot.slotBudget;
  }
  const validated = validateFacts(snapshot, true);
  if (!validated.ok) {
    return validated;
  }
  const heldUnits: ParsedHeldUnit[] = [];
  if (snapshot.heldUnits !== undefined) {
    const raw = snapshot.heldUnits;
    if (!Array.isArray(raw)) {
      return invalid('heldUnits');
    }
    if (raw.length > MAX_ORDERING_HELD_UNITS) {
      return tooLarge('heldUnits');
    }
    for (let index = 0; index < raw.length; index += 1) {
      const path = `heldUnits[${index}]`;
      const entry = raw[index] as unknown;
      if (!isPlainObject(entry)) {
        return invalid(path);
      }
      const keys = checkKeys(entry, HELD_UNIT_KEYS, path);
      if (keys !== null) {
        return keys;
      }
      const workOrderId = readString(entry, 'workOrderId', path, MAX_ORDERING_ID_LENGTH);
      if (!workOrderId.ok) {
        return workOrderId;
      }
      const blockerId = readString(entry, 'blockerId', path, MAX_ORDERING_ID_LENGTH);
      if (!blockerId.ok) {
        return blockerId;
      }
      const blockerKind = entry.blockerKind;
      if (!isString(blockerKind) || !HELD_BLOCKER_KINDS.includes(blockerKind)) {
        return invalid(`${path}.blockerKind`);
      }
      const pathCode = entry.pathCode;
      if (pathCode !== undefined && pathCode !== null && !isString(pathCode)) {
        return invalid(`${path}.pathCode`);
      }
      heldUnits.push({ workOrderId: workOrderId.value, blockerKind: blockerKind as ParsedHeldUnit['blockerKind'], blockerId: blockerId.value });
    }
  }
  const parkedRuns: ParsedParkedRun[] = [];
  if (snapshot.parkedRuns !== undefined) {
    const raw = snapshot.parkedRuns;
    if (!Array.isArray(raw)) {
      return invalid('parkedRuns');
    }
    if (raw.length > MAX_ORDERING_PARKED_RUNS) {
      return tooLarge('parkedRuns');
    }
    for (let index = 0; index < raw.length; index += 1) {
      const path = `parkedRuns[${index}]`;
      const entry = raw[index] as unknown;
      if (!isPlainObject(entry)) {
        return invalid(path);
      }
      const keys = checkKeys(entry, PARKED_RUN_KEYS, path);
      if (keys !== null) {
        return keys;
      }
      const workOrderId = readString(entry, 'workOrderId', path, MAX_ORDERING_ID_LENGTH);
      if (!workOrderId.ok) {
        return workOrderId;
      }
      const parkClass = entry.parkClass;
      if (!isString(parkClass) || !(LANE_RUN_PARK_CLASSES as readonly string[]).includes(parkClass)) {
        return invalid(`${path}.parkClass`);
      }
      let gateFailingFile: string | undefined;
      const rawFile = entry.gateFailingFile;
      if (rawFile !== undefined && rawFile !== null) {
        if (!isRelativeGatePath(rawFile)) {
          return invalid(`${path}.gateFailingFile`);
        }
        gateFailingFile = rawFile;
      }
      parkedRuns.push({
        workOrderId: workOrderId.value,
        parkClass: parkClass as LaneRunParkClass,
        gateFailingFile: gateFailingFile ?? null,
      });
    }
  }
  const rates = readTierRates(snapshot);
  if (!rates.ok) {
    return rates;
  }
  let policy: WorkOrderingPolicy = DEFAULT_WORK_ORDERING_POLICY;
  if (snapshot.policy !== undefined) {
    const raw = snapshot.policy;
    if (!isPlainObject(raw)) {
      return invalid('policy');
    }
    const blockKeys = checkKeys(raw, POLICY_BLOCK_KEYS, 'policy');
    if (blockKeys !== null) {
      return blockKeys;
    }
    const weights = readPolicyBlock(raw, 'weights');
    if (!weights.ok) {
      return weights;
    }
    const bands = readPolicyBlock(raw, 'bands');
    if (!bands.ok) {
      return bands;
    }
    const throttle = readPolicyBlock(raw, 'throttle');
    if (!throttle.ok) {
      return throttle;
    }
    policy = {
      weights: Object.freeze({
        relief: weights.value.relief!,
        criticalPath: weights.value.criticalPath!,
        unblocks: weights.value.unblocks!,
        cost: weights.value.cost!,
        age: weights.value.age!,
      }),
      bands: Object.freeze({
        reliefStep: bands.value.reliefStep!,
        criticalPathMinutes: bands.value.criticalPathMinutes!,
        unblocksStep: bands.value.unblocksStep!,
        costMinutes: bands.value.costMinutes!,
        maxWavesPassedOver: bands.value.maxWavesPassedOver!,
      }),
      throttle: Object.freeze({
        slowPassSeconds: throttle.value.slowPassSeconds!,
        gateQueueDepth: throttle.value.gateQueueDepth!,
        maxStartsWhenThrottled: throttle.value.maxStartsWhenThrottled!,
      }),
    };
  }
  let topSources: WorkOrderingSourceReading[] = [];
  if (snapshot.sources !== undefined) {
    const reading: { ok: true; value: CommonFields } | ValidationFailure = readCommonFields({ sources: snapshot.sources }, '');
    if (!reading.ok) {
      return reading.path.startsWith('.sources') ? invalid(reading.path.slice(1)) : reading;
    }
    topSources = reading.value.sources ?? [];
  }
  return {
    ok: true,
    value: {
      nowIso,
      nowMs,
      freeSlots,
      slotBudget,
      facts: validated.facts,
      scoringFields: validated.scoringFields,
      heldUnits,
      parkedRuns,
      tierRates: rates.value,
      policy,
      topSources,
    },
  };
}

// --- Derived metrics ------------------------------------------------------

const RELIEF_CODE_HELD = 'relieves-held-unit';
const RELIEF_CODE_GATE = 'relieves-gate-outside-owned';
const RELIEF_CODE_DECLARED_PARK = 'relieves-declared-park';
const RELIEF_CODE_DECLARED_UNIT = 'relieves-declared-unit';

interface ScoringNode {
  readonly id: string;
  readonly kind: 'work-order' | 'planned-lane';
  readonly partition: 'merged' | 'terminal' | 'inflight' | 'candidate';
  readonly tier: 0 | 1 | 2;
  readonly featureSetPriority: number;
  readonly registeredAtIso: string | undefined;
  readonly cost: number | null;
  readonly reliefTargets: readonly string[];
  readonly reliefCodes: readonly string[];
  readonly reliefCount: number;
  readonly openPrHeld: boolean;
  readonly activeWorkOrderBlockers: readonly string[];
}

const TERMINAL_STATES: readonly string[] = ['stopped', 'dropped', 'deferred'];
const INFLIGHT_STATES: readonly string[] = ['implementing', 'verifying', 'reviewing', 'fixing', 'ready-to-merge'];

/**
 * Relief per unit: derived proofs (held holds attributed to their blocker,
 * gate-outside-owned failing files matched against owned paths) win over
 * declared `relieves` entries, which only add targets no derived proof of the
 * same unit already claimed. Deduplicated per unit. Derived targets are never
 * truncated: their count is bounded by the held and parked input bounds, and
 * declared entries are bounded by `MAX_ORDERING_RELIEVES` at validation.
 *
 * Cost bound: derived proofs are `O(H + P * U)` (one owned-path test per
 * parked gate per unit); declared entries add at most `U * MAX_ORDERING_RELIEVES`
 * lookups against the parked list.
 */
function computeRelief(
  facts: WorkOrderingFacts,
  heldUnits: readonly ParsedHeldUnit[],
  parkedRuns: readonly ParsedParkedRun[],
  scoringFields: Map<string, WorkOrderingScoringFields>,
): Map<string, { targets: string[]; codes: string[] }> {
  const relief = new Map<string, { targets: Set<string>; codes: string[] }>();
  const add = (unitId: string, target: string, code: string): void => {
    let entry = relief.get(unitId);
    if (entry === undefined) {
      entry = { targets: new Set(), codes: [] };
      relief.set(unitId, entry);
    }
    entry.targets.add(target);
    if (!entry.codes.includes(code)) {
      entry.codes.push(code);
    }
  };
  const derived = new Map<string, Set<string>>();
  const derivedOf = (unitId: string): Set<string> => {
    let set = derived.get(unitId);
    if (set === undefined) {
      set = new Set();
      derived.set(unitId, set);
    }
    return set;
  };
  // Derived proof 1: a held hold is relieved by its active work-order blocker.
  for (const held of heldUnits) {
    if (held.blockerKind === 'active-work-order') {
      add(held.blockerId, held.workOrderId, RELIEF_CODE_HELD);
      derivedOf(held.blockerId).add(held.workOrderId);
    }
  }
  // Derived proof 2: a gate-outside-owned failing file is relieved by every
  // unit owning that path (the parked run's own unit never relieves itself).
  for (const parked of parkedRuns) {
    if (parked.parkClass !== 'gate-outside-owned' || parked.gateFailingFile === null) {
      continue;
    }
    for (const unit of facts.units) {
      if (unit.id === parked.workOrderId || unit.ownedPaths === undefined) {
        continue;
      }
      if (isOwnedPath(parked.gateFailingFile, unit.ownedPaths)) {
        add(unit.id, parked.workOrderId, RELIEF_CODE_GATE);
        derivedOf(unit.id).add(parked.workOrderId);
      }
    }
  }
  // Declared entries: only parks/holds not already claimed by this unit's own
  // derived proofs.
  const parkClasses: readonly string[] = LANE_RUN_PARK_CLASSES;
  for (const unit of facts.units) {
    const declared = scoringFields.get(unit.id)?.relieves;
    if (declared === undefined) {
      continue;
    }
    for (const entry of declared) {
      if (parkClasses.includes(entry)) {
        for (const parked of parkedRuns) {
          if (
            parked.parkClass === entry &&
            !derivedOf(unit.id).has(parked.workOrderId) &&
            parked.workOrderId !== unit.id
          ) {
            add(unit.id, parked.workOrderId, RELIEF_CODE_DECLARED_PARK);
          }
        }
      } else if (entry !== unit.id && !derivedOf(unit.id).has(entry)) {
        add(unit.id, entry, RELIEF_CODE_DECLARED_UNIT);
      }
    }
  }
  for (const lane of facts.plannedLanes) {
    const declared = scoringFields.get(lane.id)?.relieves;
    if (declared === undefined) {
      continue;
    }
    for (const entry of declared) {
      if (parkClasses.includes(entry)) {
        // A lane's declared park class relieves the parked runs in that class,
        // exactly like a unit's declared park class.
        for (const parked of parkedRuns) {
          if (
            parked.parkClass === entry &&
            !derivedOf(lane.id).has(parked.workOrderId) &&
            parked.workOrderId !== lane.id
          ) {
            add(lane.id, parked.workOrderId, RELIEF_CODE_DECLARED_PARK);
          }
        }
      } else if (entry !== lane.id && !derivedOf(lane.id).has(entry)) {
        add(lane.id, entry, RELIEF_CODE_DECLARED_UNIT);
      }
    }
  }
  return new Map([...relief].map(([unitId, entry]) => [unitId, { targets: [...entry.targets], codes: entry.codes }] as const));
}

/**
 * The iterative topological walk over H1/H3 dependency edges (never recursive):
 * topological order of the waiter->target edges, so every prerequisite is
 * visited after all of the nodes that wait on it.
 */
function topoOrderWaitersFirst(
  ids: readonly string[],
  waitsOn: ReadonlyMap<string, string[]>,
): string[] {
  const indegree = new Map<string, number>();
  for (const id of ids) {
    indegree.set(id, 0);
  }
  for (const [waiter, targets] of waitsOn) {
    if (!indegree.has(waiter)) {
      continue;
    }
    for (const target of targets) {
      if (indegree.has(target)) {
        indegree.set(target, (indegree.get(target) ?? 0) + 1);
      }
    }
  }
  const order: string[] = ids.filter((id) => indegree.get(id) === 0);
  for (let head = 0; head < order.length; head += 1) {
    for (const target of waitsOn.get(order[head] as string) ?? []) {
      if (!indegree.has(target)) {
        continue;
      }
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) {
        order.push(target);
      }
    }
  }
  return order;
}

/**
 * The H2 serial groups indexed over the open nodes.
 *
 * The index stores each group's open-member list once and each unit's group
 * id once: a 500-unit serial group keeps `O(U)` entries. It never stores a
 * per-peer list — the peer set of a unit is the rest of its own group, so it
 * is counted from the group's open-member count instead of being
 * materialized (`Theta(U^2)` entries for a 500-unit group).
 *
 * `peerComparisons` counts the open members the index inspected, one per
 * open unit per group, so a caller can check that the peer bookkeeping stays
 * linear in the number of open units.
 *
 * The H2 groups are the union-find classes of the overlap relation, so a unit
 * belongs to exactly one group.
 */
export interface WorkOrderingSerialPeerIndex {
  /** The serial group of each open unit, when it has one. */
  readonly groupOfUnit: ReadonlyMap<string, string>;
  /** The open members of each serial group, in group order. */
  readonly openMembersByGroup: ReadonlyMap<string, readonly string[]>;
  /** The number of open members in each serial group. */
  readonly openCountByGroup: ReadonlyMap<string, number>;
  /** The number of open members inspected while indexing the groups. */
  readonly peerComparisons: number;
}

/**
 * Indexes the H2 serial groups over the open nodes.
 *
 * Cost bound: `O(U + E)` time and space — one pass over the groups' members
 * and one entry per open unit — never a per-peer array.
 */
export function buildWorkOrderingSerialPeerIndex(
  groups: readonly WorkOrderingSerialGroup[],
  openIds: readonly string[],
): WorkOrderingSerialPeerIndex {
  const open = new Set(openIds);
  const groupOfUnit = new Map<string, string>();
  const openMembersByGroup = new Map<string, readonly string[]>();
  const openCountByGroup = new Map<string, number>();
  let peerComparisons = 0;
  for (const group of groups) {
    const members: string[] = [];
    for (const id of group.unitIds) {
      if (!open.has(id)) {
        continue;
      }
      members.push(id);
      if (!groupOfUnit.has(id)) {
        groupOfUnit.set(id, group.id);
      }
    }
    if (members.length === 0) {
      continue;
    }
    openMembersByGroup.set(group.id, members);
    openCountByGroup.set(group.id, members.length);
    peerComparisons += members.length;
  }
  return { groupOfUnit, openMembersByGroup, openCountByGroup, peerComparisons };
}

/**
 * Derives the wave schedule from validated, snapshotted input.
 *
 * Cost bounds: relief derivation is `O(U + H + P * U + U * MAX_ORDERING_RELIEVES)`;
 * unblocks counting is `O(U * (U + E))` time and `O(U + E)` memory (one
 * epoch-stamped walk per node, one reverse walk per retirement — no per-node
 * closure materialization and no per-peer serial-group array), and the wave
 * loop runs at most `MAX_ORDERING_UNITS + 1` iterations with an `O(U log U)`
 * candidate sort and one `O(U + E)` critical-path recomputation per wave —
 * never a quadratic pair scan.
 */
function deriveSchedule(parsed: ParsedDeriveInput, graph: WorkOrderingGraph): WorkOrderingResult {
  const unknownTerms = new Set<string>(graph.unknownTerms);
  // Unreadable global source data leaves readiness unknown for every candidate.
  const unreadTopSources: string[] = [];
  for (const reading of parsed.topSources) {
    if (reading.status === 'not-read') {
      unknownTerms.add(`source-not-read:${reading.source}`);
      unreadTopSources.push(reading.source);
    }
  }
  const nodeById = new Map<string, WorkOrderingUnitNode>();
  for (const node of graph.units) {
    nodeById.set(node.id, node);
  }
  const scoringById = parsed.scoringFields;
  const reliefByUnit = computeRelief(parsed.facts, parsed.heldUnits, parsed.parkedRuns, scoringById);

  // --- Expected minutes and partitions ---
  const nodes: ScoringNode[] = [];
  const partitionOf = (state: string): ScoringNode['partition'] => {
    if (state === 'merged') {
      return 'merged';
    }
    if (TERMINAL_STATES.includes(state)) {
      return 'terminal';
    }
    if (INFLIGHT_STATES.includes(state)) {
      return 'inflight';
    }
    return 'candidate';
  };
  for (const node of graph.units) {
    const scored = scoringById.get(node.id);
    let cost: number | null;
    if (scored?.expectedMinutes !== undefined) {
      cost = scored.expectedMinutes;
    } else {
      const rate = parsed.tierRates?.[String(node.tier) as '0' | '1' | '2'];
      if (rate !== undefined && rate.known) {
        cost = rate.medianMinutes * (1 + rate.fixRoundRate) + rate.parkRate * rate.medianParkDelayMinutes;
      } else {
        // Unknown cost is never read as zero for tie-breaking.
        unknownTerms.add(`cost-unknown:${node.id}`);
        if (parsed.tierRates === undefined || parsed.tierRates[String(node.tier) as '0' | '1' | '2'] === undefined) {
          unknownTerms.add(`tier-rates-unknown:${node.tier}`);
        } else if (parsed.tierRates[String(node.tier) as '0' | '1' | '2']?.known === false) {
          unknownTerms.add(`tier-rates-unknown:${node.tier}`);
        }
        cost = null;
      }
    }
    const relief = reliefByUnit.get(node.id);
    const isLane = parsed.facts.plannedLanes.some((lane) => lane.id === node.id);
    const heldBy = { openPr: false, active: [] as string[] };
    for (const held of parsed.heldUnits) {
      if (held.workOrderId !== node.id) {
        continue;
      }
      if (held.blockerKind === 'open-pr') {
        heldBy.openPr = true;
      } else {
        heldBy.active.push(held.blockerId);
      }
    }
    nodes.push({
      id: node.id,
      kind: isLane ? 'planned-lane' : 'work-order',
      partition: partitionOf(node.state),
      tier: node.tier,
      featureSetPriority: scored?.featureSetPriority ?? 0,
      registeredAtIso: scored?.registeredAtIso,
      cost,
      reliefTargets: relief?.targets ?? [],
      reliefCodes: relief?.codes ?? [],
      reliefCount: relief?.targets.length ?? 0,
      openPrHeld: heldBy.openPr,
      activeWorkOrderBlockers: heldBy.active,
    });
  }
  const scoringNodeById = new Map<string, ScoringNode>();
  for (const node of nodes) {
    scoringNodeById.set(node.id, node);
  }

  // --- Open nodes, dependents, effective priority, unblocks ---
  const openIds = nodes
    .filter((node) => node.partition === 'inflight' || node.partition === 'candidate')
    .map((node) => node.id);
  const openSet = new Set(openIds);
  const dependentsOf = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (openSet.has(edge.from) && openSet.has(edge.to)) {
      const list = dependentsOf.get(edge.to);
      if (list === undefined) {
        dependentsOf.set(edge.to, [edge.from]);
      } else {
        list.push(edge.from);
      }
    }
  }
  const waitsOn = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (openSet.has(edge.from) && openSet.has(edge.to)) {
      const list = waitsOn.get(edge.from);
      if (list === undefined) {
        waitsOn.set(edge.from, [edge.to]);
      } else {
        list.push(edge.to);
      }
    }
  }
  // Effective priority: waiters-first topological order so a node is visited
  // before its prerequisites; a prerequisite of higher-priority work is never
  // starved behind a low-priority chain.
  const order = topoOrderWaitersFirst(openIds, waitsOn);
  const effectivePriority = new Map<string, number>();
  for (const id of openIds) {
    effectivePriority.set(id, scoringNodeById.get(id)?.featureSetPriority ?? 0);
  }
  for (const id of order) {
    const own = scoringNodeById.get(id)?.featureSetPriority ?? 0;
    let priority = own;
    for (const dependent of dependentsOf.get(id) ?? []) {
      priority = Math.max(priority, effectivePriority.get(dependent) ?? own);
    }
    effectivePriority.set(id, priority);
  }
  // unblocks(u): distinct open (active or schedulable) transitive H1/H3
  // dependents of u, unioned with open peers in u's H2 serial groups. The
  // reachable sets are never materialized per node — a 500-node chain would
  // otherwise store Θ(U²) entries — and the serial peers are never
  // materialized either: the peer set of a unit is the rest of its own
  // group, counted from the group's open-member count. Each node's count
  // comes from one epoch-stamped walk over the open dependency subgraph, and
  // each retirement below finds the counting owners with one reverse walk, so
  // scheduling memory stays `O(U + E)`. Time is bounded at `O(U * (U + E))`
  // across the whole derivation: one walk per node plus one reverse walk per
  // retirement, over at most `MAX_ORDERING_UNITS` nodes and
  // `MAX_ORDERING_EDGES` edges.
  const serialIndex = buildWorkOrderingSerialPeerIndex(graph.serialGroups, openIds);
  const groupOfUnit = serialIndex.groupOfUnit;
  // The open-member count of each group, decremented as its members retire.
  const openCountByGroup = new Map(serialIndex.openCountByGroup);
  const visitedEpoch = new Map<string, number>();
  let epoch = 0;
  // reach(u): the open transitive H1/H3 dependents of u.
  const reachCount = new Map<string, number>();
  // overlap(u): the open members of u's own serial group that are also
  // transitive dependents of u, so a node counted twice is corrected once.
  const overlapCount = new Map<string, number>();
  for (const id of openIds) {
    epoch += 1;
    let reach = 0;
    let overlap = 0;
    const groupId = groupOfUnit.get(id);
    const stack: string[] = [id];
    visitedEpoch.set(id, epoch);
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const dependent of dependentsOf.get(current) ?? []) {
        if (visitedEpoch.get(dependent) === epoch) {
          continue;
        }
        visitedEpoch.set(dependent, epoch);
        if (dependent !== id) {
          reach += 1;
          if (groupId !== undefined && groupOfUnit.get(dependent) === groupId) {
            overlap += 1;
          }
        }
        stack.push(dependent);
      }
    }
    reachCount.set(id, reach);
    overlapCount.set(id, overlap);
  }
  // The peer count of a unit is the rest of its own group: the group's open
  // members minus the unit itself, read from the group's count in O(1).
  const peerCountOf = (id: string): number => {
    const groupId = groupOfUnit.get(id);
    if (groupId === undefined) {
      return 0;
    }
    return (openCountByGroup.get(groupId) ?? 0) - 1;
  };
  const unblocksOf = (id: string): number =>
    (reachCount.get(id) ?? 0) + peerCountOf(id) - (overlapCount.get(id) ?? 0);

  // --- H1/H3 wait resolution across waves ---
  const waitTargetsOf = new Map<string, string[]>();
  for (const node of graph.units) {
    waitTargetsOf.set(node.id, []);
  }
  for (const edge of graph.edges) {
    waitTargetsOf.get(edge.from)?.push(edge.to);
  }
  for (const node of graph.units) {
    for (const target of node.blockers) {
      if (target === 'after-unresolved' || target === 'prerequisite-unresolved') {
        waitTargetsOf.get(node.id)?.push('\u0000unresolved');
      }
    }
  }

  const policy = parsed.policy;
  const nowMs = parsed.nowMs;
  const ageMinutesOf = (node: ScoringNode): number => {
    if (node.registeredAtIso === undefined) {
      return 0;
    }
    const registered = Date.parse(node.registeredAtIso);
    if (Number.isNaN(registered)) {
      return 0;
    }
    return Math.max(0, Math.floor((nowMs - registered) / 60_000));
  };
  const registeredAtMsOf = (node: ScoringNode): number | null => {
    if (node.registeredAtIso === undefined) {
      return null;
    }
    const registered = Date.parse(node.registeredAtIso);
    return Number.isNaN(registered) ? null : registered;
  };
  const weights = policy.weights;
  const bands = policy.bands;
  const bandOf = (value: number, step: number, weight: number): number =>
    weight === 0 ? 0 : Math.floor(value / step) * weight;
  const reliefBandOf = (node: ScoringNode): number => bandOf(node.reliefCount, bands.reliefStep, weights.relief);
  const criticalPathBandOf = (minutes: number): number => bandOf(minutes, bands.criticalPathMinutes, weights.criticalPath);
  const unblocksBandOf = (count: number): number => bandOf(count, bands.unblocksStep, weights.unblocks);
  // Null cost sorts after every finite cost.
  const costBandOf = (node: ScoringNode): number =>
    weights.cost === 0 || node.cost === null ? Number.POSITIVE_INFINITY : Math.floor(node.cost / bands.costMinutes) * weights.cost;

  const candidates = nodes.filter((node) => node.partition === 'candidate');
  const inflight = nodes.filter((node) => node.partition === 'inflight');
  // In-flight nodes are open too: their own minutes count on critical paths
  // through them, so the cost lookup covers every scoring node, not only
  // candidates.
  const costById = new Map(nodes.map((node) => [node.id, node.cost] as const));
  const mergedStatic = new Set(nodes.filter((node) => node.partition === 'merged').map((node) => node.id));

  const waves: WorkOrderingWave[] = [];
  const flatRows: WorkOrderingWaveRow[] = [];
  const skippedInWaves: WorkOrderingSkippedUnit[] = [];
  const unscheduled: WorkOrderingUnscheduledUnit[] = [];
  const placedIds = new Set<string>();
  const criticalChainIds = new Set<string>();
  const wavesPassedOver = new Map<string, number>();
  const deferredTags = new Map<string, 'deferred-for-critical-path-overlap' | 'deferred-for-overlap'>();
  for (const node of candidates) {
    wavesPassedOver.set(node.id, 0);
  }
  // Active in-flight work orders release into merged once their own H1/H3
  // prerequisites are merged (checked per wave below): until then they stay
  // open. Unblocked in-flight units still hold their serial groups for wave 1.
  const inflightMerged = new Set<string>();
  let anyCapacity = false;

  const numberRowOf = (node: ScoringNode, criticalPathMinutes: number, unblocksCount: number): WorkOrderingNumber[] => {
    const numbers: WorkOrderingNumber[] = [
      { code: 'reliefCount', value: node.reliefCount },
      { code: 'criticalPathMinutes', value: criticalPathMinutes },
      { code: 'unblocksCount', value: unblocksCount },
      { code: 'effectivePriority', value: effectivePriority.get(node.id) ?? 0 },
      { code: 'ageMinutes', value: ageMinutesOf(node) },
    ];
    if (node.cost !== null) {
      numbers.push({ code: 'expectedMinutes', value: node.cost });
    }
    return numbers;
  };

  const remainingOpen = new Set<string>(openIds);
  const retire = (id: string): void => {
    if (!remainingOpen.delete(id)) {
      return;
    }
    // Every open node that transitively waits on id counted id among its
    // reachable dependents; one reverse walk along the wait edges (never
    // through a stored closure) finds them all, deduplicated by the shared
    // epoch stamp so a node related to id both ways decrements exactly once.
    // The serial peers of id lose id from their peer count through the
    // group's open-member count, and a node that is both a dependent and a
    // peer is corrected once through the overlap count.
    epoch += 1;
    visitedEpoch.set(id, epoch);
    const stack: string[] = [id];
    const owners: string[] = [];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const target of waitsOn.get(current) ?? []) {
        if (visitedEpoch.get(target) === epoch) {
          continue;
        }
        visitedEpoch.set(target, epoch);
        owners.push(target);
        stack.push(target);
      }
    }
    const groupId = groupOfUnit.get(id);
    for (const owner of owners) {
      reachCount.set(owner, (reachCount.get(owner) ?? 0) - 1);
      if (groupId !== undefined && groupOfUnit.get(owner) === groupId) {
        overlapCount.set(owner, (overlapCount.get(owner) ?? 0) - 1);
      }
    }
    if (groupId !== undefined) {
      openCountByGroup.set(groupId, (openCountByGroup.get(groupId) ?? 0) - 1);
    }
  };
  const waveLimit = MAX_ORDERING_UNITS + 1;
  for (let wave = 1; wave <= waveLimit; wave += 1) {
    const cap = wave === 1 ? parsed.freeSlots : parsed.slotBudget ?? parsed.freeSlots;
    // maxOpenPriority among remaining open nodes in this wave.
    let maxOpenPriority = Number.NEGATIVE_INFINITY;
    for (const id of remainingOpen) {
      maxOpenPriority = Math.max(maxOpenPriority, effectivePriority.get(id) ?? 0);
    }
    if (!Number.isFinite(maxOpenPriority)) {
      maxOpenPriority = 0;
    }
    // Dynamic unblocks for the remaining open nodes this wave.
    const unblocksNow = new Map<string, number>();
    for (const id of remainingOpen) {
      unblocksNow.set(id, unblocksOf(id));
    }
    // criticalPath within the highest-priority open feature set: iterative
    // reverse topological walk over the remaining open nodes.
    const remainingOrder = order.filter((id) => remainingOpen.has(id));
    const criticalPath = new Map<string, number>();
    for (const id of remainingOrder) {
      if ((effectivePriority.get(id) ?? 0) !== maxOpenPriority) {
        criticalPath.set(id, 0);
        continue;
      }
      // Own minutes of the node; unknown cost contributes zero minutes.
      const cost = costById.get(id) ?? 0;
      let worst = 0;
      for (const dependent of dependentsOf.get(id) ?? []) {
        if (remainingOpen.has(dependent) && (effectivePriority.get(dependent) ?? 0) === maxOpenPriority) {
          worst = Math.max(worst, criticalPath.get(dependent) ?? 0);
        }
      }
      criticalPath.set(id, cost + worst);
    }

    const dynamicMerged = new Set<string>(mergedStatic);
    for (const id of placedIds) {
      dynamicMerged.add(id);
    }
    for (const id of inflightMerged) {
      dynamicMerged.add(id);
    }
    const readyCandidates = candidates.filter((node) => {
      if (placedIds.has(node.id) || node.openPrHeld || unreadTopSources.length > 0) {
        return false;
      }
      for (const blocker of node.activeWorkOrderBlockers) {
        if (!dynamicMerged.has(blocker)) {
          return false;
        }
      }
      for (const target of waitTargetsOf.get(node.id) ?? []) {
        if (!dynamicMerged.has(target)) {
          return false;
        }
      }
      const graphNode = nodeById.get(node.id);
      return graphNode !== undefined && graphNode.readyKnown;
    });
    // Held-by-active-work-order blockers name units, not graph blockers: an
    // unmerged blocker keeps the unit not ready above.

    const rows: WorkOrderingWaveRow[] = [];
    const placedThisWave: ScoringNode[] = [];
    const groupOccupiedBy = new Map<string, string>();
    if (wave === 1) {
      for (const node of inflight) {
        const groupId = groupOfUnit.get(node.id);
        if (groupId !== undefined) {
          groupOccupiedBy.set(groupId, node.id);
        }
      }
    }
    const directSuccessorsOfChain = (id: string): boolean => {
      for (const target of waitTargetsOf.get(id) ?? []) {
        if (criticalChainIds.has(target)) {
          return true;
        }
      }
      return false;
    };

    // --- Step 2: critical-chain reservation ---
    if (cap > 0) {
      const step2 = readyCandidates
        .filter(
          (node) =>
            (effectivePriority.get(node.id) ?? 0) === maxOpenPriority &&
            ((unblocksNow.get(node.id) ?? 0) > 0 || directSuccessorsOfChain(node.id)),
        )
        .sort((a, b) => {
          const bandA = criticalPathBandOf(criticalPath.get(a.id) ?? 0);
          const bandB = criticalPathBandOf(criticalPath.get(b.id) ?? 0);
          if (bandA !== bandB) {
            return bandB - bandA;
          }
          const minutesA = criticalPath.get(a.id) ?? 0;
          const minutesB = criticalPath.get(b.id) ?? 0;
          if (minutesA !== minutesB) {
            return minutesB - minutesA;
          }
          return a.id < b.id ? -1 : 1;
        });
      for (const node of step2) {
        if (rows.length >= cap) {
          break;
        }
        const groupId = groupOfUnit.get(node.id);
        const occupant = groupId === undefined ? undefined : groupOccupiedBy.get(groupId);
        if (occupant !== undefined) {
          skippedInWaves.push({
            unitId: node.id,
            wave,
            reasonCode: 'overlap-with-critical-path',
            blockedByUnitId: occupant,
          });
          continue;
        }
        if (groupId !== undefined) {
          groupOccupiedBy.set(groupId, node.id);
        }
        placedThisWave.push(node);
        criticalChainIds.add(node.id);
        rows.push({
          unitId: node.id,
          kind: node.kind,
          wave,
          position: rows.length + 1,
          placementKind: 'critical-chain',
          reasonCodes: ['critical-chain', ...node.reliefCodes],
          numbers: numberRowOf(node, criticalPath.get(node.id) ?? 0, unblocksNow.get(node.id) ?? 0),
        });
      }

      // --- Step 3: fill remaining slots by score ---
      const deferredReason = deferredTags;
      const promotedFirst = bands.maxWavesPassedOver > 0;
      const isPromoted = (node: ScoringNode): boolean =>
        promotedFirst && (wavesPassedOver.get(node.id) ?? 0) >= bands.maxWavesPassedOver;
      const scoreTail = (a: ScoringNode, b: ScoringNode): number => {
        const bandA = criticalPathBandOf(criticalPath.get(a.id) ?? 0);
        const bandB = criticalPathBandOf(criticalPath.get(b.id) ?? 0);
        if (bandA !== bandB) {
          return bandB - bandA;
        }
        const unblocksA = unblocksBandOf(unblocksNow.get(a.id) ?? 0);
        const unblocksB = unblocksBandOf(unblocksNow.get(b.id) ?? 0);
        if (unblocksA !== unblocksB) {
          return unblocksB - unblocksA;
        }
        const costA = costBandOf(a);
        const costB = costBandOf(b);
        if (costA !== costB) {
          return costA - costB;
        }
        if (a.featureSetPriority !== b.featureSetPriority) {
          return b.featureSetPriority - a.featureSetPriority;
        }
        const ageA = ageMinutesOf(a);
        const ageB = ageMinutesOf(b);
        if (ageA !== ageB) {
          return ageB - ageA;
        }
        // Registration time: the earlier registration wins; an unknown time
        // never beats a known one.
        const registeredA = registeredAtMsOf(a);
        const registeredB = registeredAtMsOf(b);
        if (registeredA !== registeredB) {
          if (registeredA === null) {
            return 1;
          }
          if (registeredB === null) {
            return -1;
          }
          return registeredA - registeredB;
        }
        return compareCodeUnits(a.id, b.id);
      };
      const placedSet = new Set<ScoringNode>(placedThisWave);
      const remaining = readyCandidates.filter((node) => !placedSet.has(node));
      const sorted = remaining.sort((a, b) => {
        const promotedA = isPromoted(a) ? 1 : 0;
        const promotedB = isPromoted(b) ? 1 : 0;
        if (promotedA !== promotedB) {
          return promotedB - promotedA;
        }
        const reliefA = reliefBandOf(a);
        const reliefB = reliefBandOf(b);
        if (promotedA === 1) {
          // Promoted candidates: relief band ties broken by the score tail.
          if (reliefA !== reliefB) {
            return reliefB - reliefA;
          }
          return scoreTail(a, b);
        }
        const hasReliefA = a.reliefCount > 0 ? 1 : 0;
        const hasReliefB = b.reliefCount > 0 ? 1 : 0;
        if (hasReliefA !== hasReliefB) {
          return hasReliefB - hasReliefA;
        }
        if (hasReliefA === 1) {
          if (reliefA !== reliefB) {
            return reliefB - reliefA;
          }
          return scoreTail(a, b);
        }
        // Zero relief: effective priority first, so lower-priority chains with
        // no relief and no higher-priority dependents sort after higher-priority
        // follow-up minors.
        const priorityA = effectivePriority.get(a.id) ?? 0;
        const priorityB = effectivePriority.get(b.id) ?? 0;
        if (priorityA !== priorityB) {
          return priorityB - priorityA;
        }
        return scoreTail(a, b);
      });
      for (const node of sorted) {
        if (rows.length >= cap) {
          break;
        }
        const groupId = groupOfUnit.get(node.id);
        const occupant = groupId === undefined ? undefined : groupOccupiedBy.get(groupId);
        if (occupant !== undefined) {
          const byCriticalChain = criticalChainIds.has(occupant);
          deferredReason.set(node.id, byCriticalChain ? 'deferred-for-critical-path-overlap' : 'deferred-for-overlap');
          skippedInWaves.push({
            unitId: node.id,
            wave,
            reasonCode: byCriticalChain ? 'overlap-with-critical-path' : 'overlap-with-higher-score',
            blockedByUnitId: occupant,
          });
          continue;
        }
        if (groupId !== undefined) {
          groupOccupiedBy.set(groupId, node.id);
        }
        placedThisWave.push(node);
        const promoted = isPromoted(node);
        const reasonCodes: string[] = promoted
          ? ['starvation-promoted', ...node.reliefCodes]
          : [...node.reliefCodes];
        const deferred = deferredReason.get(node.id);
        if (deferred !== undefined) {
          reasonCodes.push(deferred);
        }
        rows.push({
          unitId: node.id,
          kind: node.kind,
          wave,
          position: rows.length + 1,
          placementKind: promoted ? 'starvation-promoted' : 'scored',
          reasonCodes,
          numbers: numberRowOf(node, criticalPath.get(node.id) ?? 0, unblocksNow.get(node.id) ?? 0),
        });
      }
    }

    // --- Bookkeeping ---
    for (const node of placedThisWave) {
      placedIds.add(node.id);
      dynamicMerged.add(node.id);
      retire(node.id);
    }
    if (rows.length > 0) {
      waves.push({ wave, rows });
      flatRows.push(...rows);
      anyCapacity = true;
    } else if (cap > 0) {
      anyCapacity = true;
    }
    // Active in-flight work orders release into merged only once their own
    // H1/H3 prerequisites are merged: a still-blocked in-flight node stays
    // open and keeps holding its dependents (and its unblocks contribution)
    // until they are.
    let mergedInflightThisWave = 0;
    for (const node of inflight) {
      if (inflightMerged.has(node.id)) {
        continue;
      }
      const targets = waitTargetsOf.get(node.id) ?? [];
      if (!targets.every((target) => dynamicMerged.has(target))) {
        continue;
      }
      inflightMerged.add(node.id);
      retire(node.id);
      mergedInflightThisWave += 1;
    }
    for (const node of readyCandidates) {
      if (!placedThisWave.includes(node)) {
        wavesPassedOver.set(node.id, (wavesPassedOver.get(node.id) ?? 0) + 1);
      }
    }
    const remainingCandidates = candidates.filter((node) => !placedIds.has(node.id));
    const noProgress = rows.length === 0 && mergedInflightThisWave === 0;
    if (noProgress || remainingCandidates.length === 0) {
      for (const node of remainingCandidates) {
        const graphNode = nodeById.get(node.id) as WorkOrderingUnitNode;
        const blockers = [...graphNode.blockers];
        if (!graphNode.readyKnown) {
          blockers.push('readiness-unknown');
        }
        for (const source of unreadTopSources) {
          blockers.push(`source-not-read:${source}`);
        }
        if (node.openPrHeld) {
          blockers.push('held-by-open-pr');
        }
        if (node.activeWorkOrderBlockers.length > 0) {
          blockers.push('held-by-active-work-order');
        }
        const reasonCodes: string[] = [];
        if (cap === 0 && !anyCapacity) {
          reasonCodes.push('no-free-slots');
        }
        unscheduled.push({ unitId: node.id, kind: node.kind, blockers: [...new Set(blockers)].sort(compareCodeUnits), reasonCodes });
      }
      break;
    }
  }

  return {
    ok: true,
    ordering: {
      computedAtIso: parsed.nowIso,
      freeSlots: parsed.freeSlots,
      waves,
      flatRows,
      skippedInWaves,
      unscheduled,
      graph,
      unknownTerms: [...unknownTerms].sort(compareCodeUnits),
    },
  };
}

/**
 * Derives the wave-based work ordering from untrusted input. `input` is read
 * exactly once through `snapshotPlainData` with the caller-supplied `isProxy`
 * detector; every later read uses the frozen snapshot. Never throws; every
 * failure path is a typed refusal that never echoes an offending value.
 */
export function deriveWorkOrdering(input: unknown, isProxy: IsProxy): WorkOrderingResult {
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
  const parsed = validateDeriveParts(root as Record<string, unknown>);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, path: parsed.path };
  }
  const totalUnits = parsed.value.facts.units.length + parsed.value.facts.plannedLanes.length;
  if (totalUnits > MAX_ORDERING_UNITS) {
    return { ok: false, reason: 'input-too-large', path: 'units' };
  }
  const graph = buildGraph(parsed.value.facts);
  if (!graph.ok) {
    return graph;
  }
  return deriveSchedule(parsed.value, graph.graph);
}
