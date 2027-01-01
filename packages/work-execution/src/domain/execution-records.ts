/**
 * Shared execution records used by more than one contract. They are pure
 * domain facts, not outbound port behaviour, so they live here rather than in
 * any single port module.
 */

import type { AgyGuardCheckRecord } from './agy-guard-check.js';
import type { WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';
import type { AttemptStateValue } from './value-objects/AttemptState.vo.js';
import type { AttemptOutcomeValue } from './value-objects/AttemptOutcome.vo.js';
import type { StopReasonValue } from './value-objects/StopReason.vo.js';
import type { SeatPlanProps, SeatPlanRole } from './value-objects/SeatPlan.vo.js';
import { INITIAL_RECORD_SCHEMA_VERSION } from './record-schema-version.js';
import { pullRequestRefError } from './lane-plan-sidecar.js';
import { readExactPlainRecord, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';
import { isSafeSshHost, isValidHostName } from '@fleet/shared';

/** Record schema version for stored attempt records on disk (Q5a, D6); absent reads as 1. */
export const ATTEMPT_RECORD_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;
/** Record schema version for stored capacity reservations on disk (Q5a, D6); absent reads as 1. */
export const CAPACITY_RESERVATION_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;
/** Record schema version for stored action-journal entries on disk (Q5a, D6); absent reads as 1. */
export const ACTION_JOURNAL_ENTRY_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;

/**
 * Completion receipt bound to the attempt and the runner session. A runner
 * `Running` task is not evidence a lane is working or succeeded; a watcher
 * exit or a model's final message never establishes authoritative completion.
 */
export interface CommandCompletionReceipt {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly endedAtIso: string;
  readonly authoritative: boolean;
  readonly exitStatus: number | null;
  readonly stoppedByRequest: boolean;
}

export interface CollectedAttemptArtifacts {
  readonly headCommit: string;
  readonly commitsSinceBase: readonly string[];
  readonly collectedArtifactPaths: readonly string[];
  /** Missing notes are recorded explicitly; absence is a fact, not an error. */
  readonly notes: 'present' | 'missing';
  /**
   * Worktree-relative path of the sealed content-addressed artifact manifest
   * (`.lane/artifacts-manifest-<first 16 hex>.json`). Absent on records
   * collected before C1 (or before content-addressed manifests) or by a port
   * that does not seal; for C2, older records that lack `manifestPath` are
   * read as "artifacts not collected".
   */
  readonly manifestPath?: string;
  /**
   * SHA-256 of the sealed artifact manifest text (C1). Absent on records
   * collected before C1 or by a port that does not seal; a caller that needs
   * a sealed manifest treats absence of `manifestSha256` or `manifestPath`
   * as not collected.
   */
  readonly manifestSha256?: string;
}

/**
 * The plan lane a work order was registered from (work-board plan §3.2, review decision 7).
 * `projectId` always equals the work order's own `projectId`; ids repeat across plans, so a
 * lane is never matched by `laneId` text alone. Set only at registration.
 */
export interface PlanRef {
  readonly projectId: string;
  readonly planId: string;
  readonly laneId: string;
}

/**
 * How much a work order may do without the owner (auto-merge plan A5).
 * `standard` may later be merged by policy; `high` (data safety, security,
 * user-facing behaviour, or simply unlabelled) never merges without the owner
 * unless the installation opts in separately.
 */
export const WORK_ORDER_RISKS = ['standard', 'high'] as const;
export type WorkOrderRisk = (typeof WORK_ORDER_RISKS)[number];

/** A work order without a risk label is high risk (fail closed, plan A5). */
export const DEFAULT_WORK_ORDER_RISK: WorkOrderRisk = 'high';

/** Classify a value as a declared risk; anything else is `undefined`, never a default. */
export function parseWorkOrderRisk(value: unknown): WorkOrderRisk | undefined {
  return value === 'standard' || value === 'high' ? value : undefined;
}

/**
 * The effective risk of a stored work order: its `risk` only when it is exactly
 * `standard` or `high`; absent or anything else reads as `high`.
 */
export function resolveWorkOrderRisk(record: Pick<WorkOrderRecord, 'risk'>): WorkOrderRisk {
  // Own property only: an inherited `risk` (a polluted prototype) never labels a record.
  return parseWorkOrderRisk(Object.hasOwn(record, 'risk') ? record.risk : undefined) ?? DEFAULT_WORK_ORDER_RISK;
}

/** The role an attempt played in an additive fan-out plan. */
export const ATTEMPT_FAN_OUT_ROLES = ['candidate', 'winner', 'loser'] as const;
export type AttemptFanOutRole = (typeof ATTEMPT_FAN_OUT_ROLES)[number];

/** Classify a value as a declared fan-out role; anything else is `undefined`. */
export function parseAttemptFanOutRole(value: unknown): AttemptFanOutRole | undefined {
  return value === 'candidate' || value === 'winner' || value === 'loser' ? value : undefined;
}

/** Serializable record of one registered, approved bounded work unit. */
export interface WorkOrderRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly laneId: string;
  readonly repository: string;
  readonly baseCommit: string;
  readonly ownedPaths: readonly string[];
  readonly policyRevision: string;
  /**
   * Set once at registration and never changed (plan A5). Optional only for
   * records stored before AM2; read it through `resolveWorkOrderRisk`, which
   * treats an absent value as `high`.
   */
  readonly risk?: WorkOrderRisk;
  readonly prerequisiteWorkOrderIds: readonly string[];
  readonly state: WorkOrderStateValue;
  readonly revision: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  /** Absent on a work order with no plan and on every record written before the field existed. */
  readonly planRef?: PlanRef;
  /** Terminal work order this one supersedes; absent on records that start a new lineage. */
  readonly supersedesWorkOrderId?: string;
  /**
   * The base branch the lane works against (lane CB1; RP1 also allows the
   * active profile's `defaultBranch`, e.g. `staging`). Set once at
   * registration and never changed afterwards; optional only for records
   * stored before CB1 — read it through `resolveWorkOrderBaseBranch`, which
   * treats an absent value as `main`.
   */
  readonly baseBranch?: string;
  /** Optional pull-request title given at registration; absent when none was given. */
  readonly pullRequestTitle?: string;
  /** C2: set when the conductor released this approved work order after the TTL with no run; the expiry notice is reconciled from it. */
  readonly expiredAtIso?: string;
  /**
   * Set only when an operator closed the work order `merged` against a verified
   * pull request the forge confirms. Absent unless the operator supplied a reference; it may
   * also accompany a close where a run had merged.
   */
  readonly mergeEvidence?: WorkOrderMergeEvidence;
}

/** The pull request and merge commit a hand-merged work order was closed against. */
export interface WorkOrderMergeEvidence {
  readonly pullRequestNumber: number;
  readonly mergeCommitSha: string;
  /** `owner/repo` the pull request was read from. */
  readonly repository: string;
  readonly source: 'operator-pr-reference' | 'operator-external-binding';
}

/** Fix rounds are fresh attempts; they never resume the prior conversation. */
export type AttemptKind = 'initial' | 'fix';

/** The lane runner tool that executed the attempt's worker command. */
export type RunnerKind = 'opencode' | 'agy';

/**
 * Parse a seat tool value into a declared `RunnerKind`. Only the declared
 * kinds are accepted: a blank, unknown, wrong-case or non-string value yields
 * `undefined`, never a default to opencode. Callers decide what an absent
 * tool means; this function only classifies the value it is given.
 */
export function parseSeatTool(value: unknown): RunnerKind | undefined {
  return value === 'opencode' || value === 'agy' ? value : undefined;
}

/** Runner session details recorded at dispatch time for port and host fidelity. */
export interface AttemptRunnerRecord {
  /**
   * The runner tool (D7). Records persisted before this field existed were
   * opencode runs; the record repository reads them as `'opencode'`.
   */
  readonly kind: RunnerKind;
  /** The opencode tunnel port. `null` for agy runs, which have no port. */
  readonly remotePort: number | null;
  readonly host: string | null;
  /**
   * The installation host name the attempt ran on. The composition roots pass
   * the installation's selected lane-runner host, so a v2 installation
   * records that host's name; legacy mode (a v1 or absent installation)
   * records `null`, as do records persisted before this field existed —
   * those are read with `runner.host`, which holds the alias.
   */
  readonly hostName?: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly variant: string | null;
  /**
   * The installation's policy.useFreeSeats as the dispatch seat check saw it
   * (F7). Absent when no check was wired and on records written before the
   * field existed.
   */
  readonly useFreeSeats?: boolean;
}

/**
 * Whether the recorded runner block names an installation host. A record
 * without a host name (absent block, `null`, or a blank `hostName`) is a
 * legacy hand-run record; pure, never throws.
 */
export function runnerHasHostName(
  runner: AttemptRunnerRecord | null | undefined,
): boolean {
  const hostName = runner?.hostName;
  return typeof hostName === "string" && hostName.trim() !== "";
}

/**
 * The branch handoff of one agy attempt (plan §2.5): the canonical
 * `opencode` lane-host coordinates, the lane worktree path, the relay bare
 * clone path, the expected parent commit, the two guard timestamps and the
 * fetched head once the lane worktree fast-forwards. Serializable data.
 */
export interface AttemptHandoffRecord {
  readonly laneHost: AttemptRunnerRecord;
  readonly laneWorktreePath: string;
  readonly bareClonePath: string;
  readonly expectedParentHead: string;
  readonly preGuardVerifiedAtIso: string | null;
  readonly postGuardVerifiedAtIso: string | null;
  readonly fetchedHeadCommit: string | null;
}

/** The outcome of `readAttemptHandoff`: absent, empty, valid (frozen) or invalid. */
export type AttemptHandoffRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'valid'; readonly handoff: AttemptHandoffRecord }
  | { readonly kind: 'invalid' };

