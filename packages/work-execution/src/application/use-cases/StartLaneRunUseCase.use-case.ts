// Implemented for lane K7-5b (owner decision K7-D7, "Start reserves first").
/**
 * StartLaneRunUseCase: start a lane run in the owner's order — (1) reserve
 * capacity for the first attempt (global cap and package-busy first, then
 * the reserve, which chooses host and worktree path), (2) prepare the run's
 * worktree at the reserved path, (3) prepare and place the brief there,
 * (4) record the first attempt `intent-recorded`, (5) record the run. It
 * runs no model and dispatches nothing.
 *
 * Crash and refusal table (every row is tested in
 * `__tests__/start-lane-run.test.ts`):
 *
 * | Stopped after | What exists | A retry with the same ids | `abandonStart` | The reaper (K10/K11) |
 * |---|---|---|---|---|
 * | 1 reserve | a held reservation, its attempt absent | reuses the reservation, then 2–5 | releases it | `leaked-slot`, **report only** (§3.9.2: an absent attempt is never released by the reaper) |
 * | 2 worktree | + the worktree on `fleet/<runId>` at the base | `already-prepared`, then 3–5 | releases the reservation; the worktree stays | as above; the worktree is not removed (D15) |
 * | 3 brief | + the brief files in the worktree | prepares and places again (overwrite), then 4–5 | as above | as above |
 * | 3r brief rejected (`brief-rejected`, `brief-acceptance-spec-shell`) | the worktree, a `start-incomplete` fact | re-reserves (no held reservation is found), prepares again, then 4–5 | `none-held` | nothing leaked |
 * | 4 attempt | + the `intent-recorded` attempt | keeps or updates the attempt, then 5 | cancels the attempt record-only, which releases the reservation | a prepared attempt no run names: reported; never dispatched (no run) |
 * | 4a attempt, past `intent-recorded`, no run | + the attempt in a later state | `attempt-differs` | releases the reservation if the state is one of `CAPACITY_RELEASE_STATES`; otherwise `refused attempt-not-prepared`, nothing released (stop the attempt first) | — |
 * | 5 run | the run | `started` | `refused run-exists` | — |
 *
 * Which releases a held reservation with no run: start's own retry (it
 * completes the run), `abandonStart` (it releases, unless the attempt may still
 * run: row 4a), or, for a rejected brief
 * only, the rejection itself. The reaper never
 * does: with this order a held reservation with an absent attempt is
 * exactly a start in progress, which the reaper cannot tell from a crashed
 * one. The prepare notes D7 are K6's and are not placed here.
 *
 * A lane folder that is a git repository of its own (`recorded-own-lane.ts`) has the same steps with the attempt
 * recorded first: 1 reserve, 2a the `intent-recorded` attempt with the folder's form and base and without a brief,
 * 2b the folder, 3 the brief, 4 the brief's digest and path on the attempt, 5 the run.
 *
 * | Stopped after | What exists | A retry with the same ids | `abandonStart` |
 * |---|---|---|---|
 * | 1 reserve | a held reservation | reads the path: nothing there, so the setting decides | releases it |
 * | 2a attempt | + the attempt, form `own` | the record decides: makes the folder, then 3-5 | cancels the attempt, which releases the reservation |
 * | 2b folder | + the folder on `fleet/<runId>` at the base | finds it as it was made, then 3-5 | as above; the folder stays |
 * | 3 brief, 4 attempt | + the brief files | as above; the brief is placed again | as above |
 */

import {
  LANE_RUN_ID_PATTERN,
  LANE_RUN_MAX_ROUND,
  parseLaneRunFixRoundLimit,
  resumedRunIdFromBranch,
} from '../../domain/lane-run-records.js';
import type { LaneRunFixRoundLimit, LaneRunRecord, LaneRunTier } from '../../domain/lane-run-records.js';
import { laneRunStartResumeKey, parseLaneRunKey } from '../../domain/lane-run-keys.js';
import { DEFAULT_BASE_BRANCH, parseBaseBranch } from '../../domain/base-branch.js';
import type { BaseBranchValue } from '../../domain/base-branch.js';
import { isConductorHalted } from '../../domain/conductor-halt.js';
import { CAPACITY_RELEASE_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { SeatHistoryEntry } from '../../domain/seat-selection.js';
import {
  FREE_SEATS_NOT_ALLOWED_REASON,
  seatPlanFromCatalog,
  seatPlanNamesCatalogueSeats,
  selectSeat,
  seatMatchesAssignment,
  seatSelectionRecord,
} from '../../domain/seat-selection.js';
import { makeOwnLane, startLaneFormOf, type StartOwnLanePort } from './recorded-own-lane.js';
import { withinBudget } from './budget-preference.js';
import type { BudgetRestingResolver } from './budget-preference.js';
import { SeatBarUnreadableError } from './free-seat-eligibility.js';
import type { FreeSeatBarResolver, SeatBarRole } from './free-seat-eligibility.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import { isCalendarDateTime, readBoundedDenseArray } from '../../domain/plain-record-reads.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import {
  ATTEMPT_ID_PATTERN,
  startIncompleteReasonCode,
  type StartIncompleteReasonCode,
} from '../../domain/start-incomplete-fact.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { AttemptStateValue } from '../../domain/value-objects/AttemptState.vo.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import type { SeatPlanProps, SeatPlanSeat } from '../../domain/value-objects/SeatPlan.vo.js';
import { WorkOrderState } from '../../domain/value-objects/WorkOrderState.vo.js';
import type { AttemptRecord, AttemptRunnerRecord, CapacityReservationRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type {
  AbandonStartRequest,
  AbandonStartResult,
  StartLaneRunPort,
  StartLaneRunRefusal,
  StartLaneRunRequest,
  StartLaneRunResult,
  StartLaneRunResumeRequest,
  StartLaneRunStep,
} from '../ports/in/StartLaneRunPort.in-port.js';
import { listOwnStringKeys, readOwnStringDataProperties, snapshotPlainData } from '@fleet/shared';
import { composeOperatorHandoverBrief } from '../../domain/lane-run-handover.js';
import {
  computeStartResumeRequestDigest,
  decideStartResumeJournalState,
  findOpenStartResumeKeysForRun,
  hasReservedKey,
  readStartLaneRunResumeRequest,
} from './start-lane-run-resume-guard.js';
import type {
  StartResumeJournalDecision,
  StartResumeRequestDigest,
} from './start-lane-run-resume-guard.js';
import type { CancelPreparedAttemptPort } from '../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { CommitSeatSelectionPort } from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type {
  PreparedBriefPackage,
  PrepareBriefPackagePort,
  PrepareBriefPackageRequest,
} from '../ports/in/PrepareBriefPackagePort.in-port.js';
import type { BaseCiState } from '../../domain/base-branch-ci.js';
import { applyCiGateParity, isPlatformRepository } from '../../domain/ci-gate-parity.js';
import type { LaneRunFirstReservationResult } from '../ports/out/LaneRunStartCapacityPort.out-port.js';
import type { ProjectHostScope } from '../../domain/project-host-scope.js';
import type { PrepareBriefPackageUseCaseRequest } from './PrepareBriefPackageUseCase.use-case.js';
import { validateStaticBriefRequest } from './PrepareBriefPackageUseCase.use-case.js';
import { isAcceptanceSpecShellError } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRepositoryTarget } from '../ports/out/LaneRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import { CRASHED_START_GRACE_MINUTES } from '../ports/in/InspectLaneRunsPort.in-port.js';
import type { LaneRunJournalAppendResult, LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  CheckoutExistingBranchWorktreeResult,
  ResolveBaseTipRequest,
  ResolveBaseTipResult,
  WorkspacePort,
} from '../ports/out/WorkspacePort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';
import type {
  LaneRunStartCapacityPort,
} from '../ports/out/LaneRunStartCapacityPort.out-port.js';

export interface StartLaneRunDependencies {
  /**
   * `types.isProxy`, injected: a Proxy answer from the capacity port is refused before any trap can run.
   * Required; a caller that leaves it out at run time has every capacity answer's fields refused.
   */
  readonly isProxy: (value: unknown) => boolean;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly profileRead: ProjectProfileReadPort;
  /** The conductor's halt marker; read before any write or external action. */
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  readonly capacity: LaneRunStartCapacityPort;
  readonly executionJournal: Pick<
    ExecutionJournalPort,
    'listActiveReservations' | 'refreshCapacityReservationIfHeld' | 'releaseCapacityReservation' | 'appendStartIncomplete'
  >;
  readonly workspace: Pick<WorkspacePort, 'prepareLaneWorktree' | 'resolveBaseTip'> &
    Partial<Pick<WorkspacePort, 'checkoutExistingBranchWorktree'>>;
  readonly prepareBrief: PrepareBriefPackagePort;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get' | 'create' | 'list'>;
  /** `append`, `listForKey` and `newEntryId` let a start that gave up on a closed work order mark its run stopped, and `abandonStart` close open `start-resume` intents; absent, the start is recorded incomplete instead and an abandon skips the close. */
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'> &
    Partial<Pick<LaneRunJournalPort, 'append' | 'listForKey'>>;
  readonly newEntryId?: () => string;
  /** `policy.conductor.reviewFixRounds`; absent keeps `LANE_RUN_MAX_ROUND` for both tiers. */
  readonly reviewFixRounds?: { readonly tier1: number; readonly tier2: number };
  readonly cancelPreparedAttempt: CancelPreparedAttemptPort;
  readonly computeDigest: (content: string) => string;
  /**
   * CB17: the free seat ids the work order's project may not use; the fixed first-pass seat skips
   * them. Absent: nothing is barred here (the rotation commit and the dispatch check still guard).
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
  /**
   * The seats over their daily request budget. Soft: a start that takes no rotation ticket passes
   * over them while another allowed seat exists. Absent: no seat is rested for budget.
   */
  readonly budgetResting?: BudgetRestingResolver;
  /**
   * The hosts a seat must not start on when it is reserved afresh.
   * Asked in `reserveAfresh` only, so a reservation that is already held asks
   * nothing. Absent, a throw, or an answer that is empty: no host is avoided,
   * and the request carries no `avoidHosts` — the choice is as before.
   */
  readonly avoidHostsFor?: (seat: { readonly model: string; readonly tool?: string }) => Promise<readonly string[]>;
  /** A role's chain and the seats of it the installation has turned off at `nowIso`. */
  readonly turnedOffSeats?: (
    role: SeatBarRole,
    nowIso: string,
  ) => { readonly chain: readonly string[]; readonly off: readonly string[]; readonly unreadable?: true };
  /**
   * CB17: the installation's seat catalogue. When wired and it holds seats, every start path checks
   * that the request plan's implementer seats are the catalogue's own (id, tool, model) before any
   * reserve; an unreadable catalogue refuses. Absent, or an installation with no catalogue: not checked.
   */
  readonly seatCatalog?: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  /**
   * The state of the required checks on a base branch's head (`policy.dispatch.holdOnRedBase`): `red` holds a new
   * start as `no-capacity`. Absent: no start is held.
   */
  readonly baseBranchCi?: (request: { readonly repository: string; readonly baseBranch: string }) => Promise<BaseCiState>;
  /**
   * First-pass seat rotation (installation `policy.seats.rotate` names `first-pass`).
   * Absent, or `enabled` false: every start takes seat 0, as before. When enabled, a Tier 1
   * start takes its seat from the commit (one rotation ticket); a Tier 2 start never does and
   * stays on seat 0 of the plan.
   */
  readonly firstPassRotation?: {
    readonly enabled: boolean;
    readonly commit: Pick<CommitSeatSelectionPort, 'commitSeatSelection'>;
  };
  /**
   * Salvage-resume switch, off by default: absent, or `enabled` not exactly
   * `true`, every resume start is refused `invalid-request` before any journal
   * read, repository call or store write.
   */
  readonly salvageResume?: { readonly enabled: boolean };
  /**
   * `policy.conductor.laneRepository`; absent means `worktree`. Read only while the start has no saved attempt: from
   * then on the attempt's record names the form of the folder.
   */
  readonly laneRepository?: 'worktree' | 'own';
  /** Makes a lane's own repository. Without it a new start that asks for one is refused. */
  readonly laneRepositoryPort?: StartOwnLanePort;
}

/** `attempt-` followed by a short, key-safe id; a ULID in production. */
export { ATTEMPT_ID_PATTERN } from '../../domain/start-incomplete-fact.js';

/**
 * The attempt's frozen base commit (CB-D2): 40 lowercase hex. The
 * application layer may not import the infrastructure `BASE_COMMIT_PATTERN`;
 * a matching base commit is the re-resolved tip of a retried start, so the
 * forge tip is not asked for again.
 */
const ATTEMPT_BASE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** The run's worktree branch (K7-5b default under K7-D7): `fleet/<runId>`. */
function branchForRun(runId: string): string {
  return 'fleet/' + runId;
}

/** The fixed reason codes an `incomplete` may carry, never a host's text. */
export type StartLaneRunIncompleteReason = StartIncompleteReasonCode;

const WORKTREE_REFUSAL_REASONS: Record<string, StartLaneRunIncompleteReason> = {
  'path-exists-other': 'worktree-path-exists-other',
  'branch-exists-other': 'worktree-branch-exists-other',
  'git-refused': 'worktree-git-refused',
  'invalid-request': 'worktree-unknown',
  'clone-config-untrusted': 'worktree-clone-config-untrusted',
};

/** The 16 start-resume ordinals, 0 to 15, pre-read before the state decision. */
const START_RESUME_ORDINAL_COUNT = 16;

/** A refusal reason with the already-masked key names (at most 16) after the closed code. */
function withMaskedKeys(code: string, keys: readonly string[]): string {
  return keys.length === 0 ? code : `${code}: ${keys.slice(0, 16).join(', ')}`;
}

/**
 * The recorded host of one reservation (KF-8): the ssh alias decides the
 * transport, so an ssh host records its alias on `host` and a local host
 * records `null`; agy runs no port (D7).
 */
function recordedHostOf(reservation: {
  readonly hostKind: 'opencode' | 'agy';
  readonly hostName: string;
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
}): AttemptRunnerRecord {
  return {
    kind: reservation.hostKind,
    hostName: reservation.hostName,
    host: reservation.transport === 'ssh' ? reservation.sshAlias : null,
    remotePort: reservation.hostKind === 'agy' ? null : reservation.port,
    agent: null,
    model: null,
    variant: null,
  };
}

/** Upper bound on the brief-rejection detail carried into the result string. */
const BRIEF_REASON_DETAIL_MAX_CHARS = 200;

function incomplete(
  runId: string,
  attemptId: string,
  step: StartLaneRunStep,
  reason: StartLaneRunIncompleteReason | string,
): StartLaneRunResult {
  return { outcome: 'incomplete', runId, attemptId, step, reason };
}

/**
 * The `incomplete` result a brief refusal maps to, both for the pre-reserve
 * static check (RB4) and for the prepare's own rejection: the class stays
 * the prefix so callers matching on it keep working, and the prepare's
 * reason follows it, flattened and bounded. The prepare's reasons are
 * authored messages ('worktreePath is required', 'acceptanceChecks must be
 * distinct names'), never matched text: the secret scan reports rule names
 * only. Even so this is bounded before it joins a result string — a reason
 * that embeds a nested error message is the one case that could carry
 * caller input, and an unbounded newline-carrying string in a one-line CLI
 * result is a readability problem at best.
 */
function briefRejectionResult(
  request: StartLaneRunRequest,
  reason: string,
  reasonClass: 'acceptance-spec-shell' | undefined,
): Extract<StartLaneRunResult, { outcome: 'incomplete' }> {
  const briefClass =
    reasonClass === 'acceptance-spec-shell' ? 'brief-acceptance-spec-shell' : 'brief-rejected';
  // A port may answer `rejected` with a reason that is not a string; that
  // yields the bare class, never a throw (O(1) type check, then the bounded
  // flatten below).
  const detail =
    typeof reason === 'string'
      ? reason.replace(/\s+/gu, ' ').trim().slice(0, BRIEF_REASON_DETAIL_MAX_CHARS)
      : '';
  return {
    outcome: 'incomplete',
    runId: request.runId,
    attemptId: request.attemptId,
    step: 'brief',
    reason: detail === '' ? briefClass : `${briefClass}: ${detail}`,
  };
}

/** Non-terminal journal states of the runs the scan saw, excluding `excludeRunId`. */
async function activeJournalStatesOf(
  runs: readonly LaneRunRecord[],
  runJournal: StartLaneRunDependencies['runJournal'],
  excludeRunId: string,
): Promise<readonly { readonly runId: string; readonly state: LaneRunStateValue }[]> {
  const considered = runs.filter((run) => run.runId !== excludeRunId);
  const entriesByRun = await journalsForRuns(
    runJournal,
    considered.map((run) => run.runId),
  );
  return considered.map((run) => ({
    runId: run.runId,
    state: laneRunJournalState(entriesByRun.get(run.runId) ?? [], run.runId),
  }));
}

