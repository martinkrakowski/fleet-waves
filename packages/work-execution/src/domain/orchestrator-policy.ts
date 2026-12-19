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
 * `run-not-stoppable`, then the stop facts `facts-unknown`, `not-stuck` and
 * `run-active`; `finding-not-open`, `lane-not-ready`, `lane-busy`,
 * `tier2-needs-fable-brief`, `no-capacity`, `park-handled-by-conductor`,
 * `run-not-terminal`, `run-not-parked`, `close-open-pr`, `duplicate-proposal`,
 * `cap-exceeded`, `total-cap-exceeded`. The first rule that refuses a
 * proposal sets its code, so a proposal carries exactly one code.
 * `shadow` and `act` decide the same way: shadow records what act would have
 * done.
 *
 * An action is allowed only when every fact it depends on is known, complete
 * and unique. `ORCHESTRATOR_ACTION_FACTS` is the one table of those facts per
 * proposal kind and the check reads it: a fact whose source is unavailable
 * (`source-unavailable`), whose list was cut (`snapshot-truncated`) or whose
 * rows disagree under one id (`snapshot-conflict`) refuses every action that
 * depends on it. An unknown release or capacity fact refuses the action with
 * `facts-unknown`, and a snapshot that lacks a required field is
 * `malformed-input`. A loss the snapshot does not account for cuts the lists
 * it reads; only the unknown operation facts an action depends on may account
 * for such a loss, and such an action is refused `facts-unknown` anyway.
 *
 * The untrusted parts of the input are read through ONE bounded plain-data
 * snapshot; only that frozen copy is read afterwards, so no getter runs and no
 * Proxy trap fires. A hostile or malformed input is the typed refusal
 * `malformed-input`.
 *
 * Cost: one plain-data snapshot (one enumeration of every own key and every
 * list) plus O(runs x units) to attribute each run to its lane,
 * O(capacity + proposals) to decide them and O(stop proposals x run facts) for
 * the required stuck detector. Every list is capped at its stated maximum:
 * the proposals at `ORCHESTRATOR_TICK_PROPOSALS_MAX`, capacity at
 * `POLICY_CAPACITY_MAX`, and the snapshot lists at the builder's own caps.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { OrchestratorProposal } from './orchestrator-proposal.js';
