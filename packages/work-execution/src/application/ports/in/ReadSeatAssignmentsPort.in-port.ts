// Implemented for lane SR8 — the read-only seat-assignment read (plan §3.3,
// §3.5.5–§3.5.8).
/**
 * ReadSeatAssignmentsPort: answer one work order's implementer seat
 * assignments and its review seats in one read-only call. Every implementer
 * attempt is one row (first-pass or fix) with its seat, tool, model, variant,
 * agent, billing (§3.5.8: a cost class that disagrees with the runner's
 * billing is surfaced as a mismatch, never a guessed spend figure) and its
 * active cooling. A review seat row exists only where a receipt or a request
 * exists at the attempt's candidate head — never a synthetic row for an
 * absent review. The reviewer-never-implementer model-family check is
 * reported as `pass`, `conflict` or `unknown`; an unknown is never a pass.
 * Nothing is written and no runner is invoked.
 */

import type { SeatBilling } from '@fleet/shared';

/** The owner's cost class of a seat (§3.5.8), as the caller knows it. */
export type ReadSeatAssignmentsCostClass = 'free' | 'plan-quota' | 'paid';

/** How one attempt's billing reads against the owner's cost class. */
export type AssignmentBilling =
  | {
      readonly status: 'known';
      readonly billing: SeatBilling;
      /** The owner's cost class; null when unknown. */
      readonly costClass: 'free' | 'plan-quota' | 'paid' | null;
    }
  | {
      /** costClass and `billingOf(tool)` disagree on a runner seat (§3.5.8). */
      readonly status: 'mismatch';
      readonly billing: SeatBilling;
      readonly costClass: 'free' | 'plan-quota' | 'paid';
    };

/** The reviewer-never-implementer family check of one assignment row. */
export type SeatFamilyCheck = 'pass' | 'conflict' | 'unknown';

/** One implementer attempt's seat assignment. */
export interface ImplementerSeatAssignment {
  readonly attemptId: string;
  readonly role: 'first-pass' | 'fix';
  /** `0` for an `initial` attempt, `fixNumber` for a `fix` attempt. */
  readonly round: number;
  readonly seatId: string | null;
  readonly tool: string | null;
  readonly model: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
  readonly billing: AssignmentBilling;
  /** Active cooling of the bound seat, or null; `cooling-observed` carries `observationId`. */
  readonly cooling: {
    readonly reason: 'cooling' | 'cooling-observed';
    readonly until?: string;
    readonly observationId?: string;
  } | null;
  readonly familyCheck: SeatFamilyCheck;
}

/** The review kinds a seat assignment names. */
export type ReviewSeatKind = 'brief-check' | 'code-review' | 'pre-merge';

/** One review receipt (or request) at an attempt's candidate head. */
export interface ReviewSeatAssignment {
  readonly attemptId: string;
  readonly candidateHeadSha: string | null;
  readonly kind: ReviewSeatKind;
  readonly seatId: string | null;
  readonly model: string | null;
  readonly receiptId: string | null;
  readonly requestId: string | null;
  readonly verdict: 'passed' | 'failed' | 'unknown' | null;
  readonly familyCheck: SeatFamilyCheck;
}

export type ReadSeatAssignmentsRequest = {
  readonly workOrderId: string;
};

export type ReadSeatAssignmentsResult =
  | {
      readonly outcome: 'found';
      readonly workOrderId: string;
      readonly projectId: string;
      readonly implementers: readonly ImplementerSeatAssignment[];
      readonly reviews: readonly ReviewSeatAssignment[];
      /** False when any row conflicts; 'unknown' when any row is unknown; else true. */
      readonly familyRuleHolds: boolean | 'unknown';
    }
  | { readonly outcome: 'not-found'; readonly workOrderId: string }
  | { readonly outcome: 'rejected'; readonly reason: string }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface ReadSeatAssignmentsPort {
  readSeatAssignments(request: ReadSeatAssignmentsRequest): Promise<ReadSeatAssignmentsResult>;
}
