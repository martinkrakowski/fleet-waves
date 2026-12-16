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
 * | 5 run | the run | `started` | `refused run-exists` | — |
 *
 * Which releases a held reservation with no run: start's own retry (it
 * completes the run), `abandonStart` (it releases), or, for a rejected brief
 * only, the rejection itself. The reaper never
 * does: with this order a held reservation with an absent attempt is
 * exactly a start in progress, which the reaper cannot tell from a crashed
 * one. The prepare notes D7 are K6's and are not placed here.
 */

import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { DEFAULT_BASE_BRANCH, parseBaseBranch } from '../../domain/base-branch.js';
import type { BaseBranchValue } from '../../domain/base-branch.js';
import { isConductorHalted } from '../../domain/conductor-halt.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { SeatHistoryEntry } from '../../domain/seat-selection.js';
import {
  FREE_SEATS_NOT_ALLOWED_REASON,
  seatPlanNamesCatalogueSeats,
  selectSeat,
  seatMatchesAssignment,
  seatSelectionRecord,
} from '../../domain/seat-selection.js';
import type { FreeSeatBarResolver } from './free-seat-eligibility.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import { isCalendarDateTime } from '../../domain/plain-record-reads.js';
import {
  ATTEMPT_ID_PATTERN,
  startIncompleteReasonCode,
  type StartIncompleteReasonCode,
} from '../../domain/start-incomplete-fact.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { AttemptStateValue } from '../../domain/value-objects/AttemptState.vo.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import { WorkOrderState } from '../../domain/value-objects/WorkOrderState.vo.js';
import type { AttemptRecord, AttemptRunnerRecord, CapacityReservationRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type {
  AbandonStartRequest,
  AbandonStartResult,
  StartLaneRunPort,
  StartLaneRunRefusal,
  StartLaneRunRequest,
  StartLaneRunResult,
  StartLaneRunStep,
} from '../ports/in/StartLaneRunPort.in-port.js';
import type { CancelPreparedAttemptPort } from '../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { CommitSeatSelectionPort } from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type { PrepareBriefPackagePort, PrepareBriefPackageRequest } from '../ports/in/PrepareBriefPackagePort.in-port.js';
import { applyCiGateParity, isPlatformRepository } from '../../domain/ci-gate-parity.js';
import type { LaneRunFirstReservationResult } from '../ports/out/LaneRunStartCapacityPort.out-port.js';
import type { ProjectHostScope } from '../../domain/project-host-scope.js';
import type { PrepareBriefPackageUseCaseRequest } from './PrepareBriefPackageUseCase.use-case.js';
import { validateStaticBriefRequest } from './PrepareBriefPackageUseCase.use-case.js';
import { isAcceptanceSpecShellError } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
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
  readonly workspace: Pick<WorkspacePort, 'prepareLaneWorktree' | 'resolveBaseTip'>;
  readonly prepareBrief: PrepareBriefPackagePort;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get' | 'create' | 'list'>;
  /** `append` and `newEntryId` let a start that gave up on a closed work order mark its run stopped; absent, the start is recorded incomplete instead. */
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'> & Partial<Pick<LaneRunJournalPort, 'append'>>;
  readonly newEntryId?: () => string;
  readonly cancelPreparedAttempt: CancelPreparedAttemptPort;
  readonly computeDigest: (content: string) => string;
  /**
   * CB17: the free seat ids the work order's project may not use; the fixed first-pass seat skips
   * them. Absent: nothing is barred here (the rotation commit and the dispatch check still guard).
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
  /**
   * CB17: the installation's seat catalogue. When wired and it holds seats, every start path checks
   * that the request plan's implementer seats are the catalogue's own (id, tool, model) before any
   * reserve; an unreadable catalogue refuses. Absent, or an installation with no catalogue: not checked.
   */
  readonly seatCatalog?: Pick<SeatCatalogPort, 'readSeatCatalog'>;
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

export class StartLaneRunUseCase implements StartLaneRunPort {
  constructor(private readonly deps?: StartLaneRunDependencies) {}

  async startLaneRun(request: StartLaneRunRequest): Promise<StartLaneRunResult> {
    if (this.deps === undefined) {
      throw new Error('Not implemented: StartLaneRunUseCase');
    }
    const deps = this.deps;

    // Step 0: checks, no write.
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
    if (existingRun !== null) {
      if (existingRun.attemptIds[0] === request.attemptId) {
        return this.startedAfterCompletion(request, existingRun);
      }
      return { outcome: 'refused', reason: 'run-exists' };
    }
    const workOrder = await deps.workOrderRepo.findWorkOrderById(request.brief.workOrderId);
    if (workOrder === null) {
      return { outcome: 'refused', reason: 'work-order-missing' };
    }
    const workOrderState = WorkOrderState.create(workOrder.state);
    if (workOrderState.value === undefined) {
      // Unreadable work-order state refuses exactly like a missing work order;
      // never proceed to reserve.
      return { outcome: 'refused', reason: 'work-order-missing' };
    }
    if (workOrderState.value.isTerminal()) {
      return { outcome: 'refused', reason: 'work-order-not-open' };
    }
    const otherRuns = await deps.runRepo.list();
    const otherStates = await activeJournalStatesOf(otherRuns, deps.runJournal, request.runId);
    const activeForWorkOrder = otherStates.some(
      (other) =>
        !isTerminalRunState(other.state) &&
        runsSameWorkOrder(otherRuns, other.runId, request.brief.workOrderId),
    );
    if (activeForWorkOrder) {
      return { outcome: 'refused', reason: 'run-active-for-work-order' };
    }
    const profile = await deps.profileRead.readProjectProfile(request.brief.projectId);
    if (profile === null || profile.status === 'retired') {
      return { outcome: 'refused', reason: 'project-not-active' };
    }
    // RP1c: a present stored base branch must be `main` or `chain/<name>`; any
    // other value is refused here, before the capacity reserve, the worktree or
    // the brief, and is never coerced to `main`. An absent one is `main`.
    const baseBranch = resolveDeclaredWorkOrderBaseBranch(workOrder);
    if (baseBranch === null) {
      return { outcome: 'refused', reason: 'unsupported-base-branch' };
    }
    if (request.brief.seatPlan === undefined) {
      return { outcome: 'refused', reason: 'no-seat-plan' };
    }
    const plan = SeatPlan.create(request.brief.seatPlan);
    const planValue = plan.success === true ? plan.value : undefined;
    if (planValue === undefined) {
      return { outcome: 'refused', reason: 'no-seat-plan' };
    }
    if (request.brief.acceptanceSpec === undefined) {
      return { outcome: 'refused', reason: 'no-acceptance-spec' };
    }
    // Unit GATE1: a conducted start freezes the CI-parity gate command set —
    // every check CI's required `gate` job runs — before the brief is
    // validated and frozen. A spec that cannot carry the parity set (it would
    // exceed the command cap) is refused here with the same brief-rejection
    // shape a prepare would produce, before any reserve.
    const platformGate = isPlatformRepository(profile.repository);
    // Opt-in from the stored profile only (a brief cannot set it).
    const specOptions = { shellTestRunner: profile.shellTestRunner === true };
    // CB2b: which hosts may run this project's lanes. The profile is the one
    // source: its repository decides platform membership and its clone entries
    // name the hosts that hold a clone.
    const projectScope: ProjectHostScope = {
      projectId: request.brief.projectId,
      platform: platformGate,
      cloneHosts: Object.keys(profile.clones),
    };
    const parity = !platformGate
      ? ({ ok: true, spec: request.brief.acceptanceSpec, acceptanceChecks: request.brief.acceptanceChecks } as const)
      : applyCiGateParity({
      acceptanceSpec: request.brief.acceptanceSpec,
      ...(request.brief.acceptanceChecks === undefined ? {} : { acceptanceChecks: request.brief.acceptanceChecks }),
    }, undefined, specOptions);
    if (!parity.ok) {
      // A shell rejection keeps its class (test 4k): the parity augmentation
      // validates the whole spec, so its shell reason is the spec's own.
      return briefRejectionResult(
        request,
        parity.reason,
        isAcceptanceSpecShellError(parity.reason) ? 'acceptance-spec-shell' : undefined,
      );
    }
    // D7: a conducted run refuses a brief without frozen PR notes. They are
    // optional at prepare time (manual prepare works without them) but
    // required to start, exactly like the seat plan and the acceptance spec.
    if (request.brief.prNotes === undefined) {
      return { outcome: 'refused', reason: 'pr-notes-missing' };
    }
    // An attempt that is no longer prepared is never re-reserved (K7-5b fix
    // round 2): a retry with the ids of a spent attempt (not
    // `intent-recorded`, or naming another work order) reports
    // `incomplete attempt attempt-differs` without reserving, preparing the
    // worktree or writing the brief.
    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (
      attempt !== null &&
      (attempt.state !== ('intent-recorded' satisfies AttemptStateValue) ||
        attempt.workOrderId !== request.brief.workOrderId)
    ) {
      return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
    }

    // The first-pass seat. Seat 0 unless first-pass rotation applies. Tier 2 is
    // pinned to seat 0 of the plan (owner decision) and takes no ticket;
    // rotation is for Tier 1 only. A retry of a recorded attempt keeps the seat
    // that attempt recorded, whatever the tier or rotation setting now says.
    // A rotated ticket is taken as late as the reserve allows (after the
    // worktree, before the brief), so a start that stops earlier (no capacity,
    // worktree trouble) takes none and a same-id retry sees the same ticket.
    const rotation = deps.firstPassRotation;
    const rotated = request.tier !== 2 && rotation !== undefined && rotation.enabled;
    const firstPassSeats = planValue.getSeats('first-pass');
    const recordedSelection = attempt?.seatSelection;
    const recordedIndex =
      recordedSelection !== undefined &&
      recordedSelection !== null &&
      recordedSelection.role === 'first-pass' &&
      Number.isInteger(recordedSelection.seatIndex) &&
      firstPassSeats[recordedSelection.seatIndex] !== undefined
        ? recordedSelection.seatIndex
        : undefined;
    const assignmentOf = (chosen: (typeof firstPassSeats)[number]): PrepareBriefPackageRequest['modelAssignment'] => ({
      model: chosen.model,
      variant: chosen.variant ?? 'default',
      fallbackModel: request.brief.modelAssignment.fallbackModel,
      seatTool: (chosen.tool ?? request.brief.modelAssignment.seatTool) as PrepareBriefPackageRequest['modelAssignment']['seatTool'],
      ...(chosen.agent !== undefined ? { agent: chosen.agent } : {}),
    });
    let freeBarred = false;
    // A free seat barred for the project moved the first pass off the caller's seat: its assignment is the chosen seat's.
    let seatMoved = false;
    const noSeatRefusal = (): StartLaneRunResult =>
      freeBarred
        ? { outcome: 'refused', reason: 'free-seats-not-allowed-for-project' }
        : { outcome: 'refused', reason: 'no-first-pass-seat' };
    const takeTicket = async (): Promise<number | null> => {
      const committed = await rotation!.commit.commitSeatSelection({
        projectId: request.brief.projectId,
        role: 'first-pass',
        workOrderId: request.brief.workOrderId,
        attemptId: request.attemptId,
        seatPlan: request.brief.seatPlan,
      });
      if (
        (committed.outcome === 'exhausted' && committed.reason === FREE_SEATS_NOT_ALLOWED_REASON) ||
        (committed.outcome === 'refused' && committed.code === 'free-seats-not-allowed')
      ) {
        freeBarred = true;
      }
      return committed.outcome === 'selected' && firstPassSeats[committed.seatIndex] !== undefined
        ? committed.seatIndex
        : null;
    };
    // CB17: a request plan cannot name a seat of its own, so its cost class is always the catalogue's.
    // A retry of a start whose attempt is saved keeps the plan that attempt was frozen with, and only
    // that plan: the match guards a new plan, never an in-flight one. A different plan on the retry, or
    // a start with no saved attempt (a held reservation carries no plan), is matched like a new start.
    // The free-seat bar and the dispatch check below apply to every retry.
    let startUnderWay = false;
    if (attempt !== null && attempt.seatPlan !== null && attempt.seatPlan !== undefined) {
      const frozen = SeatPlan.create(attempt.seatPlan);
      startUnderWay =
        frozen.success &&
        frozen.value !== undefined &&
        JSON.stringify(frozen.value.toJSON()) === JSON.stringify(planValue.toJSON());
    }
    if (deps.seatCatalog !== undefined && !startUnderWay) {
      let catalogRead: ReturnType<SeatCatalogPort['readSeatCatalog']>;
      try {
        catalogRead = deps.seatCatalog.readSeatCatalog();
      } catch {
        return { outcome: 'refused', reason: 'no-seat-plan' };
      }
      if (catalogRead.outcome === 'unknown') {
        return { outcome: 'refused', reason: 'no-seat-plan' };
      }
      if (catalogRead.outcome === 'ok' && !seatPlanNamesCatalogueSeats(planValue, catalogRead.catalog)) {
        return { outcome: 'refused', reason: 'no-seat-plan' };
      }
    }
    // CB17: free-seat eligibility is settled before any reserve, worktree or ticket, for every path
    // (a retry's recorded seat included).
    const ineligibleSeatIds =
      deps.freeSeatBar === undefined ? [] : await deps.freeSeatBar(request.brief.workOrderId);
    const eligibleSeats = firstPassSeats.filter((candidate) => !ineligibleSeatIds.includes(candidate.id));
    if (ineligibleSeatIds.length > 0) {
      const recordedBarred = recordedIndex !== undefined && ineligibleSeatIds.includes(firstPassSeats[recordedIndex]!.id);
      if (recordedBarred || eligibleSeats.length === 0) {
        return { outcome: 'refused', reason: 'free-seats-not-allowed-for-project' };
      }
    }
    let seatIndex: number | undefined;
    if (recordedIndex !== undefined) {
      seatIndex = recordedIndex;
    } else if (!rotated) {
      const fixed = firstPassSeatOf(planValue, ineligibleSeatIds);
      if (!fixed.ok) {
        freeBarred = fixed.freeBarred;
        return noSeatRefusal();
      }
      seatIndex = fixed.seatIndex;
      seatMoved = fixed.seatIndex !== 0 && ineligibleSeatIds.length > 0;
    } else {
      // The reserve needs the seat tool. When every in-rotation seat runs the
      // same tool it is known now and the ticket waits; with mixed tools the
      // ticket is taken here, before the reserve.
      const inRotation = eligibleSeats.filter((candidate) => candidate.on === undefined);
      if (inRotation.length === 0 || inRotation.some((candidate) => typeof candidate.tool !== 'string')) {
        return { outcome: 'refused', reason: 'no-first-pass-seat' };
      }
      if (new Set(inRotation.map((candidate) => candidate.tool)).size > 1) {
        const early = await takeTicket();
        if (early === null) {
          return noSeatRefusal();
        }
        seatIndex = early;
      }
    }
    const reserveSeat =
      seatIndex !== undefined
        ? firstPassSeats[seatIndex]
        : eligibleSeats.find((candidate) => candidate.on === undefined);
    if (reserveSeat === undefined) {
      return { outcome: 'refused', reason: 'no-first-pass-seat' };
    }
    // The model assignment must be the selected first-pass seat (K7-5b fix
    // round 2): any difference between the brief's frozen assignment (model,
    // seat tool, variant) and the seat selection chose is refused before any
    // write. A rotated or recorded seat has no caller assignment to compare:
    // its assignment is built from that seat alone.
    let modelAssignment =
      rotated || recordedIndex !== undefined || seatMoved ? assignmentOf(reserveSeat) : request.brief.modelAssignment;
    if (
      !seatMatchesAssignment(reserveSeat, {
        model: modelAssignment.model,
        tool: modelAssignment.seatTool,
        variant: modelAssignment.variant,
        agent: modelAssignment.agent,
      })
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const briefWithoutSeatAuto: PrepareBriefPackageRequest = { ...request.brief };
    // The start path owns the seat: a brief-request file's own auto-commit
    // would take a second ticket (and one on a Tier 2 lane), so it never passes.
    delete (briefWithoutSeatAuto as { firstPassSeat?: unknown }).firstPassSeat;
    const brief: PrepareBriefPackageRequest = {
      ...briefWithoutSeatAuto,
      modelAssignment,
      acceptanceSpec: parity.spec,
      ...(parity.acceptanceChecks === undefined ? {} : { acceptanceChecks: parity.acceptanceChecks }),
    };
    // RB4: the brief-step refusals that depend only on the request itself
    // (no worktree, no file read) run before the capacity reserve. A refusal
    // here returns the same `incomplete` shape and reason string the brief
    // step would have produced, records no `start-incomplete` fact and
    // reserves nothing: the slot is never taken for a request the brief
    // would refuse on its face. Refusals that need the worktree or the
    // prepare's I/O stay at the brief step below; a rejected brief there
    // releases the reservation and keeps the worktree.
    const staticBrief = validateStaticBriefRequest(brief, specOptions);
    if (!staticBrief.ok) {
      return briefRejectionResult(request, staticBrief.reason, staticBrief.reasonClass);
    }

    // Step 1: reserve (a retry reuses the held reservation).
    const reserved = await this.reserveForStart(request, modelAssignment.seatTool, projectScope);
    if (!reserved.ok) {
      return reserved.result;
    }
    const { hostName, hostKind, worktreePath, transport, sshAlias, port } = reserved.host;
    const reservation = { hostName, hostKind, worktreePath };
    const recordedHost = recordedHostOf({ hostKind, hostName, transport, sshAlias, port });

    // Step 2: worktree at the reserved path. Every non-success from here on
    // leaves the reservation held, except a rejected brief at step 3 and a
    // missing base branch (which release).
    const clone = profile.clones[hostName];
    if (clone === undefined) {
      return await this.recordIncomplete(request, 'worktree', 'no-clone-on-host');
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
      recordedHost,
      // RP1c: the run's base branch was resolved and checked above; an
      // unsupported stored value never reaches the workspace port.
      baseBranch,
      profile.repository,
    );
    if (baseTip.outcome === 'refused') {
      return baseTip.result;
    }
    const prepared = await deps.workspace.prepareLaneWorktree?.({
      clonePath: clone.path,
      worktreePath,
      branch: branchForRun(request.runId),
      baseCommit: baseTip.tip,
      recordedHost,
      expectedRepository: profile.repository,
    });
    if (prepared === undefined) {
      return await this.recordIncomplete(request, 'worktree', 'worktree-unknown');
    }
    if (prepared.outcome === 'unknown') {
      return await this.recordIncomplete(request, 'worktree', 'worktree-unknown');
    }
    if (prepared.outcome === 'refused') {
      const reason = WORKTREE_REFUSAL_REASONS[prepared.reason] ?? 'worktree-unknown';
      return await this.recordIncomplete(
        request,
        'worktree',
        prepared.reason === 'clone-config-untrusted' ? withMaskedKeys(reason, prepared.keys) : reason,
      );
    }

    // Step 3: brief (a retry prepares and places again; the files are
    // overwritten and the digest recomputed, which is safe because no
    // attempt names a digest yet).
    if (seatIndex === undefined) {
      const late = await takeTicket();
      const lateSeat = late === null ? undefined : firstPassSeats[late];
      if (late === null || lateSeat === undefined || lateSeat.tool !== reserveSeat.tool) {
        // The reservation stays held; a retry takes its ticket afresh.
        return await this.recordIncomplete(request, 'brief', 'no-first-pass-seat');
      }
      seatIndex = late;
      modelAssignment = assignmentOf(lateSeat);
    }
    const briefRequest: PrepareBriefPackageUseCaseRequest = {
      ...brief,
      modelAssignment,
      attemptId: request.attemptId,
      worktreePath,
      // KF-8: the placement goes to the reservation's recorded host, so a
      // worktree on an ssh host writes its brief on that host.
      recordedHost,
      // CB-D2: the frozen manifest names the base tip, so the chain run's
      // accept refuses when the attempt's baseCommit moved off it.
      baseCommit: baseTip.tip,
      // Unit GATE1: the prepare re-applies (idempotently) the CI-parity
      // augmentation on its private copy before freezing the manifest.
      ciGateParity: platformGate,
    };
    const briefResult = await deps.prepareBrief.prepareBriefPackage(briefRequest);
    if (briefResult.outcome === 'rejected') {
      // The class is what callers switch on, but discarding the prepare's own
      // reason left an operator with `brief-rejected` and nothing else: the
      // reason had to be recovered by re-running `brief prepare` by hand with a
      // reconstructed request. `briefRejectionResult` keeps the class first in
      // the string so prefix matching still works, and the detail follows it,
      // flattened and bounded.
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
      // no-op (a concurrent release or abandon got there first).
      try {
        const held = await this.heldReservationFor(request.attemptId);
        if (held !== null && held.attemptId === request.attemptId && held.held) {
          await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
        }
      } catch {
        // best-effort
      }
      return rejected;
    }
    const briefDigest = briefResult.prepared.briefDigest;
    const briefPackagePath = briefResult.prepared.prosePath;

    // Step 4: the first attempt, intent-recorded.
    const attemptSave = await this.saveFirstAttempt(
      request,
      baseTip.tip,
      planValue,
      seatIndex,
      reservation,
      briefDigest,
      briefPackagePath,
      recordedHost,
    );
    if (attemptSave !== null) {
      // A saved attempt that differs leaves nothing to dispatch: the slot taken for it is released.
      if (attemptSave.outcome === 'incomplete' && attemptSave.reason === 'attempt-differs') {
        await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
      }
      return attemptSave;
    }

    // Step 5: the run. A throwing store (a crash at this step) is read the
    // same way as a refusal: re-read; the run listing the attempt first is a
    // completed retry, anything else is `incomplete run run-exists`.
    let created: Awaited<ReturnType<typeof deps.runRepo.create>>;
    try {
      created = await deps.runRepo.create({
        version: 1,
        runId: request.runId,
        workOrderId: request.brief.workOrderId,
        tier: request.tier,
        seatPlanRef: deps.computeDigest(JSON.stringify(planValue.toJSON())),
        cursors: { 'first-pass': null, fix: null, review: null },
        round: 0,
        attemptIds: [request.attemptId],
        prNumber: null,
        parked: null,
        parkCount: 0,
        lease: null,
        revision: 1,
        runPolicyRevision: request.runPolicyRevision,
        branchName: branchForRun(request.runId),
        baseBranch,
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
    let stopped = false;
    try {
      if (deps.runJournal.append !== undefined && deps.newEntryId !== undefined) {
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
        stopped = appended.outcome === 'appended';
      }
    } catch {
      stopped = false;
    }
    if (!stopped) {
      return await this.recordIncomplete(request, 'run', 'work-order-closed');
    }
    return { outcome: 'refused', reason: 'work-order-not-open' };
  }

  async abandonStart(request: AbandonStartRequest): Promise<AbandonStartResult> {
    if (this.deps === undefined) {
      throw new Error('Not implemented: StartLaneRunUseCase');
    }
    const deps = this.deps;
    if (
      typeof request.runId !== 'string' ||
      !LANE_RUN_ID_PATTERN.test(request.runId) ||
      typeof request.attemptId !== 'string' ||
      request.attemptId.trim().length === 0 ||
      typeof request.nowIso !== 'string' ||
      !isCalendarDateTime(request.nowIso)
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // A run exists: the start completed (or another driver completed it);
    // stop the run instead. The worktree and the brief stay (D15: nothing
    // removes a worktree; the reaper reports it under its kinds).
    const run = await deps.runRepo.get(request.runId);
    if (run !== null) {
      return { outcome: 'refused', reason: 'run-exists' };
    }
    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (attempt !== null) {
      if (attempt.state !== 'intent-recorded') {
        // Even a spent attempt's held reservation is released (K7-5b fix
        // round 2): abandon can always release, otherwise a cancelled or
        // completed attempt would leak its slot forever. The worktree the
        // attempt may name is never touched (D15: nothing removes a
        // worktree).
        const released = await deps.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        return {
          outcome: 'abandoned',
          capacity: released ? 'released' : 'none-held',
          attemptCancelled: false,
        };
      }
      const cancelled = await deps.cancelPreparedAttempt.cancelPreparedAttempt({
        attemptId: request.attemptId,
        nowIso: request.nowIso,
      });
      if (cancelled.outcome !== 'cancelled') {
        return { outcome: 'refused', reason: 'attempt-not-prepared' };
      }
      return { outcome: 'abandoned', capacity: cancelled.capacity, attemptCancelled: true };
    }
    const released = await deps.executionJournal.releaseCapacityReservation(
      request.attemptId,
      request.nowIso,
    );
    return {
      outcome: 'abandoned',
      capacity: released ? 'released' : 'none-held',
      attemptCancelled: false,
    };
  }

  /** A run already lists the attempt first: a retry after completion. */
  private async startedAfterCompletion(
    request: StartLaneRunRequest,
    run: LaneRunRecord,
  ): Promise<StartLaneRunResult> {
    const attempt = await this.deps!.attemptRepo.findAttemptById(request.attemptId);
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
    if (resolved.outcome === 'missing') {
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
    seatTool: 'opencode' | 'agy',
    projectScope: ProjectHostScope,
  ): Promise<{ readonly ok: true; readonly host: StartReservedHost } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    // A saved first attempt is bound to its host's worktree: before ANY reserve, on every retry,
    // a saved attempt whose host is not eligible refuses without reserving.
    const savedHost = await this.savedAttemptHost(request);
    const savedRefusal = await this.refuseIfSavedHostIneligible(request, savedHost, projectScope);
    if (savedRefusal !== null) {
      return { ok: false, result: savedRefusal };
    }
    const refreshed = await this.refreshHeld(request);
    if (!refreshed.ok) {
      return refreshed;
    }
    let held = refreshed.held;
    if (held !== null && hasHeldHost(held)) {
      // CB2b: a reservation held from an earlier try (or made before the host rule existed) is
      // reused only on a host that serves the run's project. CB33: a stale one is released and the
      // attempt is reserved afresh on any eligible host under the same capacity rules.
      const stale = await this.releaseIfStale(request, held, projectScope);
      if (stale !== 'serves' && stale !== 'reserve-afresh') {
        return { ok: false, result: stale };
      }
      held = stale === 'serves' ? held : null;
    }
    const chosen = await this.hostOfHeldOrFresh(request, held, seatTool, projectScope);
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
    return { ok: true, host: { ...host, sshAlias } };
  }

  /** A held reservation's host, or a fresh reservation when none is held; an incomplete held one is released. */
  private async hostOfHeldOrFresh(
    request: StartLaneRunRequest,
    held: Awaited<ReturnType<StartLaneRunUseCase['heldReservationFor']>>,
    seatTool: 'opencode' | 'agy',
    projectScope: ProjectHostScope,
  ): Promise<{ readonly ok: true; readonly host: StartReservedHost } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    if (held === null) {
      return await this.reserveAfresh(request, seatTool, projectScope);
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
    seatTool: 'opencode' | 'agy',
    projectScope: ProjectHostScope,
  ): Promise<{ readonly ok: true; readonly host: StartReservedHost } | { readonly ok: false; readonly result: StartLaneRunResult }> {
    const deps = this.deps!;
    const isProxy = this.deps?.isProxy ?? (() => true);
    const reserved = await deps.capacity.reserveFirst({
      attemptId: request.attemptId,
      workOrderId: request.brief.workOrderId,
      seatTool,
      project: projectScope,
      nowIso: request.nowIso,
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

  /** The host a saved first attempt for this start is bound to, or null when none or none recorded. */
  private async savedAttemptHost(request: StartLaneRunRequest): Promise<string | null> {
    const saved = await this.deps!.attemptRepo.findAttemptById(request.attemptId);
    const hostName = saved?.runner?.hostName;
    return typeof hostName === 'string' && hostName.trim() !== '' ? hostName : null;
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
  ): Promise<'serves' | 'reserve-afresh' | StartLaneRunResult> {
    const deps = this.deps!;
    const heldServes = deps.capacity.hostServesProject(held.hostName ?? '', projectScope, held.slotIndex);
    if (heldServes.serves) {
      return 'serves';
    }
    await deps.executionJournal.releaseCapacityReservation(request.attemptId, request.nowIso);
    if ((await deps.attemptRepo.findAttemptById(request.attemptId)) !== null) {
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
    baseCommit: string,
    plan: SeatPlan,
    seatIndex: number,
    reservation: { hostName: string; hostKind: 'opencode' | 'agy'; worktreePath: string },
    briefDigest: string,
    briefPackagePath: string,
    recordedHost: AttemptRunnerRecord,
  ): Promise<StartLaneRunResult | null> {
    const deps = this.deps!;
    const selectedSeat = plan.getSeats('first-pass')[seatIndex];
    if (selectedSeat === undefined) {
      return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
    }
    const existing = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (existing !== null) {
      const sameIdentity =
        existing.state === ('intent-recorded' satisfies AttemptStateValue) &&
        existing.worktreePath === reservation.worktreePath &&
        existing.workOrderId === request.brief.workOrderId;
      if (!sameIdentity) {
        return await this.recordIncomplete(request, 'attempt', 'attempt-differs');
      }
      if (existing.briefDigest === briefDigest && existing.briefPackagePath === briefPackagePath) {
        // Same digest and path: nothing to rewrite unless the record has no
        // runner yet, in which case the recorded host is stamped (KF-10).
        if (existing.runner != null) {
          return null;
        }
        const stamped: AttemptRecord = {
          ...existing,
          revision: (existing.revision ?? 0) + 1,
          runner: recordedHost,
          updatedAtIso: request.nowIso,
        };
        try {
          await deps.attemptRepo.saveAttempt(stamped);
        } catch {
          return await this.recordIncomplete(request, 'attempt', 'attempt-save-failed');
        }
        return null;
      }
      const updated: AttemptRecord = {
        ...existing,
        revision: (existing.revision ?? 0) + 1,
        briefDigest,
        briefPackagePath,
        ...(existing.runner == null ? { runner: recordedHost } : {}),
        updatedAtIso: request.nowIso,
      };
      try {
        await deps.attemptRepo.saveAttempt(updated);
      } catch {
        return await this.recordIncomplete(request, 'attempt', 'attempt-save-failed');
      }
      return null;
    }
    const record: AttemptRecord = {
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
    try {
      await deps.attemptRepo.saveAttempt(record);
    } catch {
      return await this.recordIncomplete(request, 'attempt', 'attempt-save-failed');
    }
    return null;
  }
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