import type {
  OrchestratorRunStuck,
  OrchestratorSnapshot,
  OrchestratorSnapshotPendingIntent,
  OrchestratorSource,
} from './orchestrator-snapshot.js';
import {
  ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_MAX,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX,
  ORCHESTRATOR_SNAPSHOT_MINUTES_MAX,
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
  | 'cap-exceeded'
  | 'total-cap-exceeded';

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

/** The most proposals one tick may accept across every proposal kind. */
export const ORCHESTRATOR_TICK_TOTAL_CAP = 5;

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

/** A fact of the snapshot an action can depend on. */
export type OrchestratorFact = 'runs' | 'units' | 'findings' | 'release' | 'capacity';

/**
 * The facts each proposal kind depends on, the only table the completeness
 * check reads. A dispatch needs the units, runs, release state and capacity; a
 * stop, resume or close needs the runs and release state; an acknowledgement
 * needs the findings; an escalation needs none.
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

/** The snapshot builder's own bound for host capacity entries. */
const POLICY_CAPACITY_MAX = 8;

type PolicyPendingIntent = OrchestratorSnapshotPendingIntent | 'none';
type PolicyStopMode = 'graceful' | 'force' | 'none';

interface PolicyRun {
  readonly runId: string;
  readonly round: number;
  readonly workOrderId: string | null;
  readonly state: string;
  readonly parkReason: string | null;
  readonly ownerHold: boolean | null;
  readonly prNumber: number | null;
  readonly minutesInState: number | null | undefined;
  readonly minutesSinceActivity: number | null | undefined;
  readonly stageLimitMinutes: number | null | undefined;
  readonly pendingIntent: PolicyPendingIntent | null | undefined;
  readonly stopMode: PolicyStopMode | null | undefined;
  readonly stuckInput: Readonly<Record<string, unknown>>;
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

interface PolicyCapacity {
  readonly host: string;
  readonly lanesInUse: number | null | undefined;
  readonly lanesMax: number | null | undefined;
}

interface PolicyOperations {
  readonly releaseRunning: boolean | null;
  readonly capacity: readonly PolicyCapacity[] | null;
}

interface PolicySnapshot {
  readonly haltClear: boolean;
  readonly cut: Readonly<Record<'runs' | 'units' | 'findings', boolean>>;
  readonly unexplainedDrops: number;
  readonly runs: readonly PolicyRun[];
  readonly units: readonly PolicyUnit[];
  readonly findings: readonly PolicyFinding[];
  readonly sourcesUnavailable: readonly OrchestratorSource[];
  readonly operations: PolicyOperations;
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
  readonly isProxy: IsProxy;
}

interface PolicyContext {
  readonly haltClear: boolean;
  readonly sourcesUnavailable: readonly OrchestratorSource[];
  readonly cut: Readonly<Record<'runs' | 'units' | 'findings', boolean>>;
  readonly unexplainedDrops: number;
  readonly conflicts: Readonly<Record<'runs' | 'units' | 'findings', boolean>>;
  readonly unitsByLane: ReadonlyMap<string, PolicyUnit>;
  readonly runsById: ReadonlyMap<string, PolicyRun>;
  readonly runsByWorkOrder: ReadonlyMap<string, readonly PolicyRun[]>;
  readonly findingsById: ReadonlyMap<string, PolicyFinding>;
  readonly busyLanes: ReadonlySet<string>;
  readonly operations: PolicyOperations;
  readonly isProxy: IsProxy;
  readonly caps: OrchestratorTickCaps;
}

interface TickState {
  readonly accepted: Record<CapKey, number>;
  acceptedTotal: number;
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

type OptionalField<T> =
  | { readonly ok: true; readonly value: T | null | undefined }
  | { readonly ok: false };

/** Reads an optional bounded count, preserving absent and null as different unknowns. */
function optionalBoundedCount(
  record: Record<string, unknown>,
  key: string,
  max: number,
): OptionalField<number> {
  if (!Object.hasOwn(record, key)) {
    return { ok: true, value: undefined };
  }
  const value = record[key];
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    return { ok: false };
  }
  return { ok: true, value };
}

/** Reads an optional pending intent. `none` is a known absence. */
function optionalPendingIntent(
  record: Record<string, unknown>,
  key: string,
): OptionalField<PolicyPendingIntent> {
  if (!Object.hasOwn(record, key)) {
    return { ok: true, value: undefined };
  }
  const value = record[key];
  if (value === null) {
    return { ok: true, value: null };
  }
  if (value === 'none') {
    return { ok: true, value: 'none' };
  }
  if (!isRecord(value)) {
    return { ok: false };
  }
  const step = value.step;
  const reconciliation = value.reconciliation;
  if (typeof step !== 'string' || step.length === 0) {
    return { ok: false };
  }
  if (reconciliation !== 'unread' && reconciliation !== 'ambiguous') {
    return { ok: false };
  }
  return { ok: true, value: { step, reconciliation } };
}

/** Reads an optional stop mode. `none` is a known absence. */
function optionalStopMode(record: Record<string, unknown>, key: string): OptionalField<PolicyStopMode> {
  if (!Object.hasOwn(record, key)) {
    return { ok: true, value: undefined };
  }
  const value = record[key];
  if (value === null) {
    return { ok: true, value: null };
  }
  if (value !== 'graceful' && value !== 'force' && value !== 'none') {
    return { ok: false };
  }
  return { ok: true, value };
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
  const minutesInState = optionalBoundedCount(value, 'minutesInState', ORCHESTRATOR_SNAPSHOT_MINUTES_MAX);
  const minutesSinceActivity = optionalBoundedCount(value, 'minutesSinceActivity', ORCHESTRATOR_SNAPSHOT_MINUTES_MAX);
  const stageLimitMinutes = optionalBoundedCount(value, 'stageLimitMinutes', ORCHESTRATOR_SNAPSHOT_MINUTES_MAX);
  const pendingIntent = optionalPendingIntent(value, 'pendingIntent');
  const stopMode = optionalStopMode(value, 'stopMode');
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
  if (
    !minutesInState.ok
    || !minutesSinceActivity.ok
    || !stageLimitMinutes.ok
    || !pendingIntent.ok
    || !stopMode.ok
  ) {
    return null;
  }
  const stuckInput = Object.freeze({
    state,
    minutesInState: minutesInState.value,
    minutesSinceActivity: minutesSinceActivity.value,
    stageLimitMinutes: stageLimitMinutes.value,
  });
  return {
    runId,
    round,
    state,
    workOrderId,
    parkReason,
    ownerHold,
    prNumber,
    minutesInState: minutesInState.value,
    minutesSinceActivity: minutesSinceActivity.value,
    stageLimitMinutes: stageLimitMinutes.value,
    pendingIntent: pendingIntent.value,
    stopMode: stopMode.value,
    stuckInput,
  };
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

/** Reads the bounded host-capacity list of the frozen snapshot. */
function parseCapacity(value: Record<string, unknown>): OptionalField<readonly PolicyCapacity[]> {
  if (!Object.hasOwn(value, 'capacity')) {
    return { ok: true, value: undefined };
  }
  const capacity = value.capacity;
  if (capacity === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(capacity) || capacity.length > POLICY_CAPACITY_MAX) {
    return { ok: false };
  }
  const entries: PolicyCapacity[] = [];
  for (const item of capacity) {
    if (!isRecord(item)) {
      return { ok: false };
    }
    const host = item.host;
    const lanesInUse = optionalBoundedCount(item, 'lanesInUse', ORCHESTRATOR_SNAPSHOT_MINUTES_MAX);
    const lanesMax = optionalBoundedCount(item, 'lanesMax', ORCHESTRATOR_SNAPSHOT_MINUTES_MAX);
    if (typeof host !== 'string' || host.length === 0 || !lanesInUse.ok || !lanesMax.ok) {
      return { ok: false };
    }
    entries.push({ host, lanesInUse: lanesInUse.value, lanesMax: lanesMax.value });
  }
  return { ok: true, value: entries };
}

/** Whether every capacity count is known and at least one host is present. */
function capacityKnown(capacity: readonly PolicyCapacity[] | null): boolean {
  if (capacity === null || capacity.length === 0) {
    return false;
  }
  return capacity.every(
    (entry) => entry.lanesInUse !== null && entry.lanesInUse !== undefined
      && entry.lanesMax !== null && entry.lanesMax !== undefined,
  );
}

/** Reads the operations block of the frozen snapshot. */
function parseOperations(value: unknown): PolicyOperations | null {
  if (value === undefined || value === null) {
    return { releaseRunning: null, capacity: null };
  }
  if (!isRecord(value)) {
    return null;
  }
  let releaseRunning: boolean | null = null;
  if (Object.hasOwn(value, 'releaseRunning')) {
    const release = value.releaseRunning;
    if (release !== null && typeof release !== 'boolean') {
      return null;
    }
    releaseRunning = release;
  }
  const capacity = parseCapacity(value);
  if (!capacity.ok) {
    return null;
  }
  return { releaseRunning, capacity: capacity.value ?? null };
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

const ALL_CUT: Readonly<Record<'runs' | 'units' | 'findings', boolean>> = Object.freeze({ runs: true, units: true, findings: true });
const NONE_CUT: Readonly<Record<'runs' | 'units' | 'findings', boolean>> = Object.freeze({ runs: false, units: false, findings: false });

/** The cut of every list of the snapshot and the losses no list accounts for. */
interface PolicyCuts {
  readonly cut: Readonly<Record<'runs' | 'units' | 'findings', boolean>>;
  readonly unexplainedDrops: number;
}

/**
 * Which lists of the snapshot may be incomplete, decided per list, and how
 * many losses no list accounts for. `truncated` and `dropped` are required.
 * When the snapshot carries every omission count, each list is cut only by its
 * own counts: the runs by `runsOmitted` and `droppedRuns`, the units by
 * `unitsOmitted` and `droppedUnits`, the findings only when the list itself
 * lost an item (`findingsOmitted` also counts the findings the rendered text
 * leaves out although every one is in the list, so that overflow is
 * subtracted). A cut that no list accounts for, and a snapshot without the
 * counts, cut every list. Null is a malformed snapshot.
 *
 * `dropped` is the builder's own total of everything it lost: items dropped
 * from a list, fields dropped from an item, duplicate rows and what the
 * operations block lost. Only the items and duplicates have a count of their
 * own (`droppedRuns`, `droppedUnits`, `duplicatesDropped`); a `dropped` above
 * that sum is a loss no list accounts for, and an unexplained loss never
 * passes: it cuts every list.
 *
 * The operations block shares that one total, so the policy cannot tell a lost
 * operation fact from a lost datum of another list. An unknown operation fact
 * therefore never explains a loss on its own: the loss is accounted for per
 * action, by the unknown operation facts that action depends on (see
 * `excusedDrops`). An action that depends on no unknown operation fact reads
 * the loss as unexplained and refuses the lists it reads; an action that
 * depends on one is refused `facts-unknown` in any case, so the loss it
 * accounts for changes no verdict but the code that carries it.
 */
function parseCuts(
  value: Record<string, unknown>,
  findingsLength: number,
): PolicyCuts | null {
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
    const cut = value.truncated || value.dropped > 0 || anyCount ? ALL_CUT : NONE_CUT;
    return { cut, unexplainedDrops: value.dropped };
  }
  const renderOverflow = Math.max(0, findingsLength - ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX);
  const cut = {
    runs: runsOmitted > 0 || (counts.droppedRuns ?? 0) > 0,
    units: unitsOmitted > 0 || (counts.droppedUnits ?? 0) > 0,
    findings: findingsOmitted - renderOverflow > 0,
  };
  const accounted = cut.runs || cut.units || cut.findings || prsOmitted > 0;
  const explainedDrops = (counts.droppedRuns ?? 0) + (counts.droppedUnits ?? 0) + (counts.duplicatesDropped ?? 0);
  const unexplainedDrops = Math.max(0, value.dropped - explainedDrops);
  if (value.truncated && !accounted) {
    return { cut: ALL_CUT, unexplainedDrops };
  }
  return { cut, unexplainedDrops };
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

/** Reads the snapshot of the frozen input. */
function parseSnapshot(value: unknown): PolicySnapshot | null {
  if (!isRecord(value)) {
    return null;
  }
  const runs = parseList(value.runs, ORCHESTRATOR_SNAPSHOT_RUNS_MAX, parseRun);
  const units = parseList(value.units, ORCHESTRATOR_SNAPSHOT_UNITS_MAX, parseUnit);
  const findings = parseList(value.findings, ORCHESTRATOR_SNAPSHOT_FINDINGS_MAX, parseFinding);
  const sources = parseSources(value.sourcesUnavailable);
  const operations = parseOperations(value.ops);
  const openPrs = value.openPrs;
  if (runs === null || units === null || findings === null || sources === null || operations === null) {
    return null;
  }
  const cuts = parseCuts(value, findings.length);
  if (cuts === null || !hasRequiredRootFields(value)) {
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
    cut: cuts.cut,
    unexplainedDrops: cuts.unexplainedDrops,
    runs,
    units,
    findings,
    sourcesUnavailable: sources,
    operations,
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
  if (containsPollutingKey(root, 0)) {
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
  return { proposals, snapshot, mode, caps, isProxy };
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

function samePendingIntent(
  left: PolicyPendingIntent | null | undefined,
  right: PolicyPendingIntent | null | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  if (left === 'none' || right === 'none') {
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

/** The read-only view the deciders work against. */
function buildContext(
  snapshot: PolicySnapshot,
  caps: OrchestratorTickCaps,
  isProxy: IsProxy,
): PolicyContext {
  const units = uniqueRows(snapshot.units, (unit) => unit.lane, sameUnit);
  const runs = uniqueRows(snapshot.runs, (run) => run.runId, sameRun);
  const findings = uniqueRows(snapshot.findings, (finding) => finding.id, sameFinding);
  const unitsByLane = new Map(units.rows.map((unit) => [unit.lane, unit] as const));
  return {
    haltClear: snapshot.haltClear,
    sourcesUnavailable: snapshot.sourcesUnavailable,
    cut: snapshot.cut,
    unexplainedDrops: snapshot.unexplainedDrops,
    conflicts: { runs: runs.conflict, units: units.conflict, findings: findings.conflict },
    unitsByLane,
    runsById: new Map(runs.rows.map((run) => [run.runId, run] as const)),
    runsByWorkOrder: groupByWorkOrder(runs.rows),
    findingsById: new Map(findings.rows.map((finding) => [finding.id, finding] as const)),
    busyLanes: busyLanesOf(runs.rows, [...unitsByLane.keys()]),
    operations: snapshot.operations,
    isProxy,
    caps,
  };
}

/** Whether a fact is one of the bounded inventory lists. */
function isInventoryFact(fact: OrchestratorFact): fact is 'runs' | 'units' | 'findings' {
  return fact === 'runs' || fact === 'units' || fact === 'findings';
}

/**
 * The losses an action may account for: one for every unknown operation fact
 * the action depends on. The snapshot counts the operations block and the
 * inventory lists in one total, so the policy cannot tell a lost operation
 * fact from a lost datum of another list. An action that depends on an unknown
 * operation fact is refused `facts-unknown` in any case, so the loss it
 * accounts for changes no verdict but the code that carries it. An action that
 * depends on no unknown operation fact accounts for no loss at all: every
 * unexplained loss cuts the lists it reads.
 */
function excusedDrops(kind: ProposalKind, context: PolicyContext): number {
  const facts = ORCHESTRATOR_ACTION_FACTS[kind];
  let excused = 0;
  if (facts.includes('release') && context.operations.releaseRunning !== false) {
    excused += 1;
  }
  if (facts.includes('capacity') && !capacityKnown(context.operations.capacity)) {
    excused += 1;
  }
  return excused;
}

/**
 * The first fact an action depends on that is not known, complete and unique:
 * its source unavailable, its list cut, its rows in conflict, or an unknown
 * operation fact. The facts come from `ORCHESTRATOR_ACTION_FACTS`; nothing else
 * decides them.
 */
function unknownFact(kind: ProposalKind, context: PolicyContext): OrchestratorPolicyRefusal | null {
  const facts = ORCHESTRATOR_ACTION_FACTS[kind];
  const inventoryFacts = facts.filter(isInventoryFact);
  if (inventoryFacts.some((fact) => context.sourcesUnavailable.includes(fact))) {
    return 'source-unavailable';
  }
  if (inventoryFacts.some((fact) => context.cut[fact])) {
    return 'snapshot-truncated';
  }
  // A loss no list accounts for cuts the lists the action reads, unless the
  // action depends on an unknown operation fact that accounts for it. An
  // action that reads no list at all is not affected by a loss.
  if (inventoryFacts.length > 0 && context.unexplainedDrops > excusedDrops(kind, context)) {
    return 'snapshot-truncated';
  }
  if (inventoryFacts.some((fact) => context.conflicts[fact])) {
    return 'snapshot-conflict';
  }
  if (facts.includes('release') && context.operations.releaseRunning !== false) {
    return 'facts-unknown';
  }
  if (facts.includes('capacity') && !capacityKnown(context.operations.capacity)) {
    return 'facts-unknown';
  }
  return null;
}

/** Whether the cap of this kind is spent: the (cap + 1)th proposal of a kind is refused. */
function capSpent(state: TickState, context: PolicyContext, kind: ProposalKind): boolean {
  const key = CAP_BY_KIND[kind];
  return state.accepted[key] + 1 > context.caps[key];
}

/** Whether the tick-wide accepted-proposal cap is spent. */
function totalCapSpent(state: TickState): boolean {
  return state.acceptedTotal + 1 > ORCHESTRATOR_TICK_TOTAL_CAP;
}

/**
 * Whether a free lane is left. Only `lanesInUse` and `lanesMax` count;
 * `gateSlots` is ignored. The lanes the dispatches of this tick already took
 * are counted as used, so a host with one free lane admits one dispatch and
 * not two. The free lanes of every host form one pool: the conductor places
 * the dispatch on a host that has room, and it is the final authority on the
 * admission.
 */
function decideCapacity(context: PolicyContext, state: TickState): OrchestratorPolicyRefusal | null {
  const capacity = context.operations.capacity;
  if (!capacityKnown(capacity) || capacity === null) {
    return 'facts-unknown';
  }
  // Deduplicate by host: each host counts only once, so a duplicate host
  // entry does not inflate the free-lane pool and let two dispatches slip
  // through when the host has only one free lane.
  const seen = new Set<string>();
  let free = 0;
  for (const entry of capacity) {
    const lanesInUse = entry.lanesInUse;
    const lanesMax = entry.lanesMax;
    if (lanesInUse === null || lanesInUse === undefined || lanesMax === null || lanesMax === undefined) {
      return 'facts-unknown';
    }
    if (seen.has(entry.host)) {
      continue;
    }
    seen.add(entry.host);
    free += Math.max(0, lanesMax - lanesInUse);
  }
  return free - state.accepted.dispatch > 0 ? null : 'no-capacity';
}

/**
 * A dispatch. The conductor must not be halted, the lane must be a unit of the
 * snapshot, the unit must be ready and not on hold, the lane must be free, a
 * Tier 2 unit must carry a Fable-reviewed brief, and a free lane must be left
 * once the dispatches of this tick are counted.
 */
function decideDispatch(
  proposal: ParsedProposal,
  context: PolicyContext,
  state: TickState,
): OrchestratorPolicyRefusal | null {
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
  const capacity = decideCapacity(context, state);
  if (capacity !== null) {
    return capacity;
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

/** The stop facts of one run, in their fixed precedence. */
function stuckRefusal(run: PolicyRun, context: PolicyContext): OrchestratorPolicyRefusal | null {
  if (run.stopMode === 'graceful' || run.stopMode === 'force') {
    return 'run-not-stoppable';
  }
  if (run.pendingIntent === null || run.pendingIntent === undefined) {
    return 'facts-unknown';
  }
  if (run.stopMode === null || run.stopMode === undefined) {
    return 'facts-unknown';
  }
  // A terminal run with a pull request is the step before a close. It skips
  // the time check, although its pending intent and stop mode must be known.
  if (isTerminalLaneRunState(run.state) && run.prNumber !== null) {
    return null;
  }
  const stuck: OrchestratorRunStuck = orchestratorRunStuck(run.stuckInput, context.isProxy);
  if (stuck === 'well-over') {
    return null;
  }
  if (stuck === 'within' || stuck === 'over') {
    return 'not-stuck';
  }
  if (stuck === 'over-but-active') {
    return 'run-active';
  }
  if (stuck === 'waiting') {
    return 'run-not-stoppable';
  }
  return 'facts-unknown';
}

/** A stop. The run must be in the snapshot, not held by its owner, and in a state a stop may be proposed in. */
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
  const stuck = stuckRefusal(run, context);
  if (stuck !== null) {
    return stuck;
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
  // Only a dispatch is refused by the halt. It follows the operation facts, so
  // an unknown fact is reported before the halt.
  if (proposal.kind === 'dispatch' && !context.haltClear) {
    return 'halted';
  }
  let refusal: OrchestratorPolicyRefusal | null = null;
  switch (proposal.kind) {
    case 'dispatch':
      refusal = decideDispatch(proposal, context, state);
      break;
    case 'stop':
      refusal = decideStop(proposal, context, state);
      break;
    case 'resume':
      refusal = decideResume(proposal, context, state);
      break;
    case 'close':
      refusal = decideClose(proposal, context, state);
      break;
    case 'ackFinding':
      refusal = decideAckFinding(proposal, context, state);
      break;
    case 'escalateToOwner':
      refusal = decideEscalate(context, state);
      break;
  }
  if (refusal !== null) {
    return refusal;
  }
  return totalCapSpent(state) ? 'total-cap-exceeded' : null;
}

/** Records what an accepted proposal spends and what it leaves behind. */
function acceptProposal(proposal: ParsedProposal, state: TickState): void {
  state.accepted[CAP_BY_KIND[proposal.kind]] += 1;
  state.acceptedTotal += 1;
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
  const context = buildContext(parsed.snapshot, parsed.caps, parsed.isProxy);
  const state: TickState = {
    accepted: { dispatch: 0, stop: 0, resume: 0, close: 0, ack: 0, escalate: 0 },
    acceptedTotal: 0,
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