const HANDOFF_KEYS = [
  'laneHost',
  'laneWorktreePath',
  'bareClonePath',
  'expectedParentHead',
  'preGuardVerifiedAtIso',
  'postGuardVerifiedAtIso',
  'fetchedHeadCommit',
] as const;

const LANE_HOST_REQUIRED_KEYS = ['kind', 'remotePort', 'host', 'hostName', 'agent', 'model', 'variant'] as const;
const LANE_HOST_OPTIONAL_KEYS = ['useFreeSeats'] as const;

/** True when `value` holds a control code unit (below 32, or 127). */
function hasControlCodeUnit(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 32 || unit === 127) {
      return true;
    }
  }
  return false;
}

/** A relay path: length 2..512, checked before the segment split, then normalised absolute, no control code unit. */
function isRelayHandoffPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 512) {
    return false;
  }
  if (!value.startsWith('/') || hasControlCodeUnit(value)) {
    return false;
  }
  const segments = value.split('/').slice(1);
  return (
    segments.length > 0 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  );
}

/** True when either path equals the other or extends it below a `/` boundary. */
function handoffPathsCollide(first: string, second: string): boolean {
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

/** A nullable short free-text field: null, or 1..200 code units with no control code unit. */
function isNullableShortText(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) {
    return false;
  }
  return !hasControlCodeUnit(value);
}

