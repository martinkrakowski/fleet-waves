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

import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';

import { parseSeatTool } from '../../domain/execution-records.js';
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
import {
  MAX_FANOUT_RESERVATION_SLOTS,
  type LaneRunStartCapacityPort,
  type LaneRunFirstReservationRequest,
  type LaneRunFirstReservationResult,
  type LaneRunGroupReservationRequest,
  type LaneRunGroupReservationResult,
  type LaneRunGroupReservedSlot,
} from '../../application/ports/out/LaneRunStartCapacityPort.out-port.js';
import type { AttemptRepositoryPort } from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../application/ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../application/ports/out/WorkOrderRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../../application/ports/out/ProjectProfileReadPort.out-port.js';
import type { AdmissionSerializer } from './admission-lock.js';

const GROUP_REQUEST_KEYS: readonly string[] = [
  'attemptIds',
  'workOrderId',
  'seatTool',
  'project',
  'nowIso',
];
const GROUP_PROJECT_KEYS: readonly string[] = ['projectId', 'platform', 'cloneHosts'];
const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    actual.every((key) => !PROTOTYPE_POLLUTING_KEYS.has(key))
  );
}

function isBoundedTrimmedString(
  value: unknown,
  maxBytes: number,
  rejectSecretShape = false,
): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    Buffer.byteLength(value, 'utf8') <= maxBytes &&
    (!rejectSecretShape || !containsSecretShape(value))
  );
}

/**
 * FANOUT-5b: decode one hostile group request into the narrow typed shape.
 * The top-level object and its attempt-id array are checked before the
 * bounded snapshot, so an oversized list is never copied. The shared snapshot
 * kernel then refuses accessors, sparse arrays, symbols and non-plain values
 * without invoking a getter or a Proxy trap.
 */
function parseGroupReservationRequest(rawRequest: unknown): LaneRunGroupReservationRequest | null {
  try {
    if (types.isProxy(rawRequest)) {
      return null;
    }
    if (
      typeof rawRequest !== 'object' ||
      rawRequest === null ||
      Array.isArray(rawRequest)
    ) {
      return null;
    }

    const attemptIdsDescriptor = Object.getOwnPropertyDescriptor(rawRequest, 'attemptIds');
    if (
      attemptIdsDescriptor === undefined ||
      attemptIdsDescriptor.get !== undefined ||
      attemptIdsDescriptor.set !== undefined ||
      !('value' in attemptIdsDescriptor)
    ) {
      return null;
    }
    const rawAttemptIds = attemptIdsDescriptor.value;
    if (typeof rawAttemptIds !== 'object' || rawAttemptIds === null || types.isProxy(rawAttemptIds)) {
      return null;
    }
    if (!Array.isArray(rawAttemptIds)) {
      return null;
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(rawAttemptIds, 'length');
    if (
      lengthDescriptor === undefined ||
      lengthDescriptor.get !== undefined ||
      lengthDescriptor.set !== undefined ||
      !('value' in lengthDescriptor) ||
      typeof lengthDescriptor.value !== 'number' ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      return null;
    }
    if (lengthDescriptor.value > MAX_FANOUT_RESERVATION_SLOTS) {
      return null;
    }

    const snapshot = snapshotPlainData(rawRequest, types.isProxy, {
      maxDepth: 4,
      maxKeys: 16,
      maxArrayLength: 256,
      maxNodes: 512,
      maxStringLength: 1024,
    });
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
      return null;
    }
    const request = snapshot.value as Record<string, unknown>;
    if (!hasExactKeys(request, GROUP_REQUEST_KEYS)) {
      return null;
    }

    const attemptIds = request.attemptIds;
    if (!Array.isArray(attemptIds) || attemptIds.length < 1 || attemptIds.length > MAX_FANOUT_RESERVATION_SLOTS) {
      return null;
    }
    const seenAttemptIds = new Set<string>();
    for (const attemptId of attemptIds) {
      if (!isBoundedTrimmedString(attemptId, 256, true) || seenAttemptIds.has(attemptId)) {
        return null;
      }
      seenAttemptIds.add(attemptId);
    }

    const workOrderId = request.workOrderId;
    if (!isBoundedTrimmedString(workOrderId, 256, true)) {
      return null;
    }
    const seatTool = parseSeatTool(request.seatTool);
    if (seatTool === undefined) {
      return null;
    }
    const nowIso = request.nowIso;
    if (!isBoundedTrimmedString(nowIso, 64)) {
      return null;
    }

    const projectValue = request.project;
    if (
      typeof projectValue !== 'object' ||
      projectValue === null ||
      Array.isArray(projectValue) ||
      !hasExactKeys(projectValue as Record<string, unknown>, GROUP_PROJECT_KEYS)
    ) {
      return null;
    }
    const project = projectValue as Record<string, unknown>;
    const projectId = project.projectId;
    if (!isBoundedTrimmedString(projectId, 1024, true) || typeof project.platform !== 'boolean') {
      return null;
    }
    const cloneHosts = project.cloneHosts;
    if (!Array.isArray(cloneHosts) || !cloneHosts.every((host) => isBoundedTrimmedString(host, 1024))) {
      return null;
    }

    return {
      attemptIds: [...attemptIds],
      workOrderId,
      seatTool,
      project: {
        projectId,
        platform: project.platform,
        cloneHosts: [...cloneHosts],
      },
      nowIso,
    };
  } catch {
    return null;
  }
}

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
   */
  readonly reviewSeatCount?: number;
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
 * FANOUT-5a/5b: the capacity slots a run holds: one per held reservation of
 * its attempts, and never less than one. Attempt scope counts only held ids
 * outside the caller's exclusion set. A run that holds no reservation (a
 * record-parked run the journal has moved past, or a run mid-resume) still
 * holds one lane slot, exactly as before.
 */
