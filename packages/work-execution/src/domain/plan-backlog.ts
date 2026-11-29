/**
 * LB7-1: pure domain derivation of backlog stages and plan progress from a
 * derived `WorkBoard` plus the plan facts (lanes-board plan §4, §5.2, §7, §8).
 *
 * Pure domain: no filesystem, network, subprocess, clock or `console.*`; no
 * date is invented and no ETA is computed. Every untrusted value is read
 * through `snapshotPlainData` (bounded by this unit's own
 * `PLAN_BACKLOG_SNAPSHOT_LIMITS`, with a required, caller-supplied `isProxy`
 * detector) so a Proxy is refused with zero traps invoked, an own
 * getter/setter is refused by descriptor without running, and arrays, keys,
 * depths, nodes and strings are bounded before any domain validation runs.
 *
 * Stage rules (§5.2):
 * - `'dispatched'` only when the lane's board card has `started === true`, or
 *   its `placement` is `'in-flight'` or `'done'` — never `'waiting'`.
 * - `'reviewed'` comes only from a `brief` declaration outcome `'reviewed'`
 *   and is display-only: it never clears a brief guard and never dispatches.
 * - A `brief` declaration outcome `'failed'` stays at `'drafted'` (or
 *   `'no-brief-recorded'` when no brief path exists) with `briefFailed: true`
 *   — never promoted to `'reviewed'`, and never promoted to `'dispatched'`
 *   by a started or in-flight card.
 * - `brief === null` with no brief declaration and no `'read'` brief read is
 *   `'no-brief-recorded'` — displayed as "no brief recorded", never "needed".
 *
 * Every failure path returns a typed refusal: never a throw, never an echoed
 * offending value, never unknown treated as success.
 *
 * Cost bounds: one bounded snapshot pass over `input`, then linear passes
 * over at most `MAX_BACKLOG_PLANS` plans × `MAX_BACKLOG_LANES_PER_PLAN`
 * lanes plus the board cards, declarations and brief reads, with map lookups
 * and one sort of the plans (`O(p log p)`); secret-shape scans are memoised
 * per distinct string.
 */

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataRefusalReason,
} from '@fleet/shared';
import { isPlainRecordObject } from './record-schema-version.js';
import {
  BOARD_DECLARATION_OUTCOMES_BY_STEP,
  BOARD_SOURCES,
  PLANNED_LANE_STATUS_VALUES,
  WORK_BOARD_SCHEMA_VERSION,
  isDeclarationStep,
} from './work-board-facts.js';
import type {
  BoardBriefReadFact,
  BoardDeclarationStep,
  BoardPlannedLaneRef,
  BoardPlannedLaneStatus,
  BoardPlanFact,
  BoardSource,
  LaneRef,
  SourceReading,
} from './work-board-facts.js';
import { BOARD_COLUMNS } from './work-board.js';
import type { BoardPlacement, WorkBoard } from './work-board.js';

// --- Bounds ---------------------------------------------------------------

/** At most this many plan facts in one derivation. */
export const MAX_BACKLOG_PLANS = 1_000;

/** At most this many lanes per plan. */
export const MAX_BACKLOG_LANES_PER_PLAN = 500;

/** Internal caps for the optional side inputs. */
const MAX_BACKLOG_DECLARATIONS = 5_000;
const MAX_BACKLOG_BRIEF_READS = 5_000;

/** Longest identifier (`projectId`, `planId`, `laneId`) this unit reads. */
const MAX_BACKLOG_ID_LENGTH = 256;

/** Longest brief path this unit reads. */
const MAX_BACKLOG_PATH_LENGTH = 1_024;

/**
 * The snapshot limits every input is read through. `maxDepth`, `maxKeys` and
 * `maxStringLength` match the shared defaults (a board card nests wait guards
 * a few levels deep); `maxArrayLength` covers `MAX_BACKLOG_PLANS` plans ×
 * `MAX_BACKLOG_LANES_PER_PLAN` lanes plus the board's own lane cards;
 * `maxNodes` bounds the whole walk, and a hostile oversized input aborts at
 * the cap rather than being walked in full.
 */
export const PLAN_BACKLOG_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 16,
  maxKeys: 128,
  maxArrayLength: 600_000,
  maxNodes: 6_000_000,
  maxStringLength: 16_384,
});

// --- Types ----------------------------------------------------------------

/** The five backlog stages (§5.2), in derivation-precedence order. */
export const BACKLOG_STAGES = [
  'no-brief-recorded', 'drafted', 'edited', 'reviewed', 'dispatched',
] as const;
export type BacklogStage = (typeof BACKLOG_STAGES)[number];