const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const GUARD_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A guard timestamp is a real instant: it must survive a parse and an ISO round trip. */
function isRealGuardTimestamp(value: string): boolean {
  if (value.length !== 24 || !GUARD_TIMESTAMP_PATTERN.test(value)) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

/** A null remote port, or an integer in 1..65535 that is not `-0`. */
function isValidOptionalRemotePort(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535 &&
    !Object.is(value, -0)
  );
}

/** A null host, or a 1..128 code unit string that is a safe ssh host. */
function isValidOptionalSshHost(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && isSafeSshHost(value);
}

/** A null host name, or a valid host name string. */
function isValidOptionalHostName(value: unknown): boolean {
  return value === null || (typeof value === 'string' && isValidHostName(value));
}

/** The `agent`, `model` and `variant` fields are each null or short control-free text. */
function areValidSeatStrings(snap: Record<string, unknown>): boolean {
  return (
    isNullableShortText(snap.agent) &&
    isNullableShortText(snap.model) &&
    isNullableShortText(snap.variant)
  );
}

/** Reads the handoff lane host; `null` is invalid. Fixed-shape input, constant cost. */
function readHandoffLaneHost(value: unknown): AttemptRunnerRecord | null {
  const laneHostSnap = readPlainRecordWithOptionalKeys(
    value,
    LANE_HOST_REQUIRED_KEYS,
    LANE_HOST_OPTIONAL_KEYS,
  );
  // `kind` is never defaulted: a missing, `agy` or wrong-case value is invalid.
  if (laneHostSnap === null || laneHostSnap.kind !== 'opencode') {
    return null;
  }
  const hasFreeSeats = Object.hasOwn(laneHostSnap, 'useFreeSeats');
  if (
    !isValidOptionalRemotePort(laneHostSnap.remotePort) ||
    !isValidOptionalSshHost(laneHostSnap.host) ||
    !isValidOptionalHostName(laneHostSnap.hostName) ||
    !areValidSeatStrings(laneHostSnap) ||
    (hasFreeSeats && typeof laneHostSnap.useFreeSeats !== 'boolean')
  ) {
    return null;
  }
  return Object.freeze({
    kind: 'opencode',
    remotePort: laneHostSnap.remotePort as number | null,
    host: laneHostSnap.host as string | null,
    hostName: laneHostSnap.hostName as string | null,
    agent: laneHostSnap.agent as string | null,
    model: laneHostSnap.model as string | null,
    variant: laneHostSnap.variant as string | null,
    ...(hasFreeSeats ? { useFreeSeats: laneHostSnap.useFreeSeats as boolean } : {}),
  });
}

/** Validates the head and timestamp fields of a handoff snapshot. */
function handoffHeadsAreValid(snap: Record<string, unknown>): boolean {
    const expectedParentHead = snap.expectedParentHead;
    if (
      typeof expectedParentHead !== 'string' ||
      expectedParentHead.length !== 40 ||
      !HEAD_PATTERN.test(expectedParentHead)
    ) {
      return false;
    }
    for (const field of ['preGuardVerifiedAtIso', 'postGuardVerifiedAtIso'] as const) {
      const timestamp = snap[field];
      if (
        timestamp !== null &&
        (typeof timestamp !== 'string' || !isRealGuardTimestamp(timestamp))
      ) {
        return false;
      }
    }
    const fetchedHeadCommit = snap.fetchedHeadCommit;
    if (fetchedHeadCommit !== null) {
      if (typeof fetchedHeadCommit !== 'string' || !HEAD_PATTERN.test(fetchedHeadCommit)) {
        return false;
      }
      if (fetchedHeadCommit === expectedParentHead) {
        return false;
      }
    }
  return true;
}