function heldSlotCount(
  run: LaneRunRecord,
  heldByAttempt: ReadonlyMap<string, CapacityReservationRecord>,
  excludeAttemptIds: ReadonlySet<string>,
  scope: 'run' | 'attempt',
): number {
  const held = new Set<string>();
  for (const attemptId of run.attemptIds) {
    if (
      heldByAttempt.has(attemptId) &&
      (scope === 'run' || !excludeAttemptIds.has(attemptId))
    ) {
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

interface AdmissionNoCapacityResult {
  readonly outcome: 'no-capacity';
  readonly reason?: 'dependency-pending';
  readonly blockedBy?: LaneRunAdmissionBlockers;
}

type EligibleHostsResult =
  | {
      readonly outcome: 'hosts';
      readonly hosts: readonly ReserveExecutionCapacityCandidateHost[];
    }
  | { readonly outcome: 'no-capacity' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'no-host' | 'no-project-host' | 'no-review-route' | 'reserve-refused';
      readonly detail?: string;
    };

export class LaneRunAdmissionAdapter implements LaneRunAdmissionPort, LaneRunStartCapacityPort {
  constructor(private readonly options: LaneRunAdmissionAdapterOptions) {}

  /** The common prerequisite and review-queue gates for one start. */
  private admissionGateResult(verdict: AdmissionVerdict): AdmissionNoCapacityResult | null {
    if (verdict.blocked) {
      return {
        outcome: 'no-capacity',
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        blockedBy: verdict.blockers,
      };
    }
    const reviewSeatCount = this.options.reviewSeatCount;
    if (
      reviewSeatCount !== undefined &&
      reviewQueueCap(verdict.reviewQueueDepth, reviewSeatCount, this.options.reviewQueueDepthOverride) === 'defer'
    ) {
      return { outcome: 'no-capacity', blockedBy: { runIds: verdict.reviewRunIds, attemptIds: [] } };
    }
    return null;
  }

  /**
   * The common host gates for one start. A group additionally requires the
   * requested runner kind and an available host before it can choose; the
   * single-attempt path keeps its existing behaviour and lets the reserve
   * make the final kind and availability choice.
   */
  private async eligibleHosts(
    project: ProjectHostScope,
    seatTool: RunnerKind,
    nowIso: string,
    mode: 'single' | 'group',
  ): Promise<EligibleHostsResult> {
    const candidateHosts = this.options.candidateHosts ?? [];
    if (candidateHosts.length === 0) {
      return { outcome: 'refused', reason: 'no-host' };
    }
    const projectHosts = candidateHosts.filter((host) =>
      hostServesProject(host, project, isSoleOpencodeHost(candidateHosts)),
    );
    if (projectHosts.length === 0) {
      return {
        outcome: 'refused',
        reason: 'no-project-host',
        detail: noProjectHostDetail(project.projectId),
      };
    }
    const routableHosts = projectHosts.filter((host) => host.reviewRoute !== 'no-auth-file');
    if (routableHosts.length === 0) {
      return { outcome: 'refused', reason: 'no-review-route' };
    }

    let availableHosts = routableHosts;
    if (mode === 'group') {
      const matchingHosts = availableHosts.filter((host) => host.kind === seatTool);
      if (matchingHosts.length === 0) {
        return { outcome: 'refused', reason: 'reserve-refused' };
      }
      availableHosts = matchingHosts.filter(
        (host) => (host.availability ?? 'available') === 'available',
      );
    }
    const isHostUp = this.options.isHostUp;
    if (isHostUp !== undefined) {
      availableHosts = availableHosts.filter((host) => isHostUp(host.name));
    }
    const isPairQuarantined = this.options.isPairQuarantined;
    if (isPairQuarantined !== undefined) {
      const quarantine = await Promise.all(
        availableHosts.map((host) =>
          isPairQuarantined(
            { host: host.name, kind: mode === 'group' ? seatTool : host.kind },
            nowIso,
          ),
        ),
      );
      availableHosts = availableHosts.filter((_host, index) => !quarantine[index]);
    }
    if (availableHosts.length === 0) {
      return { outcome: 'no-capacity' };
    }
    return { outcome: 'hosts', hosts: availableHosts };
  }

  async reserveFirst(request: LaneRunFirstReservationRequest): Promise<LaneRunFirstReservationResult> {
    const serialize = this.options.admissionSerializer;
    if (serialize === undefined) {
      return this.reserveFirstUnserialized(request);
    }
    const serialized = await serialize(() => this.reserveFirstUnserialized(request));
    return serialized.outcome === 'ran' ? serialized.value : { outcome: 'no-capacity' };
  }

  private async reserveFirstUnserialized(
    request: LaneRunFirstReservationRequest,
  ): Promise<LaneRunFirstReservationResult> {
    const verdict = await this.admissionVerdict(request.workOrderId, new Set([request.attemptId]));
    const gate = this.admissionGateResult(verdict);
    if (gate !== null) {
      return gate;
    }
    const selection = await this.eligibleHosts(
      request.project,
      request.seatTool,
      request.nowIso,
      'single',
    );
    if (selection.outcome === 'refused') {
      return selection;
    }
    if (selection.outcome === 'no-capacity') {
      return selection;
    }
    const availableHosts = selection.hosts;
    const reserved = await this.options.reserve.reserveExecutionCapacity({
      reservationId: this.options.newReservationId(),
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      seatTool: request.seatTool,
      candidateHosts: availableHosts,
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
          outcome: 'no-capacity',
          ...(stillBlocked.reason !== undefined ? { reason: stillBlocked.reason } : {}),
          blockedBy: stillBlocked.blockers,
        };
      }
    }
    return this.firstReservationResultOf(reserved, request);
  }

  /**
   * FANOUT-5b: reserve one bounded fan-out group on a single host. The group
   * is sequential and compensating, not one atomic write: every slot is
   * reserved on its own and every slot written by this call is released when
   * a later slot or the post-reserve checks fail.
   */
  async reserveFirstGroup(rawRequest: unknown): Promise<LaneRunGroupReservationResult> {
    const request = parseGroupReservationRequest(rawRequest);
    if (request === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const serialize = this.options.admissionSerializer;
    if (serialize === undefined) {
      return this.reserveFirstGroupUnserialized(request);
    }
    const serialized = await serialize(() => this.reserveFirstGroupUnserialized(request));
    return serialized.outcome === 'ran' ? serialized.value : { outcome: 'no-capacity' };
  }

  private async reserveFirstGroupUnserialized(
    request: LaneRunGroupReservationRequest,
  ): Promise<LaneRunGroupReservationResult> {
    const slotCount = request.attemptIds.length;
    const excludeAttemptIds = new Set(request.attemptIds);
    const verdict = await this.admissionVerdict(
      request.workOrderId,
      excludeAttemptIds,
      slotCount,
      'attempt',
    );
    const gate = this.admissionGateResult(verdict);
    if (gate !== null) {
      return gate;
    }

    const heldReservations = await this.options.executionJournal.listActiveReservations();
    if (
      heldReservations.some(
        (reservation) => reservation.held && excludeAttemptIds.has(reservation.attemptId),
      )
    ) {
      return { outcome: 'refused', reason: 'reserve-refused' };
    }

    const selection = await this.eligibleHosts(
      request.project,
      request.seatTool,
      request.nowIso,
      'group',
    );
    if (selection.outcome === 'refused') {
      return selection;
    }
    if (selection.outcome === 'no-capacity') {
      return selection;
    }
    const availableHosts = selection.hosts;

    const heldByHost = new Map<string, number>();
    for (const reservation of heldReservations) {
      if (!reservation.held) {
        continue;
      }
      const hostKey = reservation.hostName ?? reservation.hostId;
      heldByHost.set(hostKey, (heldByHost.get(hostKey) ?? 0) + 1);
    }
    const qualifyingHosts = availableHosts
      .filter((host) => {
        const maxLanes = host.maxLanes ?? 1;
        if (!Number.isSafeInteger(maxLanes) || maxLanes < 1) {
          return false;
        }
        return maxLanes - (heldByHost.get(host.name) ?? 0) >= slotCount;
      })
      .map((host, index) => ({ host, index }))
      .sort((left, right) => {
        const rankDifference = (left.host.rank ?? 100) - (right.host.rank ?? 100);
        return rankDifference === 0 ? left.index - right.index : rankDifference;
      })
      .map((entry) => entry.host);

    for (const host of qualifyingHosts) {
      const reservedAttemptIds: string[] = [];
      const slots: LaneRunGroupReservedSlot[] = [];
      let retryNextHost = false;
      for (const attemptId of request.attemptIds) {
        let reserved: ReserveExecutionCapacityResult;
        try {
          reserved = await this.options.reserve.reserveExecutionCapacity({
            reservationId: this.options.newReservationId(),
            attemptId,
            workOrderId: request.workOrderId,
            seatTool: request.seatTool,
            candidateHosts: [host],
            nowIso: request.nowIso,
          });
        } catch (error) {
          // The reserve may have persisted this attempt's reservation before
          // throwing. Release the current id as well as the acknowledged
          // earlier ids; a false release answer means nothing was held and is
          // a confirmed release.
          reservedAttemptIds.push(attemptId);
          const cleanupConfirmed = await this.releaseAllReservations(
            reservedAttemptIds,
            request.nowIso,
          );
          if (!cleanupConfirmed) {
            return { outcome: 'refused', reason: 'reservation-incomplete' };
          }
          throw error;
        }

        if (reserved.outcome === 'reserved') {
          const reservation = reserved.reservation;
          if (
            reservation.hostName == null ||
            reservation.hostKind == null ||
            reservation.worktreePath == null
          ) {
            reservedAttemptIds.push(attemptId);
            await this.releaseAllReservations(reservedAttemptIds, request.nowIso);
            return { outcome: 'refused', reason: 'reservation-incomplete' };
          }
          if (reservation.hostName !== host.name) {
            reservedAttemptIds.push(attemptId);
            const cleanupConfirmed = await this.releaseAllReservations(
              reservedAttemptIds,
              request.nowIso,
            );
            if (!cleanupConfirmed) {
              return { outcome: 'refused', reason: 'reservation-incomplete' };
            }
            return { outcome: 'refused', reason: 'reserve-refused' };
          }
          const sshAlias = reservation.sshAlias?.trim() || null;
          reservedAttemptIds.push(attemptId);
          slots.push({
            attemptId,
            hostName: reservation.hostName,
            hostKind: reservation.hostKind,
            worktreePath: reservation.worktreePath,
            transport: reservation.transport ?? (sshAlias ? 'ssh' : 'local'),
            sshAlias,
            port: reservation.port ?? null,
          });
          continue;
        }

        if (
          reserved.outcome === 'no-capacity' ||
          reserved.outcome === 'no-free-slot' ||
          reserved.outcome === 'busy-worktree'
        ) {
          const cleanupConfirmed = await this.releaseAllReservations(
            reservedAttemptIds,
            request.nowIso,
          );
          if (!cleanupConfirmed) {
            return { outcome: 'refused', reason: 'reservation-incomplete' };
          }
          retryNextHost = true;
          break;
        }

        const cleanupConfirmed = await this.releaseAllReservations(reservedAttemptIds, request.nowIso);
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        return { outcome: 'refused', reason: 'reserve-refused' };
      }
      if (retryNextHost) {
        continue;
      }

      let currentReservations: readonly CapacityReservationRecord[];
      try {
        currentReservations = await this.options.executionJournal.listActiveReservations();
      } catch (error) {
        const cleanupConfirmed = await this.releaseAllReservations(
          reservedAttemptIds,
          request.nowIso,
        );
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        throw error;
      }
      const everySlotHeldOnHost = request.attemptIds.every((attemptId) => {
        const matching = currentReservations.filter(
          (reservation) => reservation.held && reservation.attemptId === attemptId,
        );
        return matching.length === 1 && matching[0]?.hostName === host.name;
      });
      if (!everySlotHeldOnHost) {
        const cleanupConfirmed = await this.releaseAllReservations(
          reservedAttemptIds,
          request.nowIso,
        );
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        return { outcome: 'no-capacity' };
      }

      let stillBlocked: AdmissionVerdict;
      try {
        stillBlocked = await this.admissionVerdict(
          request.workOrderId,
          excludeAttemptIds,
          slotCount,
          'attempt',
        );
      } catch (error) {
        const cleanupConfirmed = await this.releaseAllReservations(
          reservedAttemptIds,
          request.nowIso,
        );
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        throw error;
      }
      if (stillBlocked.blocked) {
        const cleanupConfirmed = await this.releaseAllReservations(
          reservedAttemptIds,
          request.nowIso,
        );
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        return {
          outcome: 'no-capacity',
          ...(stillBlocked.reason !== undefined ? { reason: stillBlocked.reason } : {}),
          blockedBy: stillBlocked.blockers,
        };
      }

      const first = slots[0];
      if (first === undefined) {
        const cleanupConfirmed = await this.releaseAllReservations(
          reservedAttemptIds,
          request.nowIso,
        );
        if (!cleanupConfirmed) {
          return { outcome: 'refused', reason: 'reservation-incomplete' };
        }
        return { outcome: 'no-capacity' };
      }
      return {
        outcome: 'reserved',
        hostName: first.hostName,
        hostKind: first.hostKind,
        transport: first.transport,
        sshAlias: first.sshAlias,
        port: first.port,
        slots,
      };
    }
    return { outcome: 'no-capacity' };
  }

  /**
   * Release every id even when an earlier release throws. A false journal
   * answer means nothing was held and is a confirmed release; only a throw
   * leaves cleanup unconfirmed.
   */
  private async releaseAllReservations(
    attemptIds: readonly string[],
    nowIso: string,
  ): Promise<boolean> {
    let confirmed = true;
    for (const attemptId of attemptIds) {
      try {
        await this.options.executionJournal.releaseCapacityReservation(attemptId, nowIso);
      } catch {
        confirmed = false;
      }
    }
    return confirmed;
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
   * owned-file overlap (K7-D5, KS5). In `run` scope, every run that lists one
   * of `excludeAttemptIds` is excluded, whole run and not just the attempt
   * (FANOUT-5a: a fan-out run's sibling slots must not count against its own
   * later attempt). In `attempt` scope, only the listed attempt ids are
   * exempt: a run remains when another held attempt remains and its held
   * slot count excludes the request's own ids (FANOUT-5b). A parked run counts
   * against neither the global nor the project cap and holds no owned path
   * (C1); its resume re-checks the overlap. Work orders are read with
   * `Promise.all`; an unreadable work order counts as overlapping (fail
   * closed) and names its run or attempt.
   *
   * `slotCount` is the capacity the request itself holds (FANOUT-5a): one for
   * every caller today and N for a fan-out group. The caps count the slots a
   * run holds, so a fan-out run holding three slots counts three against the
   * global cap.
   */
  private async admissionVerdict(
    workOrderId: string,
    excludeAttemptIds: ReadonlySet<string>,
    slotCount = 1,
    scope: 'run' | 'attempt' = 'run',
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
    const active = await this.collectActiveRuns(
      runs,
      heldByAttempt,
      excludeAttemptIds,
      scope,
    );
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
    const requestedSlots = countingSlots + inFlight.length + (slotCount - 1);
    // FANOUT-5b: a non-finite or non-positive global cap is refused only on the
    // group path. Single-attempt `reserveFirst` / `admit` / resume keep the
    // prior `requestedSlots >= maxActiveRuns` comparison unchanged, so a NaN or
    // Infinity cap never becomes a new refusal for them.
    const nonFiniteCap =
      scope === 'attempt' &&
      (!Number.isFinite(this.options.maxActiveRuns) || this.options.maxActiveRuns <= 0);
    if (
      nonFiniteCap ||
      requestedSlots >= this.options.maxActiveRuns
    ) {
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
   * Non-terminal runs. In `run` scope, a run listing one of
   * `excludeAttemptIds` is excluded whole (FANOUT-5a). In `attempt` scope,
   * only those ids are excluded and a run remains while another held attempt
   * remains (FANOUT-5b). `holdsSlot` marks the ones that count against the
   * caps. CB39: a run whose record carries a park is read too, reservation or
   * not: a parked run gives its lane slot back (the orphan reaper releases
   * it); a record-parked run whose journal is already past `parked` (a resume
   * mid-crash) still holds.
   */
  private async collectActiveRuns(
    runs: readonly LaneRunRecord[],
    heldByAttempt: ReadonlyMap<string, CapacityReservationRecord>,
    excludeAttemptIds: ReadonlySet<string>,
    scope: 'run' | 'attempt' = 'run',
  ): Promise<ActiveRun[]> {
    const considered = runs.filter((run) => {
      if (scope === 'run') {
        return !run.attemptIds.some((attemptId) => excludeAttemptIds.has(attemptId));
      }
      // FANOUT-5b: a group exempts only its own attempt ids. An unrelated
      // run remains exactly as it was. A run that names one of the group's
      // ids remains when another held attempt remains; its excluded slots do
      // not count.
      const namesExcludedAttempt = run.attemptIds.some((attemptId) =>
        excludeAttemptIds.has(attemptId),
      );
      if (!namesExcludedAttempt) {
        return true;
      }
      return run.attemptIds.some(
        (attemptId) => heldByAttempt.has(attemptId) && !excludeAttemptIds.has(attemptId),
      );
    });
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
          slots: heldSlotCount(run, heldByAttempt, excludeAttemptIds, scope),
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
    if (thisOrder.repository !== other.repository) {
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
