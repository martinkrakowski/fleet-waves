/**
 * ListStalledRunsPort (PT1a): the runs held longer than the stall threshold —
 * parked runs with a park class, non-parked runs with a state and a last
 * advanced time — for `fleet-v2 conductor status --stalled`. Read-only: it
 * writes nothing and takes no lease. Rows are ids, an age and a work order,
 * oldest first. A held capacity reservation no run lists has its own row.
 */

import type { LaneRunParkClass } from '../../../domain/park-class.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';

export interface ListStalledRunsRequest {
  readonly nowIso: string;
}

export interface ParkedStallRow {
  readonly runId: string;
  readonly class: LaneRunParkClass;
  readonly ageMinutes: number;
  readonly workOrderId: string;
}

export interface IdleStallRow {
  readonly runId: string;
  /** `unknown` when the journal or the clock of a wait cannot be read. */
  readonly state: LaneRunStateValue | 'unknown';
  /** Null when the state is `unknown`: no age can be claimed. */
  readonly ageMinutes: number | null;
  readonly workOrderId: string;
  readonly lastAdvancedAtIso: string;
}

export interface BlockedReservationStallRow {
  readonly reservationId: string;
  readonly slotIndex: number;
  readonly attemptId: string;
  readonly blockedMinutes: number;
  readonly workOrderId: string | null;
}

export type StalledRunRow = ParkedStallRow | IdleStallRow | BlockedReservationStallRow;

export type ListStalledRunsResult =
  | { readonly outcome: 'listed'; readonly stallAfterMinutes: number; readonly stalled: readonly StalledRunRow[] }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'unreadable' };

export interface ListStalledRunsPort {
  listStalledRuns(request: ListStalledRunsRequest): Promise<ListStalledRunsResult>;
}