/** Why one `after` predecessor still blocks the lane (§5.2). */
export interface BacklogBlocker {
  readonly ref: BoardPlannedLaneRef;
  readonly reason: 'after-not-done' | 'after-dropped' | 'after-unresolved';
}

/** One plan lane's backlog row. */
export interface BacklogLaneEntry {
  readonly laneId: string;
  readonly tier: 0 | 1 | 2;
  readonly status: BoardPlannedLaneStatus;
  readonly stage: BacklogStage;
  /** True only when a `brief` declaration outcome `'failed'` was recorded. */
  readonly briefFailed: boolean;
  /** True when a brief read with outcome `'read'` exists for the lane. */
  readonly briefRead: boolean;
  readonly blocked: boolean;
  /** The unresolved `after` blockers, in `lane.after` order (§5.2: `blockedBy`). */
  readonly blockedBy: readonly BacklogBlocker[];
}

/** One plan's backlog, in plan lane order. */
export interface PlanBacklogEntry {
  readonly projectId: string;
  readonly planId: string;
  readonly revision: number;
  readonly lanes: readonly BacklogLaneEntry[];
  readonly progress: PlanProgressSummary;
}

/**
 * Per-plan progress: counts by `BoardPlacement` and by backlog stage, plus
 * the number of still-active `after` blockers. Counts only — never a date.
 */
export interface PlanProgressSummary {
  readonly done: number;
  readonly inFlight: number;
  readonly waiting: number;
  readonly queued: number;
  readonly dropped: number;
  readonly deferred: number;
  readonly stages: Readonly<Record<BacklogStage, number>>;
  readonly activeBlockers: number;
}

export interface PlanBacklog {
  /**
   * False when the board's `plans` reading was `not-read`, so callers never
   * mistake an unreadable plan store for "no plans" (empty progress).
   */
  readonly plansRead: boolean;
  readonly plans: readonly PlanBacklogEntry[];
}

export type PlanBacklogRefusalReason
  = 'invalid-input'
  | 'invalid-record'
  | 'unreadable-input'
  | 'limit-exceeded'
  | 'unknown-state'
  | 'secret-shaped';

export type DerivePlanBacklogResult =
  | { readonly ok: true; readonly backlog: PlanBacklog }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason };

/**
 * A declaration record as the backlog reads it: structurally compatible with
 * `BoardDeclarationFact`, with the LB4 `outcome` optional so inputs written
 * before LB4 (or by a caller that has not mapped it) still derive.
 */
export interface BacklogDeclarationInput {
  readonly lane: LaneRef;
  readonly step: string;
  readonly seatRole: string;
  readonly model: string;
  readonly declaredAtIso: string;
  readonly outcome?: string | null;
}

export interface PlanBacklogInput {
  readonly board: WorkBoard;
  readonly plans: readonly BoardPlanFact[];
  readonly declarations?: readonly BacklogDeclarationInput[];
  readonly briefReads?: readonly BoardBriefReadFact[];
}

// --- Snapshot refusal mapping ---------------------------------------------

const UNREADABLE_SNAPSHOT_REASONS: ReadonlySet<PlainDataRefusalReason> = new Set([
  'proxy', 'accessor', 'hostile', 'detector-threw',
]);
const LIMIT_SNAPSHOT_REASONS: ReadonlySet<PlainDataRefusalReason> = new Set([
  'too-deep', 'too-many-keys', 'too-many-items', 'too-many-nodes', 'too-long',
]);

function refusalFromSnapshot(reason: PlainDataRefusalReason): PlanBacklogRefusalReason {
  if (UNREADABLE_SNAPSHOT_REASONS.has(reason)) return 'unreadable-input';
  if (LIMIT_SNAPSHOT_REASONS.has(reason)) return 'limit-exceeded';
  return 'invalid-input';
}

// --- Validation helpers ----------------------------------------------------

const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_PLACEMENTS: ReadonlySet<string> = new Set([
  ...BOARD_COLUMNS, 'dropped', 'deferred',
]);

const PLANNED_LANE_STATUSES: ReadonlySet<string> = new Set(PLANNED_LANE_STATUS_VALUES);
const BOARD_SOURCES_SET: ReadonlySet<string> = new Set(BOARD_SOURCES);

const DECISION_STATES: ReadonlySet<string> = new Set(['open', 'decided']);

type PlainRecord = Record<string, unknown>;

/** `true` when the record's own keys include a prototype-polluting name. */
function hasPollutingKey(record: PlainRecord): boolean {
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.has(key)) return true;
  }
  return false;
}