function isTerminalRunState(state: LaneRunStateValue): boolean {
  return (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
}

function attemptShapeError(request: StartLaneRunRequest): StartLaneRunRefusal | null {
  if (!LANE_RUN_ID_PATTERN.test(request.runId)) {
    return 'invalid-request';
  }
  if (typeof request.attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(request.attemptId)) {
    return 'invalid-request';
  }
  if (request.tier !== 1 && request.tier !== 2) {
    return 'invalid-request';
  }
  if (
    typeof request.runPolicyRevision !== 'string' ||
    request.runPolicyRevision.trim().length === 0
  ) {
    return 'invalid-request';
  }
  const brief: unknown = request.brief;
  if (typeof brief !== 'object' || brief === null || Array.isArray(brief)) {
    return 'invalid-request';
  }
  const workOrderId = (brief as { workOrderId?: unknown }).workOrderId;
  if (typeof workOrderId !== 'string' || workOrderId.trim().length === 0) {
    return 'invalid-request';
  }
  if (typeof request.nowIso !== 'string' || !isCalendarDateTime(request.nowIso)) {
    return 'invalid-request';
  }
  return null;
}

/** The fields an `abandonStart` request carries, read from its snapshot. */
interface AbandonRequestFields {
  readonly runId: string;
  readonly attemptId: string;
  readonly nowIso: string;
}

/** Whether a snapshot value is the non-array plain object `abandonStart` reads. */
function isPlainAbandonSnapshot(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `abandonStart` fields from the already-read snapshot: the same shapes
 * the direct read enforced, now on frozen plain data. Null when any field is
 * wrong; never throws.
 */
function abandonRequestOf(snapshot: Record<string, unknown>): AbandonRequestFields | null {
  const keys = Object.keys(snapshot);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(snapshot, 'runId') ||
    !Object.hasOwn(snapshot, 'attemptId') ||
    !Object.hasOwn(snapshot, 'nowIso') ||
    typeof snapshot.runId !== 'string' ||
    !LANE_RUN_ID_PATTERN.test(snapshot.runId) ||
    typeof snapshot.attemptId !== 'string' ||
    snapshot.attemptId.trim().length === 0 ||
    typeof snapshot.nowIso !== 'string' ||
    !isCalendarDateTime(snapshot.nowIso)
  ) {
    return null;
  }
  return { runId: snapshot.runId, attemptId: snapshot.attemptId, nowIso: snapshot.nowIso };
}

/**
 * The placement keys a brief never carries from its caller: the use case and
 * the prepare step own them, so a resume brief carrying any of them could
 * override the seat tool or inject placement fields the caller must not set.
 */
const START_RESUME_BRIEF_STRAY_KEYS: readonly string[] = [
  'runnerTool',
  'seatRole',
  'worktreePath',
  'attemptId',
  'handWrittenBriefPath',
  'recordedHost',
  'ciGateParity',
];

/** A resumed attempt continues from a SHA-1 head: 40 lowercase hex, never 64. */
const RESUME_HEAD_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Whether the resume brief carries a placement key only the use case may set.
 * Reads own keys only; the frozen snapshot makes them plain.
 */
function briefCarriesStrayKey(brief: unknown): boolean {
  if (typeof brief !== 'object' || brief === null) {
    return false;
  }
  return START_RESUME_BRIEF_STRAY_KEYS.some((key) => Object.hasOwn(brief, key));
}

/** The refusal a composer refusal reason maps to. */
function handoverRefusalOf(
  reason: 'handover-unreadable' | 'handover-secret-shaped' | 'brief-rejected',
): StartLaneRunRefusal {
  if (reason === 'handover-secret-shaped') {
    return 'handover-secret-shaped';
  }
  return reason === 'brief-rejected' ? 'invalid-request' : 'handover-unreadable';
}

export interface ValidatedResumeEntry {
  /** The frozen request the whole resumed start reads; never the raw input again. */
  readonly request: StartLaneRunRequest;
  /** The frozen branch, head and handover of the resume. */
  readonly resume: StartLaneRunResumeRequest;
  /** The composed fenced handover brief the resumed attempt starts from. */
  readonly handoverBrief: string;
}

type ResumeEntryValidation =
  | { readonly ok: true; readonly value: ValidatedResumeEntry }
  | { readonly ok: false; readonly result: StartLaneRunResult };

const INVALID_START_RESULT: StartLaneRunResult = { outcome: 'refused', reason: 'invalid-request' };

/**
 * Bounds of the one read of a normal start. Both lie far above any real brief,
 * whose own limits are checked later with their own reasons: they only end a
 * cyclic or endlessly shared structure.
 */
const NORMAL_START_MAX_DEPTH = 64;
const NORMAL_START_MAX_NODES = 200_000;

interface NormalStartRead {
  readonly isProxy: (value: unknown) => boolean;
  nodes: number;
}

/** What `copyNormalStartValue` answers for a value that cannot be read as plain data. */
const UNREADABLE = Symbol('unreadable');

/**
 * A plain copy of a normal-start request, read once: the checks and every
 * later step see the same values, and no getter or Proxy trap ever runs. Only
 * a Proxy, an accessor, a hidden field, a sparse array and an object that is
 * not a plain record are unreadable. An explicit `undefined` field, a number,
 * text of any length and an unknown field are copied as they are, so the
 * checks behind this read answer for them as they always did.
 */
function copyNormalStartValue(value: unknown, read: NormalStartRead, depth: number): unknown {
  read.nodes += 1;
  if (read.nodes > NORMAL_START_MAX_NODES || depth > NORMAL_START_MAX_DEPTH) {
    return UNREADABLE;
  }
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return value;
  }
  if (read.isProxy(value) !== false) {
    return UNREADABLE;
  }
  if (typeof value === 'function') {
    return value;
  }
  return Array.isArray(value)
    ? copyNormalStartArray(value, read, depth)
    : copyNormalStartRecord(value, read, depth);
}

function copyNormalStartArray(value: unknown, read: NormalStartRead, depth: number): unknown {
  const dense = readBoundedDenseArray(value, NORMAL_START_MAX_NODES);
  if (dense === null) {
    return UNREADABLE;
  }
  const out: unknown[] = [];
  for (const item of dense.array) {
    const child = copyNormalStartValue(item, read, depth + 1);
    if (child === UNREADABLE) {
      return UNREADABLE;
    }
    out.push(child);
  }
  return out;
}

function copyNormalStartRecord(value: object, read: NormalStartRead, depth: number): unknown {
  const keys = isPlainRecordObject(value) ? listOwnStringKeys(value) : null;
  const fields = keys === null ? null : readOwnStringDataProperties(value, keys);
  if (keys === null || fields === null || !fields.ok) {
    return UNREADABLE;
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const field = fields.properties[key];
    const child = field?.enumerable === true ? copyNormalStartValue(field.value, read, depth + 1) : UNREADABLE;
    if (child === UNREADABLE) {
      return UNREADABLE;
    }
    // `defineProperty` keeps a `__proto__` field an own field of the copy.
    Object.defineProperty(out, key, { value: child, writable: true, enumerable: true, configurable: true });
  }
  return out;
}

/**
 * The validated resume-entry boundary of a salvage-resume start: the switch
 * gate first (nothing is read or written while the feature is off), then the
 * one raw read through `readStartLaneRunResumeRequest`, the request shape,
 * the brief's placement keys, the exact SHA-1 head, and the composed fenced
 * handover. Pure reads; every refusal is a typed result, never a throw.
 */
export function validateResumeEntry(
  requested: unknown,
  deps: StartLaneRunDependencies,
): ResumeEntryValidation {
  if (deps.salvageResume?.enabled !== true) {
    return { ok: false, result: INVALID_START_RESULT };
  }
  const read = readStartLaneRunResumeRequest(requested, deps.isProxy);
  if (!read.ok) {
    return { ok: false, result: { outcome: 'refused', reason: read.reason } };
  }
  const shapeError = attemptShapeError(read.request);
  if (shapeError !== null) {
    return { ok: false, result: { outcome: 'refused', reason: shapeError } };
  }
  if (briefCarriesStrayKey(read.request.brief)) {
    return { ok: false, result: INVALID_START_RESULT };
  }
  if (typeof read.resume.fromHead !== 'string' || !RESUME_HEAD_PATTERN.test(read.resume.fromHead)) {
    return { ok: false, result: INVALID_START_RESULT };
  }
  const composed = composeOperatorHandoverBrief(
    { handoverMarkdown: read.handoverMarkdown, originalBrief: read.request.brief.proseMarkdown },
    deps.isProxy,
  );
  if (!composed.ok) {
    return { ok: false, result: { outcome: 'refused', reason: handoverRefusalOf(composed.reason) } };
  }
  return {
    ok: true,
    value: { request: read.request, resume: read.resume, handoverBrief: composed.text },
  };
}

/** The lane's history is empty on a first pass: selection starts at seat 0. */
function firstPassSeatOf(
  plan: SeatPlan,
  ineligibleSeatIds: readonly string[],
): { readonly ok: true; readonly seatIndex: number } | { readonly ok: false; readonly freeBarred: boolean } {
  const selection = selectSeat({
    plan,
    role: 'first-pass',
    history: [] as readonly SeatHistoryEntry[],
    ineligibleSeatIds,
  });
  return selection.ok
    ? { ok: true, seatIndex: selection.seatIndex }
    : { ok: false, freeBarred: selection.reason === FREE_SEATS_NOT_ALLOWED_REASON };
}

/**
 * The base branch a stored work order declares (RP1c): `main` when its own
 * `baseBranch` is absent or `undefined` (an inherited value counts as absent),
 * the parsed `main` or `chain/<name>` when it parses, and `null` for anything
 * else: a wrong primitive, an over-long or mis-cased name, an own accessor
 * (never invoked) or a read that throws. Never coerced to `main`. Cost: one
 * own-descriptor read plus the length-bounded match in `parseBaseBranch`.
 */
function resolveDeclaredWorkOrderBaseBranch(workOrder: WorkOrderRecord): BaseBranchValue | null {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(workOrder, 'baseBranch');
    if (descriptor === undefined) {
      return DEFAULT_BASE_BRANCH;
    }
    if (!('value' in descriptor)) {
      return null;
    }
    if (descriptor.value === undefined) {
      return DEFAULT_BASE_BRANCH;
    }
    return parseBaseBranch(descriptor.value) ?? null;
  } catch {
    return null;
  }
}

