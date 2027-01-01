// Implemented for lane K7-5b (owner decision K7-D7, "Start reserves first").
/**
 * LaneRunAdmissionAdapter implements both conductor admission ports:
 *
 * - `LaneRunStartCapacityPort.reserveFirst` — the first attempt of a new
 *   run: the global cap and package-busy checks run first (K7-D5), then the
 *   reserve chooses host and worktree path among the installation's
 *   lane-runner hosts (`candidateHosts`).
 * - `LaneRunAdmissionPort.admit` (K4-4a) — a later attempt of a run (a
 *   round-0 seat pivot): pinned to the run's own host and worktree, on the
 *   legacy reserve path. Its cap and package-busy checks are re-run after
 *   the reservation is written (KF-34c1). A reservation that comes back at
 *   any other path is released and refused (`worktree-mismatch`): the
 *   fail-closed guard for records created otherwise — a start-created run
 *   never hits it. A host marked `draining` or `absent` is never dispatched
 *   to again (AB-TP3B fix round 1): the attempt waits `no-capacity`.
 *
 * Active runs (both checks): non-terminal runs (`laneRunJournalState`)
 * holding a reservation for one of their attempts. A run that lists the
 * excluded attempt never counts against itself.
 */

import { sameRepository } from '@fleet/shared';
import type { CapacityReservationRecord, RunnerKind } from '../../domain/execution-records.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { laneRunOwnedPathsOverlap } from '../../domain/lane-run-packages.js';
import { LANE_RUN_REVIEW_STATES, reviewQueueCap } from '../../domain/review-queue-cap.js';
import { hostServesProject, isSoleOpencodeHost, noProjectHostDetail } from '../../domain/project-host-scope.js';
import type { ProjectHostScope } from '../../domain/project-host-scope.js';
import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
import type {
  LaneRunAdmissionBlockers,
  LaneRunAdmissionOverlap,
  LaneRunAdmissionPort,
  LaneRunAdmissionRequest,
  LaneRunAdmissionResult,
} from '../../application/ports/out/LaneRunAdmissionPort.out-port.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import type {
  ReserveExecutionCapacityHost,
  ReserveExecutionCapacityPort,
  ReserveExecutionCapacityResult,
  ReserveExecutionCapacityCandidateHost,
} from '../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import type {
  LaneRunStartCapacityPort,
  LaneRunFirstReservationRequest,
  LaneRunFirstReservationResult,
} from '../../application/ports/out/LaneRunStartCapacityPort.out-port.js';
import type { AttemptRepositoryPort } from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../application/ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../application/ports/out/WorkOrderRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../../application/ports/out/ProjectProfileReadPort.out-port.js';
import type { AdmissionSerializer } from './admission-lock.js';

export interface LaneRunAdmissionAdapterOptions {
  readonly reserve: ReserveExecutionCapacityPort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  readonly executionJournal: Pick<
    ExecutionJournalPort,
    'listActiveReservations' | 'releaseCapacityReservation'
  >;
  /** K7-D5: `conductor run --max-active-runs <n>`, default 1 at the CLI. */
  readonly maxActiveRuns: number;
  /** AD-1: the project profile read; the project's lane cap comes from it. */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /** The installation's lane-runner hosts (K7-D7: the reserve chooses host and path). */
  readonly candidateHosts?: readonly ReserveExecutionCapacityCandidateHost[];
  /**
   * IH1b: whether a candidate host's runner tunnel is up. Absent means
   * unrestricted. Consulted by `reserveFirst` only — never by `admit`, whose
   * attempt is pinned to the run's own host regardless of tunnel state.
   */
  readonly isHostUp?: (hostName: string) => boolean;
  /**
   * C4: whether a (host, runner kind) pair is quarantined by the preflight. A quarantined pair is
   * never offered to the reserve (that pair only: another runner on the same host still admits).
   * Consulted by `reserveFirst` only, like `isHostUp`; a later attempt of a run pinned to the pair
   * is unaffected. Absent means no pair is quarantined.
   */
  readonly isPairQuarantined?: (pair: { readonly host: string; readonly kind: RunnerKind }, nowIso: string) => boolean | Promise<boolean>;
  /**
   * B3: serializes the whole check, reserve and re-check sequence of one
   * admission (`createAdmissionSerializer`), so parallel starts do not race it.
   * Absent: no serialization (the pre-B3 behaviour; both racers may refuse).
   * A `busy` answer (the cross-process lock was not free in time) is
   * `no-capacity`: a wait, never a park.
   */
  readonly admissionSerializer?: AdmissionSerializer;
  /**
   * F4: the number of review seats. A first start is deferred (`no-capacity`, a wait) while the
   * unfinished reviews outnumber this times 3. Absent or `0`: no review queue cap. `reserveFirst` only.
   * A function is called once for each first start that reaches the cap.
   */
  readonly reviewSeatCount?: number | (() => number);
  /**
   * F4: replaces the seat count times 3 as the review queue threshold.
   * Read only with a non-zero `reviewSeatCount`.
   */
  readonly reviewQueueDepthOverride?: number;
  readonly newReservationId: () => string;
}

