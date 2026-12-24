// Implemented for lane SR4a2 — the read-only seat preview (plan §3.5.7).
/**
 * PreviewSeatSelectionPort: answer the seat the next seat commit would take
 * for one (project, role, kind), read-only. The gathering behind it is
 * `gatherSeatSelectionFacts`; the selectors are the domain's pure ones. The
 * answer is advisory: it holds only if no other commit lands first and
 * availability does not change, and it never writes a store or commits a
 * seat. Every failure path is a typed result, never a throw.
 */

import type { SeatPlanRole } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { SeatBilling } from '@fleet/shared';

/** The review kinds a preview may name (plan §3.5.7). */
export const PREVIEW_SEAT_REVIEW_KINDS = ['brief-check', 'code-review', 'pre-merge'] as const;
export type PreviewSeatReviewKind = (typeof PREVIEW_SEAT_REVIEW_KINDS)[number];

/** Why the preview is pinned to a seat instead of selecting normally (§3.5.7). */
export type PreviewSeatPinReason = 'recorded-fail' | 'retry-once';

/** The owner's cost class of a seat (plan §3.5.8); present only when known. */
export type PreviewSeatCostClass = 'free' | 'plan-quota' | 'paid';

/** A billing disagreement on a runner seat (§3.5.8, D17): both values, figures unknown. */
export interface PreviewSeatBillingMismatch {
  readonly costClass: PreviewSeatCostClass;
  readonly billing: SeatBilling;
}

/** One seat as the preview names it: ids and codes, never prose. */
export interface PreviewSeatSummary {
  readonly id: string;
  readonly model: string;
  readonly tool: string | null;
  readonly variant: string | null;
  readonly agent: string | null;
  /** The fallback trigger classes a seat with `on` waits for; absent on an in-rotation seat. */
  readonly on?: readonly string[];
  readonly costClass?: PreviewSeatCostClass;
  readonly billing: SeatBilling;
  readonly billingMismatch?: PreviewSeatBillingMismatch;
}

/** One skipped seat: why, and when a cooling window ends (§3.5.4). */
export interface PreviewSeatSkipped {
  readonly id: string;
  readonly reason:
    | 'unhealthy'
    | 'cooling'
    | 'cooling-observed'
    | 'busy'
    | 'budget-exhausted'
    | 'budget-unknown';
  readonly until?: string;
  readonly observationId?: string;
}

/** The rotation ticket the preview read; `advisory` is always true (§3.5.3). */
export interface PreviewSeatTicket {
  readonly read: number;
  readonly revision: number;
  readonly advisory: true;
}

/** What the preview requested, as validated — never the raw input. */
export interface PreviewSeatSelectionRequest {
  readonly projectId: string;
  readonly role: SeatPlanRole;
  readonly kind?: PreviewSeatReviewKind;
  readonly workOrderId?: string;
  readonly attemptId?: string;
  readonly round?: number;
  readonly nowIso?: string;
}

interface PreviewSeatAnswerBase {
  readonly asOfIso: string;
  readonly input: PreviewSeatSelectionRequest;
  readonly fallbackChain: readonly PreviewSeatSummary[];
  readonly skipped: readonly PreviewSeatSkipped[];
  readonly ticket: PreviewSeatTicket | null;
  readonly busyUnknown: boolean;
  readonly startingSeatLine: string | null;
}

export type PreviewSeatSelectionResult =
  | (PreviewSeatAnswerBase & {
      readonly outcome: 'selected';
      readonly seatIndex: number;
      readonly seat: PreviewSeatSummary;
    })
  | (PreviewSeatAnswerBase & {
      readonly outcome: 'pinned';
      readonly pinReason: PreviewSeatPinReason;
      readonly seatIndex: number;
      readonly seat: PreviewSeatSummary;
    })
  | (PreviewSeatAnswerBase & {
      readonly outcome: 'exhausted';
      /** Why no seat is available; a pinned seat that is unavailable keeps its `pinReason`. */
      readonly reason: string;
      readonly pinReason?: PreviewSeatPinReason;
      readonly seat: null;
    })
  | (PreviewSeatAnswerBase & {
      readonly outcome: 'refused';
      readonly reason: string;
      readonly seat: null;
      readonly skipped: readonly [];
      readonly fallbackChain: readonly [];
    });

export interface PreviewSeatSelectionPort {
  /** `input` is untrusted and validated inside; nothing is ever written. */
  execute(input?: unknown): Promise<PreviewSeatSelectionResult>;
}