/** An own data property, read through its descriptor; a getter, a missing key or a throwing trap reads as `undefined`. */
function ownDataField(source: object, key: string, isProxy: (value: unknown) => boolean): unknown {
  try {
    if (isProxy(source)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** The plan a start uses: the request carrying it, and whether the request's own brief named it. */
interface PlannedStart {
  readonly request: StartLaneRunRequest;
  readonly planFromBrief: boolean;
}

/**
 * SEATDRAW-1: the plan of a brief that carries none (the marker is the absent `seatPlan` field), drawn
 * exactly as brief prepare draws it: `seatPlanFromCatalog`, seeded by the work order id, at the request's
 * instant. An unwired, unreadable or unusable catalogue yields null: no seat is ever invented.
 */
function drawSeatPlan(
  request: StartLaneRunRequest,
  seatCatalog: StartLaneRunDependencies['seatCatalog'],
): SeatPlanProps | null {
  try {
    const read = seatCatalog?.readSeatCatalog();
    if (read?.outcome !== 'ok') {
      return null;
    }
    const built = seatPlanFromCatalog(read.catalog, { nowIso: request.nowIso, seed: request.brief.workOrderId });
    return 'plan' in built ? built.plan : null;
  } catch {
    return null;
  }
}

/**
 * Which plan a start uses. A saved attempt's frozen plan is the only plan its retry may use: a brief
 * without a plan takes it, and a brief that names a different one is refused. The installation is drawn
 * from only while no attempt is saved; until then nothing names a plan, and a retry places its brief anew.
 *
 * A saved attempt without a plan, or without a seat of that plan, is refused whatever the brief names: the
 * retry never writes either onto a saved attempt, so brief and record would differ. Every start saves both,
 * so such a record is not one a start can continue: `abandonStart` releases what it holds, and a start
 * with new ids replaces it.
 */
function planStart(
  request: StartLaneRunRequest,
  attempt: AttemptRecord | null,
  seatCatalog: StartLaneRunDependencies['seatCatalog'],
): Proceed<PlannedStart> {
  const refused = (reason: StartLaneRunRefusal, detail?: string): Proceed<PlannedStart> => ({
    ok: false,
    result: { outcome: 'refused', reason, ...(detail === undefined ? {} : { detail }) },
  });
  const role = seatRoleOf(request);
  const planFromBrief = request.brief.seatPlan !== undefined;
  const frozen = attempt?.seatPlan ?? null;
  if (attempt !== null && frozen === null) {
    return refused('no-seat-plan', 'the saved attempt has no seat plan; abandon this start and start again with new ids');
  }
  const frozenPlan = frozen === null ? undefined : SeatPlan.create(frozen).value;
  if (frozen !== null && frozenPlan === undefined) {
    return refused('attempt-unreadable');
  }
  if (frozenPlan !== undefined && recordedSeatIndexOf(attempt, frozenPlan.getSeats(role), role) === undefined) {
    return refused('no-seat-plan', 'the saved attempt names no seat of its plan; abandon this start and start again with new ids');
  }
  if (planFromBrief) {
    const named = seatPlanOf(request);
    if (named === undefined) {
      return refused('no-seat-plan');
    }
    if (frozen !== null && !isStartUnderWay(attempt, named)) {
      return refused('no-seat-plan', 'the brief names another seat plan than the saved attempt');
    }
    return { ok: true, value: { request, planFromBrief } };
  }
  const plan = frozen ?? drawSeatPlan(request, seatCatalog);
  if (plan === null) {
    return refused('no-seat-plan');
  }
  return { ok: true, value: { request: { ...request, brief: { ...request.brief, seatPlan: plan } }, planFromBrief } };
}

/**
 * The closed refusal code of a `no-capacity` answer: the capacity port's own `dependency-pending`, or
 * `path-overlap` when `blockedBy` carries at least one overlap entry; anything else names no reason.
 */
function admissionReason(
  rawReason: unknown,
  blockedBy: unknown,
  isProxy: (value: unknown) => boolean,
): 'dependency-pending' | 'path-overlap' | undefined {
  if (rawReason === 'dependency-pending') {
    return 'dependency-pending';
  }
  if (typeof blockedBy !== 'object' || blockedBy === null) {
    return undefined;
  }
  try {
    const overlaps = ownDataField(blockedBy, 'overlaps', isProxy);
    if (!Array.isArray(overlaps) || isProxy(overlaps) || overlaps.length === 0) {
      return undefined;
    }
    for (let index = 0; index < overlaps.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(overlaps, index)) {
        return undefined;
      }
    }
    return 'path-overlap';
  } catch {
    return undefined;
  }
}

/** One step of a start: its value, or the result that ends the start. */
type Proceed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly result: StartLaneRunResult };

type BriefModelAssignment = PrepareBriefPackageRequest['modelAssignment'];

/** The brief's acceptance spec and checks once the CI-parity set is frozen in (GATE1). */
interface BriefParity {
  readonly spec: NonNullable<PrepareBriefPackageRequest['acceptanceSpec']>;
  readonly acceptanceChecks: readonly string[] | undefined;
}

/** What step 0 established; nothing has been written yet. */
interface ValidatedStart extends PlannedStart {
  readonly profile: ProjectProfileView;
  readonly baseBranch: BaseBranchValue;
  readonly planValue: SeatPlan;
  readonly platformGate: boolean;
  readonly specOptions: { readonly shellTestRunner: boolean };
  readonly projectScope: ProjectHostScope;
  readonly parity: BriefParity;
  readonly attempt: AttemptRecord | null;
}

/** The first-pass seat a start settled on; `seatIndex` is undefined until a rotated ticket is taken. */
interface FirstPassChoice {
  readonly seatIndex: number | undefined;
  readonly reserveSeat: SeatPlanSeat;
  readonly modelAssignment: BriefModelAssignment;
  readonly firstPassSeats: readonly SeatPlanSeat[];
}

/** The seat a fresh reservation is for: the chosen seat's model and the seat tool it starts under. */
interface ReserveSeatRef {
  readonly model: string;
  readonly tool: 'opencode' | 'agy';
}

interface SeatChoiceContext {
  readonly planValue: SeatPlan;
  readonly firstPassSeats: readonly SeatPlanSeat[];
  readonly eligibleSeats: readonly SeatPlanSeat[];
  readonly ineligibleSeatIds: readonly string[];
  readonly rotated: boolean;
  readonly recordedIndex: number | undefined;
}

/** Step 1's outcome: the reservation and the host recorded for the attempt. */
interface ReservedStart {
  readonly reservation: { readonly hostName: string; readonly hostKind: 'opencode' | 'agy'; readonly worktreePath: string };
  readonly recordedHost: AttemptRunnerRecord;
}

/** Steps 2 and 3's outcome. */
interface PreparedStart {
  readonly baseCommit: string;
  readonly seatIndex: number;
  readonly briefDigest: string;
  readonly briefPackagePath: string;
  /** The brief's own `Fix-rounds:` line, when it has one. */
  readonly fixRoundLimit: LaneRunFixRoundLimit | undefined;
  /** The attempt as it is saved by now: the one read at step 0, or the one a lane repository's start recorded first. */
  readonly attempt?: AttemptRecord | null;
}

/** The seat a brief is placed for. */
interface BriefSeat {
  readonly seatIndex: number;
  readonly modelAssignment: BriefModelAssignment;
}

/** Step 2's outcome; `recorded` when the attempt had to be recorded before the folder was made. */
interface StartFolder {
  readonly baseCommit: string;
  readonly recorded?: { readonly attempt: AttemptRecord; readonly seat: BriefSeat };
}

/**
 * The run's fix-round limit, fixed at its start: the brief's own line first, else the installation's setting for
 * the tier. Recorded only when it is below `LANE_RUN_MAX_ROUND`, so a run at the default stays as it always was.
 */
function loweredFixRoundLimit(
  tier: LaneRunTier,
  fromBrief: LaneRunFixRoundLimit | undefined,
  setting: StartLaneRunDependencies['reviewFixRounds'],
): { readonly fixRoundLimit?: LaneRunFixRoundLimit } {
  const configured = tier === 1 ? setting?.tier1 : setting?.tier2;
  const limit = parseLaneRunFixRoundLimit(fromBrief ?? configured) ?? LANE_RUN_MAX_ROUND;
  return limit < LANE_RUN_MAX_ROUND ? { fixRoundLimit: limit } : {};
}

function noSeatRefusal(freeBarred: boolean): StartLaneRunResult {
  return freeBarred
    ? { outcome: 'refused', reason: 'free-seats-not-allowed-for-project' }
    : { outcome: 'refused', reason: 'no-first-pass-seat' };
}

function seatPlanOf(request: StartLaneRunRequest): SeatPlan | undefined {
  if (request.brief.seatPlan === undefined) {
    return undefined;
  }
  const plan = SeatPlan.create(request.brief.seatPlan);
  return plan.success === true ? plan.value : undefined;
}

function briefParityOf(
  request: StartLaneRunRequest,
  acceptanceSpec: NonNullable<PrepareBriefPackageRequest['acceptanceSpec']>,
  platformGate: boolean,
  specOptions: { readonly shellTestRunner: boolean },
): Proceed<BriefParity> {
  if (!platformGate) {
    return { ok: true, value: { spec: acceptanceSpec, acceptanceChecks: request.brief.acceptanceChecks } };
  }
  const parity = applyCiGateParity(
    {
      acceptanceSpec,
      ...(request.brief.acceptanceChecks === undefined ? {} : { acceptanceChecks: request.brief.acceptanceChecks }),
    },
    undefined,
    specOptions,
  );
  if (!parity.ok) {
    // A shell rejection keeps its class (test 4k): the parity augmentation
    // validates the whole spec, so its shell reason is the spec's own.
    return {
      ok: false,
      result: briefRejectionResult(
        request,
        parity.reason,
        isAcceptanceSpecShellError(parity.reason) ? 'acceptance-spec-shell' : undefined,
      ),
    };
  }
  return { ok: true, value: { spec: parity.spec, acceptanceChecks: parity.acceptanceChecks } };
}

/** Whether a plan seat is the brief's model assignment (its `seatTool` is the seat's tool). */
function seatMatchesBriefAssignment(
  seat: SeatPlanSeat,
  assignment: BriefModelAssignment,
): boolean {
  return seatMatchesAssignment(seat, {
    model: assignment.model,
    tool: assignment.seatTool,
    variant: assignment.variant,
    agent: assignment.agent,
  });
}

/** A seat's brief assignment: built from that seat alone. */
function assignmentOfSeat(request: StartLaneRunRequest, chosen: SeatPlanSeat): BriefModelAssignment {
  return {
    model: chosen.model,
    variant: chosen.variant ?? 'default',
    fallbackModel: request.brief.modelAssignment.fallbackModel,
    seatTool: (chosen.tool ?? request.brief.modelAssignment.seatTool) as BriefModelAssignment['seatTool'],
    ...(chosen.agent !== undefined ? { agent: chosen.agent } : {}),
  };
}

/** The seat role the start's first attempt takes: a salvage resume starts as `fix` 1. */
function seatRoleOf(request: StartLaneRunRequest): 'first-pass' | 'fix' {
  return request.resume === undefined ? 'first-pass' : 'fix';
}

/** Whether a saved attempt is the exact fix attempt 1 this resume request continues. */
function isResumeAttemptOf(attempt: AttemptRecord | null, request: StartLaneRunRequest): boolean {
  const resume = request.resume;
  return (
    resume === undefined ||
    (attempt !== null &&
      attempt.kind === 'fix' &&
      attempt.fixNumber === 1 &&
      attempt.priorAttemptId === null &&
      attempt.resumedFromHead === resume.fromHead)
  );
}

/** The seat index a saved attempt recorded for this start's role, when it still names a seat of the plan. */
function recordedSeatIndexOf(
  attempt: AttemptRecord | null,
  seats: readonly SeatPlanSeat[],
  role: 'first-pass' | 'fix',
): number | undefined {
  const recordedSelection = attempt?.seatSelection;
  return recordedSelection !== undefined &&
    recordedSelection !== null &&
    recordedSelection.role === role &&
    Number.isInteger(recordedSelection.seatIndex) &&
    seats[recordedSelection.seatIndex]?.id === recordedSelection.seatId
    ? recordedSelection.seatIndex
    : undefined;
}

/** Whether the saved attempt was frozen with exactly this plan (a start already under way). */
function isStartUnderWay(attempt: AttemptRecord | null, planValue: SeatPlan): boolean {
  if (attempt === null || attempt.seatPlan === null || attempt.seatPlan === undefined) {
    return false;
  }
  const frozen = SeatPlan.create(attempt.seatPlan);
  return (
    frozen.success &&
    frozen.value !== undefined &&
    JSON.stringify(frozen.value.toJSON()) === JSON.stringify(planValue.toJSON())
  );
}

/** Whether the project's free-seat bar leaves the recorded seat barred or no seat eligible. */
function freeSeatBarRefuses(
  firstPassSeats: readonly SeatPlanSeat[],
  eligibleSeats: readonly SeatPlanSeat[],
  ineligibleSeatIds: readonly string[],
  recordedIndex: number | undefined,
): boolean {
  if (ineligibleSeatIds.length === 0) {
    return false;
  }
  const recordedBarred =
    recordedIndex !== undefined && ineligibleSeatIds.includes(firstPassSeats[recordedIndex]!.id);
  return recordedBarred || eligibleSeats.length === 0;
}

/**
 * The brief a start freezes, and RB4: the brief-step refusals that depend only on the request itself
 * (no worktree, no file read) run before the capacity reserve. A refusal
 * here returns the same `incomplete` shape and reason string the brief
 * step would have produced, records no `start-incomplete` fact and
 * reserves nothing: the slot is never taken for a request the brief
 * would refuse on its face. Refusals that need the worktree or the
 * prepare's I/O stay at the brief step below; a rejected brief there
 * releases the reservation and keeps the worktree.
 */
function buildStartBrief(
  request: StartLaneRunRequest,
  modelAssignment: BriefModelAssignment,
  start: Pick<ValidatedStart, 'parity' | 'specOptions'>,
  overrides: { readonly proseMarkdown?: string; readonly seatRole?: 'first-pass' | 'fix' } = {},
): Proceed<PrepareBriefPackageUseCaseRequest> {
  const briefWithoutSeatAuto: PrepareBriefPackageRequest = { ...request.brief };
  // The start path owns the seat: a brief-request file's own auto-commit
  // would take a second ticket (and one on a Tier 2 lane), so it never passes.
  delete (briefWithoutSeatAuto as { firstPassSeat?: unknown }).firstPassSeat;
  const brief: PrepareBriefPackageUseCaseRequest = {
    ...briefWithoutSeatAuto,
    modelAssignment,
    acceptanceSpec: start.parity.spec,
    ...(start.parity.acceptanceChecks === undefined ? {} : { acceptanceChecks: start.parity.acceptanceChecks }),
    ...(overrides.proseMarkdown === undefined ? {} : { proseMarkdown: overrides.proseMarkdown }),
    ...(overrides.seatRole === undefined ? {} : { seatRole: overrides.seatRole }),
  };
  const staticBrief = validateStaticBriefRequest(brief, start.specOptions);
  if (!staticBrief.ok) {
    return {
      ok: false,
      result: briefRejectionResult(request, staticBrief.reason, staticBrief.reasonClass),
    };
  }
  return { ok: true, value: brief };
}

/** Stands for the assignment of a seat that is not known yet. */
const UNDRAWN_ASSIGNMENT: BriefModelAssignment = {
  model: 'drawn-at-start',
  variant: 'default',
  fallbackModel: '',
  seatTool: 'opencode',
};

/**
 * Why a start would refuse this brief whatever the state of the fleet, or null. It asks the checks a start runs
 * itself, in the same order, so a registration can refuse the brief first. It is never stricter than the start: a
 * refusal that depends on the seat counts only when every seat the start could give the brief is refused. `brief` is
 * parsed JSON.
 */
export function startBriefRefusal(
  brief: PrepareBriefPackageRequest,
  profile: Pick<ProjectProfileView, 'repository' | 'shellTestRunner'>,
): string | null {
  const request: StartLaneRunRequest = {
    runId: '', attemptId: '', tier: 1, runPolicyRevision: '', nowIso: '',
    brief: { ...brief, modelAssignment: { ...UNDRAWN_ASSIGNMENT, ...brief.modelAssignment } },
  };
  if (brief.acceptanceSpec === undefined) {
    return 'no-acceptance-spec';
  }
  const specOptions = { shellTestRunner: profile.shellTestRunner === true };
  const parity = briefParityOf(request, brief.acceptanceSpec, isPlatformRepository(profile.repository), specOptions);
  if (!parity.ok) {
    return refusalReasonOf(parity.result);
  }
  if (brief.prNotes === undefined) {
    return 'pr-notes-missing';
  }
  // Without a plan of its own the brief gets one at the start; the placeholder then stands for a seat that fits.
  const seats = seatPlanOf(request)?.getSeats('first-pass');
  const assignments = seats?.map((seat) => assignmentOfSeat(request, seat)) ?? [UNDRAWN_ASSIGNMENT];
  let first: string | null = null;
  for (const assignment of assignments) {
    const built = buildStartBrief(request, assignment, { parity: parity.value, specOptions });
    if (built.ok) {
      return null;
    }
    first ??= refusalReasonOf(built.result);
  }
  return first;
}

function refusalReasonOf(result: StartLaneRunResult): string | null {
  return result.outcome === 'incomplete' ? result.reason : null;
}

/** The refusal of a new start while the setting asks for something this start cannot make, or null. */
function laneRepositoryRefusal(
  { laneRepository, laneRepositoryPort }: StartLaneRunDependencies,
  resumes: boolean,
): StartLaneRunResult | null {
  if (laneRepository === undefined || laneRepository === 'worktree' || (laneRepositoryPort !== undefined && !resumes)) {
    return null;
  }
  const what = resumes ? "a start from an existing branch cannot make policy.conductor.laneRepository 'own' yet" : "policy.conductor.laneRepository 'own' has no port here";
  return {
    outcome: 'refused',
    reason: 'lane-repository-not-built',
    detail: `${what}; set it to 'worktree' or remove it`,
  };
}

export class StartLaneRunUseCase implements StartLaneRunPort {
  constructor(private readonly deps?: StartLaneRunDependencies) {}

  async startLaneRun(requested: StartLaneRunRequest): Promise<StartLaneRunResult> {
    if (this.deps === undefined) {
      throw new Error('Not implemented: StartLaneRunUseCase');
    }
    // Entry guard: null, arrays, Proxies and prototype-polluting top-level keys
    // are typed refusals before anything is read, never a thrown error.
    const kind = this.startKindOf(requested);
    if (kind === 'refused') {
      return INVALID_START_RESULT;
    }
    if (kind === 'resume') {
      return this.startSalvageResume(requested);
    }
    // A normal start is read once; every later step uses the copy, never the
    // raw input again.
    const snapshotted = this.readNormalStartRequest(requested);
    if (snapshotted === null) {
      return INVALID_START_RESULT;
    }
    // Step 0: checks, no write.
    const validated = await this.validateStartPreconditions(snapshotted);
    if (!validated.ok) {
      return validated.result;
    }
    const start = validated.value;
    // The request with the plan step 0 settled on: every later step reads this one.
    const request = start.request;
    if (await this.heldByRedBase(request, start)) {
      return { outcome: 'no-capacity', reason: 'base-red' };
    }

    // The first-pass seat and the brief it freezes, still before any write.
    const seat = await this.resolveFirstPassSeat(request, start);
    if (!seat.ok) {
      return seat.result;
    }
    const brief = buildStartBrief(request, seat.value.modelAssignment, start);
    if (!brief.ok) {
      return brief.result;
    }

    // Step 1: reserve (a retry reuses the held reservation).
    const reserved = await this.acquireOrReuseReservation(
      request,
      { model: seat.value.modelAssignment.model, tool: seat.value.modelAssignment.seatTool },
      start,
    );
    if (!reserved.ok) {
      return reserved.result;
    }

    // Steps 2 and 3: the worktree at the reserved path, then the brief.
    const prepared = await this.prepareWorktreeAndBrief(request, start, seat.value, brief.value, reserved.value);
    if (!prepared.ok) {
      return prepared.result;
    }

    // Step 4: the first attempt, intent-recorded.
    const attemptFailure = await this.persistFirstAttempt(request, start, prepared.value, reserved.value);
    if (attemptFailure !== null) {
      return attemptFailure;
    }

    // Step 5: the run; Step 6: started.
    return await this.persistRun(request, start, prepared.value, reserved.value.reservation);
  }

  /**
   * What the top level of a start request asks for: `refused` unless it is a
   * non-null, non-array object without a prototype-polluting own key that the
   * detector, when wired, says is no Proxy; `resume` when it owns a `resume`
   * field. A read that throws refuses the same way. Never throws.
   */
  private startKindOf(requested: unknown): 'refused' | 'resume' | 'normal' {
    try {
      const { isProxy } = this.deps!;
      if (typeof requested !== 'object' || requested === null) {
        return 'refused';
      }
      if (typeof isProxy === 'function' && isProxy(requested) !== false) {
        return 'refused';
      }
      if (Array.isArray(requested)) {
        return 'refused';
      }
      if (['__proto__', 'constructor', 'prototype'].some((key) => Object.hasOwn(requested, key))) {
        return 'refused';
      }
      return Object.hasOwn(requested, 'resume') ? 'resume' : 'normal';
    } catch {
      return 'refused';
    }
  }

  /**
   * The plain copy of a normal start request, or null when it cannot be read
   * as plain data. Without a wired detector a normal start still runs, as it
   * always did: a getter is refused all the same, and a trap that throws is a
   * refusal. Never throws.
   */
  private readNormalStartRequest(requested: StartLaneRunRequest): StartLaneRunRequest | null {
    try {
      const { isProxy } = this.deps!;
      const detector = typeof isProxy === 'function' ? isProxy : () => false;
      const copy = copyNormalStartValue(requested, { isProxy: detector, nodes: 0 }, 0);
      return copy === UNREADABLE ? null : (copy as StartLaneRunRequest);
    } catch {
      return null;
    }
  }

  /**
   * The salvage-resume path: the validated entry, the halt and journal
   * preflight, the pre-read idempotency decision, admission and seat selection,
   * capacity reserve, then the intent and steps 10–15. No step after the
   * intent throws out of the use case: every failure is a typed result, and a
   * closing journal append that fails is `incomplete` with `journal-unknown`.
   */
  private async startSalvageResume(requested: StartLaneRunRequest): Promise<StartLaneRunResult> {
    const entry = validateResumeEntry(requested, this.deps!);
    if (!entry.ok) {
      return entry.result;
    }
    const preflight = await this.salvagePreflight(entry.value);
    if (!preflight.ok) {
      return preflight.result;
    }
    return await this.salvageFromJournalState(entry.value, preflight.value);
  }

  /** Steps 3–5's pre-reads: halt, existing run, journal wiring and the request digests. */
  private async salvagePreflight(
    entry: ValidatedResumeEntry,
  ): Promise<Proceed<{ readonly existingRun: LaneRunRecord | null; readonly digests: StartResumeRequestDigest }>> {
    const request = entry.request;
    const deps = this.deps!;
    let halted: boolean;
    try {
      halted = isConductorHalted(await deps.halt.read());
    } catch {
      halted = true;
    }
    if (halted) {
      return { ok: false, result: { outcome: 'refused', reason: 'halted' } };
    }
    if (
      deps.runJournal.append === undefined ||
      deps.runJournal.listForKey === undefined ||
      deps.newEntryId === undefined
    ) {
      return { ok: false, result: await this.recordIncomplete(request, 'reserve', 'journal-unknown') };
    }
    let existingRun: LaneRunRecord | null;
    try {
      existingRun = await deps.runRepo.get(request.runId);
    } catch {
      return { ok: false, result: await this.recordIncomplete(request, 'reserve', 'journal-unknown') };
    }
    const digests = computeStartResumeRequestDigest(
      {
        runId: request.runId,
        attemptId: request.attemptId,
        tier: request.tier,
        runPolicyRevision: request.runPolicyRevision,
        fromBranch: entry.resume.fromBranch,
        fromHead: entry.resume.fromHead,
        composedHandover: entry.handoverBrief,
        canonicalBriefDigest: deps.computeDigest(canonicalBriefJson(entry.request.brief)),
      },
      deps.computeDigest,
    );
    return { ok: true, value: { existingRun, digests } };
  }

  /** Step 5: decide the journal state from pre-read entries, before any write. */
  private async salvageFromJournalState(
    entry: ValidatedResumeEntry,
    preflight: { readonly existingRun: LaneRunRecord | null; readonly digests: StartResumeRequestDigest },
  ): Promise<StartLaneRunResult> {
    const request = entry.request;
    const read = await this.readStartResumeJournalState(request, preflight.digests);
    if (!read.ok) {
      return read.result;
    }
    const { decision, runEntries, entriesForKey } = read.value;
    if (decision.decision === 'conflict' || decision.decision === 'exhausted') {
      const blocker = openStartResumeIntentRunId(runEntries, entriesForKey);
      return {
        outcome: 'refused',
        reason: 'idempotency-conflict',
        ...(blocker === null
          ? {}
          : { detail: `start-resume intent open for ${blocker}; abandon that run again to close it` }),
      };
    }
    if (decision.decision === 'same-completed') {
      return await this.answerCompletedStart(request, preflight.existingRun);
    }
    // A run records its start-resume intent before itself, so a run read before the journal
    // that holds no such intent was started by another request: another branch, head or payload.
    if (decision.decision === 'new' && preflight.existingRun !== null) {
      return { outcome: 'refused', reason: 'idempotency-conflict' };
    }
    const activeKey = decision.key;
    if (decision.decision === 'same-open' && firstStartResumeKeyOf(runEntries) !== activeKey) {
      return await this.closeRefusedAfterIntent(request, activeKey, 'reserve', {
        outcome: 'refused',
        reason: 'idempotency-conflict',
      });
    }
    if (decision.decision === 'same-open' && preflight.existingRun?.attemptIds[0] === request.attemptId) {
      const closed = await this.closeStartResumeKey(request, activeKey, {
        outcome: 'completed',
        reasonCode: 'started',
        step: 'run',
      });
      return closed ?? await this.answerCompletedStart(request, preflight.existingRun);
    }
    return await this.advanceSalvageResume(entry, decision, activeKey, preflight.digests.requestDigest);
  }

  /**
   * The answer to a start whose intent is closed as `completed`. The run was read before the
   * journal, so an identical call may have created it in between: an absent one is read again.
   */
  private async answerCompletedStart(
    request: StartLaneRunRequest,
    knownRun: LaneRunRecord | null,
  ): Promise<StartLaneRunResult> {
    try {
      const run = knownRun ?? await this.deps!.runRepo.get(request.runId);
      return run?.attemptIds[0] === request.attemptId
        ? await this.startedAfterCompletion(request, run)
        : { outcome: 'refused', reason: 'idempotency-conflict' };
    } catch {
      return await this.recordIncomplete(request, 'run', 'journal-unknown');
    }
  }

  /** Pre-read the run's entries and all 16 ordinals, then decide synchronously. */
  private async readStartResumeJournalState(
    request: StartLaneRunRequest,
    digests: StartResumeRequestDigest,
  ): Promise<Proceed<StartResumeJournalRead>> {
    const { runJournal } = this.deps!;
    try {
      const runEntries = await runJournal.listForRun(request.runId);
      const entriesForKey = new Map<string, readonly LaneRunJournalEntryRecord[]>();
      for (let ordinal = 0; ordinal < START_RESUME_ORDINAL_COUNT; ordinal += 1) {
        const built = laneRunStartResumeKey(digests.branchDigest12, digests.head12, ordinal);
        if (!built.ok) {
          return { ok: false, result: { outcome: 'refused', reason: 'idempotency-conflict' } };
        }
        entriesForKey.set(built.key, await runJournal.listForKey!(built.key));
      }
      const decision = decideStartResumeJournalState({
        runId: request.runId,
        requestDigest: digests.requestDigest,
        branchDigest12: digests.branchDigest12,
        head12: digests.head12,
        runEntries,
        entriesForKey: (key) => entriesForKey.get(key) ?? [],
      });
      return { ok: true, value: { decision, runEntries, entriesForKey } };
    } catch {
      return { ok: false, result: await this.recordIncomplete(request, 'reserve', 'journal-unknown') };
    }
  }

  /** Steps 6–9: admission, fix seat, static brief, capacity reserve and the intent. */
  private async advanceSalvageResume(
    entry: ValidatedResumeEntry,
    decision: Extract<StartResumeJournalDecision, { readonly decision: 'new' | 'same-open' }>,
    activeKey: string,
    requestDigest: string,
  ): Promise<StartLaneRunResult> {
    const request = entry.request;
    let step: StartLaneRunStep = 'reserve';
    let intentOpen = decision.decision === 'same-open';
    try {
      const validated = await this.validateStartPreconditions(request);
      if (!validated.ok) {
        return await this.refuseAfterIntent(request, activeKey, decision, 'reserve', validated.result);
      }
      const start = validated.value;
      if (await this.branchHeldByLiveRun(request, entry.resume.fromBranch)) {
        return await this.refuseAfterIntent(request, activeKey, decision, 'reserve', {
          outcome: 'refused',
          reason: 'branch-held',
        });
      }
      const seat = await this.selectSalvageFixSeat(request, start);
      if (!seat.ok) {
        return await this.refuseAfterIntent(request, activeKey, decision, 'reserve', seat.result);
      }
      step = 'brief';
      const brief = buildStartBrief(request, seat.value.modelAssignment, start, {
        proseMarkdown: entry.handoverBrief,
        seatRole: 'fix',
      });
      if (!brief.ok) {
        return await this.refuseAfterIntent(request, activeKey, decision, 'brief', brief.result);
      }
      step = 'reserve';
      const reserved = await this.reserveForStart(
        request,
        { model: seat.value.modelAssignment.model, tool: seat.value.modelAssignment.seatTool },
        start,
      );
      if (!reserved.ok) {
        return await this.refuseAfterIntent(request, activeKey, decision, 'reserve', reserved.result);
      }
      const host = reserved.host;
      if (decision.decision === 'new') {
        const intentFailure = await this.appendStartResumeIntent(request, activeKey, requestDigest);
        if (intentFailure !== null) {
          return intentFailure;
        }
        intentOpen = true;
      }
      return await this.finishSalvageAfterIntent({
        request,
        entry,
        start,
        brief: brief.value,
        seat: seat.value,
        host,
        recordedHost: recordedHostOf(host),
        activeKey,
        ownsSlot: decision.decision === 'new' || reserved.fresh,
      });
    } catch (error) {
      if (!intentOpen) {
        throw error;
      }
      return await this.recordIncomplete(request, step, 'journal-unknown');
    }
  }

  /** Step 7a: a stopped run holding the branch is preserved; only a live run blocks. */
  private async branchHeldByLiveRun(request: StartLaneRunRequest, fromBranch: string): Promise<boolean> {
    const deps = this.deps!;
    const runs = await deps.runRepo.list();
    const states = await activeJournalStatesOf(runs, deps.runJournal, request.runId);
    const live = new Set(
      states.filter((entry) => !isTerminalRunState(entry.state)).map((entry) => entry.runId),
    );
    return runs.some(
      (run) =>
        live.has(run.runId) &&
        (run.branchName === fromBranch ||
          (run.branchName === undefined && branchForRun(run.runId) === fromBranch)),
    );
  }

  /** Step 7b: select the first allowed fix seat, or reuse the saved attempt's recorded fix seat. */
  private async selectSalvageFixSeat(
    request: StartLaneRunRequest,
    start: ValidatedStart,
  ): Promise<Proceed<SalvageFixSeat>> {
    const deps = this.deps!;
    const fixSeats = start.planValue.getSeats('fix');
    const recordedIndex = recordedSeatIndexOf(start.attempt, fixSeats, 'fix');
    let ineligibleSeatIds: readonly string[];
    try {
      ineligibleSeatIds =
        deps.freeSeatBar === undefined ? [] : await deps.freeSeatBar(request.brief.workOrderId, 'fix');
    } catch (error) {
      if (!(error instanceof SeatBarUnreadableError)) {
        throw error;
      }
      return { ok: false, result: { outcome: 'refused', reason: 'no-seat-plan' } };
    }
    let seatIndex: number;
    let seat: SeatPlanSeat | undefined;
    if (recordedIndex !== undefined) {
      seatIndex = recordedIndex;
      seat = fixSeats[seatIndex];
    } else {
      const chosen = selectSeat({ plan: start.planValue, role: 'fix', history: [], ineligibleSeatIds });
      if (!chosen.ok) {
        return { ok: false, result: { outcome: 'refused', reason: 'no-fix-seat' } };
      }
      seatIndex = chosen.seatIndex;
      seat = chosen.seat;
    }
    if (seat === undefined) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-fix-seat' } };
    }
    const firstPass = start.planValue.getSeats('first-pass')[0];
    if (
      recordedIndex === undefined &&
      !seatMatchesBriefAssignment(seat, request.brief.modelAssignment) &&
      (firstPass === undefined || !seatMatchesBriefAssignment(firstPass, request.brief.modelAssignment))
    ) {
      return { ok: false, result: INVALID_START_RESULT };
    }
    return { ok: true, value: { seatIndex, seat, modelAssignment: assignmentOfSeat(request, seat) } };
  }

  /** Append one entry of a start-resume key; the preflight has checked that the journal is wired. */
  private async appendStartResumeEntry(
    request: StartLaneRunRequest,
    fields: Pick<LaneRunJournalEntryRecord, 'kind' | 'key' | 'mintedId' | 'outcome' | 'reasonCode'>,
  ): Promise<LaneRunJournalAppendResult> {
    const { runJournal, newEntryId } = this.deps!;
    return await runJournal.append!({
      version: 1,
      entryId: newEntryId!(),
      runId: request.runId,
      recordedAtIso: request.nowIso,
      ...{ mode: null, expectedRevision: null, detail: null, grantId: null, state: null },
      ...fields,
    });
  }

  /** Step 9: open the start-resume intent, after the capacity reservation succeeded. */
  private async appendStartResumeIntent(
    request: StartLaneRunRequest,
    key: string,
    requestDigest: string,
  ): Promise<StartLaneRunResult | null> {
    try {
      const appended = await this.appendStartResumeEntry(request, {
        kind: 'intent',
        key,
        mintedId: 'req:' + requestDigest,
        outcome: null,
        reasonCode: null,
      });
      if (appended.outcome === 'appended') {
        return null;
      }
      return appended.reason === 'duplicate-key'
        ? await this.answerTakenKey(request, key, requestDigest)
        : await this.recordIncomplete(request, 'reserve', 'journal-unknown');
    } catch {
      return await this.recordIncomplete(request, 'reserve', 'journal-unknown');
    }
  }

  /**
   * Another call opened the intent first. A slot is held per attempt id, so a call of this same
   * run may be working in it: it is released only when another run's intent is still open, which
   * bars every start of this run on the key, and this run has no start on another key. This very
   * request, or a key closed meanwhile, is `incomplete` and the retry decides anew. A read that
   * throws is the caller's `journal-unknown`.
   */
  private async answerTakenKey(
    request: StartLaneRunRequest,
    key: string,
    requestDigest: string,
  ): Promise<StartLaneRunResult> {
    const deps = this.deps!;
    const entries = await deps.runJournal.listForKey!(key);
    const intent = entries.find((entry) => entry.kind === 'intent');
    const sameRun = intent?.runId === request.runId;
    const undecided = sameRun ? intent.mintedId === 'req:' + requestDigest : entries.length !== 1;
    if (undecided) {
      return await this.recordIncomplete(request, 'reserve', 'journal-unknown');
    }
    if (!sameRun && firstStartResumeKeyOf(await deps.runJournal.listForRun(request.runId)) === null) {
      await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    }
    return { outcome: 'refused', reason: 'idempotency-conflict' };
  }

  /**
   * Two requests for one run with another branch or head use two keys, so both intents can be
   * recorded. Only the first recorded one goes on. A later one closes its own intent and nothing
   * else: the slot is held per attempt id, so the first may be working in it.
   */
  private async withdrawLaterStart(
    request: StartLaneRunRequest,
    activeKey: string,
  ): Promise<StartLaneRunResult | null> {
    const first = firstStartResumeKeyOf(await this.deps!.runJournal.listForRun(request.runId));
    return first === null || first === activeKey
      ? null
      : await this.closeRefusedAfterIntent(request, activeKey, 'reserve', {
          outcome: 'refused',
          reason: 'idempotency-conflict',
        });
  }

  /**
   * Whether the open intent and the held slot still stand: an abandon or an identical call may have
   * closed the one and released the other since they were read. Null when both do; otherwise
   * `incomplete`, and the retry decides anew.
   */
  private async overtaken(
    request: StartLaneRunRequest,
    activeKey: string,
    step: StartLaneRunStep,
  ): Promise<StartLaneRunResult | null> {
    if ((await this.heldReservationFor(request.attemptId)) === null) {
      return await this.recordIncomplete(request, step, 'reservation-incomplete');
    }
    const entries = await this.deps!.runJournal.listForKey!(activeKey);
    return entries.some((entry) => entry.kind === 'result')
      ? await this.recordIncomplete(request, step, 'journal-unknown')
      : null;
  }

  /**
   * Steps 10–15: only entered with an open intent. Every step and closing
   * append is inside the guard, so an unexpected throw is `incomplete` with
   * `journal-unknown` instead of leaving the intent open without an answer.
   */
  private async finishSalvageAfterIntent(context: SalvageIntentContext): Promise<StartLaneRunResult> {
    const { request, entry, start, brief, seat, host, recordedHost, activeKey, ownsSlot } = context;
    let step: StartLaneRunStep = 'worktree';
    try {
      const withdrawn = await this.withdrawLaterStart(request, activeKey);
      if (withdrawn !== null) {
        return withdrawn;
      }
      const overtaken = await this.overtaken(request, activeKey, step);
      if (overtaken !== null) {
        return overtaken;
      }
      const clone = start.profile.clones[host.hostName];
      if (clone === undefined) {
        return await this.recordIncomplete(request, 'worktree', 'no-clone-on-host');
      }
      const baseTip = await this.resolveWorktreeBaseTip(
        request,
        start.attempt,
        clone.path,
        recordedHost,
        start.baseBranch,
        start.profile.repository,
        ownsSlot,
      );
      if (baseTip.outcome === 'refused') {
        return baseTip.result.outcome === 'refused'
          ? await this.closeRefusedAfterIntent(request, activeKey, 'worktree', baseTip.result)
          : baseTip.result;
      }
      const checkout = await this.checkoutSalvageWorktree(
        request,
        entry,
        activeKey,
        clone.path,
        host.worktreePath,
        recordedHost,
        ownsSlot,
      );
      if (checkout !== null) {
        return checkout;
      }
      // No brief is written over the one of an identical call that saved the attempt meanwhile.
      const saved = await this.deps!.attemptRepo.findAttemptById(request.attemptId);
      if (saved?.id !== start.attempt?.id || saved?.revision !== start.attempt?.revision) {
        return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
      }
      const changed = await this.overtaken(request, activeKey, step);
      if (changed !== null) {
        return changed;
      }
      step = 'brief';
      const briefRequest: PrepareBriefPackageUseCaseRequest = {
        ...brief,
        modelAssignment: seat.modelAssignment,
        attemptId: request.attemptId,
        worktreePath: host.worktreePath,
        recordedHost,
        baseCommit: baseTip.tip,
        ciGateParity: start.platformGate,
      };
      const prepared = await this.deps!.prepareBrief.prepareBriefPackage(briefRequest);
      if (prepared.outcome === 'rejected') {
        return await this.recordRejectedBrief(request, prepared, ownsSlot);
      }
      step = 'attempt';
      const attemptFailure = await this.persistSalvageAttempt(
        request,
        entry,
        start,
        seat,
        host,
        baseTip.tip,
        prepared.prepared,
        recordedHost,
      );
      if (attemptFailure !== null) {
        return attemptFailure;
      }
      step = 'run';
      const abandoned = await this.overtaken(request, activeKey, step);
      if (abandoned !== null) {
        return abandoned;
      }
      const runResult = await this.persistRun(
        request,
        start,
        {
          baseCommit: baseTip.tip,
          seatIndex: seat.seatIndex,
          briefDigest: prepared.prepared.briefDigest,
          briefPackagePath: prepared.prepared.prosePath,
          fixRoundLimit: prepared.prepared.fixRoundLimit,
        },
        host,
        { branchName: entry.resume.fromBranch, resumedFromRunId: resumedRunIdFromBranch(entry.resume.fromBranch) },
      );
      if (runResult.outcome === 'refused') {
        return await this.closeRefusedAfterIntent(request, activeKey, 'run', runResult);
      }
      if (runResult.outcome === 'incomplete') {
        return runResult;
      }
      // An abandon may have landed between the last check and the run record. It frees the slot
      // before it looks for a run, and this reads the slot after the record: one of them sees it.
      if ((await this.heldReservationFor(request.attemptId)) === null && (await this.stopAbandonedRun(request))) {
        return await this.recordIncomplete(request, step, 'reservation-incomplete');
      }
      return (
        (await this.closeStartResumeKey(request, activeKey, {
          outcome: 'completed',
          reasonCode: 'started',
          step: 'run',
        })) ?? runResult
      );
    } catch {
      return await this.recordIncomplete(request, step, 'journal-unknown');
    }
  }

  /** Step 10: check out the existing branch at the exact named head. */
  private async checkoutSalvageWorktree(
    request: StartLaneRunRequest,
    entry: ValidatedResumeEntry,
    activeKey: string,
    clonePath: string,
    worktreePath: string,
    recordedHost: AttemptRunnerRecord,
    ownsSlot: boolean,
  ): Promise<StartLaneRunResult | null> {
    let checkout: CheckoutExistingBranchWorktreeResult | undefined;
    try {
      checkout = await this.deps!.workspace.checkoutExistingBranchWorktree?.({
        clonePath,
        worktreePath,
        branch: entry.resume.fromBranch,
        expectedHead: entry.resume.fromHead,
        recordedHost,
      });
    } catch {
      return await this.recordIncomplete(request, 'worktree', 'worktree-unknown');
    }
    if (checkout === undefined || checkout.outcome === 'unknown') {
      return await this.recordIncomplete(request, 'worktree', 'worktree-unknown');
    }
    if (checkout.outcome !== 'refused') {
      return null;
    }
    if (
      checkout.reason === 'head-mismatch' ||
      checkout.reason === 'worktree-dirty' ||
      checkout.reason === 'branch-checked-out'
    ) {
      if (!ownsSlot) {
        // The call that opened the intent may be placing this very worktree now.
        return await this.recordIncomplete(request, 'worktree', 'worktree-unknown');
      }
      await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
      return await this.closeRefusedAfterIntent(request, activeKey, 'worktree', {
        outcome: 'refused',
        reason: checkout.reason === 'branch-checked-out' ? 'branch-held' : checkout.reason,
      });
    }
    return await this.recordIncomplete(
      request,
      'worktree',
      WORKTREE_REFUSAL_REASONS[checkout.reason] ?? 'worktree-unknown',
    );
  }

  /** Step 12: save or reconcile the first fix attempt of the resumed run. */
  private async persistSalvageAttempt(
    request: StartLaneRunRequest,
    entry: ValidatedResumeEntry,
    start: ValidatedStart,
    seat: SalvageFixSeat,
    host: StartReservedHost,
    baseCommit: string,
    prepared: PreparedBriefPackage,
    recordedHost: AttemptRunnerRecord,
  ): Promise<StartLaneRunResult | null> {
    if (start.attempt !== null) {
      const { briefDigest, prosePath } = prepared;
      return await this.reconcileExistingAttempt(request, start.attempt, host, briefDigest, prosePath, recordedHost);
    }
    const record: AttemptRecord = {
      id: request.attemptId,
      workOrderId: request.brief.workOrderId,
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: null,
      resumedFromHead: entry.resume.fromHead,
      worktreePath: host.worktreePath,
      baseCommit,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: prepared.briefDigest,
      briefPackagePath: prepared.prosePath,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: start.planValue.toJSON(),
      seatSelection: seatSelectionRecord('fix', seat.seatIndex, seat.seat),
      reviewerSeat: null,
      runner: recordedHost,
      createdAtIso: request.nowIso,
      updatedAtIso: request.nowIso,
    };
    return await this.saveAttemptRecord(request, record);
  }

  /**
   * Close an open intent with a final result; `incomplete journal-unknown` when the store refuses or
   * throws. An identical call that closed it with the same outcome first leaves nothing to do.
   */
  private async closeStartResumeKey(
    request: StartLaneRunRequest,
    key: string,
    close: { readonly outcome: 'completed' | 'refused'; readonly reasonCode: string; readonly step: StartLaneRunStep },
  ): Promise<StartLaneRunResult | null> {
    try {
      const appended = await this.appendStartResumeEntry(request, {
        kind: 'result',
        key,
        mintedId: null,
        outcome: close.outcome,
        reasonCode: close.reasonCode,
      });
      if (appended.outcome === 'appended') {
        return null;
      }
      const entries = await this.deps!.runJournal.listForKey!(key);
      return entries.some((entry) => entry.kind === 'result' && entry.outcome === close.outcome)
        ? null
        : await this.recordIncomplete(request, close.step, 'journal-unknown');
    } catch {
      return await this.recordIncomplete(request, close.step, 'journal-unknown');
    }
  }

  /** Step 15: a `refused` outcome after the intent closes that intent as `refused`. */
  private async closeRefusedAfterIntent(
    request: StartLaneRunRequest,
    activeKey: string,
    step: StartLaneRunStep,
    result: Extract<StartLaneRunResult, { readonly outcome: 'refused' }>,
  ): Promise<StartLaneRunResult> {
    const reasonCode = /^[a-z][a-z0-9-]{0,63}$/.test(result.reason) ? result.reason : 'refused';
    return (
      (await this.closeStartResumeKey(request, activeKey, {
        outcome: 'refused',
        reasonCode,
        step,
      })) ?? result
    );
  }

  /**
   * Step 15: close on a `refused` outcome only when an intent is already open. A refused reserve
   * writes nothing: an identical call may just have taken the slot. A slot still held is released with
   * the close once its reservation is past the crashed-start grace; before that its call may be at
   * work, so both stay as they are and a later retry settles them.
   */
  private async refuseAfterIntent(
    request: StartLaneRunRequest,
    activeKey: string,
    decision: Extract<StartResumeJournalDecision, { readonly decision: 'new' | 'same-open' }>,
    step: StartLaneRunStep,
    result: StartLaneRunResult,
  ): Promise<StartLaneRunResult> {
    if (result.outcome === 'started') {
      // The run appeared after the journal was read. Only a fresh read tells whether this very
      // request or a changed one started it, so the retry answers.
      return await this.recordIncomplete(request, step, 'journal-unknown');
    }
    if (
      decision.decision !== 'same-open' ||
      result.outcome !== 'refused' ||
      result.reason === 'reserve-refused'
    ) {
      return result;
    }
    const held = await this.heldReservationFor(request.attemptId);
    if (held !== null) {
      const heldMs = Date.parse(request.nowIso) - Date.parse(held.reservedAtIso);
      if (!(heldMs > CRASHED_START_GRACE_MINUTES * 60_000)) {
        return await this.recordIncomplete(request, step, 'journal-unknown');
      }
      await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    }
    return await this.closeRefusedAfterIntent(request, activeKey, step, result);
  }

  /** The only read of a saved attempt in this use case: one that fails is the typed refusal, never a throw or "none". */
  private async readAttempt(
    attemptId: string,
  ): Promise<
    | { readonly ok: true; readonly value: AttemptRecord | null }
    | { readonly ok: false; readonly result: { readonly outcome: 'refused'; readonly reason: 'attempt-unreadable' } }
  > {
    try {
      return { ok: true, value: await this.deps!.attemptRepo.findAttemptById(attemptId) };
    } catch {
      return { ok: false, result: { outcome: 'refused', reason: 'attempt-unreadable' } };
    }
  }

  /** Step 0: the request, the halt marker, the run store, the work order, the profile and the brief inputs. */
  private async validateStartPreconditions(
    request: StartLaneRunRequest,
  ): Promise<Proceed<ValidatedStart>> {
    const early = await this.refuseIfNotStartable(request);
    if (early !== null) {
      return { ok: false, result: early };
    }
    const workOrder = await this.loadOpenWorkOrder(request);
    if (!workOrder.ok) {
      return workOrder;
    }
    // One snapshot of the saved attempt serves the whole start: the plan, the seat, the host and the save,
    // whose revision check refuses a record that changed since. A read that fails is never taken
    // for "none saved": the start refuses, nothing is written, and the same ids may be retried.
    const read = await this.readAttempt(request.attemptId);
    if (!read.ok) {
      return read;
    }
    const attempt = read.value;
    // An attempt that is no longer prepared is never re-reserved (K7-5b fix
    // round 2): a retry with the ids of a spent attempt (not
    // `intent-recorded`, or naming another work order) reports
    // `incomplete attempt attempt-differs` without reserving, preparing the
    // worktree or writing the brief.
    if (
      attempt !== null &&
      (attempt.state !== ('intent-recorded' satisfies AttemptStateValue) ||
        attempt.workOrderId !== request.brief.workOrderId ||
        !isResumeAttemptOf(attempt, request))
    ) {
      return { ok: false, result: await this.recordIncomplete(request, 'attempt', 'attempt-differs') };
    }
    const planned = planStart(request, attempt, this.deps!.seatCatalog);
    if (!planned.ok) {
      return planned;
    }
    const inputs = await this.resolveStartInputs(planned.value.request, workOrder.value);
    if (!inputs.ok) {
      return inputs;
    }
    return { ok: true, value: { ...inputs.value, ...planned.value, attempt } };
  }

  /** The request's shape, the conductor halt and an existing run for the id; null when the start may go on. */
  private async refuseIfNotStartable(request: StartLaneRunRequest): Promise<StartLaneRunResult | null> {
    const deps = this.deps!;
    const shapeError = attemptShapeError(request);
    if (shapeError !== null) {
      return { outcome: 'refused', reason: shapeError };
    }
    // KA4: the conductor refuses to start a lane run while halted. The marker
    // is read before any write or external action; `unreadable` counts as
    // halted (fail closed) and a read that throws fails closed too. The
    // refusal carries only the fixed token.
    let halted: boolean;
    try {
      halted = isConductorHalted(await deps.halt.read());
    } catch {
      halted = true;
    }
    if (halted) {
      return { outcome: 'refused', reason: 'halted' };
    }
    const existingRun = await deps.runRepo.get(request.runId);
    if (existingRun === null) {
      const refusal = laneRepositoryRefusal(deps, request.resume !== undefined);
      // A start that already holds its slot or has its attempt goes on in the form it began in.
      return refusal === null || (await this.hasBegun(request.attemptId)) ? null : refusal;
    }
    if (existingRun.attemptIds[0] === request.attemptId) {
      return await this.startedAfterCompletion(request, existingRun);
    }
    return { outcome: 'refused', reason: 'run-exists' };
  }

  /** Whether an earlier call of this start left a reservation or an attempt behind. */
  private async hasBegun(attemptId: string): Promise<boolean> {
    return (
      (await this.heldReservationFor(attemptId)) !== null ||
      (await this.deps!.attemptRepo.findAttemptById(attemptId)) !== null
    );
  }

  /** The work order the start names, when it exists, is open and no other run is active for it. */
  private async loadOpenWorkOrder(request: StartLaneRunRequest): Promise<Proceed<WorkOrderRecord>> {
    const deps = this.deps!;
    const workOrder = await deps.workOrderRepo.findWorkOrderById(request.brief.workOrderId);
    if (workOrder === null) {
      return { ok: false, result: { outcome: 'refused', reason: 'work-order-missing' } };
    }
    const workOrderState = WorkOrderState.create(workOrder.state);
    if (workOrderState.value === undefined) {
      // Unreadable work-order state refuses exactly like a missing work order;
      // never proceed to reserve.
      return { ok: false, result: { outcome: 'refused', reason: 'work-order-missing' } };
    }
    if (workOrderState.value.isTerminal()) {
      return { ok: false, result: { outcome: 'refused', reason: 'work-order-not-open' } };
    }
    if (await this.hasOtherActiveRun(request)) {
      return { ok: false, result: { outcome: 'refused', reason: 'run-active-for-work-order' } };
    }
    return { ok: true, value: workOrder };
  }

  /** Whether another run of the same work order is not terminal. */
  private async hasOtherActiveRun(request: StartLaneRunRequest): Promise<boolean> {
    const deps = this.deps!;
    const otherRuns = await deps.runRepo.list();
    const otherStates = await activeJournalStatesOf(otherRuns, deps.runJournal, request.runId);
    return otherStates.some(
      (other) =>
        !isTerminalRunState(other.state) &&
        runsSameWorkOrder(otherRuns, other.runId, request.brief.workOrderId),
    );
  }

  /** The active profile, the base branch, the seat plan and the frozen brief inputs, each refused when absent or unsupported. */
  private async resolveStartInputs(
    request: StartLaneRunRequest,
    workOrder: WorkOrderRecord,
  ): Promise<Proceed<Omit<ValidatedStart, 'attempt' | keyof PlannedStart>>> {
    const profile = await this.deps!.profileRead.readProjectProfile(request.brief.projectId);
    if (profile === null || profile.status === 'retired') {
      return { ok: false, result: { outcome: 'refused', reason: 'project-not-active' } };
    }
    // RP1c: a present stored base branch must be `main` or `chain/<name>`; any
    // other value is refused here, before the capacity reserve, the worktree or
    // the brief, and is never coerced to `main`. An absent one is `main`.
    const baseBranch = resolveDeclaredWorkOrderBaseBranch(workOrder);
    if (baseBranch === null) {
      return { ok: false, result: { outcome: 'refused', reason: 'unsupported-base-branch' } };
    }
    const planValue = seatPlanOf(request);
    if (planValue === undefined) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-seat-plan' } };
    }
    const acceptanceSpec = request.brief.acceptanceSpec;
    if (acceptanceSpec === undefined) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-acceptance-spec' } };
    }
    // Unit GATE1: a conducted start freezes the CI-parity gate command set —
    // every check CI's required `gate` job runs — before the brief is
    // validated and frozen. A spec that cannot carry the parity set (it would
    // exceed the command cap) is refused here with the same brief-rejection
    // shape a prepare would produce, before any reserve.
    const platformGate = isPlatformRepository(profile.repository);
    // Opt-in from the stored profile only (a brief cannot set it).
    const specOptions = { shellTestRunner: profile.shellTestRunner === true };
    const parity = briefParityOf(request, acceptanceSpec, platformGate, specOptions);
    if (!parity.ok) {
      return parity;
    }
    // D7: a conducted run refuses a brief without frozen PR notes. They are
    // optional at prepare time (manual prepare works without them) but
    // required to start, exactly like the seat plan and the acceptance spec.
    if (request.brief.prNotes === undefined) {
      return { ok: false, result: { outcome: 'refused', reason: 'pr-notes-missing' } };
    }
    // CB2b: which hosts may run this project's lanes. The profile is the one
    // source: its repository decides platform membership and its clone entries
    // name the hosts that hold a clone.
    const projectScope: ProjectHostScope = {
      projectId: request.brief.projectId,
      platform: platformGate,
      cloneHosts: Object.keys(profile.clones),
    };
    return {
      ok: true,
      value: { profile, baseBranch, planValue, platformGate, specOptions, projectScope, parity: parity.value },
    };
  }

  /**
   * The first-pass seat. Seat 0 unless first-pass rotation applies. Tier 2 is
   * pinned to seat 0 of the plan (owner decision) and takes no ticket;
   * rotation is for Tier 1 only. A retry of a recorded attempt keeps the seat
   * that attempt recorded, whatever the tier or rotation setting now says.
   * A rotated ticket is taken as late as the reserve allows (after the
   * worktree, before the brief), so a start that stops earlier (no capacity,
   * worktree trouble) takes none and a same-id retry sees the same ticket.
   */
  private async resolveFirstPassSeat(
    request: StartLaneRunRequest,
    start: ValidatedStart,
  ): Promise<Proceed<FirstPassChoice>> {
    const deps = this.deps!;
    const { planValue, attempt } = start;
    const rotation = deps.firstPassRotation;
    const rotated = request.tier !== 2 && rotation !== undefined && rotation.enabled;
    const firstPassSeats = planValue.getSeats('first-pass');
    const recordedIndex = recordedSeatIndexOf(attempt, firstPassSeats, seatRoleOf(request));
    if (this.catalogueRefusesPlan(planValue, attempt)) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-seat-plan' } };
    }
    // CB17: free-seat eligibility is settled before any reserve, worktree or ticket, for every path
    // (a retry's recorded seat included).
    // A role with no active seat, or a plan frozen before its seats were turned off, starts nothing: the
    // order stays queued under its own reason rather than starting and parking.
    if (deps.turnedOffSeats?.('implementer', request.nowIso).unreadable) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-seat-plan' } };
    }
    for (const role of ['implementer', 'fix', 'reviewer'] as const) {
      const { chain, off } = deps.turnedOffSeats?.(role, request.nowIso) ?? { chain: [], off: [] };
      const noneActive = chain.length > 0 && chain.every((id) => off.includes(id));
      if (noneActive || (role === 'implementer' && firstPassSeats.every((candidate) => off.includes(candidate.id)))) {
        return { ok: false, result: { outcome: 'refused', reason: 'no-active-seat' } };
      }
    }
    let ineligibleSeatIds: readonly string[];
    try {
      ineligibleSeatIds =
        deps.freeSeatBar === undefined ? [] : await deps.freeSeatBar(request.brief.workOrderId, 'implementer');
    } catch (error) {
      if (!(error instanceof SeatBarUnreadableError)) {
        throw error;
      }
      return { ok: false, result: { outcome: 'refused', reason: 'no-seat-plan' } };
    }
    const hardEligibleSeats = firstPassSeats.filter((candidate) => !ineligibleSeatIds.includes(candidate.id));
    if (freeSeatBarRefuses(firstPassSeats, hardEligibleSeats, ineligibleSeatIds, recordedIndex)) {
      return { ok: false, result: { outcome: 'refused', reason: 'free-seats-not-allowed-for-project' } };
    }
    const budgetBarred = await this.applyBudgetPreference(firstPassSeats, ineligibleSeatIds, recordedIndex, rotated);
    const eligibleSeats = firstPassSeats.filter((candidate) => !budgetBarred.includes(candidate.id));
    const picked = await this.chooseSeatIndex(request, {
      planValue,
      firstPassSeats,
      eligibleSeats,
      ineligibleSeatIds: budgetBarred,
      rotated,
      recordedIndex,
    });
    if (!picked.ok) {
      return picked;
    }
    const { seatIndex, seatMoved } = picked.value;
    const reserveSeat =
      seatIndex !== undefined
        ? firstPassSeats[seatIndex]
        : eligibleSeats.find((candidate) => candidate.on === undefined);
    if (reserveSeat === undefined) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-first-pass-seat' } };
    }
    // The model assignment must be the selected first-pass seat (K7-5b fix
    // round 2): any difference between the brief's frozen assignment (model,
    // seat tool, variant) and the seat selection chose is refused before any
    // write. A rotated, recorded or drawn seat has no caller assignment to
    // compare: its assignment is built from that seat alone.
    const modelAssignment =
      rotated || recordedIndex !== undefined || seatMoved || !start.planFromBrief
        ? assignmentOfSeat(request, reserveSeat)
        : request.brief.modelAssignment;
    if (
      !seatMatchesAssignment(reserveSeat, {
        model: modelAssignment.model,
        tool: modelAssignment.seatTool,
        variant: modelAssignment.variant,
        agent: modelAssignment.agent,
      })
    ) {
      return { ok: false, result: { outcome: 'refused', reason: 'invalid-request' } };
    }
    return { ok: true, value: { seatIndex, reserveSeat, modelAssignment, firstPassSeats } };
  }

  /**
   * The daily request budget is a soft preference for a start that takes no rotation ticket. A
   * rotated start takes its budget from the ticket, and a retried start keeps its recorded seat.
   */
  private async applyBudgetPreference(
    firstPassSeats: readonly SeatPlanSeat[],
    ineligibleSeatIds: readonly string[],
    recordedIndex: number | undefined,
    rotated: boolean,
  ): Promise<readonly string[]> {
    if (recordedIndex !== undefined || rotated) {
      return ineligibleSeatIds;
    }
    const resting = (await this.deps?.budgetResting?.()) ?? [];
    const candidates = firstPassSeats.filter((candidate) => candidate.on === undefined);
    return withinBudget(ineligibleSeatIds, resting, candidates);
  }

  /**
   * CB17: a request plan cannot name a seat of its own, so its cost class is always the catalogue's.
   * A retry of a start whose attempt is saved keeps the plan that attempt was frozen with, and only
   * that plan (`planStart` refuses another): the match guards a new plan, never an in-flight one. A
   * start with no saved attempt (a held reservation carries no plan) is matched like a new start.
   * The free-seat bar and the dispatch check below apply to every retry.
   */
  private catalogueRefusesPlan(planValue: SeatPlan, attempt: AttemptRecord | null): boolean {
    const deps = this.deps!;
    const startUnderWay = isStartUnderWay(attempt, planValue);
    if (deps.seatCatalog === undefined || startUnderWay) {
      return false;
    }
    let catalogRead: ReturnType<SeatCatalogPort['readSeatCatalog']>;
    try {
      catalogRead = deps.seatCatalog.readSeatCatalog();
    } catch {
      return true;
    }
    if (catalogRead.outcome === 'unknown') {
      return true;
    }
    return catalogRead.outcome === 'ok' && !seatPlanNamesCatalogueSeats(planValue, catalogRead.catalog);
  }

  /** The seat index the reserve follows: a recorded seat, the fixed seat, or (rotated) an early ticket or none yet. */
  private async chooseSeatIndex(
    request: StartLaneRunRequest,
    context: SeatChoiceContext,
  ): Promise<Proceed<{ readonly seatIndex: number | undefined; readonly seatMoved: boolean }>> {
    if (context.recordedIndex !== undefined) {
      return { ok: true, value: { seatIndex: context.recordedIndex, seatMoved: false } };
    }
    if (!context.rotated) {
      const fixed = firstPassSeatOf(context.planValue, context.ineligibleSeatIds);
      if (!fixed.ok) {
        return { ok: false, result: noSeatRefusal(fixed.freeBarred) };
      }
      return {
        ok: true,
        value: {
          seatIndex: fixed.seatIndex,
          // A free seat barred for the project moved the first pass off the caller's seat: its assignment is the chosen seat's.
          seatMoved: fixed.seatIndex !== 0 && context.ineligibleSeatIds.length > 0,
        },
      };
    }
    const early = await this.earlyTicketIfToolsMixed(request, context);
    if (!early.ok) {
      return early;
    }
    return { ok: true, value: { seatIndex: early.value, seatMoved: false } };
  }

  /**
   * The reserve needs the seat tool. When every in-rotation seat runs the
   * same tool it is known now and the ticket waits (`undefined`); with mixed
   * tools the ticket is taken here, before the reserve.
   */
  private async earlyTicketIfToolsMixed(
    request: StartLaneRunRequest,
    context: SeatChoiceContext,
  ): Promise<Proceed<number | undefined>> {
    const inRotation = context.eligibleSeats.filter((candidate) => candidate.on === undefined);
    if (inRotation.length === 0 || inRotation.some((candidate) => typeof candidate.tool !== 'string')) {
      return { ok: false, result: { outcome: 'refused', reason: 'no-first-pass-seat' } };
    }
    if (new Set(inRotation.map((candidate) => candidate.tool)).size <= 1) {
      return { ok: true, value: undefined };
    }
    const early = await this.takeFirstPassTicket(request, context.firstPassSeats);
    if (early.seatIndex === null) {
      return { ok: false, result: noSeatRefusal(early.freeBarred) };
    }
    return { ok: true, value: early.seatIndex };
  }

  /** One rotation ticket: the seat index the commit selected, or null; `freeBarred` when the bar was the reason. */
  private async takeFirstPassTicket(
    request: StartLaneRunRequest,
    firstPassSeats: readonly SeatPlanSeat[],
  ): Promise<{ readonly seatIndex: number | null; readonly freeBarred: boolean }> {
    const committed = await this.deps!.firstPassRotation!.commit.commitSeatSelection({
      projectId: request.brief.projectId,
      role: 'first-pass',
      workOrderId: request.brief.workOrderId,
      attemptId: request.attemptId,
      seatPlan: request.brief.seatPlan,
    });
    const freeBarred =
      (committed.outcome === 'exhausted' && committed.reason === FREE_SEATS_NOT_ALLOWED_REASON) ||
      (committed.outcome === 'refused' && committed.code === 'free-seats-not-allowed');
    const seatIndex =
      committed.outcome === 'selected' && firstPassSeats[committed.seatIndex] !== undefined
        ? committed.seatIndex
        : null;
    return { seatIndex, freeBarred };
  }

  /**
   * Step 1 of a start: the held reservation is reused, a drained host's is
   * released and reserved afresh; the reserved host is recorded for the attempt.
   */
  /**
   * Whether the base branch's red checks hold this start. Asked before anything is taken, and only for a start that
   * has nothing yet: one with a saved attempt or a held reservation goes on. Any answer but `red` lets the start go on.
   */
  private async heldByRedBase(request: StartLaneRunRequest, start: ValidatedStart): Promise<boolean> {
    const baseBranchCi = this.deps?.baseBranchCi;
    if (baseBranchCi === undefined || start.attempt !== null || (await this.heldReservationFor(request.attemptId)) !== null) {
      return false;
    }
    try {
      return (await baseBranchCi({ repository: start.profile.repository, baseBranch: start.baseBranch })) === 'red';
    } catch {
      return false;
    }
  }

  private async acquireOrReuseReservation(
    request: StartLaneRunRequest,
    seat: ReserveSeatRef,
    start: ValidatedStart,
  ): Promise<Proceed<ReservedStart>> {
    const reserved = await this.reserveForStart(request, seat, start);
    if (!reserved.ok) {
      return reserved;
    }
    const { hostName, hostKind, worktreePath, transport, sshAlias, port } = reserved.host;
    return {
      ok: true,
      value: {
        reservation: { hostName, hostKind, worktreePath },
        recordedHost: recordedHostOf({ hostKind, hostName, transport, sshAlias, port }),
      },
    };
  }

  /**
   * Steps 2 and 3: the worktree at the reserved path, then the brief placed in it. Every non-success
   * from here on leaves the reservation held, except a rejected brief and a missing base branch
   * (which release).
   */
  private async prepareWorktreeAndBrief(
    request: StartLaneRunRequest,
    start: ValidatedStart,
    seat: FirstPassChoice,
    brief: PrepareBriefPackageRequest,
    reserved: ReservedStart,
  ): Promise<Proceed<PreparedStart>> {
    const folder = await this.prepareStartFolder(request, start, seat, reserved);
    if (!folder.ok) {
      return folder;
    }
    const { baseCommit, recorded } = folder.value;
    // Step 3: brief (a retry prepares and places again; the files are
    // overwritten and the digest recomputed, which is safe because no
    // attempt names a digest yet).
    const lane = recorded === undefined ? await this.resolveBriefSeat(request, seat) : { ok: true as const, value: recorded.seat };
    if (!lane.ok) {
      return lane;
    }
    const briefRequest: PrepareBriefPackageUseCaseRequest = {
      ...brief,
      modelAssignment: lane.value.modelAssignment,
      attemptId: request.attemptId,
      worktreePath: reserved.reservation.worktreePath,
      // KF-8: the placement goes to the reservation's recorded host, so a
      // worktree on an ssh host writes its brief on that host.
      recordedHost: reserved.recordedHost,
      // CB-D2: the frozen manifest names the base tip, so the chain run's
      // accept refuses when the attempt's baseCommit moved off it.
      baseCommit,
      // Unit GATE1: the prepare re-applies (idempotently) the CI-parity
      // augmentation on its private copy before freezing the manifest.
      ciGateParity: start.platformGate,
    };
    const briefResult = await this.deps!.prepareBrief.prepareBriefPackage(briefRequest);
    if (briefResult.outcome === 'rejected') {
      return { ok: false, result: await this.recordRejectedBrief(request, briefResult) };
    }
    return {
      ok: true,
      value: {
        baseCommit,
        seatIndex: lane.value.seatIndex,
        briefDigest: briefResult.prepared.briefDigest,
        briefPackagePath: briefResult.prepared.prosePath,
        fixRoundLimit: briefResult.prepared.fixRoundLimit,
        attempt: recorded?.attempt ?? start.attempt,
      },
    };
  }

  /** Step 2: the lane folder at the reserved path on the run's branch, with the base commit it starts at. */
  private async prepareStartFolder(
    request: StartLaneRunRequest,
    start: ValidatedStart,
    seat: FirstPassChoice,
    reserved: ReservedStart,
  ): Promise<Proceed<StartFolder>> {
    const { profile, baseBranch, attempt } = start;
    const { hostName, worktreePath } = reserved.reservation;
    const clone = profile.clones[hostName];
    if (clone === undefined) {
      return { ok: false, result: await this.recordIncomplete(request, 'worktree', 'no-clone-on-host') };
    }
    // CB-D2 (CB2): choose the worktree's base commit. A retried start whose
    // attempt already froze a 40-hex base commit reuses that tip; otherwise
    // the forge tip of the run's base branch is resolved now. A missing base
    // branch releases the reservation and refuses; an unknown or refused tip
    // is an incomplete `worktree` step with the reservation held.
    const baseTip = await this.resolveWorktreeBaseTip(
      request,
      attempt,
      clone.path,
      reserved.recordedHost,
      // RP1c: the run's base branch was resolved and checked above; an
      // unsupported stored value never reaches the workspace port.
      baseBranch,
      profile.repository,
    );
    if (baseTip.outcome === 'refused') {
      return { ok: false, result: baseTip.result };
    }
    const { laneRepository, laneRepositoryPort } = this.deps!;
    const target: LaneRepositoryTarget = {
      clonePath: clone.path, worktreeRoot: clone.worktreeRoot, worktreePath, branchName: branchForRun(request.runId),
      baseCommit: baseTip.tip, repositoryAddress: profile.repository, recordedHost: reserved.recordedHost,
    };
    const lane = await startLaneFormOf(laneRepository, laneRepositoryPort, attempt, target);
    if ('stopped' in lane) {
      return { ok: false, result: await this.recordIncomplete(request, 'worktree', lane.stopped) };
    }
    if (lane.form === 'own') {
      return await this.recordAndMakeOwnLane(request, start, seat, reserved, target);
    }
    const prepared = await this.deps!.workspace.prepareLaneWorktree?.({
      clonePath: clone.path,
      worktreePath,
      branch: branchForRun(request.runId),
      baseCommit: baseTip.tip,
      recordedHost: reserved.recordedHost,
      expectedRepository: profile.repository,
    });
    if (prepared === undefined || prepared.outcome === 'unknown') {
      return { ok: false, result: await this.recordIncomplete(request, 'worktree', 'worktree-unknown') };
    }
    if (prepared.outcome === 'refused') {
      const reason = WORKTREE_REFUSAL_REASONS[prepared.reason] ?? 'worktree-unknown';
      return {
        ok: false,
        result: await this.recordIncomplete(
          request,
          'worktree',
          prepared.reason === 'clone-config-untrusted' ? withMaskedKeys(reason, prepared.keys) : reason,
        ),
      };
    }
    return { ok: true, value: { baseCommit: baseTip.tip } };
  }

  /**
   * Step 2 for a lane repository of its own: the attempt is recorded with the form and the base before anything is made
   * at its path. The seat is settled first, because the record names it and a retry keeps it.
   */
  private async recordAndMakeOwnLane(
    request: StartLaneRunRequest,
    start: ValidatedStart,
    choice: FirstPassChoice,
    reserved: ReservedStart,
    target: LaneRepositoryTarget,
  ): Promise<Proceed<StartFolder>> {
    const { baseCommit } = target;
    const seat = await this.resolveBriefSeat(request, choice);
    if (!seat.ok) {
      return seat;
    }
    let attempt = start.attempt;
    if (attempt === null) {
      const selectedSeat = start.planValue.getSeats('first-pass')[seat.value.seatIndex];
      if (selectedSeat === undefined) {
        return { ok: false, result: await this.recordIncomplete(request, 'attempt', 'attempt-differs') };
      }
      attempt = {
        ...firstAttemptOf(request, start.planValue, seat.value.seatIndex, selectedSeat, reserved, { baseCommit, briefDigest: null, briefPackagePath: null }),
        laneFolder: { form: 'own', baseCommit, receivedHead: null },
      };
      const failed = await this.saveAttemptRecord(request, attempt);
      if (failed !== null) {
        return { ok: false, result: failed };
      }
    } else if (!isThisStart(attempt, request, target.worktreePath)) {
      // Nothing is made for a cancelled attempt, nor at another path than the recorded one.
      return { ok: false, result: await this.releaseAsDiffers(request) };
    }
    const stopped = await makeOwnLane(this.deps!.laneRepositoryPort, target);
    return stopped === null
      ? { ok: true, value: { baseCommit, recorded: { attempt, seat: seat.value } } }
      : { ok: false, result: await this.recordIncomplete(request, 'worktree', stopped) };
  }

  /** The seat the brief is placed for: the chosen one, or (rotated, no early ticket) the late ticket's. */
  private async resolveBriefSeat(
    request: StartLaneRunRequest,
    seat: FirstPassChoice,
  ): Promise<Proceed<BriefSeat>> {
    if (seat.seatIndex !== undefined) {
      return { ok: true, value: { seatIndex: seat.seatIndex, modelAssignment: seat.modelAssignment } };
    }
    const late = await this.takeFirstPassTicket(request, seat.firstPassSeats);
    const lateSeat = late.seatIndex === null ? undefined : seat.firstPassSeats[late.seatIndex];
    if (late.seatIndex === null || lateSeat === undefined || lateSeat.tool !== seat.reserveSeat.tool) {
      // The reservation stays held; a retry takes its ticket afresh.
      return { ok: false, result: await this.recordIncomplete(request, 'brief', 'no-first-pass-seat') };
    }
    return { ok: true, value: { seatIndex: late.seatIndex, modelAssignment: assignmentOfSeat(request, lateSeat) } };
  }

  /**
   * A rejected prepare: the class is what callers switch on, but discarding the prepare's own
   * reason left an operator with `brief-rejected` and nothing else: the
   * reason had to be recovered by re-running `brief prepare` by hand with a
   * reconstructed request. `briefRejectionResult` keeps the class first in
   * the string so prefix matching still works, and the detail follows it,
   * flattened and bounded.
   */
  private async recordRejectedBrief(
    request: StartLaneRunRequest,
    briefResult: Extract<
      Awaited<ReturnType<PrepareBriefPackagePort['prepareBriefPackage']>>,
      { readonly outcome: 'rejected' }
    >,
    ownsSlot = true,
  ): Promise<StartLaneRunResult> {
    const rejected = await this.recordIncomplete(
      request,
      'brief',
      briefRejectionResult(request, briefResult.reason, briefResult.reasonClass).reason,
    );
    // RM-C: a rejection is deterministic for this brief and the driver does not
    // retry it by itself, so holding the slot only leaks capacity; a manual
    // retry with the same ids simply re-reserves.
    // The fact is recorded first; the worktree stays. A failing release
    // never alters the incomplete result.
    // The release is fenced on the attempt: it runs only when a reservation
    // is still held for exactly this attempt, and it is keyed by that id, so
    // another attempt's reservation is never touched. With none held it is a
    // no-op (a concurrent release or abandon got there first). A resumed start that found
    // the slot already held keeps it: an identical call may be working in it.
    if (!ownsSlot) {
      return rejected;
    }
    try {
      const held = await this.heldReservationFor(request.attemptId);
      if (held !== null && held.attemptId === request.attemptId && held.held) {
        await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
      }
    } catch {
      // best-effort
    }
    return rejected;
  }

  /** Step 4: the first attempt, intent-recorded; null on success. */
  private async persistFirstAttempt(
    request: StartLaneRunRequest,
    start: ValidatedStart,
    prepared: PreparedStart,
    reserved: ReservedStart,
  ): Promise<StartLaneRunResult | null> {
    const attemptSave = await this.saveFirstAttempt(request, start.planValue, prepared, reserved);
    // A saved attempt that differs leaves nothing to dispatch: the slot taken for it is released.
    if (attemptSave?.outcome === 'incomplete' && attemptSave.reason === 'attempt-differs') {
      await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    }
    return attemptSave;
  }

  /**
   * Step 5: the run. A throwing store (a crash at this step) is read the
   * same way as a refusal: re-read; the run listing the attempt first is a
   * completed retry, anything else is `incomplete run run-exists`.
   */
  private async persistRun(
    request: StartLaneRunRequest,
    start: ValidatedStart,
    prepared: PreparedStart,
    reservation: { hostName: string; worktreePath: string },
    salvage?: { readonly branchName: string; readonly resumedFromRunId: string | undefined },
  ): Promise<StartLaneRunResult> {
    const deps = this.deps!;
    let created: Awaited<ReturnType<StartLaneRunDependencies['runRepo']['create']>>;
    try {
      created = await deps.runRepo.create({
        version: 1,
        runId: request.runId,
        workOrderId: request.brief.workOrderId,
        tier: request.tier,
        seatPlanRef: deps.computeDigest(JSON.stringify(start.planValue.toJSON())),
        cursors: { 'first-pass': null, fix: null, review: null },
        round: 0,
        attemptIds: [request.attemptId],
        prNumber: null,
        parked: null,
        parkCount: 0,
        lease: null,
        revision: 1,
        runPolicyRevision: request.runPolicyRevision,
        branchName: salvage?.branchName ?? branchForRun(request.runId),
        ...(salvage?.resumedFromRunId === undefined ? {} : { resumedFromRunId: salvage.resumedFromRunId }),
        baseBranch: start.baseBranch,
        ...loweredFixRoundLimit(request.tier, prepared.fixRoundLimit, deps.reviewFixRounds),
      });
    } catch {
      created = { outcome: 'refused', reason: 'run-exists' };
    }
    if (created.outcome !== 'saved') {
      const reread = await deps.runRepo.get(request.runId);
      if (reread !== null && reread.attemptIds[0] === request.attemptId) {
        return (await this.giveUpIfOrderClosed(request)) ?? this.startedResult(request, reservation);
      }
      return await this.recordIncomplete(request, 'run', 'run-exists');
    }

    const closed = await this.giveUpIfOrderClosed(request);
    if (closed !== null) {
      return closed;
    }

    // Step 6: started.
    return this.startedResult(request, reservation);
  }

  /**
   * A close of the work order (which takes no driver lease for an order with no run) may have
   * landed between the first read and the run record: re-read, and when the order is no longer
   * open cancel the attempt, release its slot and mark the run stopped so nothing dispatches it.
   * A run that cannot be marked is recorded incomplete (`work-order-closed`), naming the run.
   */
  private async giveUpIfOrderClosed(request: StartLaneRunRequest): Promise<StartLaneRunResult | null> {
    const deps = this.deps!;
    const settled = await deps.workOrderRepo.findWorkOrderById(request.brief.workOrderId);
    const settledState = settled === null ? undefined : WorkOrderState.create(settled.state).value;
    if (settledState !== undefined && !settledState.isTerminal()) {
      return null;
    }
    // Fail closed: only a confirmed cancel frees the slot and stops the run. A refused (or failed) cancel
    // means a concurrent transition moved the attempt, which may be using the slot; leave all of it
    // to the operator or the reaper.
    let cancelled = false;
    try {
      const answer = await deps.cancelPreparedAttempt.cancelPreparedAttempt({ attemptId: request.attemptId, nowIso: request.nowIso });
      cancelled = answer.outcome === 'cancelled';
    } catch {
      cancelled = false;
    }
    if (!cancelled) {
      return await this.recordIncomplete(request, 'run', 'work-order-closed');
    }
    await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    if (!(await this.markRunStopped(request))) {
      return await this.recordIncomplete(request, 'run', 'work-order-closed');
    }
    return { outcome: 'refused', reason: 'work-order-not-open' };
  }

  /** Stops a run whose start was abandoned while it was recorded; false when its attempt already went further. */
  private async stopAbandonedRun(request: AbandonStartRequest): Promise<boolean> {
    const deps = this.deps!;
    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (attempt?.state === 'intent-recorded') {
      const { attemptId, nowIso } = request;
      const answer = await deps.cancelPreparedAttempt.cancelPreparedAttempt({ attemptId, nowIso });
      return answer.outcome === 'cancelled' && (await this.markRunStopped(request));
    }
    return attempt?.state === 'cancelled' && (await this.markRunStopped(request));
  }

  /** Appends the `stopped` conduct entry for the run; false when it cannot be appended. */
  private async markRunStopped(request: Pick<StartLaneRunRequest, 'runId' | 'nowIso'>): Promise<boolean> {
    const deps = this.deps!;
    try {
      if (deps.runJournal.append === undefined || deps.newEntryId === undefined) {
        return false;
      }
      const appended = await deps.runJournal.append({
        version: 1,
        entryId: deps.newEntryId(),
        kind: 'conduct',
        key: null,
        runId: request.runId,
        recordedAtIso: request.nowIso,
        mode: null,
        expectedRevision: null,
        mintedId: null,
        outcome: null,
        reasonCode: null,
        detail: null,
        grantId: null,
        state: 'stopped',
      });
      return appended.outcome === 'appended';
    } catch {
      return false;
    }
  }

  async abandonStart(request: AbandonStartRequest): Promise<AbandonStartResult> {
    if (this.deps === undefined) {
      throw new Error('Not implemented: StartLaneRunUseCase');
    }
    const deps = this.deps;
    // Input boundary: the request is read once through the snapshot and every
    // later field comes from that snapshot. A missing detector, a hostile or
    // prototype-polluting request, or one that is not a plain object is a
    // typed refusal, never a thrown error.
    if (typeof deps.isProxy !== 'function') {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const snap = snapshotPlainData(request, deps.isProxy);
    if (!snap.ok || !isPlainAbandonSnapshot(snap.value) || hasReservedKey(snap.value)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const read = abandonRequestOf(snap.value);
    if (read === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // A run exists: the start completed (or another driver completed it);
    // stop the run instead. The worktree and the brief stay (D15: nothing
    // removes a worktree; the reaper reports it under its kinds). No start of
    // this run can still use an open intent, and one left by a request with
    // another branch or head has no other way out, so they are closed here.
    const run = await deps.runRepo.get(read.runId);
    if (run !== null) {
      await this.closeOpenStartResumeIntents(read.runId, read.nowIso);
      return { outcome: 'refused', reason: 'run-exists' };
    }
    const attemptRead = await this.readAttempt(read.attemptId);
    if (!attemptRead.ok) {
      return attemptRead.result;
    }
    const attempt = attemptRead.value;
    if (attempt !== null) {
      if (attempt.state !== 'intent-recorded') {
        // An attempt that may still run keeps its slot: releasing it would
        // let another lane into the same worktree.
        if (!CAPACITY_RELEASE_STATES.includes(attempt.state)) {
          return { outcome: 'refused', reason: 'attempt-not-prepared' };
        }
        // A final attempt's held reservation is released, otherwise a
        // cancelled or completed attempt would leak its slot forever. The
        // worktree the attempt may name is never touched (D15: nothing
        // removes a worktree).
        const released = await deps.executionJournal.releaseCapacityReservation(
          read.attemptId,
          read.nowIso,
        );
        await this.closeOpenStartResumeIntents(read.runId, read.nowIso);
        return {
          outcome: 'abandoned',
          capacity: released ? 'released' : 'none-held',
          attemptCancelled: false,
        };
      }
      const cancelled = await deps.cancelPreparedAttempt.cancelPreparedAttempt({
        attemptId: read.attemptId,
        nowIso: read.nowIso,
      });
      if (cancelled.outcome !== 'cancelled') {
        return { outcome: 'refused', reason: 'attempt-not-prepared' };
      }
      await this.closeOpenStartResumeIntents(read.runId, read.nowIso);
      // A start past its last check may have recorded the run meanwhile.
      if ((await deps.runRepo.get(read.runId)) !== null && !(await this.stopAbandonedRun(read))) {
        return { outcome: 'refused', reason: 'run-exists' };
      }
      return { outcome: 'abandoned', capacity: cancelled.capacity, attemptCancelled: true };
    }
    const released = await deps.executionJournal.releaseCapacityReservation(
      read.attemptId,
      read.nowIso,
    );
    await this.closeOpenStartResumeIntents(read.runId, read.nowIso);
    if ((await deps.runRepo.get(read.runId)) !== null && !(await this.stopAbandonedRun(read))) {
      return { outcome: 'refused', reason: 'run-exists' };
    }
    return {
      outcome: 'abandoned',
      capacity: released ? 'released' : 'none-held',
      attemptCancelled: false,
    };
  }

  /**
   * Best effort: close every open `start-resume` intent of the abandoned run
   * with one `cancelled-unstarted` result each. A failed read or append never
   * changes the abandon's answer, and one failed close never stops the others.
   *
   * The journal is read once. An intent another writer appends after that
   * read stays open, as does one whose close failed; abandoning the same run
   * again closes it.
   */
  private async closeOpenStartResumeIntents(runId: string, nowIso: string): Promise<void> {
    const { runJournal, newEntryId } = this.deps!;
    if (runJournal.append === undefined || newEntryId === undefined) {
      return;
    }
    let openKeys: readonly string[];
    try {
      openKeys = findOpenStartResumeKeysForRun(await runJournal.listForRun(runId));
    } catch {
      return;
    }
    for (const key of openKeys) {
      try {
        await runJournal.append({
          version: 1,
          entryId: newEntryId(),
          kind: 'result',
          key,
          runId,
          recordedAtIso: nowIso,
          mode: null,
          expectedRevision: null,
          mintedId: null,
          outcome: 'cancelled-unstarted',
          reasonCode: 'abandoned',
          detail: null,
          grantId: null,
          state: null,
        });
      } catch {
        // This key stays open; the next one is still closed.
      }
    }
  }

  /** A run already lists the attempt first: a retry after completion. */
  private async startedAfterCompletion(
    request: StartLaneRunRequest,
    run: LaneRunRecord,
  ): Promise<StartLaneRunResult> {
    const read = await this.readAttempt(request.attemptId);
    if (!read.ok) {
      return read.result;
    }
    const attempt = read.value;
    const held = await this.heldReservationFor(request.attemptId);
    const hostName = attempt?.runner?.hostName ?? held?.hostName ?? '';
    const worktreePath = attempt?.worktreePath ?? held?.worktreePath ?? '';
    if (hostName === '' || worktreePath === '') {
      // Neither the attempt's runner host nor a held reservation gives a host
      // and worktree path: incomplete, never `started` with an empty host or
      // path.
      return await this.recordIncomplete(request, 'attempt', 'attempt-incomplete');
    }
    return { outcome: 'started', runId: run.runId, attemptId: request.attemptId, hostName, worktreePath };
  }

  private startedResult(
    request: StartLaneRunRequest,
    reservation: { hostName: string; worktreePath: string },
  ): StartLaneRunResult {
    return {
      outcome: 'started',
      runId: request.runId,
      attemptId: request.attemptId,
      hostName: reservation.hostName,
      worktreePath: reservation.worktreePath,
    };
  }

  private async heldReservationFor(attemptId: string): Promise<CapacityReservationRecord | null> {
    const held = (await this.deps!.executionJournal.listActiveReservations()).find(
      (reservation) => reservation.attemptId === attemptId && reservation.held,
    );
    return held ?? null;
  }

  /**
   * Build the `incomplete` result and, when the ledger is reachable, append
   * one closed-code fact for it. The reason string is unchanged; the ledger
   * stores only the closed code. A missing or failing append never changes
   * the result — the `incomplete` object is returned either way.
   */
  private async recordIncomplete(
    request: StartLaneRunRequest,
    step: StartLaneRunStep,
    reason: StartLaneRunIncompleteReason | string,
  ): Promise<StartLaneRunResult> {
    const code = startIncompleteReasonCode(reason);
    if (code !== null && typeof this.deps!.executionJournal.appendStartIncomplete === 'function') {
      try {
        await this.deps!.executionJournal.appendStartIncomplete({
          attemptId: request.attemptId,
          runId: request.runId,
          step,
          reasonCode: code,
          recordedAtIso: request.nowIso,
        });
      } catch {
        // The incomplete result is returned regardless of the ledger outcome.
      }
    }
    return incomplete(request.runId, request.attemptId, step, reason);
  }

  /**
   * CB-D2 (CB2): choose the first attempt's base commit — the attempt's own
   * frozen 40-hex tip on a retry, else the forge tip of the run's base
   * branch. A missing base branch releases the reservation and refuses the
   * start; an unknown or refused tip is an incomplete `worktree` step with
   * the reservation held.
   */
  private async resolveWorktreeBaseTip(
    request: StartLaneRunRequest,
    attempt: AttemptRecord | null,
    clonePath: string,
    recordedHost: AttemptRunnerRecord,
    baseBranch: BaseBranchValue,
    expectedRepository: string,
    ownsSlot = true,
  ): Promise<
    | { readonly outcome: 'tip'; readonly tip: string }
    | { readonly outcome: 'refused'; readonly result: StartLaneRunResult }
  > {
    if (attempt !== null && ATTEMPT_BASE_COMMIT_PATTERN.test(attempt.baseCommit)) {
      return { outcome: 'tip', tip: attempt.baseCommit };
    }
    const deps = this.deps!;
    const resolveRequest: ResolveBaseTipRequest = {
      clonePath,
      baseBranch,
      recordedHost,
      expectedRepository,
    };
    const resolved: ResolveBaseTipResult | undefined = await deps.workspace.resolveBaseTip?.(
      resolveRequest,
    );
    if (resolved === undefined) {
      return {
        outcome: 'refused',
        result: await this.recordIncomplete(request, 'worktree', 'base-tip-unknown'),
      };
    }
    if (resolved.outcome === 'resolved') {
      return { outcome: 'tip', tip: resolved.tip };
    }
    if (resolved.outcome === 'missing' && ownsSlot) {
      await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
      return {
        outcome: 'refused',
        result: { outcome: 'refused', reason: 'base-branch-missing' },
      };
    }
    if (resolved.outcome === 'refused' && resolved.reason === 'clone-config-untrusted') {
      return {
        outcome: 'refused',
        result: await this.recordIncomplete(
          request,
          'worktree',
          withMaskedKeys('worktree-clone-config-untrusted', resolved.keys),
        ),
      };
    }
    return {
      outcome: 'refused',
      result: await this.recordIncomplete(request, 'worktree', 'base-tip-unknown'),
    };
  }

  /** Step 1 of a start: a held reservation is refreshed and checked, else reserved afresh. */
  private async reserveForStart(
    request: StartLaneRunRequest,
    seat: ReserveSeatRef,
    { attempt, projectScope }: ValidatedStart,
  ): Promise<
    | { readonly ok: true; readonly host: StartReservedHost; readonly fresh: boolean }
    | { readonly ok: false; readonly result: StartLaneRunResult }
  > {
    // A saved first attempt is bound to its host's worktree: before ANY reserve, on every retry,
    // a saved attempt whose host is not eligible refuses without reserving.
    const savedHost = savedAttemptHostOf(attempt);
    const savedRefusal = await this.refuseIfSavedHostIneligible(request, savedHost, projectScope);
    if (savedRefusal !== null) {
      return { ok: false, result: savedRefusal };
    }
    const refreshed = await this.refreshHeld(request);
    if (!refreshed.ok) {
      return refreshed;
    }
    const settled = await this.settleHeldReservation(request, refreshed.held, savedHost === null ? seat.tool : null, projectScope, attempt !== null);
    if (!settled.ok) {
      return settled;
    }
    const chosen = await this.hostOfHeldOrFresh(request, settled.held, seat, projectScope);
    if (!chosen.ok) {
      return chosen;
    }
    // KF-8: a blank alias is no alias, and an ssh reservation without an alias, or an opencode
    // host without a port, can never be confirmed against the installation (H9b2): released.
    const host = chosen.host;
    if (savedHost !== null && host.hostName !== savedHost) {
      // An eligible saved host is the only host the attempt can run on: a reserve elsewhere is released.
      return { ok: false, result: await this.releaseAsDiffers(request) };
    }
    const sshAlias = host.sshAlias?.trim() || null;
    if ((host.transport === 'ssh' && sshAlias === null) || (host.hostKind === 'opencode' && host.port === null)) {
      return { ok: false, result: await this.releaseAsIncomplete(request) };
    }
    return { ok: true, host: { ...host, sshAlias }, fresh: settled.held === null };
  }

  /**
   * CB2b: a reservation held from an earlier try (or made before the host rule existed) is
   * reused only on a host that serves the run's project. CB33: a stale one is released and the
   * attempt is reserved afresh on any eligible host under the same capacity rules. So is one whose
   * host runs another seat tool than the seat this try settled on (`seatTool`; null when a saved
   * attempt binds the host): a brief without a plan is drawn anew until an attempt is saved.
   */
  private async settleHeldReservation(
    request: StartLaneRunRequest,
    held: Awaited<ReturnType<StartLaneRunUseCase['heldReservationFor']>>,
    seatTool: 'opencode' | 'agy' | null,
    projectScope: ProjectHostScope,
    hasSavedAttempt: boolean,
  ): Promise<
    | { readonly ok: true; readonly held: Awaited<ReturnType<StartLaneRunUseCase['heldReservationFor']>> }
    | { readonly ok: false; readonly result: StartLaneRunResult }
  > {
    if (held === null || !hasHeldHost(held)) {
      return { ok: true, held };
    }
    const stale = await this.releaseIfStale(request, held, projectScope, hasSavedAttempt);
    if (stale !== 'serves' && stale !== 'reserve-afresh') {
      return { ok: false, result: stale };
    }
    if (stale === 'serves' && seatTool !== null && held.hostKind !== seatTool) {
      await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
      return { ok: true, held: null };
    }
    return { ok: true, held: stale === 'serves' ? held : null };
  }

  /** A held reservation's host, or a fresh reservation when none is held; an incomplete held one is released. */
  private async hostOfHeldOrFresh(
    request: StartLaneRunRequest,
    held: Awaited<ReturnType<StartLaneRunUseCase['heldReservationFor']>>,
    seat: ReserveSeatRef,
    projectScope: ProjectHostScope,
  ): Promise<{ readonly ok: true; readonly host: StartReservedHost } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    if (held === null) {
      return await this.reserveAfresh(request, seat, projectScope);
    }
    if (!hasHeldHost(held)) {
      // A held but incomplete reservation is released, never re-reserved over.
      return { ok: false, result: await this.releaseAsIncomplete(request) };
    }
    return {
      ok: true,
      host: {
        hostName: held.hostName,
        hostKind: held.hostKind,
        worktreePath: held.worktreePath,
        // KF-8: a legacy record (fields absent) derives its transport from the alias it carries.
        transport: held.transport ?? (held.sshAlias?.trim() ? 'ssh' : 'local'),
        sshAlias: held.sshAlias ?? null,
        port: held.port ?? null,
      },
    };
  }

  /** Releases the attempt's reservation and reports `incomplete attempt attempt-differs`. */
  private async releaseAsDiffers(request: StartLaneRunRequest): Promise<StartLaneRunResult> {
    await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
  }

  /** Releases the attempt's reservation and reports `incomplete reserve` (the retry starts clean). */
  private async releaseAsIncomplete(request: StartLaneRunRequest): Promise<StartLaneRunResult> {
    await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    return await this.recordIncomplete(request, 'reserve', 'reservation-incomplete');
  }

  /** ORR1: a retry restarts the reaper grace window; returns the refreshed held reservation, or none held. */
  private async refreshHeld(
    request: StartLaneRunRequest,
  ): Promise<{ readonly ok: true; readonly held: Awaited<ReturnType<StartLaneRunUseCase['heldReservationFor']>> } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    const deps = this.deps!;
    const held = await this.heldReservationFor(request.attemptId);
    if (held === null) {
      return { ok: true, held };
    }
    // The refresh is conditional under the reservations lock: a reservation reaped or re-granted
    // since it was read is never re-held, and the start fails closed.
    const refresh = deps.executionJournal.refreshCapacityReservationIfHeld;
    const failed = async () => ({
      ok: false as const,
      result: await this.recordIncomplete(request, 'reserve', 'reservation-refresh-failed'),
    });
    if (refresh === undefined) {
      return await failed();
    }
    try {
      const refreshed = await refresh.call(deps.executionJournal, {
        attemptId: request.attemptId,
        reservationId: held.id,
        observedReservedAtIso: held.reservedAtIso,
        refreshedAtIso: request.nowIso,
      });
      return refreshed.outcome === 'refreshed' ? { ok: true, held: refreshed.reservation } : await failed();
    } catch {
      return await failed();
    }
  }

  /** The `no-capacity` start result of a reserve that found none, with its decoded reason and blockers. */
  private noCapacityResult(
    reserved: Extract<LaneRunFirstReservationResult, { readonly outcome: 'no-capacity' }>,
    isProxy: (value: unknown) => boolean,
  ): StartLaneRunResult {
    const blockedBy = ownDataField(reserved, 'blockedBy', isProxy);
    const reason = admissionReason(ownDataField(reserved, 'reason', isProxy), isProxy(blockedBy) ? undefined : blockedBy, isProxy);
    return {
      outcome: 'no-capacity',
      ...(reason === undefined ? {} : { reason }),
      ...(blockedBy === undefined || isProxy(blockedBy) ? {} : { blockedBy: blockedBy as NonNullable<typeof reserved.blockedBy> }),
    };
  }

  /**
   * The refusal of a reserve. `reservation-incomplete` never reaches the caller as a start refusal:
   * the reserve released it, so nothing is held and the caller may retry or choose another work order.
   */
  private reserveRefusalResult(
    reserved: Extract<LaneRunFirstReservationResult, { readonly outcome: 'refused' }>,
    isProxy: (value: unknown) => boolean,
  ): StartLaneRunResult {
    const reason: StartLaneRunRefusal =
      reserved.reason === 'reservation-incomplete' ? 'reserve-refused' : reserved.reason;
    const rawDetail = reserved.reason === 'no-project-host' ? ownDataField(reserved, 'detail', isProxy) : undefined;
    const detail = typeof rawDetail === 'string' ? rawDetail.slice(0, 400) : undefined;
    return { outcome: 'refused', reason, ...(detail === undefined ? {} : { detail }) };
  }

  /** The first reservation of an attempt through the capacity port: reserved, no capacity or refused. */
  private async reserveAfresh(
    request: StartLaneRunRequest,
    seat: ReserveSeatRef,
    projectScope: ProjectHostScope,
  ): Promise<{ readonly ok: true; readonly host: StartReservedHost } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    const deps = this.deps!;
    const isProxy = this.deps?.isProxy ?? (() => true);
    const reserved = await deps.capacity.reserveFirst({
      attemptId: request.attemptId,
      workOrderId: request.brief.workOrderId,
      seatTool: seat.tool,
      project: projectScope,
      nowIso: request.nowIso,
      ...(await this.avoidedHostsOf(seat)),
    });
    if (reserved.outcome === 'no-capacity') {
      return { ok: false, result: this.noCapacityResult(reserved, isProxy) };
    }
    if (reserved.outcome === 'refused') {
      return { ok: false, result: this.reserveRefusalResult(reserved, isProxy) };
    }
    return {
      ok: true,
      host: {
        hostName: reserved.hostName,
        hostKind: reserved.hostKind,
        worktreePath: reserved.worktreePath,
        transport: reserved.transport,
        sshAlias: reserved.sshAlias,
        port: reserved.port,
      },
    };
  }

  /**
   * The hosts the seat is reserved away from, asked in `reserveAfresh` only.
   * A throw, an absent dependency or an answer that is empty or not an array
   * is no avoidance, so the request stays as before.
   */
  private async avoidedHostsOf(seat: ReserveSeatRef): Promise<{ readonly avoidHosts?: readonly string[] }> {
    const avoidHostsFor = this.deps?.avoidHostsFor;
    if (avoidHostsFor === undefined) {
      return {};
    }
    try {
      const answer = await avoidHostsFor({ model: seat.model, tool: seat.tool });
      if (Array.isArray(answer) && answer.length > 0) {
        return { avoidHosts: answer };
      }
      return {};
    } catch {
      return {};
    }
  }

  /** CB33: a saved attempt on an ineligible host refuses `no-project-host`, releasing any held slot, reserving none. */
  private async refuseIfSavedHostIneligible(
    request: StartLaneRunRequest,
    savedHost: string | null,
    projectScope: ProjectHostScope,
  ): Promise<StartLaneRunResult | null> {
    if (savedHost === null) {
      return null;
    }
    const serves = this.deps!.capacity.hostServesProject(savedHost, projectScope);
    if (serves.serves) {
      return null;
    }
    if ((await this.heldReservationFor(request.attemptId)) !== null) {
      await this.deps!.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    }
    return { outcome: 'refused', reason: 'no-project-host', detail: serves.detail };
  }

  /**
   * CB33: a held reservation is reused only on a host that still serves the project. A stale
   * one is released; the start then reserves afresh, unless an attempt is already saved for it
   * (a crash between the attempt save and the run create): that attempt is bound to the stale
   * host's worktree, whose path is immutable, so the start refuses and holds no new slot.
   */
  private async releaseIfStale(
    request: StartLaneRunRequest,
    held: { readonly hostName?: string | null; readonly slotIndex: number },
    projectScope: ProjectHostScope,
    hasSavedAttempt: boolean,
  ): Promise<'serves' | 'reserve-afresh' | StartLaneRunResult> {
    const deps = this.deps!;
    const heldServes = deps.capacity.hostServesProject(held.hostName ?? '', projectScope, held.slotIndex);
    if (heldServes.serves) {
      return 'serves';
    }
    await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    if (hasSavedAttempt) {
      return { outcome: 'refused', reason: 'no-project-host', detail: heldServes.detail };
    }
    return 'reserve-afresh';
  }

  /**
   * Save the first attempt: a fresh `intent-recorded` record, or an existing
   * `intent-recorded` record at the same path and work order whose digest
   * and brief path are overwritten when they differ; any other record is
   * `attempt-differs`. The reservation's recorded host is stamped on the
   * attempt as `runner` (KF-10) so the first dispatch reads the frozen
   * manifest through that host before any runner is contacted. Returns null
   * on success.
   */
  private async saveFirstAttempt(
    request: StartLaneRunRequest,
    plan: SeatPlan,
    prepared: PreparedStart,
    reserved: ReservedStart,
  ): Promise<StartLaneRunResult | null> {
    const { seatIndex, briefDigest, briefPackagePath, attempt: existing = null } = prepared;
    const selectedSeat = plan.getSeats('first-pass')[seatIndex];
    if (selectedSeat === undefined) {
      return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
    }
    if (existing !== null) {
      return await this.reconcileExistingAttempt(
        request,
        existing,
        reserved.reservation,
        briefDigest,
        briefPackagePath,
        reserved.recordedHost,
      );
    }
    return await this.saveAttemptRecord(request, firstAttemptOf(request, plan, seatIndex, selectedSeat, reserved, prepared));
  }

  /** A saved attempt: the same identity is kept (its digest, brief path and runner brought up to date), any other is `attempt-differs`. */
  private async reconcileExistingAttempt(
    request: StartLaneRunRequest,
    existing: AttemptRecord,
    reservation: { hostName: string; hostKind: 'opencode' | 'agy'; worktreePath: string },
    briefDigest: string,
    briefPackagePath: string,
    recordedHost: AttemptRunnerRecord,
  ): Promise<StartLaneRunResult | null> {
    if (!isThisStart(existing, request, reservation.worktreePath)) {
      return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
    }
    // Saved even when nothing differs: the revision check is what proves the record is still the one read
    // before the worktree and the brief were prepared.
    const updated: AttemptRecord = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      briefDigest,
      briefPackagePath,
      ...(existing.runner == null ? { runner: recordedHost } : {}),
      updatedAtIso: request.nowIso,
    };
    return await this.saveAttemptRecord(request, updated);
  }

  /** Saves the attempt record; a throwing store is `incomplete attempt attempt-save-failed`. Null on success. */
  private async saveAttemptRecord(
    request: StartLaneRunRequest,
    record: AttemptRecord,
  ): Promise<StartLaneRunResult | null> {
    try {
      await this.deps!.attemptRepo.saveAttempt(record);
    } catch {
      return await this.recordIncomplete(request, 'attempt', 'attempt-save-failed');
    }
    return null;
  }
}

