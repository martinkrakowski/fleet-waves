// Implemented for migration step 2 — registration only, no dispatch authority.
/**
 * RegisterWorkOrderUseCase: record one approved bounded work unit with its
 * base commit, owned paths, policy revision and prerequisites. Recording is
 * registration, not dispatch: invalid input, duplicate identities, missing
 * prerequisites are rejected explicitly and authorize nothing. The risk label
 * is recorded at registration (absent = high) and is never changed afterwards.
 *
 * Brief size (BRIEFSIZE-1): a registration owns at most
 * `DEFAULT_MAX_OWNED_FILES_PER_BRIEF` normalized owned paths. More than that is
 * refused `owned-paths-exceed-cap` before anything is written, unless the
 * request carries an explicit split waiver; a waiver that cannot be read is
 * refused `invalid-request` with the field `splitWaiver`, and its value is
 * never echoed. The waiver is kept with a held registration, so a held
 * oversized brief replays with it.
 *
 * Overlap admission (PT1ca): owned paths that overlap an active work order or
 * an open pull request on the base branch (not bound to this work order) are
 * refused, naming only the blocker id and the code of the first overlapping
 * path. With a held store the refused registration is kept as `held`; a forge
 * read that fails or cannot be trusted refuses `overlap-unknown` and neither
 * admits nor holds. A held record for the same work order whose request no
 * longer matches is superseded only once its recorded blocker is proven
 * released and the changed request reaches a recorded outcome; unknown is
 * never released. Nothing here ever echoes a path or a secret-shaped value.
 */

import type { IsProxy } from '@fleet/shared';
import {
  DEFAULT_WORK_ORDER_RISK,
  parseWorkOrderRisk,
} from '../../domain/execution-records.js';
import type { ActionJournalEntryRecord, PlanRef, WorkOrderRecord } from '../../domain/execution-records.js';
import {
  DEFAULT_UNIT_SIZE_BUDGET,
  resolveUnitSizeBudget,
  unitSizeTierOfRisk,
  unitSizeWarnings,
} from '../../domain/unit-size-budget.js';
import type { UnitSizeSetting } from '../../domain/unit-size-budget.js';
import {
  MIN_SUPERSEDABLE_AGE_MINUTES,
  isSupersedableRunlessOrder,
  workOrderIdsNamedByRuns,
} from '../../domain/work-order-expiry.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { sameLaneRef } from '../../domain/work-board-facts.js';
import { parseBriefDepends, resolveBriefDependsWorkOrderIds } from '../../domain/brief-answer.js';
import {
  DEFAULT_BASE_BRANCH,
  parseBaseBranch,
  resolveProfileDefaultBranch,
} from '../../domain/base-branch.js';
import {
  HOLD_INTENT_ID_PATTERN,
  ID_TOKEN_PATTERN,
  MAX_HELD_WORK_ORDERS,
  MAX_OPEN_PRS_FOR_OVERLAP_CHECK,
  MAX_OWNED_PATHS,
  MAX_PREREQUISITE_WORK_ORDER_IDS,
  classifyHeldSupersession,
  computeRegisterWorkOrderRequestDigest,
  containsAnySecretPattern,
  findFirstOverlappingOwnedPathCode,
  parseForgeRepositoryCoordinates,
  parsePullRequestTitle,
  pureSha256Hex,
  readDenseUnknownArray,
  readSplitWaiver,
  screenBriefRequestRef,
  screenRepoRelativePath,
  validateHeldWorkOrderRecord,
} from '../../domain/held-work-order.js';
import type {
  HeldSupersession,
  HeldSupersessionKey,
  HeldWorkOrderRecord,
  HeldWorkOrderRequestSnapshot,
  OverlapBlockerKind,
} from '../../domain/held-work-order.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import { OPERATOR_PARK_LABELS, parkLabelOf } from '../../domain/park-label.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import type {
  HeldWorkOrderIdSuggestion,
  RegisterWorkOrderInvalidField,
  RegisterWorkOrderPort,
  RegisterWorkOrderRequest,
  RegisterWorkOrderResult,
  SupersededHeldWorkOrder,
} from '../ports/in/RegisterWorkOrderPort.in-port.js';
import type { RequestLaneRunStopPort } from '../ports/in/RequestLaneRunStopPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import { DuplicateJournalEntryError } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type {
  HeldWorkOrderRepositoryPort,
  RecordHoldIntentResult,
} from '../ports/out/HeldWorkOrderRepositoryPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';
import type { RunJournalRunReads } from './run-journal-reads.js';

export interface RegisterWorkOrderDependencies {
  readonly workOrderRepo: WorkOrderRepositoryPort;
  /**
   * When present, a new work order requires an active profile for its
   * projectId (decision D4). Both composition roots pass it; it stays
   * optional only for unit tests that exercise the work-order rules alone.
   */
  readonly profileRead?: ProjectProfileReadPort;
  /**
   * When present, an optional plan link is verified against the lane-plan
   * store: the plan must exist and name the lane (current id or alias).
   * It stays optional for unit tests that exercise the work-order rules
   * alone.
   */
  readonly lanePlanRepo?: LanePlanRepositoryPort;
  /**
   * When present, owned paths are also checked against the changed files of
   * every open pull request on the base branch that is not bound to this work
   * order. Absent, only active work orders are checked.
   */
  readonly forgeRead?: ForgeReadPort;
  /** When present, an overlap-refused registration is kept as held instead of dropped. */
  readonly heldWorkOrderRepo?: HeldWorkOrderRepositoryPort;
  /** Runs, attempts and journal entries bind a pull request to a work order. */
  readonly runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  /**
   * With `runRepo`, enables the park-label gate: a work order whose latest run is parked without a
   * C8 park label is refused. Absent either `runRepo` or `runJournal`, registration is unchanged.
   */
  readonly runJournal?: RunJournalRunReads;
  /** With `newUlid`, `runRepo` and `runJournal`, enables `retirePredecessor`. */
  readonly requestLaneRunStop?: Pick<RequestLaneRunStopPort, 'requestLaneRunStop'>;
  readonly newUlid?: () => string;
  readonly attemptRepo?: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  readonly executionJournal?: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt'> &
    Partial<Pick<ExecutionJournalPort, 'listActiveReservations'>>;
  /** `policy.unitSize`; a registration over its tier's budget still registers, with a warning. */
  readonly unitSize?: UnitSizeSetting;
  /** The request digest function; defaults to the pure SHA-256 of the domain. */
  readonly computeDigest?: (text: string) => string;
  /** Milliseconds clock for the overlap-check budget; defaults to `Date.now`. */
  readonly clock?: () => number;
  /** Budget of the whole open-pull-request check (default 30000, clamped to 1..120000). */
  readonly overlapCheckBudgetMs?: number;
  readonly maxOpenPullRequestsChecked?: number;
  /** Optional sink for attention codes recorded during registration (ids and codes only). */
  readonly recordAttentionCode?: (code: string) => Promise<void> | void;
  readonly recordAttention?: (code: string) => Promise<void> | void;
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  /** The trusted proxy detector for the untrusted `depends` text; absent treats nothing as a proxy. */
  readonly isProxy?: IsProxy;
  /**
   * Journals one `release-held` entry before a held record is deleted. Absent: the held
   * record is cleared without a journal entry and `releaseHeldWorkOrders` does nothing.
   */
  readonly recordHeldRelease?: HeldReleaseRecorder;
  /** Minimum milliseconds between forge-backed release checks (default 60000). */
  readonly releaseForgeIntervalMs?: number;
  /** Per-pass deadline for forge-backed release checks (default 30000, clamped to 1..120000). */
  readonly releaseForgeDeadlineMs?: number;
}

export interface HeldReleaseEntry {
  readonly workOrderId: string;
  readonly requestDigest: string;
  readonly baseCommit: string;
  readonly releasedAtIso: string;
  readonly blockerKind: OverlapBlockerKind;
  readonly blockerId: string;
}

export type HeldReleaseRecorder = (
  entry: HeldReleaseEntry,
  options?: { readonly lockTimeoutMs?: number },
) => Promise<void>;

/**
 * Builds the `recordHeldRelease` dependency over the execution journal. The entry id is
 * deterministic, so a replay raises `DuplicateJournalEntryError`; every error propagates.
 */
export function createHeldReleaseRecorder(
  journal: Pick<ExecutionJournalPort, 'appendJournalEntry'>,
): HeldReleaseRecorder {
  return async (entry, options) => {
    const record: ActionJournalEntryRecord = {
      id: `release-held:${entry.workOrderId}:${entry.requestDigest.slice(0, 24)}`,
      attemptId: `held-release-${entry.workOrderId}`,
      workOrderId: entry.workOrderId,
      action: 'release-held',
      baseCommit: entry.baseCommit,
      recordedAtIso: entry.releasedAtIso,
      status: 'completed',
      sessionId: null,
      detail: `blocker=${entry.blockerKind}:${entry.blockerId}`,
    };
    await journal.appendJournalEntry(record, options);
  };
}

export type ReleaseHeldWorkOrdersResult =
  | {
      readonly outcome: 'completed';
      readonly released: readonly string[];
      readonly reheld: readonly string[];
      /** Records kept held because their lane merged or registered a newer order since the hold; present only when non-empty. */
      readonly superseded?: readonly string[];
    }
  | { readonly outcome: 'unreadable' };

const DEFAULT_RELEASE_FORGE_INTERVAL_MS = 60_000;
const DEFAULT_RELEASE_FORGE_DEADLINE_MS = 30_000;

const DEFAULT_OVERLAP_CHECK_BUDGET_MS = 30_000;
const MAX_OVERLAP_CHECK_BUDGET_MS = 120_000;
const MAX_ID_LENGTH = 128;
const MAX_REPOSITORY_LENGTH = 256;
const MAX_TIMESTAMP_LENGTH = 64;

const REQUEST_KEYS: readonly string[] = [
  'workOrderId',
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'ownedPaths',
  'policyRevision',
  'prerequisiteWorkOrderIds',
  'depends',
  'risk',
  'nowIso',
  'baseBranch',
  'planId',
  'planLaneId',
  'planProjectId',
  'supersedesWorkOrderId',
  'briefRequestRef',
  'intentId',
  'pullRequestTitle',
  'splitWaiver',
  'retirePredecessor',
];

const REQUIRED_STRING_FIELDS = [
  'workOrderId',
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'policyRevision',
] as const;

const INVALID_REQUEST: RegisterWorkOrderResult = { outcome: 'refused', reason: 'invalid-request' };
const OVERLAP_UNKNOWN: RegisterWorkOrderResult = { outcome: 'refused', reason: 'overlap-unknown' };
const STORE_UNAVAILABLE: RegisterWorkOrderResult = { outcome: 'refused', reason: 'store-unavailable' };
const OWNED_PATHS_EXCEED_CAP: RegisterWorkOrderResult = {
  outcome: 'refused',
  reason: 'owned-paths-exceed-cap',
};