/**
 * Parses one `handoff` value (plan §2.5). Never throws, never runs an
 * accessor: the two plain-record readers read values through their own
 * descriptors, and the whole body is caught, so any reflection a hostile
 * Proxy throws reads as `invalid`. `undefined` is absent, `null` is an
 * explicitly cleared handoff; both stay valid outcomes, and a present bad
 * value is `invalid`, never omitted or read as null.
 */
export function readAttemptHandoff(value: unknown): AttemptHandoffRead {
  try {
    if (value === undefined) {
      return { kind: 'absent' };
    }
    if (value === null) {
      return { kind: 'empty' };
    }
    const snap = readExactPlainRecord(value, HANDOFF_KEYS);
    if (snap === null) {
      return { kind: 'invalid' };
    }
    const laneHost = readHandoffLaneHost(snap.laneHost);
    if (laneHost === null) {
      return { kind: 'invalid' };
    }
    const laneWorktreePath = snap.laneWorktreePath;
    const bareClonePath = snap.bareClonePath;
    if (!isRelayHandoffPath(laneWorktreePath) || !isRelayHandoffPath(bareClonePath)) {
      return { kind: 'invalid' };
    }
    if (handoffPathsCollide(laneWorktreePath as string, bareClonePath as string)) {
      return { kind: 'invalid' };
    }
    if (!handoffHeadsAreValid(snap)) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'valid',
      handoff: Object.freeze({
        laneHost,
        laneWorktreePath: laneWorktreePath as string,
        bareClonePath: bareClonePath as string,
        expectedParentHead: snap.expectedParentHead as string,
        preGuardVerifiedAtIso: snap.preGuardVerifiedAtIso as string | null,
        postGuardVerifiedAtIso: snap.postGuardVerifiedAtIso as string | null,
        fetchedHeadCommit: snap.fetchedHeadCommit as string | null,
      }),
    };
  } catch {
    return { kind: 'invalid' };
  }
}

/**
 * The lane coordinates an attempt's consumers work against (plan §2.5): the
 * handoff's lane host and worktree path when a handoff is present, and the
 * attempt's own runner and worktree path otherwise. Pure; not a parser.
 */
export function laneWorktreeOf(attempt: {
  readonly worktreePath: string;
  readonly runner?: AttemptRunnerRecord | null;
  readonly handoff?: AttemptHandoffRecord | null;
}): { readonly runner: AttemptRunnerRecord | null | undefined; readonly worktreePath: string } {
  return {
    runner: attempt.handoff?.laneHost ?? attempt.runner,
    worktreePath: attempt.handoff?.laneWorktreePath ?? attempt.worktreePath,
  };
}

/** Scoped operator seat override accepted at dispatch. */
export interface AttemptSeatOverrideRecord {
  readonly model: string;
  /** The runner tool of the override's seat, when the override names one. Records without it stay valid. */
  readonly seatTool?: RunnerKind;
  readonly agent?: string;
  readonly variant?: string;
  readonly reason: string;
  readonly setBy: string;
  readonly expiresAtIso: string;
}

/** CB34: the closed set of session-ending error classes. */
export const TERMINAL_ERROR_CLASSES = [
  'provider-auth', 'rate-limit', 'payment', 'context-length', 'output-length', 'content-filter', 'network', 'aborted', 'unknown',
] as const;
export type TerminalErrorClass = (typeof TERMINAL_ERROR_CLASSES)[number];

/** CB34: the closed set of assistant finish reasons. */
export const SESSION_FINISH_REASONS = ['stop', 'tool-calls', 'length', 'content-filter', 'error', 'other'] as const;
export type SessionFinishReason = (typeof SESSION_FINISH_REASONS)[number];

/**
 * CB34: maps a provider error NAME and numeric status to the closed class. Only the name (an
 * identifier such as `ProviderAuthError` or `provider.rate-limit`) and the number are read, never a message.
 */
export function classifyTerminalError(name: unknown, status: unknown): TerminalErrorClass {
  const n = typeof name === 'string' ? name.toLowerCase().replaceAll('-', '_') : '';
  const code = typeof status === 'number' && Number.isInteger(status) ? status : null;
  if (n.includes('auth') || code === 401 || code === 403) return 'provider-auth';
  if (n.includes('ratelimit') || n.includes('rate_limit') || n.includes('quota') || code === 429) return 'rate-limit';
  if (n.includes('context') || n.includes('overflow') || code === 413) return 'context-length';
  if (n.includes('outputlength') || n.includes('output_length')) return 'output-length';
  if (n.includes('contentfilter') || n.includes('content_filter') || n.includes('safety')) return 'content-filter';
  if (n.includes('abort')) return 'aborted';
  if (n.includes('network') || n.includes('transport') || n.includes('timeout') || n.includes('connect') || n.includes('fetch') || (code !== null && code >= 502 && code <= 504)) return 'network';
  return 'unknown';
}

