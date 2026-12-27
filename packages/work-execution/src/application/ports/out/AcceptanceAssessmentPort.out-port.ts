// @generated outbound contract scaffold — refined for migration step 1.
/**
 * AcceptanceAssessmentPort: consume the evidence context's exact-head
 * assessment without importing its repositories or mutating its aggregates.
 * Pending, unknown or stale evidence never becomes a pass.
 * Blocker kinds travel as data; `reason` is for display.
 */

export interface AcceptanceAssessmentRequest {
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly candidateHeadSha: string;
  readonly policyRevision: string;
}

/** A receipts-only assessment that may leave named acceptance checks, still without a receipt, to a later one. */
export interface AcceptanceReceiptsRequest extends AcceptanceAssessmentRequest {
  readonly deferredChecks?: readonly string[];
}

/**
 * Kinds of acceptance blocker (auto-merge plan A11), declared here on the
 * consumer side; structurally identical to evidence-and-acceptance's
 * AcceptanceBlockerKind. Only `ci-pending` means "not yet".
 */
export type AssessmentBlockerKind =
  | 'ci-pending'
  | 'ci-failed'
  | 'threads-unresolved'
  | 'threads-unreadable'
  | 'review-missing'
  | 'second-review-required'
  | 'door'
  | 'stale'
  | 'other';

export interface AssessmentBlocker {
  readonly kind: AssessmentBlockerKind;
  /** Display text only; never parsed. */
  readonly text: string;
}

export interface AcceptanceCarriedMinor {
  readonly findingId: string;
  readonly severity: 'minor' | 'nit';
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
}

export type AcceptanceAssessmentResult =
  | { readonly outcome: 'accepted'; readonly receiptId: string; readonly assessedHeadSha: string; readonly carriedMinors?: readonly AcceptanceCarriedMinor[] }
  | {
      readonly outcome: 'rejected';
      readonly reason: string;
      /**
       * Why acceptance did not pass, as data (A11). Absent means the producer named
       * no kind: treat it as one `other` blocker, never as pending and never as a pass.
       */
      readonly blockerDetails?: readonly AssessmentBlocker[];
      /** The fixed code naming the refusal; journalled only when it is a known one. */
      readonly blockerCode?: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly reason: string;
      /**
       * Why acceptance did not pass, as data (A11). Absent means the producer named
       * no kind: treat it as one `other` blocker, never as pending and never as a pass.
       */
      readonly blockerDetails?: readonly AssessmentBlocker[];
      /** The fixed code naming the refusal; journalled only when it is a known one. */
      readonly blockerCode?: string;
    };

/**
 * The result of a receipts-only head assessment for the conductor's pre-PR
 * steps. It never carries `accepted`: a receipts pass is not an acceptance
 * and is never stored as one. Every merge decision keeps the full
 * `assessHeadAcceptance`.
 */
export type AcceptanceReceiptsResult =
  | { readonly outcome: 'passed'; readonly receiptsId: string; readonly assessedHeadSha: string; readonly carriedMinors?: readonly AcceptanceCarriedMinor[] }
  | {
      readonly outcome: 'rejected';
      readonly reason: string;
      readonly blockerDetails?: readonly AssessmentBlocker[];
      /** The fixed code naming the refusal; journalled only when it is a known one. */
      readonly blockerCode?: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly reason: string;
      readonly blockerDetails?: readonly AssessmentBlocker[];
      /** The fixed code naming the refusal; journalled only when it is a known one. */
      readonly blockerCode?: string;
    };

export interface AcceptanceAssessmentPort {
  /** Assess the exact candidate head; a moved head is never assessed as-is. */
  assessHeadAcceptance(request: AcceptanceAssessmentRequest): Promise<AcceptanceAssessmentResult>;
  /**
   * Receipts-only head assessment, for the conductor's pre-PR steps. It never
   * returns `accepted` and never stores acceptance; it is never a merge
   * decision.
   */
  assessHeadReceipts(request: AcceptanceReceiptsRequest): Promise<AcceptanceReceiptsResult>;
}
