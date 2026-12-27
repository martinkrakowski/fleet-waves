// Implemented for lane SR5a — the seat commit (plan §3.5.3).
/**
 * CommitSeatSelectionPort: take the next seat for one (project, role) for
 * real. The commit validates the request, refuses a corrupt ticket store
 * before anything is written, takes the rotation ticket through exactly one
 * compare-and-swap per commit and selects through the domain's pure
 * selectors. A taken ticket is consumed even when the selection is
 * exhausted, and every failure path is a typed result, never a throw.
 */

import type { SeatTicketRole } from '../../../domain/execution-records.js';
import type { SeatPlanSeat } from '../../../domain/value-objects/SeatPlan.vo.js';

/** The review kinds a commit may name (plan §3.5.3); only `review` takes one. */
export const COMMIT_SEAT_REVIEW_KINDS = ['brief-check', 'code-review', 'pre-merge'] as const;
export type CommitSeatReviewKind = (typeof COMMIT_SEAT_REVIEW_KINDS)[number];

export interface CommitSeatSelectionRequest {
  readonly projectId: string;
  readonly role: SeatTicketRole;
  readonly workOrderId?: string;
  readonly attemptId?: string;
  readonly kind?: CommitSeatReviewKind;
  readonly round?: number;
  /**
   * The request's own seat plan (e.g. a custom `--seatPlan`). When present
   * the commit selects from this plan instead of the catalogue's, so the
   * committed seat is always a seat of the plan the frozen manifest carries.
   */
  readonly seatPlan?: unknown;
}

/** The refusal codes a commit may answer with. */
export type CommitSeatRefusalCode =
  | 'invalid-request'
  | 'no-seat-plan'
  | 'corrupt-ticket-store'
  | 'ticket-conflict'
  | 'free-seats-not-allowed'
  /** The caller's own check turned the chosen seat down; no ticket was taken. */
  | 'seat-declined';

export type CommitSeatSelectionResult =
  | {
      readonly outcome: 'selected';
      readonly role: SeatTicketRole;
      readonly seatIndex: number;
      readonly seat: SeatPlanSeat;
      /** The rotation ticket the commit durably owned before selecting. */
      readonly ticket: number;
      /** How many in-rotation seats were selectable when this commit ran. */
      readonly availableCount: number;
    }
  | {
      readonly outcome: 'exhausted';
      readonly role: SeatTicketRole;
      /** The ticket stays consumed: an exhausted commit never returns it. */
      readonly ticket: number;
      readonly availableCount: 0;
      readonly reason: string;
    }
  | {
      readonly outcome: 'refused';
      readonly code: CommitSeatRefusalCode;
      readonly reason: string;
    };

export type SelectedSeat = Extract<CommitSeatSelectionResult, { readonly outcome: 'selected' }>;

/**
 * The caller's last check of the chosen seat, before its ticket is taken. `false` ends the commit as `seat-declined`
 * with the counter unchanged. When another commit takes the ticket first, the seat is chosen and checked again.
 */
export type BeforeSeatTicket = (selected: SelectedSeat) => Promise<boolean>;

export interface CommitSeatSelectionPort {
  /** `request` is untrusted and validated inside; every answer is typed. */
  commitSeatSelection(
    request: CommitSeatSelectionRequest,
    beforeTicket?: BeforeSeatTicket,
  ): Promise<CommitSeatSelectionResult>;
}