const ID_SECRET_CACHE_LIMIT = 100_000;

/**
 * Secret-shape check over both the legacy six (`containsSecretShape`) and the
 * canonical seventeen (`LANE_DIFF_SECRET_PATTERNS`), memoised per distinct
 * string so repeated identifiers cost one scan. The matched text is never
 * reported — only the boolean.
 */
function secretScanner(): (text: string) => boolean {
  const cache = new Map<string, boolean>();
  return (text: string) => {
    const cached = cache.get(text);
    if (cached !== undefined) return cached;
    const hit = containsSecretShape(text)
      || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
    if (cache.size < ID_SECRET_CACHE_LIMIT) cache.set(text, hit);
    return hit;
  };
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_BACKLOG_ID_LENGTH;
}

function isPlainRef(value: unknown): value is PlainRecord {
  return isPlainRecordObject(value) && !hasPollutingKey(value as PlainRecord);
}

/** An array whose every element is a string. */
function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (typeof entry !== 'string') return false;
  }
  return true;
}

/** A `LaneRef` shape: a plan lane or a work order. */
function readLaneRef(value: unknown): LaneRef | null {
  if (!isPlainRef(value)) return null;
  const kind = value['kind'];
  if (kind === 'plan') {
    const { projectId, planId, laneId } = value;
    if (!isNonEmptyId(projectId) || !isNonEmptyId(planId) || !isNonEmptyId(laneId)) return null;
    return { kind: 'plan', projectId, planId, laneId };
  }
  if (kind === 'work-order') {
    const { projectId, workOrderId } = value;
    if (!isNonEmptyId(projectId) || !isNonEmptyId(workOrderId)) return null;
    return { kind: 'work-order', projectId, workOrderId };
  }
  return null;
}

/** The top-level optional keys that may read as explicitly `undefined`. */
const OPTIONAL_INPUT_PATHS: ReadonlySet<string> = new Set(['declarations', 'briefReads']);

/**
 * A plain top-level record with `undefined`-valued own data keys dropped, so
 * an explicitly-`undefined` optional input (`declarations`, `briefReads`)
 * reads as omitted instead of tripping the snapshot's `unsupported-type`.
 * Runs only after `snapshotPlainData` has refused the raw input at one of
 * those two paths, and only via the prototype read, `Reflect.ownKeys` and
 * property descriptors — no getter runs; a symbol key, an accessor or a
 * non-enumerable property returns `null` (keeping the snapshot's refusal),
 * and nested values are copied raw and left to the re-snapshot. `O(k)` over
 * the own keys.
 */
function omitUndefinedOptionals(value: unknown): { readonly value: unknown } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let dropped = false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined
      || descriptor.get !== undefined
      || descriptor.set !== undefined
      || !descriptor.enumerable) {
      return null;
    }
    if (descriptor.value === undefined) {
      dropped = true;
      continue;
    }
    out[key] = descriptor.value;
  }
  return dropped ? { value: out } : null;
}

// --- Board validation ------------------------------------------------------

function readSourceReading(value: unknown): SourceReading | null {
  if (!isPlainRef(value)) return null;
  const source = value['source'];
  const status = value['status'];
  if (typeof source !== 'string' || !BOARD_SOURCES_SET.has(source)) return null;
  if (status !== 'read' && status !== 'not-read') return null;
  const repository = value['repository'];
  const readAtIso = value['readAtIso'];
  if (repository !== null && typeof repository !== 'string') return null;
  if (readAtIso !== null && typeof readAtIso !== 'string') return null;
  return { source: source as BoardSource, repository: repository as string | null,
    readAtIso: readAtIso as string | null, status };
}

/** The card fields the derivation reads, validated; the rest are ignored. */
interface LaneCard {
  readonly ref: LaneRef;
  readonly started: boolean;
  readonly placement: BoardPlacement;
  readonly projectId: string;
  readonly planId: string | null;
}

interface ValidatedBoard {
  readonly sources: readonly SourceReading[];
  readonly lanes: readonly LaneCard[];
}

function readCard(card: unknown):
  | { readonly ok: true; readonly card: LaneCard }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(card)) return { ok: false, reason: 'invalid-record' };
  const ref = readLaneRef(card['ref']);
  if (ref === null) return { ok: false, reason: 'invalid-record' };
  const started = card['started'];
  const placement = card['placement'];
  if (typeof started !== 'boolean') return { ok: false, reason: 'invalid-record' };
  if (typeof placement !== 'string') return { ok: false, reason: 'invalid-record' };
  if (!VALID_PLACEMENTS.has(placement)) return { ok: false, reason: 'unknown-state' };
  return {
    ok: true,
    card: {
      ref,
      started,
      placement: placement as BoardPlacement,
      projectId: typeof card['projectId'] === 'string' ? card['projectId'] : '',
      planId: typeof card['planId'] === 'string' ? card['planId'] : null,
    },
  };
}