/** CB34: maps a finish reason string to the closed set. */
export function classifyFinishReason(finish: unknown): SessionFinishReason | null {
  if (typeof finish !== 'string' || finish === '') return null;
  const f = finish.toLowerCase();
  if (f === 'stop' || f === 'tool-calls' || f === 'length' || f === 'content-filter' || f === 'error') return f;
  if (f === 'tool_calls') return 'tool-calls';
  if (f === 'content_filter') return 'content-filter';
  return 'other';
}

/** The token total and wall time printed by agy-run when an agy lane started. */
export interface AgyRunUsageRecord {
  readonly tokensTotal: number | null;
  readonly wallSeconds: number | null;
}

/**
 * Usage measurement for one attempt's opencode session (S3). `costUsd` is
 * what opencode recorded: a free seat records 0 and an unreadable value is
 * `null`, never 0. When `source` is `'unavailable'`, every measurement field
 * is `null` and `reason` names why.
 */
export interface AttemptUsageRecord {
  readonly source: 'opencode-db' | 'opencode-api' | 'agy-run' | 'unavailable';
  readonly readAtIso: string;
  readonly sessionId: string | null;
  readonly steps: number | null;
  readonly wallSeconds: number | null;
  /**
   * The lane's run time rounded up to whole minutes (`runnerMinutesOf`).
   * Absent on usage records written before the field existed; `null` when no
   * wall time was measured.
   */
  readonly runnerMinutes?: number | null;
  readonly tokensInput: number | null;
  readonly tokensOutput: number | null;
  /** The agy-run token total; never a copy of `tokensOutput`. */
  readonly tokensTotal?: number | null;
  readonly tokensReasoning: number | null;
  readonly tokensCacheRead: number | null;
  readonly tokensCacheWrite: number | null;
  readonly costUsd: number | null;
  readonly model: string | null;
  readonly agent: string | null;
  readonly reason: string | null;
  /**
   * CB34: why the opencode session ended, as closed vocabularies only; no provider or model text is
   * ever stored. Absent on records written before the fields existed.
   */
  readonly terminalErrorClass?: TerminalErrorClass | null;
  readonly finishReason?: SessionFinishReason | null;
  /** The provider's numeric HTTP status (100 to 599) when the error carried one. */
  readonly terminalStatusCode?: number | null;
}

/** The usage record's runner-minutes value: whole minutes from `wallSeconds`. */
export function runnerMinutesOf(wallSeconds: number | null): number | null {
  if (
    wallSeconds === null ||
    typeof wallSeconds !== 'number' ||
    !Number.isFinite(wallSeconds) ||
    wallSeconds < 0 ||
    // An unsafe integer input (e.g. `MAX_SAFE_INTEGER + 1`) is refused even
    // when its ceiling would fit; fractional seconds are kept, since their
    // ceiling in whole minutes is what the contract measures.
    (Number.isInteger(wallSeconds) && !Number.isSafeInteger(wallSeconds))
  ) {
    return null;
  }
  const minutes = Math.ceil(wallSeconds / 60);
  const whole = minutes === 0 ? 0 : minutes;
  return Number.isSafeInteger(whole) ? whole : null;
}

/**
 * The seat-plan entry an attempt was bound to (S1). `model`, `tool`,
 * `variant` and `agent` copy the plan entry; what actually ran is
 * `runner`, which an operator seat override may differ from.
 */
export interface AttemptSeatSelectionRecord {
  readonly role: SeatPlanRole;
  readonly seatIndex: number;
  readonly seatId: string;
  readonly model: string;
  readonly tool: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
  /**
   * The rotation ticket the selection owned (plan §3.5.3). Absent on records
   * written before SR1b.
   */
  readonly ticket?: number;
  /**
   * The length of the available list the selection indexed. Absent on records
   * written before SR1b.
   */
  readonly availableCount?: number;
}

/**
 * One rotation counter per (project, role) (plan §3.5.3, D3). `ticket` only
 * ever increases; `revision` carries optimistic concurrency.
 */
export const SEAT_TICKET_ROLES = ['first-pass', 'fix', 'review', 'pre-merge'] as const;
export type SeatTicketRole = (typeof SEAT_TICKET_ROLES)[number];

export interface SeatTicketRecord {
  readonly version: 1;
  readonly projectId: string;
  readonly role: SeatTicketRole;
  readonly ticket: number;
  readonly revision: number;
  readonly updatedAtIso: string;
}

