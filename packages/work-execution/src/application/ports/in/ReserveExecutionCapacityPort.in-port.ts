// @generated inbound contract scaffold — refined for migration step 1.
/**
 * ReserveExecutionCapacityPort: reserve a configured slot for one attempt
 * under the host's shared budget. A busy worktree blocks the reservation; a
 * refusal is distinguished from "no free slot".
 */

import type { CapacityReservationRecord, RunnerKind } from '../../../domain/execution-records.js';

/**
 * The lane-runner host a reservation is made on (H9a1). It is optional for
 * now: no caller passes it yet (H9a2 wires host selection into the reserve),
 * and an absent `host` leaves the reservation's behaviour unchanged.
 */
export interface ReserveExecutionCapacityHost {
  readonly hostName: string;
  readonly hostKind: RunnerKind;
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
}

/**
 * One lane-runner host offered to the reserve for selection (H9a2). The
 * reserve picks among these inside the journal's locked read-modify-write;
 * `maxLanes` defaults to 1 when absent. `reviewRoute` (KF-14b) says whether
 * the host can carry a remote review route: `'no-auth-file'` marks an ssh
 * host whose runner block declares no `runner.authFile` — such a host is
 * never offered to the reserve (a run must never park
 * `review-seat-unavailable` at brief-check). Absent means available.
 */
export interface ReserveExecutionCapacityCandidateHost {
  readonly name: string;
  readonly kind: RunnerKind;
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
  readonly maxLanes?: number;
  readonly worktreeRoot: string;
  readonly reviewRoute?: 'available' | 'no-auth-file';
  /**
   * Scheduling rank among comparable runners (AB-TP3B), integer `0..1000`,
   * lower preferred; absent means `100`.
   */
  readonly rank?: number;
  /**
   * Declared availability (AB-TP3B): `draining` and `absent` hosts are never
   * selected for a new reservation; absent means `'available'`.
   */
  readonly availability?: 'available' | 'draining' | 'absent';
  /**
   * The project ids the host's runner server declares it can see (CB2b,
   * `hosts.<name>.runner.projects`). Absent means the host serves only the
   * platform project. The reserve itself ignores it; the start and the
   * admission filter on it before the reserve.
   */
  readonly projects?: readonly string[];
}

export interface ReserveExecutionCapacityRequest {
  readonly reservationId: string;
  readonly attemptId: string;
  readonly workOrderId: string;
  /**
   * Legacy single-host request fields (H9a2). They are required only when
   * `candidateHosts` is absent; when candidates are given the host, the slot
   * budget and the worktree path are chosen inside the locked section and
   * these fields are ignored.
   */
  readonly hostId?: string;
  readonly worktreePath?: string;
  readonly maxSlots?: number;
  /**
   * The seat tool the lane will run, from the request's chain seat. Required
   * and never defaulted: a blank or unknown tool is a refusal, not an
   * opencode seat.
   */
  readonly seatTool: RunnerKind;
  /**
   * The lane-runner host to record on the reservation (H9a1). When given it
   * is validated and recorded; when absent the reservation records a `null`
   * host on every field.
   */
  readonly host?: ReserveExecutionCapacityHost | null;
  /**
   * The lane-runner hosts the reserve may choose among (H9a2). When given,
   * the choice happens inside the journal's locked read-modify-write: hosts
   * whose `kind` differs from `seatTool` are dropped, held reservations are
   * counted per host name, and the lowest-rank hosts with a free slot take
   * turns in declared order, starting after the host of the previous first
   * reservation. No free slot on any candidate is `no-capacity`; no candidate
   * matching the tool is a refusal that never falls back to another kind.
   * When absent, the legacy `hostId`/`maxSlots`/`worktreePath` path applies.
   */
  readonly candidateHosts?: readonly ReserveExecutionCapacityCandidateHost[];
  readonly nowIso?: string;
}

export type ReserveExecutionCapacityResult =
  | { readonly outcome: 'reserved'; readonly reservation: CapacityReservationRecord }
  | { readonly outcome: 'no-free-slot'; readonly heldCount: number; readonly maxSlots: number }
  | {
      /** No candidate host has a free slot (H9a2). */
      readonly outcome: 'no-capacity';
    }
  | { readonly outcome: 'busy-worktree'; readonly blockingAttemptId: string }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface ReserveExecutionCapacityPort {
  /** Reserve one slot or report why the reservation was not made. */
  reserveExecutionCapacity(
    request: ReserveExecutionCapacityRequest,
  ): Promise<ReserveExecutionCapacityResult>;
}