function readColumnBuckets(columns: PlainRecord):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  for (const column of ['done', 'waiting', 'inFlight', 'queued']) {
    if (!isPlainRef(columns[column])) return { ok: false, reason: 'invalid-record' };
  }
  const done = columns['done'] as PlainRecord;
  if (!Array.isArray(done['entries'])
    || typeof done['hiddenByWindow'] !== 'number'
    || !Array.isArray(done['notRead'])) {
    return { ok: false, reason: 'invalid-record' };
  }
  for (const column of ['waiting', 'inFlight', 'queued'] as const) {
    const bucket = columns[column] as PlainRecord;
    // `waiting` holds `entries`; `inFlight` and `queued` hold `keys`.
    if (!Array.isArray(bucket['entries']) && !Array.isArray(bucket['keys'])) {
      return { ok: false, reason: 'invalid-record' };
    }
    if (!Array.isArray(bucket['notRead'])) return { ok: false, reason: 'invalid-record' };
  }
  return { ok: true };
}

function readBoard(value: unknown):
  | { readonly ok: true; readonly board: ValidatedBoard }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(value)) return { ok: false, reason: 'invalid-record' };
  if (value['schemaVersion'] !== WORK_BOARD_SCHEMA_VERSION) {
    return { ok: false, reason: 'invalid-record' };
  }
  if (typeof value['readAtIso'] !== 'string' || typeof value['doneCutoffIso'] !== 'string'
    || typeof value['complete'] !== 'boolean') {
    return { ok: false, reason: 'invalid-record' };
  }
  // `policy` (WB6p): a plain record; every threshold present must be a
  // finite number, so a malformed policy record is invalid, never defaulted.
  const policy = value['policy'];
  if (!isPlainRef(policy)) return { ok: false, reason: 'invalid-record' };
  for (const key of ['forgeStaleMinutes', 'declarationTtlMinutes', 'doneWindowDays']) {
    const bound = policy[key];
    if (bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound))) {
      return { ok: false, reason: 'invalid-record' };
    }
  }
  // `columns`: every column bucket present with its own entry shape.
  const columns = value['columns'];
  if (!isPlainRef(columns)) return { ok: false, reason: 'invalid-record' };
  const buckets = readColumnBuckets(columns);
  if (!buckets.ok) return buckets;
  // `ownerItems`: open entries only, each a plain record.
  if (!Array.isArray(value['ownerItems'])) return { ok: false, reason: 'invalid-record' };
  for (const entry of value['ownerItems']) {
    if (!isPlainRef(entry)) return { ok: false, reason: 'invalid-record' };
  }
  const sources = value['sources'];
  if (sources === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(sources)) return { ok: false, reason: 'invalid-input' };
  const readings: SourceReading[] = [];
  for (const entry of sources) {
    const reading = readSourceReading(entry);
    if (reading === null) return { ok: false, reason: 'invalid-record' };
    readings.push(reading);
  }
  const lanes = value['lanes'];
  if (lanes === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(lanes)) return { ok: false, reason: 'invalid-input' };
  const cards: LaneCard[] = [];
  for (const lane of lanes) {
    const card = readCard(lane);
    if (!card.ok) return card;
    cards.push(card.card);
  }
  return { ok: true, board: { sources: readings, lanes: cards } };
}

// --- Plan validation -------------------------------------------------------

function readTier(value: unknown): 0 | 1 | 2 | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value !== 0 && value !== 1 && value !== 2) return null;
  return value;
}

function readAfterRef(value: unknown): BoardPlannedLaneRef | null {
  if (!isPlainRef(value)) return null;
  const { projectId, planId, laneId } = value;
  if (!isNonEmptyId(projectId) || !isNonEmptyId(planId) || !isNonEmptyId(laneId)) return null;
  return { projectId, planId, laneId };
}

/** The plan-fact fields the derivation reads, validated; the rest are ignored. */
interface BacklogLaneFact {
  readonly laneId: string;
  readonly status: BoardPlannedLaneStatus;
  readonly tier: 0 | 1 | 2;
  readonly after: readonly BoardPlannedLaneRef[];
  readonly brief: string | null;
}

interface BacklogPlanFact {
  readonly projectId: string;
  readonly planId: string;
  readonly revision: number;
  readonly lanes: readonly BacklogLaneFact[];
}

