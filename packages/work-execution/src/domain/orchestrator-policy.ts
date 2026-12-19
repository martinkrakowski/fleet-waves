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
 * `mode-invalid`, `source-unavailable`, `halted`, `unknown-id`, `owner-hold`,
 * `finding-not-open`, `lane-not-ready`, `lane-busy`,
 * `tier2-needs-fable-brief`, `park-handled-by-conductor`, `run-not-terminal`,
 * `run-not-parked`, `close-open-pr`, `cap-exceeded`. The first rule that
 * refuses a proposal sets its code, so a proposal carries exactly one code.
 * `shadow` and `act` decide the same way: shadow records what act would have
 * done.
 *
 * The untrusted parts of the input are read through ONE bounded plain-data
 * snapshot; only that frozen copy is read afterwards, so no getter runs and no
 * Proxy trap fires. A hostile or malformed input is the typed refusal
 * `malformed-input`.
 *
 * Cost: one plain-data snapshot (one enumeration of every own key and every
 * list) plus O(runs x units) to attribute each run to its lane and
 * O(proposals) to decide them. Every list is capped at its stated maximum:
 * the proposals at `ORCHESTRATOR_TICK_PROPOSALS_MAX` and the snapshot lists at
 * the snapshot builder's own caps.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { OrchestratorProposal } from './orchestrator-proposal.js';
