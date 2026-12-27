/**
 * The pure decision half of one orchestrator tick.
 *
 * `evaluateProposals` accepts or refuses every parsed proposal against the
 * redacted snapshot, the tick mode and the per-tick caps. It is the only place
 * where a model's wish becomes (or does not become) an action: it never adds
 * an action, no model text ever reaches a code, and it is total — every input
 * returns a typed result and every refusal is a fixed code, never a throw.
 *
 * The rules of record, in the order of precedence that decides a code:
 * `mode-invalid`, `source-unavailable`, `snapshot-truncated`,
 * `snapshot-conflict`, `facts-unknown`, `halted`, `unknown-id`, `owner-hold`,
 * `run-not-stoppable`, `not-stuck`, `run-active`, `finding-not-open`,
 * `lane-not-ready`, `lane-busy`, `tier2-needs-fable-brief`, `no-capacity`,
 * `park-handled-by-conductor`, `run-not-terminal`, `run-not-parked`,
 * `close-open-pr`, `duplicate-proposal`, `cap-exceeded`. The first rule that
 * refuses a proposal sets its code, so a proposal carries exactly one code.
 * `shadow` and `act` decide the same way: shadow records what act would have
 * done.
 *
 * An action is allowed only when every fact it depends on is known, complete
 * and unique. `ORCHESTRATOR_ACTION_FACTS` is the one table of those facts per
 * proposal kind and the check reads it: a fact whose source is unavailable
 * (`source-unavailable`), whose list was cut (`snapshot-truncated`) or whose
 * rows disagree under one id (`snapshot-conflict`) or whose state is not known
 * (`facts-unknown`: the release and the capacity) refuses every action that
 * depends on it, and a snapshot that lacks a required field is
 * `malformed-input`.
 *
 * The untrusted parts of the input are read through ONE bounded plain-data
 * snapshot; only that frozen copy is read afterwards, so no getter runs and no
 * Proxy trap fires. That snapshot is the first and only read of the raw input
 * and its own limits bound it. A hostile or malformed input is the typed
 * refusal `malformed-input`.
 *
 * Cost: one plain-data snapshot of the input (one enumeration of every own key
 * and every list), one shared stuck answer per run row, O(runs x units) to
 * attribute each run to its lane and O(proposals) to decide them. Every list is
 * capped at its stated maximum:
 * the proposals at `ORCHESTRATOR_TICK_PROPOSALS_MAX`, the snapshot lists at
 * the snapshot builder's own caps and the capacity list at eight rows; a
 * longer capacity list is refused from the length of its copy, before any row
 * of it is looked at.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { OrchestratorProposal } from './orchestrator-proposal.js';
import type { OrchestratorRunStuck, OrchestratorSnapshot, OrchestratorSource } from './orchestrator-snapshot.js';
import {
  ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_MAX,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX,
  ORCHESTRATOR_STOPPABLE_STATES,
  ORCHESTRATOR_SNAPSHOT_OPEN_PRS_MAX,
  ORCHESTRATOR_SNAPSHOT_RUNS_MAX,
  ORCHESTRATOR_SNAPSHOT_UNITS_MAX,
  orchestratorRunStuck,
} from './orchestrator-snapshot.js';
import { isTerminalLaneRunState } from './value-objects/LaneRunState.vo.js';

/** The mode one orchestrator tick runs in. */
export type OrchestratorTickMode = 'shadow' | 'act';

/** The code an accepted proposal carries. */
export const ORCHESTRATOR_POLICY_ACCEPTED_CODE = 'accepted';

/** Every fixed code a refusal carries. */
export type OrchestratorPolicyRefusal =
  | 'mode-invalid'
  | 'source-unavailable'
  | 'snapshot-truncated'
  | 'snapshot-conflict'
  | 'facts-unknown'
  | 'halted'
  | 'unknown-id'
  | 'owner-hold'
  | 'run-not-stoppable'
  | 'not-stuck'
  | 'run-active'
  | 'finding-not-open'
  | 'lane-not-ready'
  | 'lane-busy'
  | 'tier2-needs-fable-brief'
  | 'no-capacity'
  | 'park-handled-by-conductor'
  | 'run-not-terminal'
  | 'run-not-parked'
  | 'close-open-pr'
  | 'duplicate-proposal'
  | 'cap-exceeded';

/** Every code a verdict can carry. */
export type OrchestratorPolicyCode = OrchestratorPolicyRefusal | typeof ORCHESTRATOR_POLICY_ACCEPTED_CODE;

/** The per-kind caps of one tick. A configured cap may only tighten the default. */
export interface OrchestratorTickCaps {
  dispatch: number; stop: number; resume: number; close: number; ack: number; escalate: number
}

/** One verdict per proposal, in the order of the proposals. */
export interface OrchestratorVerdict { index: number; accepted: boolean; code: string }

/** The caps a tick falls back to, and the upper bound a configured cap may not exceed. */
export const DEFAULT_ORCHESTRATOR_TICK_CAPS: OrchestratorTickCaps = Object.freeze({
  dispatch: 4,
  stop: 3,
  resume: 3,
  close: 3,
  ack: 20,
  escalate: 3,
});

/** The most proposals one tick may carry. */
export const ORCHESTRATOR_TICK_PROPOSALS_MAX = 200;

/**
 * The park reasons the orchestrator may cure by resuming a run. Every other
 * reason (and a reason the snapshot could not read) is a park the conductor
 * handles itself.
 */
export const ORCHESTRATOR_CURABLE_PARK_REASONS: readonly string[] = Object.freeze([
  'stale-base',
  'no-worktree',
]);

/** The input of one evaluation. */
export interface OrchestratorPolicyInput {
  readonly proposals: readonly OrchestratorProposal[];
  readonly snapshot: OrchestratorSnapshot;
  readonly mode: OrchestratorTickMode;
  readonly caps: OrchestratorTickCaps;
}

/** The result of one evaluation: one verdict per proposal, or one typed refusal. */
export type OrchestratorPolicyResult =
  | { readonly ok: true; readonly verdicts: readonly OrchestratorVerdict[] }
  | { readonly ok: false; readonly reason: 'malformed-input' };