function readPlanLane(value: unknown):
  | { readonly ok: true; readonly lane: BacklogLaneFact }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(value)) return { ok: false, reason: 'invalid-record' };
  const laneId = value['laneId'];
  const status = value['status'];
  const tier = readTier(value['tier']);
  const brief = value['brief'];
  if (!isNonEmptyId(laneId)) return { ok: false, reason: 'invalid-record' };
  if (typeof status !== 'string' || !PLANNED_LANE_STATUSES.has(status)) {
    return { ok: false, reason: 'unknown-state' };
  }
  if (tier === null) return { ok: false, reason: 'invalid-record' };
  if (brief !== null && typeof brief !== 'string') {
    return { ok: false, reason: 'invalid-record' };
  }
  if (typeof brief === 'string' && brief.length > MAX_BACKLOG_PATH_LENGTH) {
    return { ok: false, reason: 'limit-exceeded' };
  }
  // Former ids, scope, packages, shared files and decision refs are required
  // fields of a plan lane: missing or malformed is a record, never a default.
  const aliases = value['aliases'];
  if (aliases === undefined) return { ok: false, reason: 'invalid-record' };
  if (!isStringArray(aliases)) return { ok: false, reason: 'invalid-input' };
  for (const alias of aliases) {
    if (!isNonEmptyId(alias)) return { ok: false, reason: 'invalid-record' };
  }
  if (typeof value['scope'] !== 'string') return { ok: false, reason: 'invalid-record' };
  for (const key of ['packages', 'sharedFiles', 'decisions']) {
    const list = value[key];
    if (list === undefined) return { ok: false, reason: 'invalid-record' };
    if (!isStringArray(list)) return { ok: false, reason: 'invalid-input' };
  }
  const after = value['after'];
  if (after === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(after)) return { ok: false, reason: 'invalid-input' };
  const refs: BoardPlannedLaneRef[] = [];
  for (const entry of after) {
    const ref = readAfterRef(entry);
    if (ref === null) return { ok: false, reason: 'invalid-record' };
    refs.push(ref);
  }
  return {
    ok: true,
    lane: { laneId, status: status as BoardPlannedLaneStatus, tier, after: refs, brief: brief as string | null },
  };
}

function readPlanFact(value: unknown):
  | { readonly ok: true; readonly plan: BacklogPlanFact }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(value)) return { ok: false, reason: 'invalid-record' };
  const { projectId, planId } = value;
  if (!isNonEmptyId(projectId) || !isNonEmptyId(planId)) {
    return { ok: false, reason: 'invalid-record' };
  }
  const revision = value['revision'];
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    return { ok: false, reason: 'invalid-record' };
  }
  // Plan-level decisions and the exclusive order are required fields.
  const decisions = value['decisions'];
  if (decisions === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(decisions)) return { ok: false, reason: 'invalid-input' };
  for (const entry of decisions) {
    if (!isPlainRef(entry)) return { ok: false, reason: 'invalid-record' };
    if (!isNonEmptyId(entry['id'])) return { ok: false, reason: 'invalid-record' };
    if (!DECISION_STATES.has(entry['state'] as string)) {
      return { ok: false, reason: 'unknown-state' };
    }
  }
  const exclusiveOrder = value['exclusiveOrder'];
  if (exclusiveOrder === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(exclusiveOrder)) return { ok: false, reason: 'invalid-input' };
  for (const entry of exclusiveOrder) {
    if (!isPlainRef(entry)) return { ok: false, reason: 'invalid-record' };
    const file = entry['file'];
    if (typeof file !== 'string' || file.length === 0 || file.length > MAX_BACKLOG_PATH_LENGTH) {
      return { ok: false, reason: 'invalid-record' };
    }
    const lanes = entry['lanes'];
    if (lanes === undefined) return { ok: false, reason: 'invalid-record' };
    if (!isStringArray(lanes)) return { ok: false, reason: 'invalid-input' };
    for (const lane of lanes) {
      if (!isNonEmptyId(lane)) return { ok: false, reason: 'invalid-record' };
    }
  }
  const lanes = value['lanes'];
  if (lanes === undefined) return { ok: false, reason: 'invalid-record' };
  if (!Array.isArray(lanes)) return { ok: false, reason: 'invalid-input' };
  const read: BacklogLaneFact[] = [];
  for (const lane of lanes) {
    const laneRead = readPlanLane(lane);
    if (!laneRead.ok) return laneRead;
    read.push(laneRead.lane);
  }
  return { ok: true, plan: { projectId, planId, revision, lanes: read } };
}

// --- Declaration and brief-read validation ---------------------------------