/**
 * The owned-file cap of one brief: a work order owns at most this many
 * normalized owned paths. More than that needs an explicit split waiver.
 * `policy.unitSize` raises the cap when it allows more; a lower budget warns.
 */
export const DEFAULT_MAX_OWNED_FILES_PER_BRIEF = DEFAULT_UNIT_SIZE_BUDGET.maxOwnedFiles;

/**
 * The owned-path cap: a registration that owns more files than the cap is
 * refused `owned-paths-exceed-cap` unless it carries a split waiver. The
 * waiver itself is read (and refused as `invalid-request`) before this runs,
 * so `waiver` here is either absent or an accepted reason. `undefined` when
 * the registration may proceed.
 */
function enforceOwnedPathCap(
  paths: readonly string[],
  waiver: string | undefined,
  cap: number,
): RegisterWorkOrderResult | undefined {
  if (waiver !== undefined) {
    return undefined;
  }
  return paths.length > cap ? OWNED_PATHS_EXCEED_CAP : undefined;
}

/** An invalid request refusal names its first failing field, never the value or its cause. */
function invalidRequest(field: RegisterWorkOrderInvalidField): RegisterWorkOrderResult {
  return { outcome: 'refused', reason: 'invalid-request', field };
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Terminal work orders no longer claim their paths against new lanes. */
function isActiveWorkOrder(state: WorkOrderRecord['state']): boolean {
  return state !== 'merged' && state !== 'stopped';
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The stale-held notice for a superseded record: ids and codes only. */
type HoldAttempt =
  | { readonly ok: true; readonly supersededHeld: SupersededHeldWorkOrder | undefined }
  | { readonly ok: false; readonly answer: RegisterWorkOrderResult };

interface HoldProgress {
  staleMayBeGone: boolean;
  replacementMayExist: boolean;
}

const MAX_SUFFIX_CANDIDATES = 64;
const MAX_WORK_ORDERS_FOR_SUGGESTION = 10_000;
const MAX_SUGGESTED_ID_LENGTH = 128;

/** `snapshotPlainDataRecord` that maps a throwing Proxy trap to null. */
function safeSnapshotPlainDataRecord(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/** Splits `<unitPrefix>-<suffix>` at the last dash; null when not splittable. O(1): length-bounded first. */
function parseUnitPrefixAndSuffix(
  workOrderId: string,
): { readonly unitPrefix: string; readonly currentSuffix: string } | null {
  if (
    typeof workOrderId !== 'string' ||
    workOrderId.length > MAX_SUGGESTED_ID_LENGTH ||
    !ID_TOKEN_PATTERN.test(workOrderId) ||
    containsAnySecretPattern(workOrderId)
  ) {
    return null;
  }
  const lastDash = workOrderId.lastIndexOf('-');
  if (lastDash <= 0 || lastDash === workOrderId.length - 1) {
    return null;
  }
  return {
    unitPrefix: workOrderId.slice(0, lastDash),
    currentSuffix: workOrderId.slice(lastDash + 1),
  };
}

/** The candidate suffix `step` after `currentSuffix`: exact BigInt for numeric suffixes, else `<suffix>-<step+1>`. */
function candidateSuffixAt(currentSuffix: string, step: number): string {
  if (/^(?:0|[1-9][0-9]*)$/.test(currentSuffix)) {
    return (BigInt(currentSuffix) + BigInt(step)).toString();
  }
  return `${currentSuffix}-${step + 1}`;
}

function recordRefusalAnswer(
  reason: Exclude<
    Extract<RecordHoldIntentResult, { readonly outcome: 'refused' }>['reason'],
    'held-request-mismatch'
  >,
): RegisterWorkOrderResult {
  if (reason === 'invalid-record') {
    return INVALID_REQUEST;
  }
  if (reason === 'store-full') {
    return STORE_UNAVAILABLE;
  }
  return { outcome: 'refused', reason };
}

/**
 * The supersession keys of the held records a pass read. Only records that pass the strict held-record validation and carry a request
 * count: a malformed record, or a legacy one without a request, must never keep a valid record held.
 */
function heldKeysOf(records: readonly unknown[], isProxy: IsProxy | undefined): readonly HeldSupersessionKey[] {
  const keys: HeldSupersessionKey[] = [];
  for (const element of records) {
    const record = validateHeldWorkOrderRecord(element, isProxy);
    if (record === null || record.stage !== 'held' || record.request === undefined) {
      continue;
    }
    keys.push({ workOrderId: record.workOrderId, heldAtIso: record.heldAtIso, projectId: record.request.projectId, laneId: record.request.laneId });
  }
  return keys;
}

function supersededNotice(record: HeldWorkOrderRecord): SupersededHeldWorkOrder {
  return {
    requestDigest: record.requestDigest,
    blockerKind: record.blockerKind,
    blockerId: record.blockerId,
    heldAtIso: record.heldAtIso,
  };
}

/** A stored path read leniently for the overlap check: trimmed, no trailing slash, never empty. */
function normalizeStoredPath(path: unknown): string | null {
  if (typeof path !== 'string') {
    return null;
  }
  let normalized = path.trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === '' ? null : normalized;
}

/**
 * The payload's base branch: `main` when the key is absent, the parsed string
 * when it parses, and a rejection otherwise (CB1). The value is stored on the
 * record every time, including the default.
 */
type RegisteredBaseBranch =
  | { accepted: true; value: string; fromProfile: boolean }
  | { accepted: false };

function registeredBaseBranch(request: RegisterWorkOrderRequest): RegisteredBaseBranch {
  // An explicit `undefined` (a CLI flag omitted via `optStr`) is absent, the
  // same as a missing key. It is marked `fromProfile` so an active profile's
  // `defaultBranch` may decide it later (RP1); with no profile read it stays `main`.
  if (request.baseBranch === undefined) {
    return { accepted: true, value: DEFAULT_BASE_BRANCH, fromProfile: true };
  }
  const parsed = parseBaseBranch(request.baseBranch);
  if (parsed === undefined) {
    return { accepted: false };
  }
  return { accepted: true, value: parsed, fromProfile: false };
}

/** The rejection for a project whose profile is retired; it accepts no new work orders. */
function retiredProjectRejection(projectId: string): RegisterWorkOrderResult {
  return {
    outcome: 'rejected',
    reason: `project ${projectId} is retired; it accepts no new work orders — register the work under a new project id`,
  };
}

/** A string field that is absent or a bounded string free of secret shapes; anything else is untrustworthy. */
function isCleanOptionalString(value: unknown, maxLength: number): boolean {
  if (value === undefined) {
    return true;
  }
  return typeof value === 'string' && value.length <= maxLength && !containsAnySecretPattern(value);
}

/** An id that is echoed into a message: a plain token, or empty (left to the required-field check). */
function isCleanIdToken(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed === '' || (trimmed.length <= MAX_ID_LENGTH && ID_TOKEN_PATTERN.test(trimmed) && !containsAnySecretPattern(trimmed));
}

/** A work order id, own or prerequisite, is stored as sent, so one with outer spaces is refused. Blank is not padding. */
function isPaddedId(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed !== '' && trimmed !== value;
}

type RegisterRequestRead =
  | { readonly ok: true; readonly request: RegisterWorkOrderRequest }
  | { readonly ok: false; readonly field: RegisterWorkOrderInvalidField };

/**
 * The request as a plain copy, or the first field that made it untrustworthy:
 * not a plain object, an unknown key, a getter, a wrong-typed, over-long or
 * secret-shaped field, a sparse or over-long array, or an unscreened brief
 * reference or intent id. Empty strings and absent fields pass through: the
 * required-field rejections below keep deciding those. Never throws.
 */
function readRegisterRequest(request: unknown): RegisterRequestRead {
  const snapshot = safeSnapshotPlainDataRecord(request);
  if (snapshot === null || Object.keys(snapshot).some((key) => !REQUEST_KEYS.includes(key))) {
    return { ok: false, field: 'request' };
  }
  for (const field of REQUIRED_STRING_FIELDS) {
    const maxLength = field === 'repository' ? MAX_REPOSITORY_LENGTH : MAX_ID_LENGTH;
    if (!isCleanOptionalString(snapshot[field], maxLength)) {
      return { ok: false, field };
    }
  }
  if (!isCleanIdToken(snapshot.workOrderId) || isPaddedId(snapshot.workOrderId)) {
    return { ok: false, field: 'workOrderId' };
  }
  if (!isCleanIdToken(snapshot.projectId)) {
    return { ok: false, field: 'projectId' };
  }
  if (
    !isCleanIdToken(snapshot.supersedesWorkOrderId) &&
    typeof snapshot.supersedesWorkOrderId === 'string'
  ) {
    return { ok: false, field: 'supersedesWorkOrderId' };
  }
  if (!isCleanOptionalString(snapshot.nowIso, MAX_TIMESTAMP_LENGTH)) {
    return { ok: false, field: 'nowIso' };
  }
  // The plan link is decided by `resolvePlanLink`, which is total over any value; only a string is screened here.
  for (const field of ['planId', 'planLaneId', 'planProjectId'] as const) {
    const value = snapshot[field];
    if (typeof value === 'string' && (value.length > MAX_ID_LENGTH || containsAnySecretPattern(value))) {
      return { ok: false, field };
    }
  }
  if (
    typeof snapshot.supersedesWorkOrderId === 'string' &&
    snapshot.supersedesWorkOrderId.length > MAX_ID_LENGTH
  ) {
    return { ok: false, field: 'supersedesWorkOrderId' };
  }
  if (snapshot.briefRequestRef !== undefined && screenBriefRequestRef(snapshot.briefRequestRef) === null) {
    return { ok: false, field: 'briefRequestRef' };
  }
  if (
    snapshot.intentId !== undefined &&
    (typeof snapshot.intentId !== 'string' ||
      !HOLD_INTENT_ID_PATTERN.test(snapshot.intentId) ||
      containsAnySecretPattern(snapshot.intentId))
  ) {
    return { ok: false, field: 'intentId' };
  }
  let ownedPaths: readonly unknown[] | undefined;
  if (snapshot.ownedPaths !== undefined) {
    const read = readDenseUnknownArray(snapshot.ownedPaths, MAX_OWNED_PATHS);
    if (read === null || read.some((entry) => typeof entry !== 'string')) {
      return { ok: false, field: 'ownedPaths' };
    }
    ownedPaths = read;
  }
  let prerequisites: readonly unknown[] | undefined;
  if (snapshot.prerequisiteWorkOrderIds !== undefined) {
    const read = readDenseUnknownArray(snapshot.prerequisiteWorkOrderIds, MAX_PREREQUISITE_WORK_ORDER_IDS);
    if (read === null || !read.every((entry) => typeof entry === 'string' && isCleanIdToken(entry) && !isPaddedId(entry))) {
      return { ok: false, field: 'prerequisiteWorkOrderIds' };
    }
    prerequisites = read;
  }
  if (snapshot.depends !== undefined && typeof snapshot.depends !== 'string') {
    return { ok: false, field: 'depends' };
  }
  if (snapshot.retirePredecessor !== undefined && typeof snapshot.retirePredecessor !== 'boolean') {
    return { ok: false, field: 'retirePredecessor' };
  }
  return {
    ok: true,
    request: {
      ...snapshot,
      ...(ownedPaths !== undefined ? { ownedPaths } : {}),
      ...(prerequisites !== undefined ? { prerequisiteWorkOrderIds: prerequisites } : {}),
    } as unknown as RegisterWorkOrderRequest,
  };
}

type SupersessionCheck =
  | { readonly refusal: RegisterWorkOrderResult }
  | { readonly refusal: null; readonly toRetire: WorkOrderRecord | null };

type BlockerRef =
  | { readonly kind: 'active-work-order'; readonly workOrderId: string }
  | { readonly kind: 'open-pr'; readonly pullRequestNumber: number };

/** The latest (highest run id) run of an earlier work order; `'unreadable'` when a record is malformed. */
function findLatestEarlierRun(
  rawRuns: unknown,
  earlierIds: ReadonlySet<string>,
): { readonly runId: string; readonly parked: unknown } | 'unreadable' | null {
  const boundedRuns = readBoundedDenseArray(rawRuns, 50_000);
  if (boundedRuns === null) {
    return 'unreadable';
  }
  let latest: { readonly runId: string; readonly parked: unknown } | null = null;
  for (const rawRun of boundedRuns.array) {
    const snap = safeSnapshotPlainDataRecord(rawRun);
    if (snap === null) {
      return 'unreadable';
    }
    if (typeof snap.workOrderId !== 'string' || !earlierIds.has(snap.workOrderId)) {
      continue;
    }
    if (typeof snap.runId !== 'string') {
      return 'unreadable';
    }
    if (latest === null || compareCodeUnits(snap.runId, latest.runId) > 0) {
      latest = { runId: snap.runId, parked: snap.parked };
    }
  }
  return latest;
}

/** Plain-data snapshots of a run's journal entries; `null` when the list or any entry is unreadable. */
function snapshotJournalEntries(rawEntries: unknown): LaneRunJournalEntryRecord[] | null {
  const boundedEntries = readBoundedDenseArray(rawEntries, 100_000);
  if (boundedEntries === null) {
    return null;
  }
  const entries: LaneRunJournalEntryRecord[] = [];
  for (const rawEntry of boundedEntries.array) {
    const entry = safeSnapshotPlainDataRecord(rawEntry);
    if (entry === null) {
      return null;
    }
    entries.push(entry as unknown as LaneRunJournalEntryRecord);
  }
  return entries;
}

/** What the overlap checks and the hold share for one registration. */
interface OverlapContext {
  readonly workOrderId: string;
  readonly requestDigest: string;
  readonly intentId: string;
  readonly briefRequestRef: string | null;
  readonly snapshot: HeldWorkOrderRequestSnapshot;
  readonly nowIso: string;
  readonly ownedPaths: readonly string[];
  /** The same-work-order held record whose request no longer matches; proven released. */
  readonly staleRecord: HeldWorkOrderRecord | null;
}

export class RegisterWorkOrderUseCase implements RegisterWorkOrderPort {
  private lastForgeReleaseCheckMs: number | null = null;
  private releaseInFlight = false;
  /** Set only while a release pass runs: the pass deadline that caps journal lock waits. */
  private releasePassDeadlineMs: number | null = null;
  /** Per release pass: the project's orders as they stood when first read, so every record of a pass is judged against the same list and one pass reads each project once. */
  private releaseOrderLists: Map<string, Promise<readonly WorkOrderRecord[]>> | null = null;
  /** Per release pass: every order by id, as last read; null when the next question must read the store again. */
  private releaseOrdersById: Promise<ReadonlyMap<string, WorkOrderRecord>> | null = null;
  /** Per release pass: project, lane and hold time of every held record the pass read. */
  private releaseHeldKeys: readonly HeldSupersessionKey[] = [];

  constructor(private readonly deps?: RegisterWorkOrderDependencies) {}

  private heldReleaseOptions(): { readonly lockTimeoutMs: number } | undefined {
    if (this.releasePassDeadlineMs === null) {
      return undefined;
    }
    const clock = this.deps?.clock ?? Date.now;
    const remaining = this.releasePassDeadlineMs - clock();
    return { lockTimeoutMs: Number.isFinite(remaining) ? Math.max(1, remaining) : 1 };
  }

  /**
   * Journals the release (when configured), then reports whether the held record may be
   * deleted: a duplicate entry is success, any other failure keeps the record held.
   */
  private async journalHeldRelease(entry: HeldReleaseEntry): Promise<boolean> {
    const recorder = this.deps?.recordHeldRelease;
    if (recorder === undefined) {
      return true;
    }
    try {
      await recorder(entry, this.heldReleaseOptions());
      return true;
    } catch (error) {
      return error instanceof DuplicateJournalEntryError;
    }
  }

  async registerWorkOrder(rawRequest: RegisterWorkOrderRequest): Promise<RegisterWorkOrderResult> {
    if (!this.deps) {
      throw new Error('Not implemented: RegisterWorkOrderUseCase');
    }
    const deps = this.deps;

    const read = readRegisterRequest(rawRequest);
    if (!read.ok) {
      return invalidRequest(read.field);
    }
    const request = read.request;

    // An optional pull-request title is decided before the missing-field check
    // and before any repository, profile, forge or held-store call: a present
    // value must parse, or the whole request is refused and nothing is written.
    let pullRequestTitle: string | undefined;
    if (Object.hasOwn(request, 'pullRequestTitle') && request.pullRequestTitle !== undefined) {
      const parsedTitle = parsePullRequestTitle(request.pullRequestTitle);
      if (!parsedTitle.ok) {
        return { outcome: 'refused', reason: 'invalid-pull-request-title' };
      }
      pullRequestTitle = parsedTitle.title;
    }

    let dependsUnits: readonly string[] = [];
    if (Object.hasOwn(request, 'depends') && request.depends !== undefined) {
      const parsedDepends = parseBriefDepends(request.depends, deps.isProxy ?? (() => false));
      if (!parsedDepends.ok) {
        return { outcome: 'refused', reason: 'invalid-depends' };
      }
      dependsUnits = parsedDepends.units;
    }

    const requiredFields: readonly (keyof RegisterWorkOrderRequest)[] = [
      'workOrderId',
      'projectId',
      'taskId',
      'laneId',
      'repository',
      'baseCommit',
      'policyRevision',
    ];
    const missingFields = requiredFields.filter((field) => !isNonEmpty(request[field]));
    if (missingFields.length > 0) {
      return { outcome: 'rejected', reason: `Missing required work order fields: ${missingFields.join(', ')}` };
    }
    if (!Array.isArray(request.ownedPaths) || request.ownedPaths.length === 0) {
      return { outcome: 'rejected', reason: 'Work order must own at least one path' };
    }
    if (request.ownedPaths.some((path) => !isNonEmpty(path))) {
      return { outcome: 'rejected', reason: 'Work order owned paths must be non-empty strings' };
    }
    // A secret-shaped owned path gets the same reason and the same field as any other invalid
    // path: the answer names `ownedPaths` and never says why or what the value was.
    for (const path of request.ownedPaths) {
      if (containsAnySecretPattern(path.trim())) {
        return invalidRequest('ownedPaths');
      }
    }
    const normalizedOwnedPaths: string[] = [];
    for (const path of request.ownedPaths) {
      const screened = screenRepoRelativePath(path);
      if (screened === null) {
        return invalidRequest('ownedPaths');
      }
      normalizedOwnedPaths.push(screened);
    }

    // BRIEFSIZE-1: a brief owns at most `DEFAULT_MAX_OWNED_FILES_PER_BRIEF`
    // files. More than that is refused before any store is written, unless
    // the request carries an explicit split waiver; a waiver that cannot be
    // read is refused as an invalid request and never echoed.
    const waiverRead = readSplitWaiver(request.splitWaiver);
    if (!waiverRead.ok) {
      return invalidRequest('splitWaiver');
    }

    // Plan A5: an absent label is high risk; any other value is refused, never guessed.
    const risk =
      request.risk === undefined ? DEFAULT_WORK_ORDER_RISK : parseWorkOrderRisk(request.risk);
    if (risk === undefined) {
      return invalidRequest('risk');
    }

    const sizeBudget = resolveUnitSizeBudget(unitSizeTierOfRisk(risk), deps.unitSize);
    const cap = Math.max(DEFAULT_MAX_OWNED_FILES_PER_BRIEF, sizeBudget.maxOwnedFiles);
    const capRefusal = enforceOwnedPathCap(normalizedOwnedPaths, waiverRead.waiver, cap);
    if (capRefusal !== undefined) {
      return capRefusal;
    }
    // A split waiver is the developer's reason for the size, so it also answers the warning.
    const warnings = waiverRead.waiver === undefined ? unitSizeWarnings(sizeBudget, { ownedFiles: normalizedOwnedPaths.length }) : [];
    const sizeNotice = warnings.length === 0 ? {} : { sizeWarnings: warnings };

    // CB1: the base branch is decided before any store access; an unparsable
    // value is rejected with its reason code and nothing is written.
    const baseBranchDecision = registeredBaseBranch(request);
    if (!baseBranchDecision.accepted) {
      return { outcome: 'rejected', reason: 'invalid-base-branch' };
    }

    // One trimmed id for the profile check, the conflict listing and the save.
    const projectId = request.projectId.trim();

    // The optional plan link (WB4a) is decided before any later store access:
    // both fields or neither, the caller's planProjectId — when present — must
    // equal the work order's own project, and a configured lane-plan repo
    // verifies the plan and lane exist. A refusal writes nothing.
    const planLink = await this.resolvePlanLink(request, projectId);
    if (!planLink.ok) {
      return { outcome: 'rejected', reason: planLink.reason };
    }

    if (deps.profileRead) {
      let profile: Awaited<ReturnType<typeof deps.profileRead.readProjectProfile>>;
      try {
        profile = await deps.profileRead.readProjectProfile(projectId);
      } catch {
        return { outcome: 'refused', reason: 'malformed-profile' };
      }
      if (profile === undefined) {
        return { outcome: 'refused', reason: 'malformed-profile' };
      }
      if (profile === null) {
        return {
          outcome: 'rejected',
          reason: `project ${projectId} has no profile; register it with 'fleet-v2 projects add', or 'fleet-v2 projects adopt' when it already has work orders`,
        };
      }
      // RP1c: a retired project is decided first, so a retired profile with a
      // malformed or unsupported `defaultBranch` still gets the retired
      // rejection. Only an own data `status` on a plain record counts, so a
      // non-plain profile stays `malformed-profile` below. A Proxy whose
      // getPrototypeOf trap throws is the same typed refusal: the plain-record
      // check is one prototype read (O(1)) and must not escape as a throw.
      let profileStatus: unknown;
      try {
        profileStatus = isPlainRecordObject(profile as unknown)
          ? Object.getOwnPropertyDescriptor(profile, 'status')?.value
          : undefined;
      } catch {
        return { outcome: 'refused', reason: 'malformed-profile' };
      }
      if (profileStatus === 'retired') {
        return retiredProjectRejection(projectId);
      }
      if (baseBranchDecision.accepted && baseBranchDecision.fromProfile) {
        // RP1: with no explicit `request.baseBranch`, the active profile's
        // `defaultBranch` decides. A malformed profile or an unsafe declared
        // branch refuses the registration with a typed reason; nothing is written.
        // RP1 fix: a declared branch that is neither `main` nor `chain/<name>`
        // (for example `staging`) is refused `unsupported-profile-base` here,
        // so nothing non-main/chain is ever persisted and the stored-record
        // parsers (resolveWorkOrderBaseBranch, resolveLaneRunBaseBranch) stay
        // able to read every stored record.
        const resolved = resolveProfileDefaultBranch(profile);
        if (!resolved.ok) {
          return { outcome: 'refused', reason: resolved.reason };
        }
        baseBranchDecision.fromProfile = false;
        baseBranchDecision.value = resolved.baseBranch;
      }
      if (profile.status !== 'active') {
        return retiredProjectRejection(projectId);
      }
    }

    const existingById = await deps.workOrderRepo.findWorkOrderById(request.workOrderId);
    if (existingById !== null) {
      return { outcome: 'rejected', reason: `Work order already registered: ${request.workOrderId}` };
    }

    const existing = await deps.workOrderRepo.listWorkOrdersByProject(projectId);

    const dependsResolution = resolveBriefDependsWorkOrderIds(dependsUnits, existing, request.workOrderId);
    if (!dependsResolution.ok) {
      return { outcome: 'refused', reason: dependsResolution.reason };
    }

    const lineage = await this.checkSupersession(request, projectId, existing);
    if (lineage.refusal !== null) {
      return lineage.refusal;
    }
    const { toRetire } = lineage;

    // Item 1 (fix round 1): the explicit list and the resolved DEPENDS list are
    // each capped at 128 individually, so their deduplicated union must be
    // capped too — otherwise disjoint lists could persist up to 256 ids.
    const prerequisites = [
      ...new Set([...(request.prerequisiteWorkOrderIds ?? []), ...dependsResolution.prerequisiteWorkOrderIds]),
    ];
    if (prerequisites.length > MAX_PREREQUISITE_WORK_ORDER_IDS) {
      return invalidRequest('prerequisiteWorkOrderIds');
    }
    const digestFn = deps.computeDigest ?? pureSha256Hex;
    const briefRequestRef = request.briefRequestRef ?? null;
    const snapshot: HeldWorkOrderRequestSnapshot = {
      projectId,
      taskId: request.taskId,
      laneId: request.laneId,
      repository: request.repository,
      baseCommit: request.baseCommit,
      ownedPaths: normalizedOwnedPaths,
      policyRevision: request.policyRevision,
      risk,
      baseBranch: baseBranchDecision.value,
      prerequisiteWorkOrderIds: [...prerequisites],
      ...(planLink.planRef !== undefined ? { planRef: planLink.planRef } : {}),
      ...(request.supersedesWorkOrderId !== undefined
        ? { supersedesWorkOrderId: request.supersedesWorkOrderId.trim() }
        : {}),
      ...(pullRequestTitle !== undefined ? { pullRequestTitle } : {}),
      ...(waiverRead.waiver !== undefined ? { splitWaiver: waiverRead.waiver } : {}),
    };
    const requestDigest = computeRegisterWorkOrderRequestDigest(
      request.workOrderId,
      snapshot,
      briefRequestRef,
      digestFn,
    );
    const nowIso = request.nowIso ?? new Date().toISOString();
    const baseContext: Omit<OverlapContext, 'staleRecord'> = {
      workOrderId: request.workOrderId,
      requestDigest,
      intentId: request.intentId ?? `hold-${requestDigest.slice(0, 24)}`,
      briefRequestRef,
      snapshot,
      nowIso,
      ownedPaths: normalizedOwnedPaths,
    };

    // A redispatch registers a NEW id for the same unit, so earlier runs are found through the
    // unit prefix shared by sibling work orders and through the named superseded work order.
    const earlierIds = new Set<string>();
    const unit = parseUnitPrefixAndSuffix(request.workOrderId);
    if (unit !== null) {
      for (const order of existing) {
        if (parseUnitPrefixAndSuffix(order.id)?.unitPrefix === unit.unitPrefix) {
          earlierIds.add(order.id);
        }
      }
    }
    if (typeof request.supersedesWorkOrderId === 'string') {
      earlierIds.add(request.supersedesWorkOrderId.trim());
    }
    const parkRefusal = await this.checkUnlabelledPark(request.workOrderId, earlierIds);
    if (parkRefusal !== null) {
      return parkRefusal;
    }

    // F129: a replayed intent or a held registration with a changed request is
    // refused here, before any forge call and before anything is written. A
    // changed request whose recorded blocker is proven released supersedes the
    // stale record instead of refusing.
    const heldCheck = await this.checkHeldStore(baseContext);
    if (heldCheck.refusal !== null) {
      return heldCheck.refusal;
    }
    const context: OverlapContext = { ...baseContext, staleRecord: heldCheck.staleRecord };

    // CB52: the server clock alone decides the release; `request.nowIso` never does.
    const superseded = (await this.supersedableOrders(existing, request, planLink.planRef)).filter(
      (order) => order.id !== toRetire?.id,
    );
    const supersededIds = new Set(superseded.map((order) => order.id));
    const activeOrders = existing
      .filter(
        (order) =>
          isActiveWorkOrder(order.state) && !supersededIds.has(order.id) && order.id !== toRetire?.id,
      )
      .sort((left, right) => compareCodeUnits(left.id, right.id));
    for (const order of activeOrders) {
      const orderPaths: string[] = [];
      for (const owned of order.ownedPaths) {
        const normalized = normalizeStoredPath(owned);
        if (normalized !== null) {
          orderPaths.push(normalized);
        }
      }
      const pathCode = findFirstOverlappingOwnedPathCode(normalizedOwnedPaths, orderPaths, digestFn);
      if (pathCode !== null) {
        return this.holdAndRefuse(context, { kind: 'active-work-order', workOrderId: order.id }, pathCode);
      }
    }

    for (const prerequisiteId of prerequisites) {
      const prerequisite = await deps.workOrderRepo.findWorkOrderById(prerequisiteId);
      if (!prerequisite) {
        return { outcome: 'rejected', reason: `Missing prerequisite work order: ${prerequisiteId}` };
      }
    }

    if (deps.forgeRead !== undefined) {
      const refusal = await this.checkOpenPullRequests(context, deps.forgeRead, digestFn);
      if (refusal !== null) {
        return refusal;
      }
    }

    const record: WorkOrderRecord = {
      id: request.workOrderId,
      projectId,
      taskId: request.taskId,
      laneId: request.laneId,
      repository: request.repository,
      baseCommit: request.baseCommit,
      ownedPaths: [...request.ownedPaths],
      policyRevision: request.policyRevision,
      risk,
      baseBranch: baseBranchDecision.value,
      prerequisiteWorkOrderIds: [...prerequisites],
      ...(planLink.planRef !== undefined ? { planRef: planLink.planRef } : {}),
      ...(request.supersedesWorkOrderId !== undefined
        ? { supersedesWorkOrderId: request.supersedesWorkOrderId.trim() }
        : {}),
      ...(pullRequestTitle !== undefined ? { pullRequestTitle } : {}),
      state: 'approved',
      revision: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    // Every read-only precondition has passed: only now may the predecessor be changed.
    if (toRetire !== null) {
      const refusal = await this.retirePredecessorWorkOrder(toRetire, nowIso);
      if (refusal !== null) {
        return refusal;
      }
    }
    try {
      // CB52: close each superseded order (stopped, so it can no longer be started) before the
      // new one is saved; a stale revision or an unwritable store refuses with nothing registered.
      const closedAtIso = new Date((deps.clock ?? Date.now)()).toISOString();
      for (const old of superseded) {
        await deps.workOrderRepo.saveWorkOrder({
          ...old,
          state: 'stopped',
          revision: old.revision + 1,
          updatedAtIso: closedAtIso,
        });
      }
      await deps.workOrderRepo.saveWorkOrder(record);
    } catch {
      return STORE_UNAVAILABLE;
    }
    if (heldCheck.heldRecord !== null || heldCheck.staleRecord !== null) {
      const clearing = heldCheck.heldRecord ?? heldCheck.staleRecord;
      let supersededHeld: SupersededHeldWorkOrder | undefined;
      if (clearing !== null && deps.heldWorkOrderRepo !== undefined) {
        try {
          const journalled = await this.journalHeldRelease({
            workOrderId: request.workOrderId,
            requestDigest: clearing.requestDigest,
            baseCommit: snapshot.baseCommit,
            releasedAtIso: nowIso,
            blockerKind: clearing.blockerKind,
            blockerId: clearing.blockerId,
          });
          if (!journalled) {
            return { outcome: 'registered', workOrder: record, ...sizeNotice };
          }
          const deleted = await deps.heldWorkOrderRepo.deleteHeldWorkOrder(
            request.workOrderId,
            clearing.requestDigest,
          );
          if (heldCheck.staleRecord !== null && deleted.outcome === 'deleted') {
            supersededHeld = supersededNotice(heldCheck.staleRecord);
          }
        } catch {
          // The work order is registered; a stale held entry is left for the next pass to clear.
        }
      }
      return {
        outcome: 'registered',
        workOrder: record,
        ...sizeNotice,
        ...(supersededHeld !== undefined ? { supersededHeld } : {}),
      };
    }
    return { outcome: 'registered', workOrder: record, ...sizeNotice };
  }

  /**
   * Re-registers held records whose recorded blocker has ended. Journal first, then delete;
   * idempotent; every doubt leaves the record held. Forge reads are bounded by a per-pass
   * deadline and a minimum interval between passes.
   */
  async releaseHeldWorkOrders(nowIso: string): Promise<ReleaseHeldWorkOrdersResult> {
    const deps = this.deps;
    const heldRepo = deps?.heldWorkOrderRepo;
    if (deps === undefined || heldRepo === undefined || deps.recordHeldRelease === undefined) {
      return { outcome: 'completed', released: [], reheld: [] };
    }
    if (this.releaseInFlight) {
      return { outcome: 'completed', released: [], reheld: [] };
    }
    this.releaseInFlight = true;
    try {
      const records = await this.readHeldRecordsForRelease(heldRepo);
      if (records === null) {
        return { outcome: 'unreadable' };
      }
      const clock = deps.clock ?? Date.now;
      const gate = this.openForgeReleaseGate(deps, clock);
      this.releasePassDeadlineMs = gate.passDeadline;
      const released: string[] = [];
      const reheld: string[] = [];
      const superseded: string[] = [];
      this.releaseOrderLists = new Map();
      this.releaseOrdersById = null;
      this.releaseHeldKeys = heldKeysOf(records, deps.isProxy);
      for (const element of records) {
        try {
          const outcome = await this.releaseOneHeldRecord(element, nowIso, gate, heldRepo, clock);
          if (outcome === 'released' && isPlainRecordObject(element)) {
            released.push((element as unknown as HeldWorkOrderRecord).workOrderId);
          } else if (outcome === 'superseded' && isPlainRecordObject(element)) {
            superseded.push((element as unknown as HeldWorkOrderRecord).workOrderId);
          } else if (outcome === 'reheld' && isPlainRecordObject(element)) {
            reheld.push((element as unknown as HeldWorkOrderRecord).workOrderId);
          }
        } catch {
          // This record stays held; the loop continues.
        }
      }
      return { outcome: 'completed', released, reheld, ...(superseded.length > 0 ? { superseded } : {}) };
    } finally {
      this.releaseOrderLists = null;
      this.releaseOrdersById = null;
      this.releaseHeldKeys = [];
      this.releasePassDeadlineMs = null;
      this.releaseInFlight = false;
    }
  }

  private async readHeldRecordsForRelease(
    heldRepo: HeldWorkOrderRepositoryPort,
  ): Promise<readonly unknown[] | null> {
    try {
      const listed = await heldRepo.listHeldWorkOrders();
      return listed.outcome === 'ok' && Array.isArray(listed.records) ? listed.records : null;
    } catch {
      return null;
    }
  }

  /**
   * Decided once per pass: the stamp taken at the first forge-backed record must not
   * starve the later records of the same pass.
   */
  private openForgeReleaseGate(
    deps: RegisterWorkOrderDependencies,
    clock: () => number,
  ): { allowed: boolean; stamped: boolean; passDeadline: number } {
    const rawDeadline = deps.releaseForgeDeadlineMs ?? DEFAULT_RELEASE_FORGE_DEADLINE_MS;
    const rawInterval = deps.releaseForgeIntervalMs ?? DEFAULT_RELEASE_FORGE_INTERVAL_MS;
    const deadlineValid = typeof rawDeadline === 'number' && Number.isFinite(rawDeadline) && rawDeadline > 0;
    const intervalValid = typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0;
    const deadlineMs = deadlineValid
      ? Math.min(MAX_OVERLAP_CHECK_BUDGET_MS, Math.max(1, rawDeadline))
      : DEFAULT_RELEASE_FORGE_DEADLINE_MS;
    const passDeadline = clock() + deadlineMs;
    const allowed =
      deadlineValid &&
      intervalValid &&
      (this.lastForgeReleaseCheckMs === null || clock() - this.lastForgeReleaseCheckMs >= rawInterval);
    return { allowed, stamped: false, passDeadline };
  }

  /** Whether this record may spend a forge read now; stamps the interval at the first one. */
  private takeForgeSlot(
    record: HeldWorkOrderRecord,
    gate: { allowed: boolean; stamped: boolean; passDeadline: number },
    clock: () => number,
  ): boolean {
    if (this.deps?.forgeRead === undefined && record.blockerKind !== 'open-pr') {
      return true;
    }
    if (!gate.allowed || !(clock() < gate.passDeadline)) {
      return false;
    }
    if (!gate.stamped) {
      gate.stamped = true;
      this.lastForgeReleaseCheckMs = clock();
    }
    return true;
  }

  private async releaseOneHeldRecord(
    element: unknown,
    nowIso: string,
    gate: { allowed: boolean; stamped: boolean; passDeadline: number },
    heldRepo: HeldWorkOrderRepositoryPort,
    clock: () => number,
  ): Promise<'released' | 'reheld' | 'held' | 'superseded'> {
    if (!isPlainRecordObject(element)) {
      return 'held';
    }
    const record = element as unknown as HeldWorkOrderRecord;
    if (record.stage !== 'held') {
      return 'held';
    }
    const existing = (await this.releasePassOrders()).get(record.workOrderId);
    if (existing !== undefined) {
      return this.clearAlreadyRegistered(record, existing.baseCommit, nowIso, heldRepo);
    }
    const snapshot = record.request;
    if (snapshot === undefined || snapshot === null || typeof snapshot !== 'object') {
      return 'held';
    }
    // Before any forge read: for one project and lane only the latest held request, or a newer registered order, counts. A record
    // whose lane merged since the hold, has a newer order or a later held request stays held and is reported; the store has no
    // journalled clear that fits, so nothing is deleted. A doubt keeps it held without a report.
    const supersession = await this.heldSupersession(record, snapshot);
    if (supersession !== 'none') {
      return supersession === 'unknown' ? 'held' : 'superseded';
    }
    if (!this.takeForgeSlot(record, gate, clock)) {
      return 'held';
    }
    const findInPass = async (id: string): Promise<WorkOrderRecord | null> => (await this.releasePassOrders()).get(id) ?? null;
    if (!(await this.heldBlockerReleased(record, snapshot.repository, findInPass))) {
      return 'held';
    }
    // The list was read once for the whole pass: a record withdrawn or replaced since then is not registered from memory.
    if (!(await this.heldRecordUnchanged(heldRepo, record))) {
      return 'held';
    }
    // The orders were read earlier in the pass: read them again directly before the registration, which also checks them itself.
    this.releaseOrdersById = null;
    const registeredMeanwhile = (await this.releasePassOrders()).get(record.workOrderId);
    if (registeredMeanwhile !== undefined) {
      return this.clearAlreadyRegistered(record, registeredMeanwhile.baseCommit, nowIso, heldRepo);
    }
    let result: RegisterWorkOrderResult;
    try {
      result = await this.registerWorkOrder(this.rebuildHeldRequest(record, nowIso));
    } finally {
      // Whatever it answered, a registration may have changed this order or others: the next record reads the store again.
      this.releaseOrdersById = null;
    }
    if (result.outcome === 'registered') {
      return (await this.heldRecordGone(heldRepo, record.workOrderId)) ? 'released' : 'held';
    }
    if (
      result.outcome === 'refused' &&
      (result.reason === 'active-work-order-overlap' || result.reason === 'open-pr-overlap')
    ) {
      await this.updateReheldBlocker(heldRepo, record, result);
      return 'reheld';
    }
    return 'held';
  }

  /**
   * Every order by id, read once and shared by the records of a release pass until a registration. A failed read is shared
   * too, so each record it would have decided stays held and the store is not read again for every one of them.
   */
  private releasePassOrders(): Promise<ReadonlyMap<string, WorkOrderRecord>> {
    this.releaseOrdersById ??= this.readOrdersById();
    return this.releaseOrdersById;
  }

  private async readOrdersById(): Promise<ReadonlyMap<string, WorkOrderRecord>> {
    const listed = await this.deps!.workOrderRepo.listWorkOrdersByProject();
    return new Map(listed.map((order) => [order.id, order]));
  }

  /** Takes the project's orders once per release pass; any failure is `unknown`, which keeps the record held. */
  private async heldSupersession(record: HeldWorkOrderRecord, snapshot: HeldWorkOrderRequestSnapshot): Promise<HeldSupersession> {
    try {
      let pending = this.releaseOrderLists?.get(snapshot.projectId);
      if (pending === undefined) {
        pending = this.releasePassOrders().then((byId) => [...byId.values()].filter((order) => order.projectId === snapshot.projectId));
        this.releaseOrderLists?.set(snapshot.projectId, pending);
      }
      const orders = await pending;
      return classifyHeldSupersession(
        { workOrderId: record.workOrderId, heldAtIso: record.heldAtIso, projectId: snapshot.projectId, laneId: snapshot.laneId },
        orders,
        this.releaseHeldKeys,
      );
    } catch {
      // The failed read stays cached for this pass (the cached promise rejects again), so the pass does not retry it per record.
      return 'unknown';
    }
  }

  /** The work order is already registered: journal, then delete. `not-found` counts as already released. */
  private async clearAlreadyRegistered(
    record: HeldWorkOrderRecord,
    baseCommit: string,
    nowIso: string,
    heldRepo: HeldWorkOrderRepositoryPort,
  ): Promise<'released' | 'held'> {
    const journalled = await this.journalHeldRelease({
      workOrderId: record.workOrderId,
      requestDigest: record.requestDigest,
      baseCommit,
      releasedAtIso: nowIso,
      blockerKind: record.blockerKind,
      blockerId: record.blockerId,
    });
    if (!journalled) {
      return 'held';
    }
    const deleted = await heldRepo.deleteHeldWorkOrder(record.workOrderId, record.requestDigest);
    return deleted.outcome === 'deleted' || deleted.outcome === 'not-found' ? 'released' : 'held';
  }

  private async heldRecordGone(heldRepo: HeldWorkOrderRepositoryPort, workOrderId: string): Promise<boolean> {
    try {
      return (await heldRepo.findByWorkOrderId(workOrderId)).outcome === 'not-found';
    } catch {
      return false;
    }
  }

  private async heldRecordUnchanged(heldRepo: HeldWorkOrderRepositoryPort, record: HeldWorkOrderRecord): Promise<boolean> {
    try {
      const current = await heldRepo.findByWorkOrderId(record.workOrderId);
      return current.outcome === 'found' && current.record.requestDigest === record.requestDigest;
    } catch {
      return false;
    }
  }

  private async updateReheldBlocker(
    heldRepo: HeldWorkOrderRepositoryPort,
    record: HeldWorkOrderRecord,
    result: {
      readonly blockerKind: OverlapBlockerKind;
      readonly blockerId: string;
      readonly pathCode: string;
    },
  ): Promise<void> {
    if (
      result.blockerKind === record.blockerKind &&
      result.blockerId === record.blockerId &&
      result.pathCode === record.pathCode
    ) {
      return;
    }
    try {
      await heldRepo.updateHeldBlocker?.({
        workOrderId: record.workOrderId,
        requestDigest: record.requestDigest,
        blockerKind: result.blockerKind,
        blockerId: result.blockerId,
        pathCode: result.pathCode,
      });
    } catch {
      // The record stays held with its old blocker.
    }
  }

  private rebuildHeldRequest(record: HeldWorkOrderRecord, nowIso: string): RegisterWorkOrderRequest {
    const snapshot = record.request as HeldWorkOrderRequestSnapshot;
    return {
      workOrderId: record.workOrderId,
      projectId: snapshot.projectId,
      taskId: snapshot.taskId,
      laneId: snapshot.laneId,
      repository: snapshot.repository,
      baseCommit: snapshot.baseCommit,
      ownedPaths: snapshot.ownedPaths,
      policyRevision: snapshot.policyRevision,
      prerequisiteWorkOrderIds: snapshot.prerequisiteWorkOrderIds,
      risk: snapshot.risk,
      baseBranch: snapshot.baseBranch,
      intentId: record.intentId,
      nowIso,
      ...(record.briefRequestRef !== null ? { briefRequestRef: record.briefRequestRef } : {}),
      ...(snapshot.planRef !== undefined
        ? {
            planId: snapshot.planRef.planId,
            planLaneId: snapshot.planRef.laneId,
            planProjectId: snapshot.planRef.projectId,
          }
        : {}),
      ...(snapshot.supersedesWorkOrderId !== undefined
        ? { supersedesWorkOrderId: snapshot.supersedesWorkOrderId }
        : {}),
      ...(snapshot.pullRequestTitle !== undefined ? { pullRequestTitle: snapshot.pullRequestTitle } : {}),
      ...(snapshot.splitWaiver !== undefined ? { splitWaiver: snapshot.splitWaiver } : {}),
    };
  }

  /**
   * The upfront F129 read of the held store: an intent id or a work order id
   * already used with a different request digest is refused, and an unreadable
   * store is `store-unavailable`. A changed request for the same work order
   * whose recorded blocker is proven released supersedes the stale record
   * instead of refusing.
   */
  private async checkHeldStore(
    context: Omit<OverlapContext, 'staleRecord'>,
  ): Promise<{
    readonly refusal: RegisterWorkOrderResult | null;
    readonly heldRecord: HeldWorkOrderRecord | null;
    readonly staleRecord: HeldWorkOrderRecord | null;
  }> {
    const heldRepo = this.deps?.heldWorkOrderRepo;
    if (heldRepo === undefined) {
      return { refusal: null, heldRecord: null, staleRecord: null };
    }
    let byIntent;
    let byWorkOrder;
    try {
      byIntent = await heldRepo.findByIntentId(context.intentId);
      byWorkOrder = await heldRepo.findByWorkOrderId(context.workOrderId);
    } catch {
      return { refusal: STORE_UNAVAILABLE, heldRecord: null, staleRecord: null };
    }
    if (byIntent.outcome === 'unreadable' || byWorkOrder.outcome === 'unreadable') {
      return { refusal: STORE_UNAVAILABLE, heldRecord: null, staleRecord: null };
    }
    if (
      byIntent.outcome === 'found' &&
      (byIntent.record.workOrderId !== context.workOrderId || byIntent.record.requestDigest !== context.requestDigest)
    ) {
      return {
        refusal: { outcome: 'refused', reason: 'intent-digest-mismatch' },
        heldRecord: null,
        staleRecord: null,
      };
    }
    if (byWorkOrder.outcome === 'found') {
      return this.resolveSameWorkOrderHeldRecord(byWorkOrder.record, context);
    }
    return { refusal: null, heldRecord: null, staleRecord: null };
  }

  /** Next free id suffix for the same unit across held and registered ids. Never throws. */
  private async buildHeldMismatchSuggestion(workOrderId: string): Promise<HeldWorkOrderIdSuggestion> {
    const parsed = parseUnitPrefixAndSuffix(workOrderId);
    if (parsed === null) {
      return { outcome: 'unavailable', reason: 'invalid-work-order-id' };
    }
    const heldUnreadable: HeldWorkOrderIdSuggestion = {
      outcome: 'unavailable',
      reason: 'held-store-unreadable',
    };
    const ordersUnreadable: HeldWorkOrderIdSuggestion = {
      outcome: 'unavailable',
      reason: 'work-order-store-unreadable',
    };
    const takenIds = new Set<string>();
    try {
      // Every property read on a repository sits inside the guard: a getter or Proxy may throw.
      const heldRepo = this.deps?.heldWorkOrderRepo;
      if (heldRepo === undefined || typeof heldRepo.listHeldWorkOrders !== 'function') {
        return heldUnreadable;
      }
      const envelope = safeSnapshotPlainDataRecord(await heldRepo.listHeldWorkOrders());
      if (envelope === null || envelope.outcome !== 'ok') {
        return heldUnreadable;
      }
      const dense = readBoundedDenseArray(envelope.records, MAX_HELD_WORK_ORDERS);
      if (dense === null) {
        return heldUnreadable;
      }
      for (const entry of dense.array) {
        const snapshot = safeSnapshotPlainDataRecord(entry);
        if (snapshot === null || typeof snapshot.workOrderId !== 'string') {
          return heldUnreadable;
        }
        takenIds.add(snapshot.workOrderId);
      }
    } catch {
      return heldUnreadable;
    }
    try {
      const workOrderRepo = this.deps?.workOrderRepo;
      if (workOrderRepo === undefined || typeof workOrderRepo.listWorkOrdersByProject !== 'function') {
        return ordersUnreadable;
      }
      const dense = readBoundedDenseArray(
        await workOrderRepo.listWorkOrdersByProject(),
        MAX_WORK_ORDERS_FOR_SUGGESTION,
      );
      if (dense === null) {
        return ordersUnreadable;
      }
      for (const entry of dense.array) {
        const snapshot = safeSnapshotPlainDataRecord(entry);
        if (snapshot === null || typeof snapshot.id !== 'string') {
          return ordersUnreadable;
        }
        takenIds.add(snapshot.id);
      }
    } catch {
      return ordersUnreadable;
    }
    for (let step = 1; step <= MAX_SUFFIX_CANDIDATES; step += 1) {
      const suffix = candidateSuffixAt(parsed.currentSuffix, step);
      const candidateId = `${parsed.unitPrefix}-${suffix}`;
      if (
        candidateId.length > MAX_SUGGESTED_ID_LENGTH ||
        !ID_TOKEN_PATTERN.test(candidateId) ||
        containsAnySecretPattern(candidateId)
      ) {
        return { outcome: 'unavailable', reason: 'invalid-work-order-id' };
      }
      if (!takenIds.has(candidateId)) {
        return { outcome: 'suggested', unitPrefix: parsed.unitPrefix, suffix, workOrderId: candidateId };
      }
    }
    return { outcome: 'unavailable', reason: 'budget-exhausted' };
  }

  private async resolveSameWorkOrderHeldRecord(
    record: HeldWorkOrderRecord,
    context: Omit<OverlapContext, 'staleRecord'>,
  ): Promise<{
    readonly refusal: RegisterWorkOrderResult | null;
    readonly heldRecord: HeldWorkOrderRecord | null;
    readonly staleRecord: HeldWorkOrderRecord | null;
  }> {
    const mismatch =
      record.requestDigest !== context.requestDigest ||
      (record.stage === 'intent' && record.intentId !== context.intentId);
    if (!mismatch) {
      return { refusal: null, heldRecord: record, staleRecord: null };
    }
    if (await this.heldBlockerReleased(record, context.snapshot.repository)) {
      return { refusal: null, heldRecord: null, staleRecord: record };
    }
    if (record.stage === 'intent') {
      return {
        refusal: { outcome: 'refused', reason: 'intent-digest-mismatch' },
        heldRecord: null,
        staleRecord: null,
      };
    }
    return {
      refusal: {
        outcome: 'refused',
        reason: 'held-request-mismatch',
        suggestion: await this.buildHeldMismatchSuggestion(context.workOrderId),
      },
      heldRecord: null,
      staleRecord: null,
    };
  }

  /**
   * Whether the stale record's blocker is proven released: a terminal blocker
   * work order, or a merged/closed pull request read from the forge. Unknown
   * is never released; any failure or doubt answers `false`. A release pass hands in `findOrder`
   * to answer from the orders it already read; otherwise the store is read.
   */
  private async heldBlockerReleased(
    record: HeldWorkOrderRecord,
    repositoryText: string,
    findOrder?: (id: string) => Promise<WorkOrderRecord | null>,
  ): Promise<boolean> {
    try {
      const deps = this.deps;
      if (deps === undefined) {
        return false;
      }
      if (record.blockerKind === 'active-work-order') {
        const blocker = await (findOrder?.(record.blockerId) ?? deps.workOrderRepo.findWorkOrderById(record.blockerId));
        return blocker !== null && blocker !== undefined && !isActiveWorkOrder(blocker.state);
      }
      if (record.blockerKind === 'open-pr') {
        const forgeRead = deps.forgeRead;
        if (
          forgeRead === undefined ||
          typeof forgeRead.readPullRequest !== 'function' ||
          parseForgeRepositoryCoordinates(repositoryText) === null
        ) {
          return false;
        }
        const number = Number(record.blockerId);
        if (!Number.isSafeInteger(number) || number < 1) {
          return false;
        }
        if (deps.overlapCheckBudgetMs !== undefined && !(deps.overlapCheckBudgetMs > 0)) {
          return false;
        }
        const repository = parseForgeRepositoryCoordinates(repositoryText)!;
        const timeoutMs = Math.min(
          MAX_OVERLAP_CHECK_BUDGET_MS,
          Math.max(1, deps.overlapCheckBudgetMs ?? DEFAULT_OVERLAP_CHECK_BUDGET_MS),
        );
        const read = await forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository, timeoutMs });
        return (
          read.outcome === 'found' &&
          read.pullRequest.number === number &&
          (read.pullRequest.state === 'merged' || read.pullRequest.state === 'closed')
        );
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * The open-pull-request half of the overlap check: `null` when no open pull
   * request on the base branch (other than one bound to this work order)
   * touches an owned path. Every unknown — a read that fails, times out, is
   * oversized or unscreened, a budget that runs out — refuses `overlap-unknown`
   * and neither admits nor holds.
   */
  private async checkOpenPullRequests(
    context: OverlapContext,
    forgeRead: ForgeReadPort,
    digestFn: (text: string) => string,
  ): Promise<RegisterWorkOrderResult | null> {
    const deps = this.deps;
    const repository = parseForgeRepositoryCoordinates(context.snapshot.repository);
    if (repository === null || typeof forgeRead.readPullRequestChangedFiles !== 'function') {
      return OVERLAP_UNKNOWN;
    }
    const configuredBudget = deps?.overlapCheckBudgetMs;
    if (configuredBudget !== undefined && !(configuredBudget > 0)) {
      return OVERLAP_UNKNOWN;
    }
    const budgetMs = Math.min(
      MAX_OVERLAP_CHECK_BUDGET_MS,
      Math.max(1, configuredBudget ?? DEFAULT_OVERLAP_CHECK_BUDGET_MS),
    );
    const clock = deps?.clock ?? Date.now;
    const deadlineMs = clock() + budgetMs;

    const bound = await this.boundPullRequestNumbers(context.workOrderId, repository);
    if (bound === null) {
      return OVERLAP_UNKNOWN;
    }

    const remainingForList = deadlineMs - clock();
    if (!(remainingForList > 0)) {
      return OVERLAP_UNKNOWN;
    }
    let listed;
    try {
      listed = await forgeRead.listOpenPullRequestsByBase({
        base: context.snapshot.baseBranch,
        repository,
        timeoutMs: remainingForList,
      });
    } catch {
      return OVERLAP_UNKNOWN;
    }
    const maxChecked = deps?.maxOpenPullRequestsChecked ?? MAX_OPEN_PRS_FOR_OVERLAP_CHECK;
    if (listed.outcome !== 'listed' || listed.pullRequests.length > maxChecked) {
      return OVERLAP_UNKNOWN;
    }
    const candidates = listed.pullRequests
      .filter((pullRequest) => !bound.has(pullRequest.number))
      .sort((left, right) => left.number - right.number);
    for (const pullRequest of candidates) {
      const remainingMs = deadlineMs - clock();
      if (!(remainingMs > 0)) {
        return OVERLAP_UNKNOWN;
      }
      let files;
      try {
        files = await forgeRead.readPullRequestChangedFiles({
          pullRequestNumber: pullRequest.number,
          repository,
          timeoutMs: remainingMs,
        });
      } catch {
        return OVERLAP_UNKNOWN;
      }
      if (files.outcome !== 'found') {
        return OVERLAP_UNKNOWN;
      }
      const pathCode = findFirstOverlappingOwnedPathCode(context.ownedPaths, files.files, digestFn);
      if (pathCode !== null) {
        return this.holdAndRefuse(
          context,
          { kind: 'open-pr', pullRequestNumber: pullRequest.number },
          pathCode,
        );
      }
    }
    return null;
  }

  /**
   * CB52: the approved work orders the new registration supersedes: the same project, repository
   * and lane (exact plan lane ref and task), no run, no attempt and no held reservation, no unmerged prerequisite,
   * and at least `MIN_SUPERSEDABLE_AGE_MINUTES` old by the injected clock. Every doubt (an
   * unwired store, an unreadable read, a bad or future timestamp) leaves the order blocking.
   */
  private async supersedableOrders(
    existing: readonly WorkOrderRecord[],
    request: RegisterWorkOrderRequest,
    planRef: PlanRef | undefined,
  ): Promise<readonly WorkOrderRecord[]> {
    const deps = this.deps;
    if (planRef === undefined || deps?.runRepo === undefined || deps.attemptRepo === undefined || deps.executionJournal?.listActiveReservations === undefined) {
      return [];
    }
    const candidates = existing.filter(
      (order) =>
        order.state === 'approved' &&
        order.id !== request.workOrderId &&
        order.projectId === request.projectId &&
        order.repository === request.repository &&
        order.taskId === request.taskId &&
        order.planRef !== undefined &&
        sameLaneRef({ kind: 'plan', ...order.planRef }, { kind: 'plan', ...planRef }),
    );
    if (candidates.length === 0) {
      return [];
    }
    const nowMs = (deps.clock ?? Date.now)();
    const byId = new Map(existing.map((order) => [order.id, order]));
    try {
      const withRuns = workOrderIdsNamedByRuns(await deps.runRepo.list());
      const reserved = new Set<string>();
      for (const reservation of await deps.executionJournal.listActiveReservations()) {
        if (typeof reservation.workOrderId === 'string') {
          reserved.add(reservation.workOrderId);
        }
      }
      const result: WorkOrderRecord[] = [];
      for (const order of candidates) {
        if (
          !isSupersedableRunlessOrder(order, withRuns, nowMs, MIN_SUPERSEDABLE_AGE_MINUTES) ||
          reserved.has(order.id) ||
          (order.prerequisiteWorkOrderIds ?? []).some((id) => byId.get(id)?.state !== 'merged') ||
          (await deps.attemptRepo.listAttemptsByWorkOrder(order.id)).length > 0
        ) {
          continue;
        }
        result.push(order);
      }
      return result;
    } catch {
      return [];
    }
  }

  /**
   * Refuses when the latest run (highest run id) of an earlier work order of the same unit is parked and its journal carries no
   * known C8 park label; an unreadable journal counts as unlabelled. Needs both `runRepo` and
   * `runJournal`; absent either, registration is unchanged. Fails closed with `store-unavailable`
   * when `runRepo.list()` fails or returns malformed records. Nothing is written either way.
   */
  private async checkUnlabelledPark(
    workOrderId: string,
    earlierIds: ReadonlySet<string>,
  ): Promise<RegisterWorkOrderResult | null> {
    const deps = this.deps;
    if (deps?.runRepo === undefined || deps.runJournal === undefined || earlierIds.size === 0) {
      return null;
    }
    let rawRuns: unknown;
    try {
      rawRuns = await deps.runRepo.list();
    } catch {
      return STORE_UNAVAILABLE;
    }
    const latest = findLatestEarlierRun(rawRuns, earlierIds);
    if (latest === 'unreadable') {
      return STORE_UNAVAILABLE;
    }
    if (latest === null || latest.parked === null || latest.parked === undefined) {
      return null;
    }
    if (!isPlainRecordObject(latest.parked) || safeSnapshotPlainDataRecord(latest.parked) === null) {
      return STORE_UNAVAILABLE;
    }
    const refusal: RegisterWorkOrderResult = {
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId,
      runId: latest.runId,
    };
    try {
      const rawEntries: unknown = await deps.runJournal.listForRun(latest.runId);
      const entries = snapshotJournalEntries(rawEntries);
      if (entries === null) {
        return refusal;
      }
      const label = parkLabelOf(entries, latest.runId);
      return (OPERATOR_PARK_LABELS as readonly string[]).includes(label) ? null : refusal;
    } catch {
      return refusal;
    }
  }

  /**
   * Lineage (WO-1): a new work order may name the work order it supersedes. The predecessor must
   * be terminal, unless the request opts in to retiring it (`toRetire`). `existing` is the full
   * candidate set for the "already superseded" scan because a successor is always in its
   * parent's project. Reads only.
   */
  private async checkSupersession(
    request: RegisterWorkOrderRequest,
    projectId: string,
    existing: readonly WorkOrderRecord[],
  ): Promise<SupersessionCheck> {
    const refuse = (reason: string): SupersessionCheck => ({ refusal: { outcome: 'rejected', reason } });
    const retire = request.retirePredecessor === true;
    if (request.supersedesWorkOrderId === undefined) {
      return retire
        ? refuse('retirePredecessor requires supersedesWorkOrderId')
        : { refusal: null, toRetire: null };
    }
    const supersededId =
      typeof request.supersedesWorkOrderId === 'string' ? request.supersedesWorkOrderId.trim() : '';
    if (supersededId === '') {
      return refuse('supersedesWorkOrderId must be a non-empty string');
    }
    if (supersededId === request.workOrderId.trim()) {
      return refuse('A work order cannot supersede itself');
    }
    const superseded = await this.deps!.workOrderRepo.findWorkOrderById(supersededId);
    if (superseded === null) {
      return refuse(`Superseded work order not found: ${supersededId}`);
    }
    if (superseded.projectId !== projectId) {
      return refuse(`Superseded work order is in another project: ${supersededId}`);
    }
    const terminal = superseded.state === 'stopped' || superseded.state === 'merged';
    if (!terminal && !retire) {
      return refuse(`Superseded work order is not terminal: ${supersededId} (${superseded.state})`);
    }
    const priorSuccessor = existing.find((order) => order.supersedesWorkOrderId === supersededId);
    if (priorSuccessor !== undefined) {
      return refuse(`Work order ${supersededId} is already superseded by ${priorSuccessor.id}`);
    }
    return { refusal: null, toRetire: terminal ? null : superseded };
  }

  /**
   * Records a graceful stop for every non-terminal run of the predecessor, then sets the
   * predecessor to `stopped` so its owned paths are released. `null` on success. A refused or
   * failed stop leaves the predecessor's state unchanged; stops already recorded stay recorded.
   */
  private async retirePredecessorWorkOrder(
    predecessor: WorkOrderRecord,
    nowIso: string,
  ): Promise<RegisterWorkOrderResult | null> {
    const deps = this.deps!;
    const { runRepo, runJournal, requestLaneRunStop, newUlid } = deps;
    if (
      runRepo === undefined ||
      runJournal === undefined ||
      requestLaneRunStop === undefined ||
      newUlid === undefined
    ) {
      return { outcome: 'rejected', reason: 'retire-predecessor-unavailable' };
    }
    if (typeof nowIso !== 'string' || nowIso.length > MAX_TIMESTAMP_LENGTH || !isZonedIsoDateTime(nowIso)) {
      return invalidRequest('nowIso');
    }
    try {
      const runIds = (await runRepo.list())
        .filter((run) => run.workOrderId === predecessor.id)
        .map((run) => run.runId)
        .sort(compareCodeUnits);
      const journals = await journalsForRuns(runJournal, runIds);
      for (const runId of runIds) {
        const state = laneRunJournalState(journals.get(runId) ?? [], runId);
        if ((LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state)) {
          continue;
        }
        const stop = await requestLaneRunStop.requestLaneRunStop({
          runId,
          mode: 'graceful',
          via: 'cli',
          entryId: newUlid(),
          nowIso,
        });
        const accepted =
          stop.outcome === 'stop-recorded' ||
          stop.outcome === 'already-requested' ||
          (stop.outcome === 'refused' && stop.reason === 'run-terminal');
        if (!accepted) {
          return { outcome: 'rejected', reason: 'retire-predecessor-stop-refused' };
        }
      }
      const fresh = await deps.workOrderRepo.findWorkOrderById(predecessor.id);
      if (fresh === null) {
        return STORE_UNAVAILABLE;
      }
      if (fresh.state !== 'stopped' && fresh.state !== 'merged') {
        await deps.workOrderRepo.saveWorkOrder({
          ...fresh,
          state: 'stopped',
          revision: fresh.revision + 1,
          updatedAtIso: nowIso,
        });
      }
    } catch {
      return STORE_UNAVAILABLE;
    }
    return null;
  }

  /**
   * The pull request numbers already bound to this work order by a lane run or
   * a forge journal entry of one of its attempts; `null` when a read fails.
   */
  private async boundPullRequestNumbers(
    workOrderId: string,
    repository: { readonly owner: string; readonly repo: string },
  ): Promise<Set<number> | null> {
    const deps = this.deps;
    const bound = new Set<number>();
    try {
      if (deps?.runRepo !== undefined) {
        for (const run of await deps.runRepo.list()) {
          if (run.workOrderId === workOrderId && typeof run.prNumber === 'number') {
            bound.add(run.prNumber);
          }
        }
      }
      if (deps?.attemptRepo !== undefined && deps.executionJournal !== undefined) {
        for (const attempt of await deps.attemptRepo.listAttemptsByWorkOrder(workOrderId)) {
          for (const entry of await deps.executionJournal.listJournalEntriesForAttempt(attempt.id)) {
            if (entry.workOrderId !== workOrderId || entry.pullRequest === undefined) {
              continue;
            }
            const named = parseForgeRepositoryCoordinates(entry.pullRequest.repository);
            const sameRepository =
              named !== null &&
              named.owner.toLowerCase() === repository.owner.toLowerCase() &&
              named.repo.toLowerCase() === repository.repo.toLowerCase();
            if (sameRepository) {
              bound.add(entry.pullRequest.number);
            }
          }
        }
      }
    } catch {
      return null;
    }
    return bound;
  }

  /**
   * Keep the overlap-refused registration as held (intent first, then settled)
   * and answer the typed refusal; without a held store it is answered
   * `held: false`. Never saves the work order. The held store keys one record
   * per work order id, so a superseded stale record must be deleted before the
   * replacement can be recorded; if the replacement hold then fails, the
   * replacement intent is removed and the stale record restored, so the store
   * ends holding the replacement or the stale record, never neither. A
   * rollback that cannot be completed is answered `store-unavailable`.
   */
  private async holdAndRefuse(
    context: OverlapContext,
    blocker: BlockerRef,
    pathCode: string,
  ): Promise<RegisterWorkOrderResult> {
    const blockerKind: OverlapBlockerKind = blocker.kind;
    const blockerId = blocker.kind === 'open-pr' ? String(blocker.pullRequestNumber) : blocker.workOrderId;
    const heldRepo = this.deps?.heldWorkOrderRepo;
    let held = false;
    let supersededHeld: SupersededHeldWorkOrder | undefined;
    if (blocker.kind === 'active-work-order' && !ID_TOKEN_PATTERN.test(blockerId)) {
      await this.noteSkippedHold(context);
    } else if (heldRepo !== undefined) {
      const record: HeldWorkOrderRecord = {
        version: 1,
        stage: 'intent',
        intentId: context.intentId,
        workOrderId: context.workOrderId,
        requestDigest: context.requestDigest,
        briefRequestRef: context.briefRequestRef,
        blockerKind,
        blockerId,
        pathCode,
        heldAtIso: context.nowIso,
        request: context.snapshot,
      };
      const attempt = await this.holdWithRollback(heldRepo, context, record);
      if (!attempt.ok) {
        return attempt.answer;
      }
      held = true;
      supersededHeld = attempt.supersededHeld;
    }
    const common = {
      outcome: 'refused' as const,
      blockerKind,
      blockerId,
      pathCode,
      held,
      requestDigest: context.requestDigest,
      ...(supersededHeld !== undefined ? { supersededHeld } : {}),
    };
    return blocker.kind === 'open-pr'
      ? { ...common, reason: 'open-pr-overlap', pullRequestNumber: blocker.pullRequestNumber, blockerKind: 'open-pr' }
      : { ...common, reason: 'active-work-order-overlap', blockerKind: 'active-work-order' };
  }

  /** A legacy blocker id is never held; the skip is noted and never blocks or throws. */
  private async noteSkippedHold(context: OverlapContext): Promise<void> {
    try {
      if (this.deps?.recordAttentionCode !== undefined) {
        await this.deps.recordAttentionCode('hold-skipped-invalid-blocker-id');
      } else if (this.deps?.recordAttention !== undefined) {
        await this.deps.recordAttention('hold-skipped-invalid-blocker-id');
      } else if (this.deps?.recordAttentionItem !== undefined) {
        await this.deps.recordAttentionItem(
          {
            projectId: context.snapshot.projectId,
            kind: 'hold-skipped-invalid-blocker-id',
            subject: { kind: 'work-order', ref: context.workOrderId },
            workOrderId: context.workOrderId,
            summary: 'hold-skipped-invalid-blocker-id',
          },
          'work-execution',
        );
      }
    } catch {
      // Attention recording failure does not block or throw
    }
  }

  /**
   * Runs the hold; when it fails after a superseded stale record may have been
   * deleted, rolls the store back to the stale record. A rollback that does not
   * complete turns the answer into `store-unavailable`.
   */
  private async holdWithRollback(
    heldRepo: HeldWorkOrderRepositoryPort,
    context: OverlapContext,
    record: HeldWorkOrderRecord,
  ): Promise<HoldAttempt> {
    const progress: HoldProgress = { staleMayBeGone: false, replacementMayExist: false };
    let attempt: HoldAttempt;
    try {
      attempt = await this.holdSteps(heldRepo, context, record, progress);
    } catch {
      attempt = { ok: false, answer: STORE_UNAVAILABLE };
    }
    if (attempt.ok || !progress.staleMayBeGone || context.staleRecord === null) {
      return attempt;
    }
    const removed = progress.replacementMayExist
      ? await this.removeReplacement(heldRepo, context)
      : true;
    const restored = await this.restoreStaleHeld(heldRepo, context.staleRecord);
    return removed && restored ? attempt : { ok: false, answer: STORE_UNAVAILABLE };
  }

  /** The repository calls of a hold, in order: stale delete, replacement intent, completion. */
  private async holdSteps(
    heldRepo: HeldWorkOrderRepositoryPort,
    context: OverlapContext,
    record: HeldWorkOrderRecord,
    progress: HoldProgress,
  ): Promise<HoldAttempt> {
    let supersededHeld: SupersededHeldWorkOrder | undefined;
    if (context.staleRecord !== null) {
      progress.staleMayBeGone = true;
      const replaced = await this.replaceStaleHeld(heldRepo, context);
      if (!replaced.ok) {
        // A refused or unrecognised delete may still have landed (an adapter can
        // fail after writing), so the rollback looks the stale record up.
        return { ok: false, answer: STORE_UNAVAILABLE };
      }
      supersededHeld = replaced.notice;
      progress.staleMayBeGone = replaced.notice !== undefined;
    }
    progress.replacementMayExist = true;
    const recorded = await heldRepo.recordHoldIntent(record);
    if (recorded.outcome === 'refused') {
      progress.replacementMayExist = false;
      if (recorded.reason === 'held-request-mismatch') {
        return {
          ok: false,
          answer: {
            outcome: 'refused',
            reason: 'held-request-mismatch',
            suggestion: await this.buildHeldMismatchSuggestion(context.workOrderId),
          },
        };
      }
      return { ok: false, answer: recordRefusalAnswer(recorded.reason) };
    }
    if (recorded.outcome !== 'recorded' && recorded.outcome !== 'already-held') {
      // Unrecognised or malformed: nothing was confirmed, so never report held.
      return { ok: false, answer: STORE_UNAVAILABLE };
    }
    if (recorded.outcome === 'already-held') {
      progress.replacementMayExist = false;
      return { ok: true, supersededHeld };
    }
    const completed = await heldRepo.completeHoldIntent({
      intentId: context.intentId,
      workOrderId: context.workOrderId,
      requestDigest: context.requestDigest,
    });
    if (completed.outcome === 'held') {
      return { ok: true, supersededHeld };
    }
    return {
      ok: false,
      answer:
        completed.outcome === 'refused' && completed.reason === 'intent-digest-mismatch'
          ? { outcome: 'refused', reason: 'intent-digest-mismatch' }
          : STORE_UNAVAILABLE,
    };
  }

  /**
   * Replaces the stale held record with the new hold: the record is deleted
   * first, guarded by its own digest, and only a `deleted` answer reports a
   * supersession. `not-found` continues silently (a replay already removed
   * it); any other answer is `ok: false` and a throw propagates.
   */
  private async replaceStaleHeld(
    heldRepo: HeldWorkOrderRepositoryPort,
    context: OverlapContext,
  ): Promise<{ readonly ok: true; readonly notice: SupersededHeldWorkOrder | undefined } | { readonly ok: false }> {
    const stale = context.staleRecord;
    if (stale === null) {
      return { ok: true, notice: undefined };
    }
    const deleted = await heldRepo.deleteHeldWorkOrder(context.workOrderId, stale.requestDigest);
    if (deleted.outcome === 'deleted') {
      return { ok: true, notice: supersededNotice(stale) };
    }
    if (deleted.outcome === 'not-found') {
      return { ok: true, notice: undefined };
    }
    return { ok: false };
  }

  /** Removes the replacement hold intent this call recorded, guarded by its own digest. */
  private async removeReplacement(
    heldRepo: HeldWorkOrderRepositoryPort,
    context: OverlapContext,
  ): Promise<boolean> {
    try {
      const removed = await heldRepo.deleteHeldWorkOrder(context.workOrderId, context.requestDigest);
      return removed.outcome === 'deleted' || removed.outcome === 'not-found';
    } catch {
      return false;
    }
  }

  /**
   * Puts the stale held record back exactly as it was: an intent-stage record is
   * re-recorded as itself, a held-stage record as its own intent and settled to
   * `held`. A record already present and identical counts as restored (the
   * delete never took effect); a different record in its place, or any refused
   * or thrown call, is `false`.
   */
  private async restoreStaleHeld(
    heldRepo: HeldWorkOrderRepositoryPort,
    stale: HeldWorkOrderRecord,
  ): Promise<boolean> {
    try {
      const present = await heldRepo.findByWorkOrderId(stale.workOrderId);
      if (present.outcome !== 'not-found') {
        return present.outcome === 'found' && JSON.stringify(present.record) === JSON.stringify(stale);
      }
      const asIntent = stale.stage === 'held' ? { ...stale, stage: 'intent' as const } : stale;
      const recorded = await heldRepo.recordHoldIntent(asIntent);
      if (recorded.outcome !== 'recorded' && recorded.outcome !== 'already-held') {
        return false;
      }
      if (stale.stage === 'intent') {
        return true;
      }
      const settled = await heldRepo.completeHoldIntent({
        intentId: stale.intentId,
        workOrderId: stale.workOrderId,
        requestDigest: stale.requestDigest,
      });
      return settled.outcome === 'held';
    } catch {
      return false;
    }
  }

  /**
   * The optional plan link (WB4a): absent fields keep the record planRef-less
   * exactly as today; both fields must be present and non-empty; `planProjectId`
   * must equal the work order's own project; a configured lane-plan repo
   * verifies the plan exists and names the lane (current id or alias).
   */
  private async resolvePlanLink(
    request: RegisterWorkOrderRequest,
    projectId: string,
  ): Promise<
    | { readonly ok: true; readonly planRef?: PlanRef }
    | { readonly ok: false; readonly reason: string }
  > {
    if (
      request.planId === undefined &&
      request.planLaneId === undefined &&
      request.planProjectId === undefined
    ) {
      return { ok: true };
    }
    if (
      request.planProjectId !== undefined &&
      (typeof request.planProjectId !== 'string' || request.planProjectId !== projectId)
    ) {
      return { ok: false, reason: 'plan-project-mismatch' };
    }
    const planId = typeof request.planId === 'string' ? request.planId.trim() : '';
    const laneId = typeof request.planLaneId === 'string' ? request.planLaneId.trim() : '';
    if (planId === '' || laneId === '') {
      return { ok: false, reason: 'plan-ref-incomplete' };
    }
    const lanePlanRepo = this.deps?.lanePlanRepo;
    if (lanePlanRepo !== undefined) {
      const plan = await lanePlanRepo.findLanePlan(projectId, planId);
      if (plan === null) {
        return { ok: false, reason: 'plan-not-found' };
      }
      const lane = plan.lanes.find(
        (candidate) => candidate.laneId === laneId || candidate.aliases.includes(laneId),
      );
      if (lane === undefined) {
        return { ok: false, reason: 'lane-not-found' };
      }
    }
    return { ok: true, planRef: { projectId, planId, laneId } };
  }

  async execute(input?: unknown): Promise<RegisterWorkOrderResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: RegisterWorkOrderUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a rejection.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: RegisterWorkOrderUseCase');
    }
    return this.registerWorkOrder(input as RegisterWorkOrderRequest);
  }
}