/** Whether a saved attempt is the undispatched one of this very start. */
function isThisStart(attempt: AttemptRecord, request: StartLaneRunRequest, worktreePath: string): boolean {
  return (
    attempt.state === ('intent-recorded' satisfies AttemptStateValue) &&
    attempt.worktreePath === worktreePath &&
    attempt.workOrderId === request.brief.workOrderId
  );
}

/** The first attempt's `intent-recorded` record. */
function firstAttemptOf(
  request: StartLaneRunRequest,
  plan: SeatPlan,
  seatIndex: number,
  selectedSeat: SeatPlanSeat,
  { reservation, recordedHost }: ReservedStart,
  { baseCommit, briefDigest, briefPackagePath }: Pick<AttemptRecord, 'baseCommit' | 'briefDigest' | 'briefPackagePath'>,
): AttemptRecord {
  return {
    id: request.attemptId,
    workOrderId: request.brief.workOrderId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: reservation.worktreePath,
    baseCommit,
    state: 'intent-recorded',
    outcome: null,
    briefDigest,
    briefPackagePath,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: plan.toJSON(),
    seatSelection: seatSelectionRecord('first-pass', seatIndex, selectedSeat),
    // `reviewerSeat: null`: dispatch binds its fallback reviewer (K4-5).
    reviewerSeat: null,
    // The reservation's recorded host rides the first attempt as `runner`
    // (KF-10): the frozen-manifest reads before the first dispatch resolve
    // the reserved host instead of falling back to the local executor.
    runner: recordedHost,
    createdAtIso: request.nowIso,
    updatedAtIso: request.nowIso,
  };
}

