/**
 * RefreshLaneRunSeatPlanPort: on an operator's request, rebuild the remaining seats of a parked run's
 * plan from the installation as it is now (`conductor refresh-seat-plan <run>`). The run record is
 * never written; the latest attempt is saved once with the refreshed plan and the plan it replaced,
 * and one journal intent and result pair names both digests. Never called by a pass, a resume or a
 * configuration load.
 */

import type { SeatPlanRefreshRefusal } from '../../../domain/seat-plan-refresh.js';

export interface RefreshLaneRunSeatPlanRequest {
  readonly runId: string;
  /** A fresh ULID for the journal key, from the caller. */
  readonly refreshId: string;
  readonly nowIso: string;
}

export type RefreshLaneRunSeatPlanRefusalReason =
  | SeatPlanRefreshRefusal
  | 'invalid-request'
  | 'not-parked'
  | 'attempt-unreadable'
  | 'attempt-not-settled'
  | 'no-seat-plan'
  | 'installation-unreadable'
  | 'installation-plan-unavailable'
  | 'free-seat-bar-unreadable'
  | 'journal-refused'
  | 'park-changed'
  | 'attempt-changed'
  /** The attempt now holds the refreshed plan, but the journal result is missing; run the command again to complete it. */
  | 'plan-changed-result-missing'
  /** A port failed before anything was written. */
  | 'port-failed';

export type RefreshLaneRunSeatPlanResult =
  | {
      readonly outcome: 'refreshed';
      readonly runId: string;
      readonly key: string;
      readonly fromRef: string;
      readonly toRef: string;
      readonly added: readonly string[];
      readonly dropped: readonly string[];
    }
  | { readonly outcome: 'unchanged'; readonly runId: string }
  | { readonly outcome: 'not-found'; readonly runId: string }
  | { readonly outcome: 'refused'; readonly reason: RefreshLaneRunSeatPlanRefusalReason };

export interface RefreshLaneRunSeatPlanPort {
  refresh(request: RefreshLaneRunSeatPlanRequest): Promise<RefreshLaneRunSeatPlanResult>;
}