import type { OrchestratorSnapshot, OrchestratorSource } from './orchestrator-snapshot.js';
import {
  ORCHESTRATOR_SNAPSHOT_FINDINGS_MAX,
  ORCHESTRATOR_SNAPSHOT_OPEN_PRS_MAX,
  ORCHESTRATOR_SNAPSHOT_RUNS_MAX,
  ORCHESTRATOR_SNAPSHOT_UNITS_MAX,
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
  | 'halted'
  | 'unknown-id'
  | 'owner-hold'
  | 'finding-not-open'
  | 'lane-not-ready'
  | 'lane-busy'
  | 'tier2-needs-fable-brief'
  | 'park-handled-by-conductor'
  | 'run-not-terminal'
  | 'run-not-parked'
  | 'close-open-pr'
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

/**
 * The snapshot source each proposal kind is decided against. `escalateToOwner`
 * reads no source, and no proposal reads the pull-request source: the run's
 * own `prNumber` says whether the run still carries an open pull request.
 */
const SOURCE_BY_KIND: Record<ProposalKind, OrchestratorSource | null> = {
  dispatch: 'units',
  stop: 'runs',
  resume: 'runs',
  close: 'runs',
  ackFinding: 'findings',
  escalateToOwner: null,
};

const SOURCES: readonly OrchestratorSource[] = ['runs', 'prs', 'units', 'findings'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';

/**
 * The plain-data bounds of one evaluation. `maxDepth` covers the deepest
 * object the legitimate input holds (a run record's field is a leaf value), and
 * `maxArrayLength` covers the longest legitimate list (the runs list).
 */
const POLICY_LIMITS = Object.freeze({
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: ORCHESTRATOR_TICK_PROPOSALS_MAX,
  maxNodes: 20_000,
  maxStringLength: 4096,
});

interface PolicyRun {
  readonly runId: string;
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

interface PolicySnapshot {
  readonly haltClear: boolean;
  readonly runs: readonly PolicyRun[];
  readonly units: readonly PolicyUnit[];
  readonly findings: readonly PolicyFinding[];
  readonly sourcesUnavailable: readonly OrchestratorSource[];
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

interface PolicyContext {
  readonly haltClear: boolean;
  readonly sourcesUnavailable: readonly OrchestratorSource[];
  readonly unitsByLane: ReadonlyMap<string, PolicyUnit>;
  readonly runsById: ReadonlyMap<string, PolicyRun>;
  readonly runsByWorkOrder: ReadonlyMap<string, PolicyRun>;
  readonly findingsById: ReadonlyMap<string, PolicyFinding>;
  readonly busyLanes: ReadonlySet<string>;
  readonly caps: OrchestratorTickCaps;
}

interface TickState {
  readonly accepted: Record<CapKey, number>;
  readonly dispatchedLanes: Set<string>;
  readonly stoppedRuns: Set<string>;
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

/** Reads one run of the frozen snapshot. A wrong field type is a malformed input. */
function parseRun(value: unknown): PolicyRun | null {
  if (!isRecord(value)) {
    return null;
  }
  const runId = value.runId;
  const state = value.state;
  const workOrderId = nullableString(value, 'workOrderId');
  const parkReason = nullableString(value, 'parkReason');
  const ownerHold = nullableBoolean(value, 'ownerHold');
  const prNumber = nullableNumber(value, 'prNumber');
  if (typeof runId !== 'string' || runId.length === 0 || typeof state !== 'string') {
    return null;
  }
  if (workOrderId === undefined || parkReason === undefined || ownerHold === undefined || prNumber === undefined) {
    return null;
  }
  return { runId, state, workOrderId, parkReason, ownerHold, prNumber };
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
  // The halt must be exactly one of the two valid states. A missing, wrong or
  // garbled halt is a malformed snapshot, never a silently assumed halted
  // conductor: an unreadable halt fails closed as malformed input.
  if (value.halt !== 'clear' && value.halt !== 'halted') {
    return null;
  }
  // The pull-request list is bounded but never read: a run's own `prNumber`
  // says whether the run still carries an open pull request.
  if (openPrs !== undefined && (!Array.isArray(openPrs) || openPrs.length > ORCHESTRATOR_SNAPSHOT_OPEN_PRS_MAX)) {
    return null;
  }
  return { haltClear: value.halt === 'clear', runs, units, findings, sourcesUnavailable: sources };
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

/** The read-only view the deciders work against. */
function buildContext(snapshot: PolicySnapshot, caps: OrchestratorTickCaps): PolicyContext {
  const unitsByLane = new Map<string, PolicyUnit>();
  for (const unit of snapshot.units) {
    if (!unitsByLane.has(unit.lane)) {
      unitsByLane.set(unit.lane, unit);
    }
  }
  const runsById = new Map<string, PolicyRun>();
  const runsByWorkOrder = new Map<string, PolicyRun>();
  for (const run of snapshot.runs) {
    if (!runsById.has(run.runId)) {
      runsById.set(run.runId, run);
    }
    if (run.workOrderId !== null && !runsByWorkOrder.has(run.workOrderId)) {
      runsByWorkOrder.set(run.workOrderId, run);
    }
  }
  const findingsById = new Map<string, PolicyFinding>();
  for (const finding of snapshot.findings) {
    if (!findingsById.has(finding.id)) {
      findingsById.set(finding.id, finding);
    }
  }
  const laneNames = [...unitsByLane.keys()];
  const busyLanes = new Set<string>();
  for (const run of snapshot.runs) {
    if (run.workOrderId === null || isTerminalLaneRunState(run.state)) {
      continue;
    }
    const lane = laneOfWorkOrder(run.workOrderId, laneNames);
    if (lane !== null) {
      busyLanes.add(lane);
    }
  }
  return {
    haltClear: snapshot.haltClear,
    sourcesUnavailable: snapshot.sourcesUnavailable,
    unitsByLane,
    runsById,
    runsByWorkOrder,
    findingsById,
    busyLanes,
    caps,
  };
}

/** Whether the cap of this kind is spent: the (cap + 1)th proposal of a kind is refused. */
function capSpent(state: TickState, context: PolicyContext, kind: ProposalKind): boolean {
  const key = CAP_BY_KIND[kind];
  return state.accepted[key] + 1 > context.caps[key];
}

/**
 * A dispatch. The conductor must not be halted, the lane must be a unit of the
 * snapshot, the unit must be ready and not on hold, the lane must be free, and
 * a Tier 2 unit must carry a Fable-reviewed brief.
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
  return capSpent(state, context, 'dispatch') ? 'cap-exceeded' : null;
}

/** A stop. The run must be in the snapshot and must not be held by its owner. */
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
  return capSpent(state, context, 'stop') ? 'cap-exceeded' : null;
}

/**
 * A resume. The run must be in the snapshot, must not be held by its owner and
 * must be parked for a reason the orchestrator may cure. The two reasons are
 * disjoint — a run that is not parked has no park reason to judge — so their
 * place in the order of precedence never changes a verdict.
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
  if (run.state !== 'parked') {
    return 'run-not-parked';
  }
  if (run.parkReason === null || !ORCHESTRATOR_CURABLE_PARK_REASONS.includes(run.parkReason)) {
    return 'park-handled-by-conductor';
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
  const run = context.runsByWorkOrder.get(proposal.workOrderId ?? '');
  if (run === undefined) {
    return 'unknown-id';
  }
  if (run.ownerHold !== false) {
    return 'owner-hold';
  }
  if (!isTerminalLaneRunState(run.state)) {
    return 'run-not-terminal';
  }
  if (run.prNumber !== null && !state.stoppedRuns.has(run.runId)) {
    return 'close-open-pr';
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
  const source = SOURCE_BY_KIND[proposal.kind];
  if (source !== null && context.sourcesUnavailable.includes(source)) {
    return 'source-unavailable';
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
}

/** Decides every proposal of one tick, in order. */
function decideAll(parsed: ParsedInput): OrchestratorVerdict[] {
  const context = buildContext(parsed.snapshot, parsed.caps);
  const state: TickState = {
    accepted: { dispatch: 0, stop: 0, resume: 0, close: 0, ack: 0, escalate: 0 },
    dispatchedLanes: new Set<string>(),
    stoppedRuns: new Set<string>(),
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