/** Outcomes of a seat observation recorded from outside fleet's runner (plan §3.5.5). */
export const SEAT_OBSERVATION_OUTCOMES = [
  'rate-limited',
  'payment',
  'timeout',
  'model-missing',
  'no-route',
  'empty-response',
] as const;
export type SeatObservationOutcome = (typeof SEAT_OBSERVATION_OUTCOMES)[number];

/**
 * A refusal seen on a seat that ran outside fleet's runner (plan §3.5.5).
 * Never evidence; never edits health.
 */
export interface SeatObservationRecord {
  readonly version: 1;
  readonly observationId: string;
  readonly seatId: string;
  readonly outcome: SeatObservationOutcome;
  readonly observedAtIso: string;
  readonly subject: { readonly attemptId: string } | { readonly reviewRequestId: string };
  readonly via: 'cli' | 'mcp';
}

export interface AttemptSeatPlanRefreshRecord {
  readonly refreshedAtIso: string;
  readonly fromRef: string;
  readonly toRef: string;
  readonly from: SeatPlanProps;
}

/**
 * What an attempt's lane folder is: a worktree of the project's clone, or a git repository of its own. An own
 * repository also names the commit its history is borrowed up to and the last commit the clone received from it.
 */
export type LaneFolderRecord =
  | { readonly form: 'worktree' }
  | {
      readonly form: 'own';
      /** Full commit id. It may differ from the attempt's `baseCommit`, for example after a base refresh. */
      readonly baseCommit: string;
      /** Full commit id; `null` until the clone has received a commit. */
      readonly receivedHead: string | null;
      /** A replacement of the received commit, recorded before it starts; absent when none is under way. */
      readonly replacing?: LaneReplacementRecord;
    };

/** What a replacement needs to be repeated after a crash: three full commit ids. */
export interface LaneReplacementRecord {
  /** The received commit that is replaced. */
  readonly replacedCommit: string;
  /** The rebuilt commit that takes its place. */
  readonly commit: string;
  /** The base the rebuilt commit stands on. */
  readonly newBaseCommit: string;
}