/** The pre-read journal state of one salvage-resume request. */
interface StartResumeJournalRead {
  readonly decision: StartResumeJournalDecision;
  readonly runEntries: readonly LaneRunJournalEntryRecord[];
  readonly entriesForKey: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
}

/** The fix seat the resumed run's first attempt takes. */
interface SalvageFixSeat {
  readonly seatIndex: number;
  readonly seat: SeatPlanSeat;
  readonly modelAssignment: BriefModelAssignment;
}

/** Everything steps 10–15 need after the intent is open. */
interface SalvageIntentContext {
  readonly request: StartLaneRunRequest;
  readonly entry: ValidatedResumeEntry;
  readonly start: ValidatedStart;
  readonly brief: PrepareBriefPackageUseCaseRequest;
  readonly seat: SalvageFixSeat;
  readonly host: StartReservedHost;
  readonly recordedHost: AttemptRunnerRecord;
  readonly activeKey: string;
  /**
   * Whether no other call can be working in the slot: this call opened the intent or reserved the
   * slot itself. A retry that found both already there cannot tell a dead call from one still at
   * work, so it never releases the slot; an abandon does.
   */
  readonly ownsSlot: boolean;
}

/** The brief as JSON with its object keys sorted: the order they were written in is no change of the request. */
function canonicalBriefJson(brief: unknown): string {
  return JSON.stringify(brief, (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
      : value,
  );
}

/** The key of the first recorded start of one run that is open or completed, in append order; null without one. */
function firstStartResumeKeyOf(runEntries: readonly LaneRunJournalEntryRecord[]): string | null {
  const given = new Set(
    runEntries.filter((entry) => entry.kind === 'result' && START_GIVEN_UP.has(entry.outcome)).map((entry) => entry.key),
  );
  const first = runEntries.find(
    (entry) =>
      entry.kind === 'intent' &&
      entry.key !== null &&
      !given.has(entry.key) &&
      parseLaneRunKey(entry.key)?.kind === 'start-resume',
  );
  return first?.key ?? null;
}

/** The results that end a start without a run. */
const START_GIVEN_UP: ReadonlySet<LaneRunJournalEntryRecord['outcome']> = new Set(['refused', 'not-started', 'cancelled-unstarted']);

/**
 * The run id of the first open `start-resume` intent in the pre-read entries,
 * or null when none holds one. Used only to name the run that must be
 * abandoned again when a conflict has an open intent behind it.
 */
function openStartResumeIntentRunId(
  runEntries: readonly LaneRunJournalEntryRecord[],
  entriesForKey: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
): string | null {
  const entries = [...runEntries, ...[...entriesForKey.values()].flat()];
  const closedKeys = new Set(
    entries
      .filter((entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous' && entry.outcome !== 'uncertain')
      .map((entry) => entry.key),
  );
  const open = entries.find(
    (entry) =>
      entry.kind === 'intent' &&
      entry.key !== null &&
      !closedKeys.has(entry.key) &&
      parseLaneRunKey(entry.key)?.kind === 'start-resume',
  );
  return open?.runId ?? null;
}

/** The host a start's reservation names. */
interface StartReservedHost {
  readonly hostName: string;
  readonly hostKind: 'opencode' | 'agy';
  readonly worktreePath: string;
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
}

/** The host a saved first attempt is bound to, or null when none or none recorded. */
function savedAttemptHostOf(attempt: AttemptRecord | null): string | null {
  const hostName = attempt?.runner?.hostName;
  return typeof hostName === 'string' && hostName.trim() !== '' ? hostName : null;
}

/** Whether a held reservation names its host, kind and worktree. */
function hasHeldHost<T extends { hostName?: string | null; worktreePath?: string | null; hostKind?: 'opencode' | 'agy' | null }>(
  held: T,
): held is T & { hostName: string; worktreePath: string; hostKind: 'opencode' | 'agy' } {
  return held.hostName != null && held.worktreePath != null && held.hostKind != null;
}

/** Whether the run `runId` belongs to the work order `workOrderId`. */
function runsSameWorkOrder(
  runs: readonly LaneRunRecord[],
  runId: string,
  workOrderId: string,
): boolean {
  const run = runs.find((candidate) => candidate.runId === runId);
  return run !== undefined && run.workOrderId === workOrderId;
}