function readDeclaration(value: unknown):
  | { readonly ok: true; readonly lane: LaneRef; readonly step: BoardDeclarationStep; readonly outcome: string | null }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(value)) return { ok: false, reason: 'invalid-record' };
  const lane = readLaneRef(value['lane']);
  if (lane === null) return { ok: false, reason: 'invalid-record' };
  const step = value['step'];
  if (typeof step !== 'string') return { ok: false, reason: 'invalid-record' };
  if (!isDeclarationStep(step)) return { ok: false, reason: 'unknown-state' };
  const declaredAtIso = value['declaredAtIso'];
  if (typeof declaredAtIso !== 'string' || declaredAtIso.length === 0) {
    return { ok: false, reason: 'invalid-record' };
  }
  const rawOutcome = value['outcome'];
  if (rawOutcome !== undefined && rawOutcome !== null && typeof rawOutcome !== 'string') {
    return { ok: false, reason: 'invalid-record' };
  }
  const outcome = rawOutcome === undefined ? null : rawOutcome;
  if (outcome !== null && !(BOARD_DECLARATION_OUTCOMES_BY_STEP[step] as readonly string[]).includes(outcome)) {
    return { ok: false, reason: 'unknown-state' };
  }
  return { ok: true, lane, step: step as BoardDeclarationStep, outcome };
}

function readBriefRead(value: unknown):
  | { readonly ok: true; readonly lane: LaneRef; readonly path: string; readonly outcome: 'read' | 'failed' }
  | { readonly ok: false; readonly reason: PlanBacklogRefusalReason } {
  if (!isPlainRef(value)) return { ok: false, reason: 'invalid-record' };
  const lane = readLaneRef(value['lane']);
  if (lane === null) return { ok: false, reason: 'invalid-record' };
  const path = value['path'];
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_BACKLOG_PATH_LENGTH) {
    return { ok: false, reason: 'invalid-record' };
  }
  const outcome = value['outcome'];
  if (outcome !== 'read' && outcome !== 'failed') {
    return { ok: false, reason: 'unknown-state' };
  }
  const readAtIso = value['readAtIso'];
  if (typeof readAtIso !== 'string' || readAtIso.length === 0) {
    return { ok: false, reason: 'invalid-record' };
  }
  return { ok: true, lane, path, outcome };
}

// --- Derivation ------------------------------------------------------------