/** Serializable record of one dispatch or one fresh fix session. */
export interface AttemptRecord {
  /** Record schema version on disk (Q5a, D6); absent reads as 1. */
  readonly schemaVersion?: number;
  readonly id: string;
  readonly workOrderId: string;
  readonly kind: AttemptKind;
  readonly fixNumber: number;
  readonly priorAttemptId: string | null;
  /**
   * The 40-hex commit head a resumed fix attempt starts from; required when a fix attempt's
   * `priorAttemptId` is `null`. Leave the key out when there is no head: an own `undefined` is refused.
   */
  readonly resumedFromHead?: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly state: AttemptStateValue;
  /** Optimistic-concurrency revision; absent reads as 0 (legacy records). */
  readonly revision?: number;
  /** Revision of the dispatching save that began this dispatch; a re-dispatch sets a new one, metadata-only writes (usage) keep it. Absent on legacy records. */
  readonly dispatchRevision?: number;
  readonly outcome: AttemptOutcomeValue | null;
  readonly briefDigest: string | null;
  readonly briefPackagePath: string | null;
  readonly sessionId: string | null;
  readonly completionReceipt: CommandCompletionReceipt | null;
  readonly artifacts: CollectedAttemptArtifacts | null;
  readonly runner?: AttemptRunnerRecord | null;
  readonly seatOverride?: AttemptSeatOverrideRecord | null;
  /**
   * Usage of the attempt's opencode session (S3), read from opencode's own
   * database on the recorded runner host. Absent on records written before
   * S3 means "not measured", which is not the same as `source:
   * 'unavailable'`.
   */
  readonly usage?: AttemptUsageRecord | null;
  /**
   * The agy-run token total and wall time printed when the lane started, kept
   * so a later usage read does not need the runner. Absent means not recorded.
   */
  readonly agyRunUsage?: AgyRunUsageRecord | null;
  /** The lane-host guard checks of the latest dispatch, in call order. Absent means none were reported. */
  readonly agyGuardChecks?: readonly AgyGuardCheckRecord[];
  /**
   * Why the attempt stopped (S1). Absent on records written before the
   * field existed; `stopReasonOf` reads that as `unknown`.
   */
  readonly stopReason?: StopReasonValue;
  /** The frozen seat plan of the attempt's lane (S1); absent means no plan (D1). */
  readonly seatPlan?: SeatPlanProps | null;
  /**
   * Set when an operator refreshed the plan's remaining seats: `seatPlan` then holds the refreshed
   * plan, `from` the earliest plan it replaced, `fromRef` and `toRef` their digests (64 hex).
   * Absent means never refreshed.
   */
  readonly seatPlanRefresh?: AttemptSeatPlanRefreshRecord | null;
  /** The plan entry this attempt was bound to (S1); absent when there is no plan. */
  readonly seatSelection?: AttemptSeatSelectionRecord | null;
  readonly reviewerSeat?: string | null;
  /**
   * the time limit, in seconds, dispatch started the session with (SEC-5c);
   * absent on records written before it was recorded, and when the dispatch
   * carried no positive safe-integer limit.
   */
  readonly dispatchedTimeLimitSeconds?: number;
  /**
   * SN2: the clean strict-descendant head this dispatch adopted (a commit the
   * lane made on top of the expected checkout, scanned commit by commit before
   * adoption). Collection treats it as the expected head, so uncommitted
   * output left after the adoption is normalised through the SN1 scan path.
   * Absent when the dispatch adopted nothing; a re-dispatch clears it.
   */
  readonly adoptedHeadCommit?: string;
  /**
   * Owner decision references the product froze into the brief package, read
   * from that frozen package at dispatch and never from a worktree file at
   * acceptance time. An absent field on records written before dispatch
   * recorded it is read as unknown, which blocks acceptance; it is not an empty
   * list and never a caller-supplied one.
   */
  readonly ownerDecisionReferences?: readonly string[];
  /** The role this attempt played in an additive fan-out plan; absent means fan-out was off. */
  readonly fanOutRole?: AttemptFanOutRole;
  /** The branch this fan-out attempt used; present only with a declared fan-out role. */
  readonly fanOutBranch?: string;
  /**
   * The branch handoff of one agy attempt (plan §2.5): the canonical
   * `opencode` lane-host coordinates, the lane worktree path, the relay bare
   * clone path, the expected parent commit, the two guard timestamps and the
   * fetched head. `null` on attempts that ran without a handoff; absent on
   * records written before the field existed. Both stay valid.
   */
  readonly handoff?: AttemptHandoffRecord | null;
  /** What the lane folder at `worktreePath` is, fixed when the attempt is recorded. Absent means a worktree. */
  readonly laneFolder?: LaneFolderRecord;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

/**
 * The record's own resumed head, whatever it holds, or undefined when the
 * record carries none. An inherited key is not a head.
 */
export function resumedHeadOf(record: AttemptRecord): unknown {
  return Object.hasOwn(record, 'resumedFromHead') ? record.resumedFromHead : undefined;
}

/** The form of the attempt's lane folder; an absent field means a worktree. */
export function laneFolderFormOf(record: Pick<AttemptRecord, 'laneFolder'>): LaneFolderRecord['form'] {
  return record.laneFolder === undefined ? 'worktree' : record.laneFolder.form;
}

/** The lane folder field of an attempt that works on in the same folder; empty when the source has none. */
export function inheritedLaneFolder(source: Pick<AttemptRecord, 'laneFolder'>): Pick<AttemptRecord, 'laneFolder'> {
  return source.laneFolder === undefined ? {} : { laneFolder: source.laneFolder };
}

/** One physical slot held for one attempt until the attempt ends. */
export interface CapacityReservationRecord {
  /** Record schema version on disk (Q5a, D6); absent reads as 1. */
  readonly schemaVersion?: number;
  readonly id: string;
  readonly attemptId: string;
  readonly hostId: string;
  readonly slotIndex: number;
  readonly held: boolean;
  /**
   * The seat tool the reservation was made for. Records persisted before
   * this field existed are read with `null`; it is never defaulted to a
   * declared kind.
   */
  readonly seatTool: RunnerKind | null;
  /**
   * The lane-runner host the capacity is reserved on (H9a1). Records
   * persisted before these fields existed are read with all of them
   * `null`; a `null` hostName is never defaulted to the current
   * installation's lane-runner host.
   */
  readonly hostName?: string | null;
  readonly hostKind?: RunnerKind | null;
  readonly transport?: 'local' | 'ssh' | null;
  readonly sshAlias?: string | null;
  readonly port?: number | null;
  /**
   * The worktree path the reservation claims (H9a2). Records persisted
   * before the field existed read with `null`; a `null` path never blocks a
   * busy-worktree check.
   */
  readonly worktreePath?: string | null;
  /**
   * The work order the reservation was made for (CG2). Records persisted
   * before the field existed read as absent, and absent still fails closed
   * in admission: the attempt's own record is the other source.
   */
  readonly workOrderId?: string | null;
  readonly reservedAtIso: string;
  readonly releasedAtIso: string | null;
}

/**
 * The pull request a forge action produced or acted on, typed so merge and PR
 * producers never parse free-text `detail` fields. Permitted only on `forge`
 * journal entries.
 */
export interface ActionJournalPullRequestRef {
  readonly repository: string;
  readonly number: number;
}

/** Journal entry: intent is durable before the subprocess runs. */
export interface ActionJournalEntryRecord {
  /** Record schema version on disk (Q5a, D6); absent reads as 1. */
  readonly schemaVersion?: number;
  readonly id: string;
  readonly attemptId: string;
  readonly workOrderId: string;
  // The pull-runner lease store records lease intent and result under this action; it never means dispatch, gate, merge or any other action.
  readonly action: 'dispatch' | 'reconcile' | 'stop' | 'collect' | 'forge' | 'accept' | 'release-held' | 'job-lease' | 'work-order-expired' | 'capacity-change';
  readonly baseCommit: string;
  readonly recordedAtIso: string;
  readonly status: 'intent-recorded' | 'completed' | 'ambiguous' | 'uncertain' | 'refused';
  readonly sessionId: string | null;
  readonly detail: string | null;
  /** The typed stop reason of a refused or ended action (S1); absent on other entries. */
  readonly stopReason?: StopReasonValue;
  /**
   * Session ids seen running in the worktree when this entry was written;
   * evidence only, never proof of ownership.
   */
  readonly observedSessionIds?: readonly string[];
  /** The lane-host guard checks of the start this entry records, in call order; absent when none were reported. */
  readonly agyGuardChecks?: readonly AgyGuardCheckRecord[];
  /**
   * Who authorised a forge action (auto-merge plan A8): `policy:autoMerge@<rev>` or
   * `policy:conductor@<rev>` for a policy grant. Absent means an owner grant.
   */
  readonly authorizedBy?: string;
  /**
   * The pull request the forge action produced or acted on (WB5b), typed so
   * merge and PR producers never parse free-text `detail`. Present only on
   * `forge` entries.
   */
  readonly pullRequest?: ActionJournalPullRequestRef;
}

/** The exact own keys a typed journal pull-request reference may carry. */
const JOURNAL_PULL_REQUEST_KEYS: ReadonlySet<string> = new Set(['repository', 'number']);

/** The upper bound of a pull-request number, shared with the merge record's bound. */
const MAX_JOURNAL_PULL_REQUEST_NUMBER = 999_999_999;

export type JournalPullRequestRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'valid'; readonly ref: ActionJournalPullRequestRef }
  | { readonly kind: 'invalid' };

