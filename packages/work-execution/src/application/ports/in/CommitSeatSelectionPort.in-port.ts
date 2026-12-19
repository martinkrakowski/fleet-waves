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
  | 'free-seats-not-allowed';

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

/**
 * The fan-out commit: `count` eligible first-pass seats of pairwise distinct
 * model families, taken for real. The request names the project, the
 * `first-pass` role, the seat count (2 or 3) and optionally the work order
 * and the seat plan the start runs on.
 */
export interface CommitFanOutSeatSelectionRequest {
  readonly projectId: string;
  readonly role: 'first-pass';
  /** How many seats the start takes: 2 or 3. */
  readonly count: 2 | 3;
  readonly workOrderId?: string;
  /**
   * The request's own seat plan (e.g. a custom `--seatPlan`). When present
   * the commit selects from this plan instead of the catalogue's, exactly as
   * the single-seat commit does.
   */
  readonly seatPlan?: unknown;
}

/** One committed seat of a fan-out start, with the rotation ticket it owns. */
export interface CommitFanOutSeatEntry {
  readonly seatIndex: number;
  readonly seat: SeatPlanSeat;
  /** The rotation ticket this seat owns; the seats take consecutive tickets. */
  readonly ticket: number;
}

export type CommitFanOutSeatSelectionResult =
  | {
      readonly outcome: 'selected';
      readonly role: 'first-pass';
      readonly seats: readonly CommitFanOutSeatEntry[];
      /** The rotation ticket the commit durably owned before selecting. */
      readonly ticket: number;
      /** How many first-pass seats were selectable when this commit ran. */
      readonly availableCount: number;
    }
  | {
      readonly outcome: 'exhausted';
      readonly role: 'first-pass';
      /** The ticket the commit read; a start that takes no seat takes no ticket. */
      readonly ticket: number;
      readonly availableCount: number;
      readonly reason: string;
    }
  | {
      readonly outcome: 'refused';
      readonly code: CommitSeatRefusalCode;
      readonly reason: string;
    };

export interface CommitSeatSelectionPort {
  /** `request` is untrusted and validated inside; every answer is typed. */
  commitSeatSelection(request: CommitSeatSelectionRequest): Promise<CommitSeatSelectionResult>;
  /**
   * The fan-out commit: the seats of one start are taken in ONE
   * compare-and-swap, so no other lane interleaves between them. It is
   * optional, so a single-seat fake stays valid; a caller that needs a
   * fan-out requires the method and refuses when the port does not carry it.
   */
  commitFanOutSeatSelection?(
    request: CommitFanOutSeatSelectionRequest,
  ): Promise<CommitFanOutSeatSelectionResult>;
}