/** Non-terminal per `laneRunJournalState`. */
function isTerminalRunState(state: LaneRunStateValue): boolean {
  return (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
}

/**
 * The request's avoided hosts, or `null` when there is none to honour. A
 * value that is not an array, one over 64 entries, or one with a blank or
 * non-string entry is ignored whole — the choice is as before.
 */
function sanitizedAvoidHosts(value: readonly string[] | undefined): readonly string[] | null {
  if (!Array.isArray(value) || value.length > 64) {
    return null;
  }
  if (value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
    return null;
  }
  return value;
}

/** What one reserve call answered, before the answer the caller reads. */
type ReserveCallOutcome = ReserveExecutionCapacityResult['outcome'];

/**
 * One reserve attempt: the answer the caller reads and the outcome the
 * reserve call itself answered. The two differ: a `busy-worktree` reads
 * `no-capacity` for the caller, and a re-check that blocks after a written
 * reservation is no answer of the reserve call at all.
 */
interface ReserveAttempt {
  readonly result: LaneRunFirstReservationResult;
  readonly reserveOutcome: ReserveCallOutcome;
}

/**
 * Whether the reserve may be tried again among the avoided hosts: only when
 * the reserve itself answered that it has no capacity. A `busy-worktree` is
 * a refusal of that worktree, not of the host, and a re-check that blocks
 * after a written reservation is no answer of the reserve call at all.
 */
function mayReserveAmongMarked(outcome: ReserveCallOutcome): boolean {
  return outcome === 'no-capacity' || outcome === 'no-free-slot';
}

/**
 * FANOUT-5a: the capacity slots a run holds: one per held reservation of its
 * attempts, and never less than one. A run that holds no reservation (a
 * record-parked run the journal has moved past, or a run mid-resume) still
 * holds one lane slot, exactly as before.
 */
function heldSlotCount(
  run: LaneRunRecord,
  heldByAttempt: ReadonlyMap<string, CapacityReservationRecord>,
): number {
  const held = new Set<string>();
  for (const attemptId of run.attemptIds) {
    if (heldByAttempt.has(attemptId)) {
      held.add(attemptId);
    }
  }
  return Math.max(1, held.size);
}

interface ActiveRun {
  readonly run: LaneRunRecord;
  readonly state: LaneRunStateValue;
  /** Holds a lane slot (a held reservation, or a record park the journal has moved past): counts against the caps. */
  readonly holdsSlot: boolean;
  /** FANOUT-5a: the capacity slots the run holds: one per held reservation of its attempts, at least one. */
  readonly slots: number;
}

type AdmissionVerdict =
  | { readonly blocked: true; readonly reason?: 'dependency-pending'; readonly blockers: LaneRunAdmissionBlockers }
  | {
      readonly blocked: false;
      readonly blockers: LaneRunAdmissionBlockers;
      readonly reviewQueueDepth: number;
      readonly reviewRunIds: readonly string[];
    };

interface InFlightReservation {
  readonly attemptId: string;
  readonly workOrderId: string | null;
}

export class LaneRunAdmissionAdapter implements LaneRunAdmissionPort, LaneRunStartCapacityPort {
  constructor(private readonly options: LaneRunAdmissionAdapterOptions) {}

  async reserveFirst(request: LaneRunFirstReservationRequest): Promise<LaneRunFirstReservationResult> {
    const serialize = this.options.admissionSerializer;
    if (serialize === undefined) {
      return this.reserveFirstUnserialized(request);
    }
    const serialized = await serialize(() => this.reserveFirstUnserialized(request));
    return serialized.outcome === 'ran' ? serialized.value : { outcome: 'no-capacity' };
  }

  private currentReviewSeatCount(): number | undefined {
    const value = this.options.reviewSeatCount;
    if (value === undefined) {
      return undefined;
    }
    if (typeof value === 'number') {
      return value;
    }
    try {
      const counted = value();
      return typeof counted === 'number' && Number.isSafeInteger(counted) && counted >= 0 ? counted : Number.NaN;
    } catch {
      return Number.NaN;
    }
  }

  private async reserveFirstUnserialized(
    request: LaneRunFirstReservationRequest,
  ): Promise<LaneRunFirstReservationResult> {
    const verdict = await this.admissionVerdict(request.workOrderId, new Set([request.attemptId]));
    if (verdict.blocked) {
      return {
        outcome: 'no-capacity',
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        blockedBy: verdict.blockers,
      };
    }
    const reviewSeatCount = this.currentReviewSeatCount();
    if (
      reviewSeatCount !== undefined &&
      reviewQueueCap(verdict.reviewQueueDepth, reviewSeatCount, this.options.reviewQueueDepthOverride) === 'defer'
    ) {
      return { outcome: 'no-capacity', blockedBy: { runIds: verdict.reviewRunIds, attemptIds: [] } };
    }
    const candidateHosts = this.options.candidateHosts ?? [];
    if (candidateHosts.length === 0) {
      return { outcome: 'refused', reason: 'no-host' };
    }
    // CB2b: only a host that serves the run's project is a candidate, so a
    // project's lane never runs on a server that cannot see its clone. No
    // such host is a typed refusal, never a fallback to another host.
    const projectHosts = candidateHosts.filter((host) =>
      hostServesProject(host, request.project, isSoleOpencodeHost(candidateHosts)),
    );
    if (projectHosts.length === 0) {
      return {
        outcome: 'refused',
        reason: 'no-project-host',
        detail: noProjectHostDetail(request.project.projectId),
      };
    }
    // KF-14b: a host whose remote review route cannot be built (an ssh host
    // declaring no `runner.authFile`) is never offered to the reserve — a run
    // must never get far enough to park `review-seat-unavailable` at
    // brief-check. The original list was non-empty, so this refusal is
    // distinguishable from `no-host`.
    const routableHosts = projectHosts.filter((host) => host.reviewRoute !== 'no-auth-file');
    if (routableHosts.length === 0) {
      return { outcome: 'refused', reason: 'no-review-route' };
    }
    // Only hosts of the seat's own runner kind count from here on: when all of them are down or
    // quarantined the start waits, whatever other kinds are free. With no such host at all, the
    // reserve refuses by kind.
    const kindHosts = routableHosts.filter((host) => host.kind === request.seatTool);
    const seatHosts = kindHosts.length > 0 ? kindHosts : routableHosts;
    // IH1b: a host whose runner tunnel is down is never offered to the
    // reserve. The exclusion happens here only — `admit` stays unpinned-host
    // agnostic — so a later attempt of a run already pinned to that host is
    // never refused or parked because its tunnel is down. Every candidate
    // host excluded is `no-capacity`: a wait, never a park.
    const isHostUp = this.options.isHostUp;
    const tunnelUpHosts = isHostUp ? seatHosts.filter((host) => isHostUp(host.name)) : seatHosts;
    // C4: a pair the preflight quarantined is never offered, though it may be up; the pair, not the host.
    const isPairQuarantined = this.options.isPairQuarantined;
    let availableHosts = tunnelUpHosts;
    if (isPairQuarantined) {
      const quarantine = await Promise.all(tunnelUpHosts.map((host) => isPairQuarantined({ host: host.name, kind: host.kind }, request.nowIso)));
      availableHosts = tunnelUpHosts.filter((_host, index) => !quarantine[index]);
    }
    if (availableHosts.length === 0) {
      return { outcome: 'no-capacity' };
    }
    return this.reserveAmongAllowed(request, availableHosts);
  }

  /**
   * The reserve among the hosts that passed every rule. A seat marked on
   * only some hosts is still chosen, so the hosts left are split into those
   * not avoided and those avoided: both groups non-empty, the reserve runs
   * among the unmarked ones first and only when that call itself answered
   * `no-capacity` or `no-free-slot` once more among the avoided ones, with a
   * new reservation id. Any other answer, and one empty group, is one call
   * with the hosts left, exactly as before. The re-check after a reservation
   * stays the same for both tries.
   */
  private async reserveAmongAllowed(
    request: LaneRunFirstReservationRequest,
    availableHosts: readonly ReserveExecutionCapacityCandidateHost[],
  ): Promise<LaneRunFirstReservationResult> {
    const avoided = sanitizedAvoidHosts(request.avoidHosts);
    if (avoided === null) {
      return (await this.reserveOnce(request, availableHosts)).result;
    }
    const avoidedNames = new Set(avoided);
    const unmarked = availableHosts.filter((host) => !avoidedNames.has(host.name));
    const marked = availableHosts.filter((host) => avoidedNames.has(host.name));
    if (unmarked.length === 0 || marked.length === 0) {
      return (await this.reserveOnce(request, availableHosts)).result;
    }
    const preferred = await this.reserveOnce(request, unmarked);
    if (!mayReserveAmongMarked(preferred.reserveOutcome)) {
      return preferred.result;
    }
    return (await this.reserveOnce(request, marked)).result;
  }

  /** One reserve call among these hosts, then the post-reservation re-check (K7-5b fix round 2). */
  private async reserveOnce(
    request: LaneRunFirstReservationRequest,
    candidateHosts: readonly ReserveExecutionCapacityCandidateHost[],
  ): Promise<ReserveAttempt> {
    const reserved = await this.options.reserve.reserveExecutionCapacity({
      reservationId: this.options.newReservationId(),
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      seatTool: request.seatTool,
      candidateHosts,
      nowIso: request.nowIso,
    });
    if (reserved.outcome === 'reserved') {
      // The cap and package-busy checks are re-run after the reservation is
      // written (K7-5b fix round 2): another start may have reserved
      // concurrently between the first check and this one. The re-check
      // excludes this attempt's own reservation from being double-counted;
      // if it now blocks, THIS reservation is released and the start is
      // refused `no-capacity`. Both racers may refuse (safe; the caller
      // retries). A re-check that throws must not leave the reservation
      // held (a duplicate on the next pass parks the run), so the attempt's
      // reservation is released before the throw propagates.
      let stillBlocked: {
        blocked: boolean;
        reason?: 'dependency-pending';
        blockers: LaneRunAdmissionBlockers;
      };
      try {
        stillBlocked = await this.admissionVerdict(request.workOrderId, new Set([request.attemptId]));
      } catch (error) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        throw error;
      }
      if (stillBlocked.blocked) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        return {
          result: {
            outcome: 'no-capacity',
            ...(stillBlocked.reason !== undefined ? { reason: stillBlocked.reason } : {}),
            blockedBy: stillBlocked.blockers,
          },
          // The reserve itself reserved; the block came from the re-check
          // after it, which is no answer of the reserve call.
          reserveOutcome: 'reserved',
        };
      }
    }
    return {
      result: await this.firstReservationResultOf(reserved, request),
      reserveOutcome: reserved.outcome,
    };
  }

  hostServesProject(
    hostName: string,
    project: ProjectHostScope,
    heldSlotIndex?: number,
  ): { readonly serves: true } | { readonly serves: false; readonly detail: string } {
    const all = this.options.candidateHosts ?? [];
    const host = all.find((candidate) => candidate.name === hostName);
    // CB33: a host still listed but draining or absent is not eligible, and a held slot at or
    // past the host's current lane budget is over the cap; the caller releases and re-reserves.
    if (
      host !== undefined &&
      host.availability !== 'draining' &&
      host.availability !== 'absent' &&
      (heldSlotIndex === undefined || heldSlotIndex < (host.maxLanes ?? 1)) &&
      hostServesProject(host, project, isSoleOpencodeHost(all))
    ) {
      return { serves: true };
    }
    return { serves: false, detail: noProjectHostDetail(project.projectId) };
  }

  /**
   * CB2b: the project scope of a run's work order, read from the profile. A
   * work order or profile that cannot be read is no scope, which no host
   * serves (fail closed).
   */
  private async projectScopeOfWorkOrder(workOrderId: string): Promise<ProjectHostScope | null> {
    const readProfile = this.options.profileRead;
    if (readProfile === undefined) {
      return null;
    }
    const workOrder = await this.options.workOrderRepo.findWorkOrderById(workOrderId);
    if (workOrder === null || workOrder === undefined) {
      return null;
    }
    const profile = await readProfile.readProjectProfile(workOrder.projectId);
    if (profile === null) {
      return null;
    }
    return {
      projectId: workOrder.projectId,
      platform: isPlatformRepository(profile.repository),
      cloneHosts: Object.keys(profile.clones),
    };
  }

  async admit(request: LaneRunAdmissionRequest): Promise<LaneRunAdmissionResult> {
    const serialize = this.options.admissionSerializer;
    if (serialize === undefined) {
      return this.admitUnserialized(request);
    }
    const serialized = await serialize(() => this.admitUnserialized(request));
    return serialized.outcome === 'ran' ? serialized.value : { outcome: 'no-capacity' };
  }

  private async admitUnserialized(request: LaneRunAdmissionRequest): Promise<LaneRunAdmissionResult> {
    const runs = await this.options.runRepo.list();
    const run = runs.find((candidate) => candidate.attemptIds.includes(request.attemptId));
    if (run === undefined) {
      return { outcome: 'refused', reason: 'run-missing' };
    }
    const verdict = await this.admissionVerdict(request.workOrderId, new Set([request.attemptId]));
    if (verdict.blocked) {
      return {
        outcome: 'no-capacity',
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        blockedBy: verdict.blockers,
      };
    }
    const pinnedHost = await this.pinnedHostNameOf(run);
    if (pinnedHost === null) {
      return { outcome: 'refused', reason: 'run-host-unknown' };
    }
    const candidateHosts = this.options.candidateHosts ?? [];
    const candidate = candidateHosts.find((host) => host.name === pinnedHost);
    if (candidate === undefined) {
      return { outcome: 'refused', reason: 'run-host-unknown' };
    }
    // CB2b: a run already pinned to a host that does not serve its project
    // (started before the host rule, or the declaration was removed) never
    // dispatches another attempt there. Refused, not parked as a wait.
    const projectScope = await this.projectScopeOfWorkOrder(request.workOrderId);
    if (!hostServesProject(candidate, projectScope, isSoleOpencodeHost(candidateHosts))) {
      const projectId = projectScope?.projectId ?? 'unknown';
      return { outcome: 'refused', reason: `no-project-host: ${noProjectHostDetail(projectId)}` };
    }
    if (candidate.kind !== request.seatTool) {
      // A seat of another tool cannot run in this host's worktree; K5's fix
      // rounds decide this case.
      return { outcome: 'refused', reason: 'host-kind-differs' };
    }
    if (candidate.availability === 'draining' || candidate.availability === 'absent') {
      // AB-TP3B fix round 1: a run pinned to a host later marked `draining`
      // or `absent` must never dispatch its next attempt there. Availability
      // is not only a selection rule for `reserveFirst`: the legacy reserve
      // path used here would otherwise pin the attempt to a host declared
      // expected down. The attempt waits (`no-capacity`, never a park) until
      // the host is available again or the operator reroutes the run; the
      // host's existing held reservations and running lanes stay untouched.
      return { outcome: 'no-capacity' };
    }
    // A later attempt must use the run's first attempt's worktree path. Read
    // the first attempt record and compare it with the request before
    // reserving; different, or the first attempt unreadable, refuse
    // `worktree-mismatch` without reserving.
    const firstAttemptId = run.attemptIds[0];
    const firstAttempt =
      firstAttemptId === undefined
        ? null
        : await this.options.attemptRepo.findAttemptById(firstAttemptId);
    if (firstAttempt === null || firstAttempt.worktreePath !== request.worktreePath) {
      return { outcome: 'refused', reason: 'worktree-mismatch' };
    }
    const host: ReserveExecutionCapacityHost = {
      hostName: candidate.name,
      hostKind: candidate.kind,
      transport: candidate.transport,
      sshAlias: candidate.sshAlias,
      port: candidate.port,
    };
    const reserved = await this.options.reserve.reserveExecutionCapacity({
      reservationId: this.options.newReservationId(),
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      seatTool: request.seatTool,
      hostId: candidate.name,
      worktreePath: request.worktreePath,
      maxSlots: candidate.maxLanes ?? 1,
      host,
      nowIso: request.nowIso,
    });
    if (reserved.outcome === 'reserved') {
      if (reserved.reservation.worktreePath !== request.worktreePath) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        return { outcome: 'refused', reason: 'worktree-mismatch' };
      }
      // The cap and package-busy checks are re-run after the reservation is
      // written (KF-34c1): concurrent admissions or starts may have reserved
      // between the first check and this one. If it now blocks, THIS
      // reservation is released and the attempt is refused `no-capacity`;
      // both racers may refuse (safe; the caller retries on its next pass).
      // A re-check that throws must not leave the reservation held (a
      // duplicate on the next pass parks the run), so the attempt's
      // reservation is released before the throw propagates.
      let stillBlocked: {
        blocked: boolean;
        reason?: 'dependency-pending';
        blockers: LaneRunAdmissionBlockers;
      };
      try {
        stillBlocked = await this.admissionVerdict(request.workOrderId, new Set([request.attemptId]));
      } catch (error) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        throw error;
      }
      if (stillBlocked.blocked) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        return {
          outcome: 'no-capacity',
          ...(stillBlocked.reason !== undefined ? { reason: stillBlocked.reason } : {}),
          blockedBy: stillBlocked.blockers,
        };
      }
      return { outcome: 'admitted' };
    }
    if (reserved.outcome === 'no-free-slot' || reserved.outcome === 'no-capacity' || reserved.outcome === 'busy-worktree') {
      return { outcome: 'no-capacity' };
    }
    return { outcome: 'refused', reason: 'reserve-refused' };
  }

  private async firstReservationResultOf(
    reserved: ReserveExecutionCapacityResult,
    request: LaneRunFirstReservationRequest,
  ): Promise<LaneRunFirstReservationResult> {
    if (reserved.outcome === 'reserved') {
      const reservation = reserved.reservation;
      if (
        reservation.hostName == null ||
        reservation.hostKind == null ||
        reservation.worktreePath == null
      ) {
        await this.options.executionJournal.releaseCapacityReservation(
          request.attemptId,
          request.nowIso,
        );
        return { outcome: 'refused', reason: 'reservation-incomplete' };
      }
      const sshAlias = reservation.sshAlias?.trim() || null;
      return {
        outcome: 'reserved',
        hostName: reservation.hostName,
        hostKind: reservation.hostKind,
        worktreePath: reservation.worktreePath,
        // Records persisted before these fields existed read with `null`; a
        // legacy record derives its transport from the trimmed alias it
        // carries (a blank alias is no alias).
        transport: reservation.transport ?? (sshAlias ? 'ssh' : 'local'),
        sshAlias,
        port: reservation.port ?? null,
      };
    }
    if (
      reserved.outcome === 'no-free-slot' ||
      reserved.outcome === 'no-capacity' ||
      reserved.outcome === 'busy-worktree'
    ) {
      return { outcome: 'no-capacity' };
    }
    // Never the reserve's own text (K7-5b).
    return { outcome: 'refused', reason: 'reserve-refused' };
  }

  /**
   * The declared prerequisite work orders that have not merged, sorted and
   * deduped. A prerequisite that is unknown, in any state other than
   * `merged`, or whose read throws is pending (fail closed).
   */
  private async pendingDependenciesOf(
    prerequisiteWorkOrderIds: readonly string[],
  ): Promise<readonly string[]> {
    const pending: string[] = [];
    for (const prerequisiteId of new Set(prerequisiteWorkOrderIds)) {
      try {
        const prerequisite = await this.options.workOrderRepo.findWorkOrderById(prerequisiteId);
        if (prerequisite === null || prerequisite.state !== 'merged') {
          pending.push(prerequisiteId);
        }
      } catch {
        pending.push(prerequisiteId);
      }
    }
    return pending.sort((left, right) => left.localeCompare(right));
  }

  /**
   * Prerequisites first (check-before-capacity), then the global cap, then
   * owned-file overlap (K7-D5, KS5). Active runs hold
   * a reservation for one of their attempts and are not terminal; every run
   * that lists one of `excludeAttemptIds` is excluded, whole run and not just
   * the attempt (FANOUT-5a: a fan-out run's sibling slots must not count
   * against its own later attempt). A parked run counts against
   * neither the global nor the project cap and holds no owned path (C1); its resume re-checks the overlap.
   * Work orders are read with `Promise.all`; an unreadable work order counts
   * as overlapping (fail closed) and names its run or attempt.
   *
   * `slotCount` is the capacity the request itself holds (FANOUT-5a): one for
   * every caller today. The caps count the slots a run holds, so a fan-out run
   * holding three slots counts three against the global cap.
   */
  private async admissionVerdict(
    workOrderId: string,
    excludeAttemptIds: ReadonlySet<string>,
    slotCount = 1,
  ): Promise<AdmissionVerdict> {
    const [runs, heldReservations] = await Promise.all([
      this.options.runRepo.list(),
      this.options.executionJournal.listActiveReservations(),
    ]);
    const heldByAttempt = new Map<string, CapacityReservationRecord>();
    for (const reservation of heldReservations) {
      if (reservation.held) {
        heldByAttempt.set(reservation.attemptId, reservation);
      }
    }
    const active = await this.collectActiveRuns(runs, heldByAttempt, excludeAttemptIds);
    const inFlight = await this.collectInFlightReservations(heldReservations, runs, excludeAttemptIds);
    // A parked run is waiting on something else and runs nothing: it does not
    // count against either cap and (C1) holds no owned path.
    const counting = active.filter((entry) => entry.state !== 'parked' && entry.holdsSlot);
    // FANOUT-5a: the caps count the capacity slots the runs hold, not the runs.
    const countingSlots = counting.reduce((total, entry) => total + entry.slots, 0);
    // Prerequisites are checked before any capacity check (check-before-
    // capacity ordering): a full cap must not mask a pending dependency.
    const thisOrder = await this.options.workOrderRepo.findWorkOrderById(workOrderId);
    if (thisOrder === null) {
      return { blocked: true, blockers: { runIds: [], attemptIds: [] } };
    }
    // A stored record may predate the field or be minimal (the repository
    // parser does not require it): the declaration is unknown, so fail closed
    // like a missing work order instead of iterating it.
    if (!Array.isArray(thisOrder.prerequisiteWorkOrderIds)) {
      return { blocked: true, blockers: { runIds: [], attemptIds: [] } };
    }
    const pendingDependencies = await this.pendingDependenciesOf(thisOrder.prerequisiteWorkOrderIds);
    if (pendingDependencies.length > 0) {
      return {
        blocked: true,
        reason: 'dependency-pending',
        blockers: { runIds: [], attemptIds: [], pendingDependencies },
      };
    }
    if (countingSlots + inFlight.length + (slotCount - 1) >= this.options.maxActiveRuns) {
      return {
        blocked: true,
        blockers: {
          runIds: [...new Set(counting.map((entry) => entry.run.runId))].sort((left, right) => left.localeCompare(right)),
          attemptIds: [...new Set(inFlight.map((entry) => entry.attemptId))].sort((left, right) => left.localeCompare(right)),
        },
      };
    }
    const capVerdict = await this.projectCapVerdict(thisOrder, counting, inFlight, slotCount);
    if (capVerdict.blocked) {
      return { blocked: true, blockers: capVerdict.blockers };
    }
    // C1: a parked run holds no owned path: its resume re-checks the overlap (`resumePathsBusy`).
    const candidates = active.filter((entry) => entry.state !== 'parked');
    const blockers = await this.overlapBlockersOf(candidates, inFlight, thisOrder);
    if (blockers.runIds.length > 0 || blockers.attemptIds.length > 0) {
      return { blocked: true, blockers };
    }
    // F4: the unfinished reviews, from the same active runs; a parked run is waiting, not reviewing.
    const reviewRunIds = [
      ...new Set(
        candidates
          .filter((entry) => (LANE_RUN_REVIEW_STATES as readonly LaneRunStateValue[]).includes(entry.state))
          .map((entry) => entry.run.runId),
      ),
    ].sort((left, right) => left.localeCompare(right));
    return { blocked: false, blockers, reviewQueueDepth: reviewRunIds.length, reviewRunIds };
  }

  /**
   * AD-1: the project lane cap. `maxConcurrentLanes` is how many lanes the
   * project may hold at once; a profile that declares none caps nothing. The
   * count is the project's active runs plus the project's in-flight
   * reservations; a work order that cannot be read counts (fail closed),
   * like the owned-path overlap check. The request's own attempt is already
   * excluded from `active` and `inFlight`, so a run's later attempt never
   * counts against itself.
   *
   * FANOUT-5a: the count is the capacity slots the project's runs hold (a
   * fan-out run holding three slots counts three) plus the project's
   * in-flight attempts, and the request's own slots are added to it.
   */
  private async projectCapVerdict(
    thisOrder: { readonly projectId: string },
    active: readonly ActiveRun[],
    inFlight: readonly InFlightReservation[],
    slotCount = 1,
  ): Promise<{ blocked: boolean; blockers: LaneRunAdmissionBlockers }> {
    const notBlocked = { blocked: false, blockers: { runIds: [], attemptIds: [] } };
    const profileRead = this.options.profileRead;
    if (profileRead === undefined) {
      return notBlocked;
    }
    const profile = await profileRead.readProjectProfile(thisOrder.projectId);
    const cap = profile?.maxConcurrentLanes;
    if (cap === undefined || cap === null) {
      return notBlocked;
    }
    const runIds: string[] = [];
    let used = 0;
    for (const entry of active) {
      const order = await this.options.workOrderRepo.findWorkOrderById(entry.run.workOrderId);
      if (order === null || order.projectId === thisOrder.projectId) {
        runIds.push(entry.run.runId);
        used += entry.slots;
      }
    }
    const attemptIds: string[] = [];
    for (const entry of inFlight) {
      if (entry.workOrderId === null) {
        attemptIds.push(entry.attemptId);
        used += 1;
        continue;
      }
      const order = await this.options.workOrderRepo.findWorkOrderById(entry.workOrderId);
      if (order === null || order.projectId === thisOrder.projectId) {
        attemptIds.push(entry.attemptId);
        used += 1;
      }
    }
    if (used + (slotCount - 1) < cap) {
      return notBlocked;
    }
    return {
      blocked: true,
      blockers: {
        runIds: [...new Set(runIds)].sort((left, right) => left.localeCompare(right)),
        attemptIds: [...new Set(attemptIds)].sort((left, right) => left.localeCompare(right)),
      },
    };
  }

  /**
   * Non-terminal runs, excluding every run listing one of `excludeAttemptIds`
   * (the whole run is excluded, not just the attempt: FANOUT-5a, a fan-out
   * run's sibling slots must not count against its own later attempt).
   * `holdsSlot` marks the ones that count against the caps.
   * CB39: a run whose record carries a park is read too, reservation or not: a parked run gives its
   * lane slot back (the orphan reaper releases it); a record-parked run whose journal is already past `parked` (a resume mid-crash) still holds.
   */
  private async collectActiveRuns(
    runs: readonly LaneRunRecord[],
    heldByAttempt: ReadonlyMap<string, CapacityReservationRecord>,
    excludeAttemptIds: ReadonlySet<string>,
  ): Promise<ActiveRun[]> {
    const considered = runs.filter(
      (run) =>
        !run.attemptIds.some((attemptId) => excludeAttemptIds.has(attemptId)) &&
        // C1: every non-terminal run is an overlap holder, with or without a reservation: a resumed run
        // has no slot until its next admission, yet it owns its paths again.
        true,
    );
    // One grouped journal read for every run holding a reservation (EX-3a);
    // infrastructure inlines the fallback the application helper implements.
    const entriesByRun = this.options.runJournal.listForRuns
      ? await this.options.runJournal.listForRuns(considered.map((run) => run.runId))
      : new Map(
          await Promise.all(
            considered.map(async (run) => [run.runId, await this.options.runJournal.listForRun(run.runId)] as const),
          ),
        );
    const active: ActiveRun[] = [];
    for (const run of considered) {
      const state = laneRunJournalState(entriesByRun.get(run.runId) ?? [], run.runId);
      const holdsReservation = run.attemptIds.some((attemptId) => heldByAttempt.has(attemptId));
      // A record's park without a reservation holds while the run is not terminal, whatever the journal
      // says: a resume appends its conduct entry before it unparks the record, so a crash between the two
      // leaves the journal past `parked` and the record still parked, and the hold must survive that.
      if (!isTerminalRunState(state)) {
        active.push({
          run,
          state,
          holdsSlot: holdsReservation || (run.parked !== null && run.parked !== undefined),
          slots: heldSlotCount(run, heldByAttempt),
        });
      }
    }
    return active;
  }

  /** In-flight starts: held reservations whose attempt no run lists, with their work order id when readable. */
  private async collectInFlightReservations(
    heldReservations: readonly CapacityReservationRecord[],
    runs: readonly LaneRunRecord[],
    excludeAttemptIds: ReadonlySet<string>,
  ): Promise<InFlightReservation[]> {
    const inFlight: InFlightReservation[] = [];
    for (const reservation of heldReservations) {
      if (excludeAttemptIds.has(reservation.attemptId)) {
        continue;
      }
      const referenced = runs.some((run) => run.attemptIds.includes(reservation.attemptId));
      if (referenced) {
        continue;
      }
      const attempt = await this.options.attemptRepo.findAttemptById(reservation.attemptId);
      inFlight.push({ attemptId: reservation.attemptId, workOrderId: attempt?.workOrderId ?? reservation.workOrderId ?? null });
    }
    return inFlight;
  }

  /**
   * C1: runs `work` (the resume's conduct and unpark) inside the admission critical section starts use, after
   * re-checking the overlap. Busy (a path owned, or the lock not taken in time) runs nothing.
   */
  async runResumeExclusive<T>(
    runId: string,
    work: () => Promise<T>,
  ): Promise<{ readonly outcome: 'busy' } | { readonly outcome: 'ran'; readonly value: T }> {
    const guarded = async (): Promise<{ readonly outcome: 'busy' } | { readonly outcome: 'ran'; readonly value: T }> => {
      const verdict = await this.resumePathsBusy(runId);
      return verdict.busy ? { outcome: 'busy' } : { outcome: 'ran', value: await work() };
    };
    const serialize = this.options.admissionSerializer;
    if (serialize === undefined) {
      return guarded();
    }
    const serialized = await serialize(guarded);
    return serialized.outcome === 'ran' ? serialized.value : { outcome: 'busy' };
  }

  /**
   * C1: whether the owned paths of a parked run's work order are now taken by another run that is not
   * parked (or by an in-flight start). A parked run holds no path, so its resume checks again; a busy
   * path makes the resume wait. Fail closed on an unreadable run or work order.
   */
  async resumePathsBusy(runId: string): Promise<{ readonly busy: boolean; readonly blockers: LaneRunAdmissionBlockers }> {
    const [runs, heldReservations] = await Promise.all([
      this.options.runRepo.list(),
      this.options.executionJournal.listActiveReservations(),
    ]);
    const own = runs.find((run) => run.runId === runId);
    const thisOrder = own === undefined ? null : await this.options.workOrderRepo.findWorkOrderById(own.workOrderId);
    if (own === undefined || thisOrder === null) {
      return { busy: true, blockers: { runIds: [], attemptIds: [] } };
    }
    const heldByAttempt = new Map<string, CapacityReservationRecord>();
    for (const reservation of heldReservations) {
      if (reservation.held) {
        heldByAttempt.set(reservation.attemptId, reservation);
      }
    }
    const others = runs.filter((run) => run.runId !== runId);
    const active = (await this.collectActiveRuns(others, heldByAttempt, new Set())).filter((entry) => entry.state !== 'parked');
    const inFlight = (await this.collectInFlightReservations(heldReservations, runs, new Set())).filter(
      (entry) => !own.attemptIds.includes(entry.attemptId),
    );
    const blockers = await this.overlapBlockersOf(active, inFlight, thisOrder);
    return { busy: blockers.runIds.length > 0 || blockers.attemptIds.length > 0, blockers };
  }

  /** The marker recorded when an overlap is package-level or fail closed:
   *  no single declared owned path names it. */
  private static readonly WHOLE_WORK_ORDER = '(whole work order)';

  /** The longest `ownedPaths` array the overlap scan reads; a longer array is
   *  hostile input and fails closed. This bounds the scan's cost. */
  private static readonly MAX_OWNED_PATHS = 1024;

  /**
   * A safe, plain view of an order's owned paths for the overlap scan, in
   * declared order: only a real array within the length bound whose entries
   * are all own string data properties. A hole, a getter (never run — read
   * from the property descriptor, not the entry), a non-string entry, an
   * enormous length, or anything a read throws on (a hostile or revoked
   * `Proxy`) yields null, so the caller fails closed. A `Proxy` that lies
   * consistently in every trap is an accepted residual. Cost: one descriptor
   * read per entry, bounded by `MAX_OWNED_PATHS`; the input is never invoked.
   */
  private static safeOwnedPathsView(ownedPaths: unknown): readonly string[] | null {
    // `Array.isArray` on a revoked `Proxy` throws, and a `Proxy`'s `get` trap
    // for `length` can throw too; both are hostile input, so the shape check
    // is guarded and the length is snapshotted once instead of re-read per
    // entry (a trap that varies between reads cannot extend the scan).
    let length: number;
    try {
      if (!Array.isArray(ownedPaths)) {
        return null;
      }
      // Snapshot the length once and reuse it for the loop below: a `Proxy`
      // could report a small `length` here and a huge one on a second read,
      // so the bound that was checked is the only length the scan may use.
      length = ownedPaths.length;
      if (length > LaneRunAdmissionAdapter.MAX_OWNED_PATHS) {
        return null;
      }
    } catch {
      return null;
    }
    const paths: string[] = [];
    try {
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(ownedPaths, index);
        if (descriptor === undefined || descriptor.get !== undefined || typeof descriptor.value !== 'string') {
          return null;
        }
        paths.push(descriptor.value);
      }
    } catch {
      return null;
    }
    return paths;
  }

  /**
   * The first owned path of `thisOrder` (in declared order) that overlaps
   * `other`, or null when the two work orders do not overlap. The domain
   * check decides overlap; the package fallback (either side naming no usable
   * owned root), the dot-segment fail closed rule, and any hostile
   * `ownedPaths` shape record the whole work order instead of a single path:
   * no single declared path names the overlap. Fail closed: unreadable input
   * still blocks. Pure; never throws. Cost: one bounded pass per side over
   * the owned paths plus at most one domain overlap check per candidate path
   * of `thisOrder`.
   */
  private static firstOverlappingOwnedPath(
    thisOrder: { readonly repository: string; readonly ownedPaths: readonly string[] },
    other: { readonly repository: string; readonly ownedPaths: readonly string[] },
  ): string | null {
    if (!sameRepository(thisOrder.repository, other.repository)) {
      return null;
    }
    const whole = LaneRunAdmissionAdapter.WHOLE_WORK_ORDER;
    const thisPaths = LaneRunAdmissionAdapter.safeOwnedPathsView(thisOrder.ownedPaths);
    const otherPaths = LaneRunAdmissionAdapter.safeOwnedPathsView(other.ownedPaths);
    if (thisPaths === null || otherPaths === null) {
      // Fail closed: the shape cannot be read safely (a getter is never run,
      // a non-array, an array hole, a non-string entry or an enormous length
      // is refused), so the orders are treated as overlapping and no single
      // declared path is named. A `Proxy` that lies consistently in every
      // trap is an accepted residual.
      return whole;
    }
    const thisOrderOf = { repository: thisOrder.repository, ownedPaths: thisPaths };
    const otherOf = { repository: other.repository, ownedPaths: otherPaths };
    if (!laneRunOwnedPathsOverlap(otherOf, thisOrderOf)) {
      return null;
    }
    const hasDotSegment = (ownedPath: string): boolean =>
      ownedPath.trim().split('/').some((segment) => segment === '.' || segment === '..');
    const rootOf = (ownedPath: string): string | null => {
      const trimmed = ownedPath.trim();
      if (trimmed === '' || trimmed === '..') {
        return null;
      }
      const root = trimmed.replace(/\/+$/u, '').replace(/\/\*\*$|\/\*$|\*$/u, '');
      return root === '' ? null : root;
    };
    if (
      thisPaths.some(hasDotSegment) ||
      otherPaths.some(hasDotSegment) ||
      thisPaths.every((ownedPath) => rootOf(ownedPath) === null) ||
      otherPaths.every((ownedPath) => rootOf(ownedPath) === null)
    ) {
      // Package-level fallback or dot-segment fail closed: no declared path
      // of `thisOrder` names the overlap on its own.
      return whole;
    }
    for (const entry of thisPaths) {
      if (rootOf(entry) === null) {
        continue;
      }
      if (laneRunOwnedPathsOverlap(otherOf, { repository: thisOrder.repository, ownedPaths: [entry] })) {
        return entry;
      }
    }
    return whole;
  }

  /**
   * The runs and in-flight attempts whose work order overlaps `thisOrder`,
   * sorted, deduped, with the overlapping owned path per blocker and the
   * blockers whose work order could not be read (fail closed: still blockers,
   * with no overlap entry). Global-cap and project-cap blockers never carry
   * `overlaps` or `unreadable`; only this method's result does.
   */
  private async overlapBlockersOf(
    candidates: readonly ActiveRun[],
    inFlight: readonly InFlightReservation[],
    thisOrder: { readonly repository: string; readonly ownedPaths: readonly string[] },
  ): Promise<LaneRunAdmissionBlockers> {
    const sources: { readonly kind: 'run' | 'flight'; readonly id: string; readonly workOrderId: string | null }[] = [
      ...candidates.map((entry) => ({ kind: 'run' as const, id: entry.run.runId, workOrderId: entry.run.workOrderId })),
      ...inFlight.map((entry) => ({ kind: 'flight' as const, id: entry.attemptId, workOrderId: entry.workOrderId })),
    ];
    const orders = await Promise.all(
      sources.map((source) =>
        source.workOrderId === null
          ? Promise.resolve(null)
          : this.options.workOrderRepo.findWorkOrderById(source.workOrderId),
      ),
    );
    const runIds: string[] = [];
    const attemptIds: string[] = [];
    const unreadable: string[] = [];
    const overlaps: LaneRunAdmissionOverlap[] = [];
    const seenOverlaps = new Set<string>();
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index];
      const other = orders[index];
      const blockedIds = source.kind === 'run' ? runIds : attemptIds;
      if (other === null) {
        // Fail closed: the blocker stays, is named unreadable, and no overlap
        // entry is recorded (no path can be read).
        blockedIds.push(source.id);
        unreadable.push(source.id);
        continue;
      }
      const path = LaneRunAdmissionAdapter.firstOverlappingOwnedPath(thisOrder, other);
      if (path === null) {
        continue;
      }
      blockedIds.push(source.id);
      const overlap: LaneRunAdmissionOverlap = {
        kind: source.kind === 'run' ? 'run' : 'attempt',
        id: source.id,
        path,
      };
      const key = overlap.kind + '\u0000' + overlap.id + '\u0000' + overlap.path;
      if (!seenOverlaps.has(key)) {
        seenOverlaps.add(key);
        overlaps.push(overlap);
      }
    }
    const sortedUnique = (values: readonly string[]): string[] =>
      [...new Set(values)].sort((left, right) => left.localeCompare(right));
    overlaps.sort((left, right) => left.id.localeCompare(right.id) || left.path.localeCompare(right.path));
    return {
      runIds: sortedUnique(runIds),
      attemptIds: sortedUnique(attemptIds),
      unreadable: sortedUnique(unreadable),
      overlaps,
    };
  }

  /**
   * The host of the run's first attempt: its recorded `runner.hostName`,
   * else the `hostName` of any held reservation for the run's attempts. The
   * journal lists held reservations only, so released ones are not read.
   */
  private async pinnedHostNameOf(run: LaneRunRecord): Promise<string | null> {
    const firstAttemptId = run.attemptIds[0];
    if (firstAttemptId !== undefined) {
      const firstAttempt = await this.options.attemptRepo.findAttemptById(firstAttemptId);
      const runnerHost = firstAttempt?.runner?.hostName;
      if (typeof runnerHost === 'string' && runnerHost.length > 0) {
        return runnerHost;
      }
    }
    const held = await this.options.executionJournal.listActiveReservations();
    for (const reservation of held) {
      if (run.attemptIds.includes(reservation.attemptId) && reservation.hostName != null) {
        return reservation.hostName;
      }
    }
    return null;
  }
}