/**
 * Read the optional typed `pullRequest` field of an action-journal entry.
 * Absent stays absent; a value on a non-`forge` entry, any non-plain shape, a
 * getter, an extra or missing key, a malformed repository or number, or an
 * out-of-range number is `invalid` — never a throw, never a getter invocation.
 */
export function readJournalPullRequestRef(
  action: ActionJournalEntryRecord['action'],
  value: unknown,
): JournalPullRequestRead {
  if (value === undefined) {
    return { kind: 'absent' };
  }
  if (action !== 'forge') {
    return { kind: 'invalid' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'invalid' };
  }
  // A Proxy may sabotage any of these meta-operations with a throwing trap;
  // each failure is an `invalid` read, never an escaping throw.
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value);
  } catch {
    return { kind: 'invalid' };
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return { kind: 'invalid' };
  }
  let keys: readonly (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return { kind: 'invalid' };
  }
  if (keys.length !== JOURNAL_PULL_REQUEST_KEYS.size) {
    return { kind: 'invalid' };
  }
  // Values are copied through their own descriptors, so no getter ever runs.
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string' || !JOURNAL_PULL_REQUEST_KEYS.has(key)) {
      return { kind: 'invalid' };
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return { kind: 'invalid' };
    }
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
      return { kind: 'invalid' };
    }
    copy[key] = descriptor.value;
  }
  if (pullRequestRefError('pullRequest', copy) !== null) {
    return { kind: 'invalid' };
  }
  const number = copy.number;
  if (!Number.isSafeInteger(number) || (number as number) > MAX_JOURNAL_PULL_REQUEST_NUMBER) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'valid',
    ref: Object.freeze({ repository: copy.repository as string, number: number as number }),
  };
}

/**
 * The gate job key of one gate evaluation: `<attemptId>:<headSha>` for gate run 0, and
 * `<attemptId>:<headSha>/g<N>` for gate run N >= 1. The detached gate jobs are named from its hash, so the
 * acceptance use case and the invariant sentinel must derive it from this one function.
 */
export function gateJobKey(attemptId: string, candidateHeadSha: string, gateRun: number): string {
  return gateRun === 0 ? `${attemptId}:${candidateHeadSha}` : `${attemptId}:${candidateHeadSha}/g${gateRun}`;
}

/** The accept entry recording that the one re-run of a head's slow gate was started. It names no gate job. */
export function secondRunClaimEntryId(attemptId: string, headSha: string): string {
  return `${attemptId}:accept:second-run:${headSha}`;
}

/** The accept entry recording that a head passed only on that re-run. It names no gate job. */
export function secondRunPassEntryId(attemptId: string, headSha: string): string {
  return `${attemptId}:accept:second-run-pass:${headSha}`;
}

/** True only for exactly one of the two second-run markers of this attempt, with a whole commit id. */
export function isSecondRunMarkerEntryId(id: string, attemptId: string): boolean {
  const head = id.slice(id.lastIndexOf(':') + 1);
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)
    && (id === secondRunClaimEntryId(attemptId, head) || id === secondRunPassEntryId(attemptId, head));
}