function laneKey(projectId: string, planId: string, laneId: string): string {
  return `${projectId}\u0000${planId}\u0000${laneId}`;
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Derive the backlog stages and per-plan progress (LB7-1). `isProxy` is a
 * required parameter with no default: there is no fallback detector.
 */
export function derivePlanBacklog(input: unknown, isProxy: IsProxy): DerivePlanBacklogResult {
  // First step, always: the bounded snapshot over the raw input — nothing
  // copies or inspects the root before it, so a Proxy is refused with zero
  // traps, an own getter/setter is refused by descriptor without running, a
  // non-enumerable property by its descriptor, and a non-plain prototype
  // before any domain code sees the value.
  let snapshot = snapshotPlainData(input, isProxy, PLAN_BACKLOG_SNAPSHOT_LIMITS);
  if (!snapshot.ok
    && snapshot.reason === 'unsupported-type'
    && snapshot.path !== null
    && OPTIONAL_INPUT_PATHS.has(snapshot.path)) {
    // A top-level optional carrying a value the snapshot cannot represent:
    // if it is the literal `undefined` — an own, enumerable, non-accessor
    // data property, checked by descriptor — the optional reads as omitted;
    // anything else (a function, an accessor, a symbol key) keeps the
    // snapshot's refusal.
    const pruned = omitUndefinedOptionals(input);
    if (pruned !== null) {
      snapshot = snapshotPlainData(pruned.value, isProxy, PLAN_BACKLOG_SNAPSHOT_LIMITS);
    }
  }
  if (!snapshot.ok) {
    return { ok: false, reason: refusalFromSnapshot(snapshot.reason) };
  }
  const root = snapshot.value;
  if (!isPlainRef(root)) return { ok: false, reason: 'invalid-input' };

  const boardRaw = root['board'];
  const plansRaw = root['plans'];
  if (boardRaw === undefined || plansRaw === undefined) {
    return { ok: false, reason: 'invalid-input' };
  }
  const declarationsRaw = root['declarations'];
  const briefReadsRaw = root['briefReads'];
  // Omitted optionals read as empty; an explicit `null` or any non-array is
  // refused rather than coerced to empty.
  if ((declarationsRaw !== undefined && !Array.isArray(declarationsRaw))
    || (briefReadsRaw !== undefined && !Array.isArray(briefReadsRaw))) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!Array.isArray(plansRaw)) return { ok: false, reason: 'invalid-input' };

  const boardRead = readBoard(boardRaw);
  if (!boardRead.ok) return boardRead;
  const board = boardRead.board;

  if (plansRaw.length > MAX_BACKLOG_PLANS) return { ok: false, reason: 'limit-exceeded' };
  const plans: BacklogPlanFact[] = [];
  for (const raw of plansRaw) {
    const planRead = readPlanFact(raw);
    if (!planRead.ok) return planRead;
    plans.push(planRead.plan);
  }
  for (const plan of plans) {
    if (plan.lanes.length > MAX_BACKLOG_LANES_PER_PLAN) {
      return { ok: false, reason: 'limit-exceeded' };
    }
  }

  if (declarationsRaw !== undefined && declarationsRaw.length > MAX_BACKLOG_DECLARATIONS) {
    return { ok: false, reason: 'limit-exceeded' };
  }
  const briefDeclarations = new Map<string, { readonly outcome: string }>();
  if (declarationsRaw !== undefined) {
    for (const raw of declarationsRaw) {
      const declaration = readDeclaration(raw);
      if (!declaration.ok) return declaration;
      if (declaration.step !== 'brief' || declaration.lane.kind !== 'plan') continue;
      if (declaration.outcome === null) continue;
      // The latest `brief` declaration in array order wins.
      briefDeclarations.set(
        laneKey(declaration.lane.projectId, declaration.lane.planId, declaration.lane.laneId),
        { outcome: declaration.outcome },
      );
    }
  }

  if (briefReadsRaw !== undefined && briefReadsRaw.length > MAX_BACKLOG_BRIEF_READS) {
    return { ok: false, reason: 'limit-exceeded' };
  }
  const readBriefLanes = new Set<string>();
  const briefReadPaths: string[] = [];
  if (briefReadsRaw !== undefined) {
    for (const raw of briefReadsRaw) {
      const briefRead = readBriefRead(raw);
      if (!briefRead.ok) return briefRead;
      briefReadPaths.push(briefRead.path);
      if (briefRead.outcome === 'read' && briefRead.lane.kind === 'plan') {
        readBriefLanes.add(
          laneKey(briefRead.lane.projectId, briefRead.lane.planId, briefRead.lane.laneId),
        );
      }
    }
  }

  // Card and lane indexes for stage and blocker resolution.
  const cardsByLane = new Map<string, LaneCard>();
  for (const card of board.lanes) {
    if (card.ref.kind !== 'plan') continue;
    cardsByLane.set(laneKey(card.ref.projectId, card.ref.planId, card.ref.laneId), card);
  }
  const lanesByPlanLane = new Map<string, BacklogLaneFact>();
  for (const plan of plans) {
    for (const lane of plan.lanes) {
      lanesByPlanLane.set(laneKey(plan.projectId, plan.planId, lane.laneId), lane);
    }
  }

  const isSecret = secretScanner();
  for (const plan of plans) {
    if (isSecret(plan.projectId) || isSecret(plan.planId)) return { ok: false, reason: 'secret-shaped' };
    for (const lane of plan.lanes) {
      if (isSecret(lane.laneId)) return { ok: false, reason: 'secret-shaped' };
      if (lane.brief !== null && isSecret(lane.brief)) return { ok: false, reason: 'secret-shaped' };
      for (const ref of lane.after) {
        if (isSecret(ref.projectId) || isSecret(ref.planId) || isSecret(ref.laneId)) {
          return { ok: false, reason: 'secret-shaped' };
        }
      }
    }
  }
  for (const card of board.lanes) {
    // Every identifier of the card's own reference is scanned, not just the
    // denormalised display fields: a secret-shaped `ref.projectId`,
    // `ref.planId`, `ref.laneId` or `ref.workOrderId` is refused too.
    if (card.ref.kind === 'plan') {
      if (isSecret(card.ref.projectId) || isSecret(card.ref.planId) || isSecret(card.ref.laneId)) {
        return { ok: false, reason: 'secret-shaped' };
      }
    } else if (isSecret(card.ref.projectId) || isSecret(card.ref.workOrderId)) {
      return { ok: false, reason: 'secret-shaped' };
    }
    if (isSecret(card.projectId)) return { ok: false, reason: 'secret-shaped' };
    if (card.planId !== null && isSecret(card.planId)) return { ok: false, reason: 'secret-shaped' };
  }
  for (const key of briefDeclarations.keys()) {
    for (const part of key.split('\u0000')) {
      if (isSecret(part)) return { ok: false, reason: 'secret-shaped' };
    }
  }
  for (const key of readBriefLanes) {
    for (const part of key.split('\u0000')) {
      if (isSecret(part)) return { ok: false, reason: 'secret-shaped' };
    }
  }
  for (const path of briefReadPaths) {
    if (isSecret(path)) return { ok: false, reason: 'secret-shaped' };
  }

  // The board's `plans` reading: a not-read plans source must never read as
  // "no plans".
  const plansRead = !board.sources.some(
    (reading) => reading.source === 'plans' && reading.status === 'not-read',
  );

  const entries: PlanBacklogEntry[] = [];
  const sorted = [...plans].sort((a, b) => {
    const byProject = compareIds(a.projectId, b.projectId);
    return byProject !== 0 ? byProject : compareIds(a.planId, b.planId);
  });
  for (const plan of sorted) {
    const progress: Record<BoardPlacement, number> = {
      'done': 0, 'in-flight': 0, waiting: 0, queued: 0, dropped: 0, deferred: 0,
    };
    const stageCounts: Record<BacklogStage, number> = {
      'no-brief-recorded': 0, drafted: 0, edited: 0, reviewed: 0, dispatched: 0,
    };
    let activeBlockers = 0;
    const lanes: BacklogLaneEntry[] = [];
    for (const lane of plan.lanes) {
      const key = laneKey(plan.projectId, plan.planId, lane.laneId);
      const card = cardsByLane.get(key);

      // --- stage ---
      let stage: BacklogStage;
      let briefFailed = false;
      const declaration = briefDeclarations.get(key);
      const hasBriefPath = lane.brief !== null;
      const hasReadBrief = readBriefLanes.has(key);
      const dispatched = card !== undefined
        && (card.started === true || card.placement === 'in-flight' || card.placement === 'done');
      if (declaration !== undefined && declaration.outcome === 'failed') {
        // A failed brief declaration never promotes: not to `'reviewed'` and
        // not to `'dispatched'`, not even past a started or in-flight card.
        stage = hasBriefPath ? 'drafted' : 'no-brief-recorded';
        briefFailed = true;
      } else if (dispatched) {
        stage = 'dispatched';
      } else if (declaration !== undefined && declaration.outcome === 'reviewed') {
        stage = 'reviewed';
      } else if (declaration !== undefined
        && (declaration.outcome === 'in-review' || declaration.outcome === 'changes-requested')) {
        stage = 'edited';
      } else if (hasBriefPath || hasReadBrief
        || (declaration !== undefined
          && (declaration.outcome === 'writing' || declaration.outcome === 'written'))) {
        stage = 'drafted';
      } else {
        stage = 'no-brief-recorded';
      }

      // --- blockers ---
      const blockedBy: BacklogBlocker[] = [];
      for (const ref of lane.after) {
        const predecessor = lanesByPlanLane.get(laneKey(ref.projectId, ref.planId, ref.laneId));
        if (predecessor === undefined) {
          blockedBy.push({ ref, reason: 'after-unresolved' });
          continue;
        }
        const predecessorCard = cardsByLane.get(laneKey(ref.projectId, ref.planId, ref.laneId));
        if (predecessor.status === 'dropped'
          || (predecessorCard !== undefined && predecessorCard.placement === 'dropped')) {
          blockedBy.push({ ref, reason: 'after-dropped' });
          continue;
        }
        if (predecessorCard === undefined || predecessorCard.placement !== 'done') {
          blockedBy.push({ ref, reason: 'after-not-done' });
        }
      }
      activeBlockers += blockedBy.length;

      // --- placement (for progress) ---
      const placement: BoardPlacement = card !== undefined
        ? card.placement
        : lane.status === 'dropped' ? 'dropped'
        : lane.status === 'deferred' ? 'deferred'
        : 'queued';
      progress[placement] += 1;
      stageCounts[stage] += 1;

      lanes.push({
        laneId: lane.laneId,
        tier: lane.tier,
        status: lane.status,
        stage,
        briefFailed,
        briefRead: readBriefLanes.has(key),
        blocked: blockedBy.length > 0,
        blockedBy,
      });
    }
    entries.push({
      projectId: plan.projectId,
      planId: plan.planId,
      revision: plan.revision,
      lanes,
      progress: {
        done: progress['done'],
        inFlight: progress['in-flight'],
        waiting: progress['waiting'],
        queued: progress['queued'],
        dropped: progress['dropped'],
        deferred: progress['deferred'],
        stages: stageCounts,
        activeBlockers,
      },
    });
  }

  return { ok: true, backlog: { plansRead, plans: entries } };
}