const MALFORMED_INPUT: OrchestratorPolicyResult = Object.freeze({ ok: false, reason: 'malformed-input' });

const PROPOSAL_KINDS = ['dispatch', 'stop', 'resume', 'close', 'ackFinding', 'escalateToOwner'] as const;
type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/** A kind of proposal, as `ORCHESTRATOR_ACTION_FACTS` is keyed. */
export type OrchestratorPolicyActionKind = ProposalKind;

const CAP_KEYS = ['dispatch', 'stop', 'resume', 'close', 'ack', 'escalate'] as const;
type CapKey = (typeof CAP_KEYS)[number];

/** The cap each proposal kind spends. */
const CAP_BY_KIND: Record<ProposalKind, CapKey> = {
  dispatch: 'dispatch',
  stop: 'stop',
  resume: 'resume',
  close: 'close',
  ackFinding: 'ack',
  escalateToOwner: 'escalate',
};

const SOURCES: readonly OrchestratorSource[] = ['runs', 'prs', 'units', 'findings'];

/** A fact of the snapshot an action can depend on: one of its lists, or a fact of its operations block. */
export type OrchestratorFact = 'runs' | 'units' | 'findings' | 'release' | 'capacity';

/**
 * The three list facts of the snapshot: the only facts a cut, a conflict or an
 * unavailable source can name. The release and capacity facts come from the
 * operations block, not from a list, so they never appear in `cut`,
 * `conflicts` or `sourcesUnavailable`.
 */
type OrchestratorListFact = 'runs' | 'units' | 'findings';

function isListFact(fact: OrchestratorFact): fact is OrchestratorListFact {
  return fact === 'runs' || fact === 'units' || fact === 'findings';
}

/**
 * The facts each proposal kind depends on, the only table the completeness
 * check reads. A dispatch needs the units to find the lane and the runs to
 * see which lanes are busy, plus a release known to be free and one host
 * known to have a free lane; a stop, resume or close needs the runs and the
 * same free release; an acknowledgement needs the findings; an escalation
 * needs none.
 */
export const ORCHESTRATOR_ACTION_FACTS: Readonly<Record<OrchestratorPolicyActionKind, readonly OrchestratorFact[]>> = Object.freeze({
  dispatch: Object.freeze(['units', 'runs', 'release', 'capacity'] as const),
  stop: Object.freeze(['runs', 'release'] as const),
  resume: Object.freeze(['runs', 'release'] as const),
  close: Object.freeze(['runs', 'release'] as const),
  ackFinding: Object.freeze(['findings'] as const),
  escalateToOwner: Object.freeze([] as const),
});

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';

/**
 * The plain-data bounds of one evaluation. `maxDepth` covers the deepest
 * snapshot the builder produces (the operations block sits two levels below
 * the input root), `maxArrayLength` the longest legitimate list (the runs
 * list), `maxNodes` the builder's own bound, and `maxStringLength` the longest
 * string a snapshot carries (the operator day state), taken from the
 * snapshot's own constant so the two cannot drift apart.
 */
const POLICY_LIMITS = Object.freeze({
  maxDepth: 10,
  maxKeys: 32,
  maxArrayLength: ORCHESTRATOR_TICK_PROPOSALS_MAX,
  maxNodes: 100_000,
  maxStringLength: ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES,
});

/** The most host capacity rows a snapshot may carry; a longer list is malformed. */
const POLICY_CAPACITY_MAX = 8;

type PolicyStopMode = 'graceful' | 'force' | 'none' | null;

type PolicyPendingIntent =
  | { readonly step: string; readonly reconciliation: 'unread' | 'ambiguous' }
  | 'none'
  | null;

/** The five stop facts of one frozen run row, with the shared stuck answer taken beside them. */
interface PolicyStopFacts {
  readonly minutesInState: number | null;
  readonly minutesSinceActivity: number | null;
  readonly stageLimitMinutes: number | null;
  readonly pendingIntent: PolicyPendingIntent;
  readonly stopMode: PolicyStopMode;
  readonly stuck: OrchestratorRunStuck;
}

interface PolicyRun extends PolicyStopFacts {
  readonly runId: string;
  readonly round: number;
  readonly workOrderId: string | null;
  readonly state: string;
  readonly parkReason: string | null;
  readonly ownerHold: boolean | null;
  readonly prNumber: number | null;
}

interface PolicyUnit {
  readonly lane: string;
  readonly ready: boolean;
  readonly hold: boolean;
  readonly tier2: boolean;
  readonly fableReviewedBrief: boolean;
}

interface PolicyFinding {
  readonly id: string;
  readonly acked: boolean;
}

/** One host capacity row of the frozen snapshot, reduced to the lane counts. */
interface PolicyCapacity {
  readonly lanesInUse: number | null;
  readonly lanesMax: number | null;
}

interface PolicySnapshot {
  readonly haltClear: boolean;
  readonly cut: Readonly<Record<OrchestratorListFact, boolean>>;
  readonly runs: readonly PolicyRun[];
  readonly units: readonly PolicyUnit[];
  readonly findings: readonly PolicyFinding[];
  readonly sourcesUnavailable: readonly OrchestratorSource[];
  /** Whether the release is known to be free (`releaseRunning === false`). */
  readonly releaseFree: boolean;
  /** The lane counts per host, or null when the list is absent, null or empty. */
  readonly capacity: readonly PolicyCapacity[] | null;
}

interface ParsedProposal {
  readonly kind: ProposalKind;
  readonly lane: string | null;
  readonly runId: string | null;
  readonly workOrderId: string | null;
  readonly findingId: string | null;
}

interface ParsedInput {
  readonly proposals: readonly ParsedProposal[];
  readonly snapshot: PolicySnapshot;
  readonly mode: OrchestratorTickMode | null;
  readonly caps: OrchestratorTickCaps;
}

/** How the capacity of the tick reads: a free host, every known host full, or not known. */
type CapacityState = 'free' | 'full' | 'unknown';

