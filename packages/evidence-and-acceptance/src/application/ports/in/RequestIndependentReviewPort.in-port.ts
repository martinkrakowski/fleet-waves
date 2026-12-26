// @generated inbound contract scaffold — refined for step 4.
/**
 * Request a read-only review using an underlying model distinct from the
 * implementer's and bind its result to the reviewed head.
 */

import type { ReceiptSubject, ReviewKind, ReviewReceiptRecord } from '../../../domain/evidence-records.js';
import type { ReReviewContext } from '../../../domain/review-rereview.js';
import type { ReviewReservedScope } from '../../../domain/review-reserved-scope.js';
import type { ReviewTransportDiagnostic, ReviewUnavailableCode } from '../out/IndependentReviewPort.out-port.js';

export interface RequestIndependentReviewRequest {
  readonly assessmentId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly policyRevision: string;
  readonly implementerModel: string;
  readonly reviewerModel: string;
  readonly diffSummary?: string;
  readonly nowIso?: string;
  /** The review kind (§3.3); required when `requestId` is present. */
  readonly kind?: ReviewKind;
  /** The conductor's request id (§3.2, §3.5); a replay returns the receipt already recorded for it. */
  readonly requestId?: string;
  /** The frozen brief; only meaningful with `kind` (a brief-check review answers against it). */
  readonly briefText?: string;
  /** A code-review after a fix round: the previous round's findings and the fix-diff base (owner decision 2026-12-15). */
  readonly reReview?: ReReviewContext;
  /** Only for a `code-review` or a `pre-merge`: the parts the frozen brief leaves to other units, and the files it owns. */
  readonly reservedScope?: ReviewReservedScope;
  /**
   * What the review is about. Absent reads as the attempt (`attemptId` at
   * `candidateHeadSha`); a `chain` subject is a combined pre-merge review.
   */
  readonly subject?: ReceiptSubject;
  /**
   * Index of the candidate diff (`DiffCitationIndex`) that each structured finding's citation is checked
   * against. Unvalidated input; absent leaves every finding's citation class `unknown`.
   */
  readonly citationDiff?: unknown;
}

export const REVIEW_REJECTIONS = [
  'invalid-request', 'not-independent', 'seat-refused', 'no-assessment', 'assessment-mismatch',
  'assessment-terminal', 'request-id-reused', 'review-unavailable', 'not-read-only', 'invalid-receipt',
] as const;
export type ReviewRejection = (typeof REVIEW_REJECTIONS)[number];

export type RequestIndependentReviewResult =
  | { readonly outcome: 'reviewed'; readonly receipt: ReviewReceiptRecord }
  | {
      readonly outcome: 'rejected';
      readonly reason: string;
      /**
       * The typed reason code (KF-14a): the adapter's code for
       * `review-unavailable`, the fixed code for `not-read-only` and
       * `invalid-receipt`. Set exactly when the request carried a requestId.
       */
      readonly code?: ReviewUnavailableCode | 'not-read-only' | 'invalid-receipt';
      /** Set exactly when the request carried a requestId. */
      readonly rejection?: ReviewRejection;
      /** The bounded transport diagnostic (RV4); set exactly when the request carried a requestId. */
      readonly diagnostic?: ReviewTransportDiagnostic;
    };

export interface RequestIndependentReviewPort {
  requestIndependentReview(request: RequestIndependentReviewRequest): Promise<RequestIndependentReviewResult>;
}
