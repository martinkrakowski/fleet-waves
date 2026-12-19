// Implemented for lane K7-5b (owner decision K7-D7, "Start reserves first").
/**
 * LaneRunStartCapacityPort: reserve capacity for a new run's first attempt
 * after the global cap and owned-file overlap checks (K7-D5); the reserve
 * chooses host and worktree path, and the reservation is the single authority
 * for the run's worktree path. Later attempts of a run are admitted through
 * `LaneRunAdmissionPort.admit` instead, pinned to the run's own host and
 * worktree; `LaneRunAdmissionAdapter` implements both ports.
 */

import type { RunnerKind } from '../../../domain/execution-records.js';
import type { ProjectHostScope } from '../../../domain/project-host-scope.js';
import type { LaneRunAdmissionBlockers } from './LaneRunAdmissionPort.out-port.js';

export interface LaneRunFirstReservationRequest {
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly seatTool: RunnerKind;
  /** The run's project; only a host that serves it may be offered to the reserve (CB2b). */
  readonly project: ProjectHostScope;
  readonly nowIso: string;
}

export type LaneRunFirstReservationResult =
  | {
      readonly outcome: 'reserved';
      readonly hostName: string;
      readonly hostKind: RunnerKind;
      readonly worktreePath: string;
      /** The reservation record's transport; a legacy record derives it from the alias. */
      readonly transport: 'local' | 'ssh';
      readonly sshAlias: string | null;
      readonly port: number | null;
    }
  | {
      readonly outcome: 'no-capacity';
      readonly reason?: 'dependency-pending';
      readonly blockedBy?: LaneRunAdmissionBlockers;
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'no-host'
        | 'no-review-route'
        | 'no-project-host'
        | 'reserve-refused'
        | 'reservation-incomplete';
      /** Names the project and the installation field to declare (set with `no-project-host`). */
      readonly detail?: string;
    };

/** The largest number of slots one opt-in fan-out start may reserve. */
export const MAX_FANOUT_RESERVATION_SLOTS = 3 as const;

/** One bounded fan-out start: every attempt id must fit on the same host. */
export interface LaneRunGroupReservationRequest {
  readonly attemptIds: readonly string[];
  readonly workOrderId: string;
  readonly seatTool: RunnerKind;
  readonly project: ProjectHostScope;
  readonly nowIso: string;
}

/** One normalized slot held by a successful group reservation. */
export interface LaneRunGroupReservedSlot {
  readonly attemptId: string;
  readonly hostName: string;
  readonly hostKind: RunnerKind;
  readonly worktreePath: string;
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
}

/**
 * The result of a group reservation. A caller receives every requested slot or
 * none; compensation failures are reported as `reservation-incomplete` so the
 * caller never mistakes a possibly held slot for a clean rollback.
 */
export type LaneRunGroupReservationResult =
  | {
      readonly outcome: 'reserved';
      readonly hostName: string;
      readonly hostKind: RunnerKind;
      readonly transport: 'local' | 'ssh';
      readonly sshAlias: string | null;
      readonly port: number | null;
      readonly slots: readonly LaneRunGroupReservedSlot[];
    }
  | {
      readonly outcome: 'no-capacity';
      readonly reason?: 'dependency-pending';
      readonly blockedBy?: LaneRunAdmissionBlockers;
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'no-host'
        | 'no-review-route'
        | 'no-project-host'
        | 'reserve-refused'
        | 'reservation-incomplete';
      readonly detail?: string;
    };

/** The first attempt of a new run: global cap and owned-file overlap, then the reserve chooses host and worktree path (K7-D7). */
export interface LaneRunStartCapacityPort {
  reserveFirst(request: LaneRunFirstReservationRequest): Promise<LaneRunFirstReservationResult>;
  /**
   * FANOUT-5b: reserve one bounded fan-out group on one host. The caller gets
   * all requested slots or none; a failed compensation is reported rather
   * than hidden behind a clean refusal.
   */
  reserveFirstGroup?(
    request: LaneRunGroupReservationRequest,
  ): Promise<LaneRunGroupReservationResult>;
  /**
   * CB2b: whether the named host may run the project's lanes. A start that
   * finds a reservation already held (a retry, or one made before the host
   * rule existed) asks before it reuses it. A host marked `draining` or `absent`
   * does not serve; with `heldSlotIndex` (the held reservation's slot) a slot at
   * or past the host's current `maxLanes` does not serve either (CB33).
   */
  hostServesProject(hostName: string, project: ProjectHostScope, heldSlotIndex?: number): { readonly serves: true } | { readonly serves: false; readonly detail: string };
}