interface PolicyContext {
  readonly haltClear: boolean;
  readonly sourcesUnavailable: readonly OrchestratorSource[];
  readonly cut: Readonly<Record<OrchestratorListFact, boolean>>;
  readonly conflicts: Readonly<Record<OrchestratorListFact, boolean>>;
  readonly releaseFree: boolean;
  readonly capacityState: CapacityState;
  readonly unitsByLane: ReadonlyMap<string, PolicyUnit>;
  readonly runsById: ReadonlyMap<string, PolicyRun>;
  readonly runsByWorkOrder: ReadonlyMap<string, readonly PolicyRun[]>;
  readonly findingsById: ReadonlyMap<string, PolicyFinding>;
  readonly busyLanes: ReadonlySet<string>;
  readonly caps: OrchestratorTickCaps;
}

interface TickState {
  readonly accepted: Record<CapKey, number>;
  readonly dispatchedLanes: Set<string>;
  readonly stoppedRuns: Set<string>;
  readonly resumedRuns: Set<string>;
  readonly closedWorkOrders: Set<string>;
  readonly ackedFindings: Set<string>;
}

/** Whether a frozen value is a plain record rather than an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether the frozen copy carries a prototype-polluting key at or below
 * `depth`. The copy is already a null-prototype record, so the key is only
 * read, never resolved.
 */
function containsPollutingKey(value: unknown, depth: number): boolean {
  if (depth > POLICY_LIMITS.maxDepth || typeof value !== 'object' || value === null) {
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsPollutingKey(item, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.includes(key) || containsPollutingKey(record[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * A nullable string field. A field the snapshot omitted is malformed: an
 * absent key never reads as null, because the run record always carries the
 * field. An explicit null reads as null (unknown), and a wrong primitive reads
 * as malformed.
 */
function nullableString(record: Record<string, unknown>, key: string): string | null | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (value === null) {
    return null;
  }
  return typeof value === 'string' ? value : undefined;
}

/**
 * A nullable boolean field. An absent key is malformed (never null), an
 * explicit null reads as null (unknown), and a wrong primitive is malformed.
 */
function nullableBoolean(record: Record<string, unknown>, key: string): boolean | null | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (value === null) {
    return null;
  }
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * A nullable positive integer field. An absent key is malformed (never null),
 * an explicit null reads as null (unknown), and a wrong primitive is malformed.
 */
function nullableNumber(record: Record<string, unknown>, key: string): number | null | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

const STOP_MODES: ReadonlySet<string> = new Set(['graceful', 'force', 'none']);

/**
 * A whole minute count from 0, or null for an absent or null fact, undefined
 * for a wrong type. A count above the snapshot's bound is well typed here:
 * the shared stuck rule reads it as unknown.
 */
function optionalMinute(record: Record<string, unknown>, key: string): number | null | undefined {
  if (!Object.hasOwn(record, key) || record[key] === null) {
    return null;
  }
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The recorded stop mode, null when absent or null, undefined for a wrong type. */
function optionalStopMode(record: Record<string, unknown>): PolicyStopMode | undefined {
  if (!Object.hasOwn(record, 'stopMode') || record.stopMode === null) {
    return null;
  }
  const value = record.stopMode;
  return typeof value === 'string' && STOP_MODES.has(value) ? value as PolicyStopMode : undefined;
}

/** The recorded pending intent, null when absent or null, undefined for a wrong type. */
function optionalPendingIntent(record: Record<string, unknown>): PolicyPendingIntent | undefined {
  if (!Object.hasOwn(record, 'pendingIntent') || record.pendingIntent === null) {
    return null;
  }
  const value = record.pendingIntent;
  if (value === 'none') {
    return 'none';
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { step, reconciliation } = value;
  if (typeof step !== 'string' || (reconciliation !== 'unread' && reconciliation !== 'ambiguous')) {
    return undefined;
  }
  return { step, reconciliation };
}

/**
 * Reads the five stop facts of one frozen run row and takes the shared stuck
 * answer once, beside them. The row is already frozen plain data, so the proxy
 * detector cannot fire on it.
 */
function parseStopFacts(record: Record<string, unknown>): PolicyStopFacts | null {
  const minutesInState = optionalMinute(record, 'minutesInState');
  const minutesSinceActivity = optionalMinute(record, 'minutesSinceActivity');
  const stageLimitMinutes = optionalMinute(record, 'stageLimitMinutes');
  const pendingIntent = optionalPendingIntent(record);
  const stopMode = optionalStopMode(record);
  if (
    minutesInState === undefined ||
    minutesSinceActivity === undefined ||
    stageLimitMinutes === undefined ||
    pendingIntent === undefined ||
    stopMode === undefined
  ) {
    return null;
  }
  return {
    minutesInState,
    minutesSinceActivity,
    stageLimitMinutes,
    pendingIntent,
    stopMode,
    stuck: orchestratorRunStuck(record, () => false),
  };
}

/** Reads one run of the frozen snapshot. A wrong field type is a malformed input. */
function parseRun(value: unknown): PolicyRun | null {
  if (!isRecord(value)) {
    return null;
  }
  const runId = value.runId;
  const state = value.state;
  const round = value.round;
  const workOrderId = nullableString(value, 'workOrderId');
  const parkReason = nullableString(value, 'parkReason');
  const ownerHold = nullableBoolean(value, 'ownerHold');
  const prNumber = nullableNumber(value, 'prNumber');
  if (typeof runId !== 'string' || runId.length === 0 || typeof state !== 'string') {
    return null;
  }
  // The round is a required field: an absent or garbled one is malformed.
  if (typeof round !== 'number' || !Number.isSafeInteger(round) || round < 0) {
    return null;
  }
  if (workOrderId === undefined || parkReason === undefined || ownerHold === undefined || prNumber === undefined) {
    return null;
  }
  const stopFacts = parseStopFacts(value);
  if (stopFacts === null) {
    return null;
  }
  return { runId, round, state, workOrderId, parkReason, ownerHold, prNumber, ...stopFacts };
}

/** Reads one work unit of the frozen snapshot. */
function parseUnit(value: unknown): PolicyUnit | null {
  if (!isRecord(value)) {
    return null;
  }
  const { lane, ready, hold, tier2, fableReviewedBrief } = value;
  if (typeof lane !== 'string' || lane.length === 0) {
    return null;
  }
  if (typeof ready !== 'boolean' || typeof hold !== 'boolean') {
    return null;
  }
  if (typeof tier2 !== 'boolean' || typeof fableReviewedBrief !== 'boolean') {
    return null;
  }
  return { lane, ready, hold, tier2, fableReviewedBrief };
}

/** Reads one finding of the frozen snapshot. */
function parseFinding(value: unknown): PolicyFinding | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id, acked } = value;
  if (typeof id !== 'string' || id.length === 0 || typeof acked !== 'boolean') {
    return null;
  }
  return { id, acked };
}

/** Reads a list of the frozen snapshot, cut at `max` items. */
function parseList<T>(value: unknown, max: number, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > max) {
    return null;
  }
  const items: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return items;
}

/** Reads the unavailable-source list of the frozen snapshot. */
function parseSources(value: unknown): OrchestratorSource[] | null {
  if (!Array.isArray(value) || value.length > SOURCES.length) {
    return null;
  }
  const sources: OrchestratorSource[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !SOURCES.includes(item as OrchestratorSource)) {
      return null;
    }
    sources.push(item as OrchestratorSource);
  }
  return sources;
}

const OMISSION_COUNTS = [
  'droppedRuns',
  'droppedUnits',
  'findingsOmitted',
  'runsOmitted',
  'prsOmitted',
  'unitsOmitted',
  'duplicatesDropped',
] as const;

/** Whether a count is a whole, non-negative number. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A count the snapshot may leave out; an absent one reads as undefined, a garbled one as null. */
function optionalCount(value: Record<string, unknown>, key: string): number | null | undefined {
  const raw = value[key];
  if (raw === undefined) {
    return undefined;
  }
  return isCount(raw) ? raw : null;
}

const ALL_CUT: Readonly<Record<OrchestratorListFact, boolean>> = Object.freeze({ runs: true, units: true, findings: true });
const NONE_CUT: Readonly<Record<OrchestratorListFact, boolean>> = Object.freeze({ runs: false, units: false, findings: false });

/**
 * Which lists of the snapshot may be incomplete, decided per list. `truncated`
 * and `dropped` are required. When the snapshot carries every omission count,
 * each list is cut only by its own counts: the runs by `runsOmitted` and
 * `droppedRuns`, the units by `unitsOmitted` and `droppedUnits`, the findings
 * only when the list itself lost an item (`findingsOmitted` also counts the
 * findings the rendered text leaves out although every one is in the list, so
 * that overflow is subtracted). A cut that no list accounts for, and a
 * snapshot without the counts, cut every list. Null is a malformed snapshot.
 *
 * `dropped` is the builder's own total of everything it lost: items dropped
 * from a list, fields dropped from an item, duplicate rows and what the
 * operations block lost. Only the items and duplicates have a count of their
 * own (`droppedRuns`, `droppedUnits`, `duplicatesDropped`); a `dropped` above
 * that sum is a loss no list accounts for, and an unexplained loss never
 * passes: it cuts every list.
 */
function parseCuts(
  value: Record<string, unknown>,
  findingsLength: number,
): Readonly<Record<OrchestratorListFact, boolean>> | null {
  if (typeof value.truncated !== 'boolean' || !isCount(value.dropped)) {
    return null;
  }
  const counts: Record<string, number | undefined> = {};
  for (const key of OMISSION_COUNTS) {
    const count = optionalCount(value, key);
    if (count === null) {
      return null;
    }
    counts[key] = count;
  }
  const { runsOmitted, unitsOmitted, findingsOmitted, prsOmitted } = counts;
  if (runsOmitted === undefined || unitsOmitted === undefined || findingsOmitted === undefined || prsOmitted === undefined) {
    const anyCount = OMISSION_COUNTS.some((key) => (counts[key] ?? 0) > 0);
    return value.truncated || value.dropped > 0 || anyCount ? ALL_CUT : NONE_CUT;
  }
  const renderOverflow = Math.max(0, findingsLength - ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX);
  const cut = {
    runs: runsOmitted > 0 || (counts.droppedRuns ?? 0) > 0,
    units: unitsOmitted > 0 || (counts.droppedUnits ?? 0) > 0,
    findings: findingsOmitted - renderOverflow > 0,
  };
  const accounted = cut.runs || cut.units || cut.findings || prsOmitted > 0;
  const explainedDrops = (counts.droppedRuns ?? 0) + (counts.droppedUnits ?? 0) + (counts.duplicatesDropped ?? 0);
  if ((value.truncated && !accounted) || value.dropped > explainedDrops) {
    return ALL_CUT;
  }
  return cut;
}

/** Whether the scalar fields every snapshot carries are present and well formed. */
function hasRequiredRootFields(value: Record<string, unknown>): boolean {
  return (
    value.schema === 1 &&
    typeof value.takenAt === 'string' &&
    value.takenAt.length > 0 &&
    isCount(value.crashedStarts)
  );
}

/**
 * Whether a lane count is a whole number from 0, or null for unknown. An
 * absent field is malformed: a capacity row of the snapshot always carries
 * both counts.
 */
function laneCount(record: Record<string, unknown>, key: string): number | null | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

/**
 * Reads one host capacity row of the frozen snapshot. Only the two lane counts
 * are read: a malformed or repeated host name is refused where the snapshot is
 * built.
 */
function parseCapacityRow(value: unknown): PolicyCapacity | null {
  if (!isRecord(value)) {
    return null;
  }
  const lanesInUse = laneCount(value, 'lanesInUse');
  const lanesMax = laneCount(value, 'lanesMax');
  if (lanesInUse === undefined || lanesMax === undefined) {
    return null;
  }
  return { lanesInUse, lanesMax };
}

/**
 * Whether the frozen copy carries a capacity list above its bound. Only the
 * length is read, so this runs before anything walks the rows. A capacity of
 * any other shape is left to `parseOperations`.
 */
function hasTooManyCapacityRows(snapshot: unknown): boolean {
  if (!isRecord(snapshot) || !isRecord(snapshot.ops)) {
    return false;
  }
  const { capacity } = snapshot.ops;
  return Array.isArray(capacity) && capacity.length > POLICY_CAPACITY_MAX;
}

/** The operations facts of the frozen snapshot, reduced to release and capacity. */
interface ParsedOperations {
  readonly releaseFree: boolean;
  readonly capacity: readonly PolicyCapacity[] | null;
}

/**
 * Reads the operations block of the frozen snapshot. Only `releaseRunning` and
 * `capacity` are read; every other field is left alone. An absent or null
 * block, an absent or null `releaseRunning`, a `releaseRunning` that is true,
 * and an absent, null or empty capacity list are all unknown, never malformed:
 * the snapshot builder itself writes null when it got no operations facts. A
 * block that is not a record, a `releaseRunning` that is neither null nor a
 * boolean, a capacity that is not a list of at most eight records, or a lane
 * count that is neither null nor a whole number from 0 is malformed.
 */
function parseOperations(value: unknown): ParsedOperations | null {
  if (value === undefined || value === null) {
    return { releaseFree: false, capacity: null };
  }
  if (!isRecord(value)) {
    return null;
  }
  const releaseRunning = value.releaseRunning ?? null;
  if (releaseRunning !== null && typeof releaseRunning !== 'boolean') {
    return null;
  }
  const releaseFree = releaseRunning === false;
  const rawCapacity = value.capacity ?? null;
  if (rawCapacity === null) {
    return { releaseFree, capacity: null };
  }
  const capacity = parseList(rawCapacity, POLICY_CAPACITY_MAX, parseCapacityRow);
  return capacity === null ? null : { releaseFree, capacity };
}

/** Reads the snapshot of the frozen input. */
function parseSnapshot(value: unknown): PolicySnapshot | null {
  if (!isRecord(value)) {
    return null;
  }
  const runs = parseList(value.runs, ORCHESTRATOR_SNAPSHOT_RUNS_MAX, parseRun);
  const units = parseList(value.units, ORCHESTRATOR_SNAPSHOT_UNITS_MAX, parseUnit);
  const findings = parseList(value.findings, ORCHESTRATOR_SNAPSHOT_FINDINGS_MAX, parseFinding);
  const sources = parseSources(value.sourcesUnavailable);
  const openPrs = value.openPrs;
  if (runs === null || units === null || findings === null || sources === null) {
    return null;
  }
  const cut = parseCuts(value, findings.length);
  const operations = parseOperations(value.ops);
  if (operations === null || cut === null || !hasRequiredRootFields(value)) {
    return null;
  }
  // The halt must be exactly one of the two valid states. A missing, wrong or
  // garbled halt is a malformed snapshot, never a silently assumed halted
  // conductor: an unreadable halt fails closed as malformed input.
  if (value.halt !== 'clear' && value.halt !== 'halted') {
    return null;
  }
  // The pull-request list is required and bounded but never read: a run's own
  // `prNumber` says whether the run still carries an open pull request.
  if (!Array.isArray(openPrs) || openPrs.length > ORCHESTRATOR_SNAPSHOT_OPEN_PRS_MAX) {
    return null;
  }
  return {
    haltClear: value.halt === 'clear',
    cut,
    runs,
    units,
    findings,
    sourcesUnavailable: sources,
    releaseFree: operations.releaseFree,
    capacity: operations.capacity,
  };
}

/**
 * Reads the configured caps. A configured cap may only tighten the default: a
 * larger value is ignored. A cap that is not a whole number of proposals is a
 * malformed input rather than a silently changed bound.
 */
function parseCaps(value: unknown): OrchestratorTickCaps | null {
  if (value === undefined) {
    return DEFAULT_ORCHESTRATOR_TICK_CAPS;
  }
  if (!isRecord(value)) {
    return null;
  }
  const caps = {} as Record<CapKey, number>;
  for (const key of CAP_KEYS) {
    const raw = value[key];
    if (raw === undefined) {
      caps[key] = DEFAULT_ORCHESTRATOR_TICK_CAPS[key];
      continue;
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
      return null;
    }
    caps[key] = Math.min(raw, DEFAULT_ORCHESTRATOR_TICK_CAPS[key]);
  }
  return caps;
}

/** Reads one proposal of the frozen input. A kind the policy does not know is a malformed input. */
function parseProposal(value: unknown): ParsedProposal | null {
  if (!isRecord(value)) {
    return null;
  }
  const rawKind = value.kind;
  if (typeof rawKind !== 'string') {
    return null;
  }
  const kind = PROPOSAL_KINDS.find((candidate) => candidate === rawKind);
  if (kind === undefined) {
    return null;
  }
  if (typeof value.reason !== 'string') {
    return null;
  }
  if (kind === 'dispatch') {
    const lane = value.lane;
    if (typeof lane !== 'string' || lane.length === 0) {
      return null;
    }
    return { kind, lane, runId: null, workOrderId: null, findingId: null };
  }
  if (kind === 'stop' || kind === 'resume') {
    const runId = value.runId;
    if (typeof runId !== 'string' || runId.length === 0) {
      return null;
    }
    return { kind, lane: null, runId, workOrderId: null, findingId: null };
  }
  if (kind === 'close') {
    const workOrderId = value.workOrderId;
    if (typeof workOrderId !== 'string' || workOrderId.length === 0) {
      return null;
    }
    // A close may only close a work order as stopped; any other shape is a
    // malformed proposal, never a decision the policy makes.
    if (value.as !== 'stopped') {
      return null;
    }
    return { kind, lane: null, runId: null, workOrderId, findingId: null };
  }
  if (kind === 'ackFinding') {
    const findingId = value.id;
    if (typeof findingId !== 'string' || findingId.length === 0) {
      return null;
    }
    return { kind, lane: null, runId: null, workOrderId: null, findingId };
  }
  if (typeof value.text !== 'string') {
    return null;
  }
  return { kind, lane: null, runId: null, workOrderId: null, findingId: null };
}

/** Reads the whole frozen input. */
function parseInput(input: unknown, isProxy: IsProxy): ParsedInput | null {
  const snap = snapshotPlainData(input, isProxy, POLICY_LIMITS);
  if (!snap.ok || !isRecord(snap.value)) {
    return null;
  }
  const root = snap.value;
  // The length check comes first: the key walk below visits every row.
  if (hasTooManyCapacityRows(root.snapshot) || containsPollutingKey(root, 0)) {
    return null;
  }
  if (!Array.isArray(root.proposals) || root.proposals.length > ORCHESTRATOR_TICK_PROPOSALS_MAX) {
    return null;
  }
  const proposals: ParsedProposal[] = [];
  for (const proposal of root.proposals) {
    const parsed = parseProposal(proposal);
    if (parsed === null) {
      return null;
    }
    proposals.push(parsed);
  }
  const snapshot = parseSnapshot(root.snapshot);
  const caps = parseCaps(root.caps);
  if (snapshot === null || caps === null) {
    return null;
  }
  const mode = root.mode === 'shadow' || root.mode === 'act' ? root.mode : null;
  return { proposals, snapshot, mode, caps };
}

/**
 * The lane a work order belongs to: the longest unit lane whose work-order
 * prefix the id starts with. The prefix alone is not exact, because a work
 * order id ends in a free suffix that may itself contain hyphens, so the lane
 * `ot-act` would also match the run of lane `ot-act-via`. The longest lane
 * wins, and a lane that is not a unit is not considered at all: the snapshot
 * cannot tell then, and over-refusing a dispatch is the safe direction.
 */
function laneOfWorkOrder(workOrderId: string, laneNames: readonly string[]): string | null {
  let best: string | null = null;
  for (const lane of laneNames) {
    if (!workOrderId.startsWith(`${WORK_ORDER_PREFIX}${lane.toLowerCase()}-`)) {
      continue;
    }
    if (best === null || lane.length > best.length) {
      best = lane;
    }
  }
  return best;
}

/**
 * The rows of a list collapsed to one per id. A second row under an id is
 * dropped when it equals the first; when it differs the list conflicts and the
 * caller refuses every action that depends on it. Linear in the list length.
 */
function uniqueRows<T>(
  rows: readonly T[],
  idOf: (row: T) => string,
  same: (left: T, right: T) => boolean,
): { readonly rows: readonly T[]; readonly conflict: boolean } {
  const byId = new Map<string, T>();
  let conflict = false;
  for (const row of rows) {
    const id = idOf(row);
    const first = byId.get(id);
    if (first === undefined) {
      byId.set(id, row);
    } else if (!same(first, row)) {
      conflict = true;
    }
  }
  return { rows: [...byId.values()], conflict };
}

/** Compares pending intents by value, never by record identity. */
function samePendingIntent(left: PolicyPendingIntent, right: PolicyPendingIntent): boolean {
  if (left === right) {
    return true;
  }
  if (left === 'none' || left === null || right === 'none' || right === null) {
    return false;
  }
  return left.step === right.step && left.reconciliation === right.reconciliation;
}

function sameRun(left: PolicyRun, right: PolicyRun): boolean {
  return (
    left.workOrderId === right.workOrderId &&
    left.state === right.state &&
    left.round === right.round &&
    left.parkReason === right.parkReason &&
    left.ownerHold === right.ownerHold &&
    left.prNumber === right.prNumber &&
    left.minutesInState === right.minutesInState &&
    left.minutesSinceActivity === right.minutesSinceActivity &&
    left.stageLimitMinutes === right.stageLimitMinutes &&
    samePendingIntent(left.pendingIntent, right.pendingIntent) &&
    left.stopMode === right.stopMode
  );
}

function sameUnit(left: PolicyUnit, right: PolicyUnit): boolean {
  return (
    left.ready === right.ready &&
    left.hold === right.hold &&
    left.tier2 === right.tier2 &&
    left.fableReviewedBrief === right.fableReviewedBrief
  );
}

function sameFinding(left: PolicyFinding, right: PolicyFinding): boolean {
  return left.acked === right.acked;
}

/** The lanes held by a non-terminal run of the snapshot. */
function busyLanesOf(runs: readonly PolicyRun[], laneNames: readonly string[]): Set<string> {
  const busyLanes = new Set<string>();
  for (const run of runs) {
    if (run.workOrderId === null || isTerminalLaneRunState(run.state)) {
      continue;
    }
    const lane = laneOfWorkOrder(run.workOrderId, laneNames);
    if (lane !== null) {
      busyLanes.add(lane);
    }
  }
  return busyLanes;
}

/** The runs of the snapshot grouped by work order; one work order may have several (a retry). */
function groupByWorkOrder(runs: readonly PolicyRun[]): Map<string, PolicyRun[]> {
  const grouped = new Map<string, PolicyRun[]>();
  for (const run of runs) {
    if (run.workOrderId === null) {
      continue;
    }
    const group = grouped.get(run.workOrderId);
    if (group === undefined) {
      grouped.set(run.workOrderId, [run]);
    } else {
      group.push(run);
    }
  }
  return grouped;
}

/**
 * How the capacity reads: a host with both counts known and a lane free is
 * enough; when no host is free and at least one host is unknown the capacity
 * is not known; only when every host is known and full is the tick full. An
 * absent, null or empty list is unknown.
 */
function capacityStateOf(capacity: readonly PolicyCapacity[] | null): CapacityState {
  if (capacity === null || capacity.length === 0) {
    return 'unknown';
  }
  let sawUnknown = false;
  for (const row of capacity) {
    if (row.lanesInUse === null || row.lanesMax === null) {
      sawUnknown = true;
      continue;
    }
    if (row.lanesInUse < row.lanesMax) {
      return 'free';
    }
  }
  return sawUnknown ? 'unknown' : 'full';
}

/** The read-only view the deciders work against. */
function buildContext(snapshot: PolicySnapshot, caps: OrchestratorTickCaps): PolicyContext {
  const units = uniqueRows(snapshot.units, (unit) => unit.lane, sameUnit);
  const runs = uniqueRows(snapshot.runs, (run) => run.runId, sameRun);
  const findings = uniqueRows(snapshot.findings, (finding) => finding.id, sameFinding);
  const unitsByLane = new Map(units.rows.map((unit) => [unit.lane, unit] as const));
  return {
    haltClear: snapshot.haltClear,
    sourcesUnavailable: snapshot.sourcesUnavailable,
    cut: snapshot.cut,
    conflicts: { runs: runs.conflict, units: units.conflict, findings: findings.conflict },
    releaseFree: snapshot.releaseFree,
    capacityState: capacityStateOf(snapshot.capacity),
    unitsByLane,
    runsById: new Map(runs.rows.map((run) => [run.runId, run] as const)),
    runsByWorkOrder: groupByWorkOrder(runs.rows),
    findingsById: new Map(findings.rows.map((finding) => [finding.id, finding] as const)),
    busyLanes: busyLanesOf(runs.rows, [...unitsByLane.keys()]),
    caps,
  };
}

/**
 * The first fact an action depends on that is not known, complete and unique:
 * its source unavailable, its list cut, its rows in conflict, or — for the
 * release and capacity facts — its operations state unknown. The facts come
 * from `ORCHESTRATOR_ACTION_FACTS`; nothing else decides them. A full capacity
 * is not answered here: it refuses a dispatch later, at its own place.
 */
function unknownFact(kind: ProposalKind, context: PolicyContext): OrchestratorPolicyRefusal | null {
  const facts = ORCHESTRATOR_ACTION_FACTS[kind];
  const listFacts = facts.filter(isListFact);
  if (listFacts.some((fact) => context.sourcesUnavailable.includes(fact))) {
    return 'source-unavailable';
  }
  if (listFacts.some((fact) => context.cut[fact])) {
    return 'snapshot-truncated';
  }
  if (listFacts.some((fact) => context.conflicts[fact])) {
    return 'snapshot-conflict';
  }
  if (facts.includes('release') && !context.releaseFree) {
    return 'facts-unknown';
  }
  if (facts.includes('capacity') && context.capacityState === 'unknown') {
    return 'facts-unknown';
  }
  return null;
}

/** Whether the cap of this kind is spent: the (cap + 1)th proposal of a kind is refused. */
function capSpent(state: TickState, context: PolicyContext, kind: ProposalKind): boolean {
  const key = CAP_BY_KIND[kind];
  return state.accepted[key] + 1 > context.caps[key];
}

/**
 * A dispatch. The conductor must not be halted, the lane must be a unit of the
 * snapshot, the unit must be ready and not on hold, the lane must be free, a
 * Tier 2 unit must carry a Fable-reviewed brief, the release must be known to
 * be free, and the capacity must be known with a host that has a lane free.
 */
function decideDispatch(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  // A halted conductor dispatches nothing; every other kind of proposal is
  // still decided against the snapshot.
  if (!context.haltClear) {
    return 'halted';
  }
  const lane = proposal.lane ?? '';
  const unit = context.unitsByLane.get(lane);
  if (unit === undefined) {
    return 'unknown-id';
  }
  if (!unit.ready || unit.hold) {
    return 'lane-not-ready';
  }
  // The lane is busy when this tick already dispatched it, or when a
  // non-terminal run of the snapshot holds it.
  if (state.dispatchedLanes.has(lane) || context.busyLanes.has(lane)) {
    return 'lane-busy';
  }
  if (unit.tier2 && !unit.fableReviewedBrief) {
    return 'tier2-needs-fable-brief';
  }
  // Every host known and full refuses the dispatch here, after the lane rules
  // and before the duplicates and the cap. One free host is enough for every
  // dispatch of the tick: the conductor's own admission decides each start.
  if (context.capacityState === 'full') {
    return 'no-capacity';
  }
  return capSpent(state, context, 'dispatch') ? 'cap-exceeded' : null;
}

/**
 * Whether a stop may be proposed against the run: its state is one of the
 * snapshot module's stoppable states, so an unknown state refuses. The one
 * exception is a terminal run with a recorded pull request, which a stop may
 * precede so that the close that follows is allowed.
 */
function isStoppable(run: PolicyRun): boolean {
  if ((ORCHESTRATOR_STOPPABLE_STATES as readonly string[]).includes(run.state)) {
    return true;
  }
  return isTerminalLaneRunState(run.state) && run.prNumber !== null;
}

/**
 * The refusal from the five stop facts of a run in a stoppable state, or null
 * when the stop may go on. A known stop mode of graceful or force comes before
 * unknown facts; otherwise an unknown fact wins over the answer of a known one.
 */
function stopFactRefusal(run: PolicyRun): OrchestratorPolicyRefusal | null {
  if (run.stopMode === 'graceful' || run.stopMode === 'force') {
    return 'run-not-stoppable';
  }
  if (run.pendingIntent === null || run.stopMode === null || run.stuck === 'unknown') {
    return 'facts-unknown';
  }
  if (run.stuck === 'within' || run.stuck === 'over' || run.stuck === 'waiting') {
    return 'not-stuck';
  }
  return run.stuck === 'over-but-active' ? 'run-active' : null;
}

/** A stop. The run must be in the snapshot, not held by its owner, and stuck. */
function decideStop(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  const run = context.runsById.get(proposal.runId ?? '');
  if (run === undefined) {
    return 'unknown-id';
  }
  // A hold that is not exactly `false` (true, or unknown) refuses the action:
  // an unreadable hold fails closed.
  if (run.ownerHold !== false) {
    return 'owner-hold';
  }
  if (!isStoppable(run)) {
    return 'run-not-stoppable';
  }
  // A terminal run with a recorded pull request skips the stuck check.
  if ((ORCHESTRATOR_STOPPABLE_STATES as readonly string[]).includes(run.state)) {
    const factRefusal = stopFactRefusal(run);
    if (factRefusal !== null) {
      return factRefusal;
    }
  }
  if (state.stoppedRuns.has(run.runId)) {
    return 'duplicate-proposal';
  }
  return capSpent(state, context, 'stop') ? 'cap-exceeded' : null;
}

/**
 * A resume. The run must be in the snapshot, must not be held by its owner,
 * must carry a park reason the orchestrator may cure and must be parked. The
 * park reason is judged first, as the order of precedence says: a run that is
 * not parked usually has no reason and so reads as handled by the conductor.
 */
function decideResume(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  const run = context.runsById.get(proposal.runId ?? '');
  if (run === undefined) {
    return 'unknown-id';
  }
  if (run.ownerHold !== false) {
    return 'owner-hold';
  }
  if (run.parkReason === null || !ORCHESTRATOR_CURABLE_PARK_REASONS.includes(run.parkReason)) {
    return 'park-handled-by-conductor';
  }
  if (run.state !== 'parked') {
    return 'run-not-parked';
  }
  if (state.resumedRuns.has(run.runId)) {
    return 'duplicate-proposal';
  }
  return capSpent(state, context, 'resume') ? 'cap-exceeded' : null;
}

/**
 * A close. The work order must belong to a run of the snapshot, that run must
 * not be held by its owner, it must be terminal, and a run that still carries
 * an open pull request needs a stop accepted earlier in this same tick.
 */
function decideClose(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  // A work order may have several runs (a retry). The close is decided
  // against all of them: no first row stands for the others.
  const runs = context.runsByWorkOrder.get(proposal.workOrderId ?? '');
  if (runs === undefined) {
    return 'unknown-id';
  }
  if (runs.some((run) => run.ownerHold !== false)) {
    return 'owner-hold';
  }
  if (runs.some((run) => !isTerminalLaneRunState(run.state))) {
    return 'run-not-terminal';
  }
  if (runs.some((run) => run.prNumber !== null && !state.stoppedRuns.has(run.runId))) {
    return 'close-open-pr';
  }
  if (state.closedWorkOrders.has(proposal.workOrderId ?? '')) {
    return 'duplicate-proposal';
  }
  return capSpent(state, context, 'close') ? 'cap-exceeded' : null;
}

/** An acknowledgement. Only a finding of the snapshot that is still open may be acknowledged. */
function decideAckFinding(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  const finding = context.findingsById.get(proposal.findingId ?? '');
  if (finding === undefined || finding.acked) {
    return 'finding-not-open';
  }
  if (state.ackedFindings.has(finding.id)) {
    return 'duplicate-proposal';
  }
  return capSpent(state, context, 'ackFinding') ? 'cap-exceeded' : null;
}

/** An escalation to the owner. Nothing refuses it but its cap. */
function decideEscalate(context: PolicyContext, state: TickState): OrchestratorPolicyRefusal | null {
  return capSpent(state, context, 'escalateToOwner') ? 'cap-exceeded' : null;
}

/**
 * Decides one proposal. The rules are applied in the order of precedence, and
 * the first one that refuses the proposal sets its code.
 */
function decideProposal(
  proposal: ParsedProposal,
  mode: OrchestratorTickMode | null,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
  if (mode === null) {
    return 'mode-invalid';
  }
  const unknown = unknownFact(proposal.kind, context);
  if (unknown !== null) {
    return unknown;
  }
  switch (proposal.kind) {
    case 'dispatch':
      return decideDispatch(proposal, context, state);
    case 'stop':
      return decideStop(proposal, context, state);
    case 'resume':
      return decideResume(proposal, context, state);
    case 'close':
      return decideClose(proposal, context, state);
    case 'ackFinding':
      return decideAckFinding(proposal, context, state);
    case 'escalateToOwner':
      return decideEscalate(context, state);
  }
}

/** Records what an accepted proposal spends and what it leaves behind. */
function acceptProposal(proposal: ParsedProposal, state: TickState): void {
  state.accepted[CAP_BY_KIND[proposal.kind]] += 1;
  if (proposal.kind === 'dispatch' && proposal.lane !== null) {
    state.dispatchedLanes.add(proposal.lane);
  }
  if (proposal.kind === 'stop' && proposal.runId !== null) {
    state.stoppedRuns.add(proposal.runId);
  }
  if (proposal.kind === 'resume' && proposal.runId !== null) {
    state.resumedRuns.add(proposal.runId);
  }
  if (proposal.kind === 'close' && proposal.workOrderId !== null) {
    state.closedWorkOrders.add(proposal.workOrderId);
  }
  if (proposal.kind === 'ackFinding' && proposal.findingId !== null) {
    state.ackedFindings.add(proposal.findingId);
  }
}

/** Decides every proposal of one tick, in order. */
function decideAll(parsed: ParsedInput): OrchestratorVerdict[] {
  const context = buildContext(parsed.snapshot, parsed.caps);
  const state: TickState = {
    accepted: { dispatch: 0, stop: 0, resume: 0, close: 0, ack: 0, escalate: 0 },
    dispatchedLanes: new Set<string>(),
    stoppedRuns: new Set<string>(),
    resumedRuns: new Set<string>(),
    closedWorkOrders: new Set<string>(),
    ackedFindings: new Set<string>(),
  };
  const verdicts: OrchestratorVerdict[] = [];
  for (const [index, proposal] of parsed.proposals.entries()) {
    const code = decideProposal(proposal, parsed.mode, context, state);
    if (code === null) {
      acceptProposal(proposal, state);
      verdicts.push({ index, accepted: true, code: ORCHESTRATOR_POLICY_ACCEPTED_CODE });
      continue;
    }
    verdicts.push({ index, accepted: false, code });
  }
  return verdicts;
}

/**
 * Evaluates the proposals of one tick against the snapshot, the mode and the
 * caps. The function is total: any input returns a value, a refusal is a
 * typed result and nothing throws. The untrusted input is read through one
 * bounded plain-data snapshot, so an accessor, a Proxy or a malformed shape is
 * refused as `malformed-input` before any rule runs.
 */
export function evaluateProposals(
  input: OrchestratorPolicyInput,
  isProxy: IsProxy,
): OrchestratorPolicyResult {
  try {
    const parsed = parseInput(input, isProxy);
    if (parsed === null) {
      return MALFORMED_INPUT;
    }
    return { ok: true, verdicts: decideAll(parsed) };
  } catch {
    return MALFORMED_INPUT;
  }
}
