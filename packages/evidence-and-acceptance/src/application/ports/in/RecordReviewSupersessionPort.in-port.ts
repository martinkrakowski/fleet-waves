/**
 * Record that a failed review receipt was discarded for an unresolvable citation and its head re-reviewed
 * (CRI C7). An audit fact, not a finding disposition: the receipt keeps blocking until a later receipt for
 * the same head and kind has passed.
 */

import type { EvidenceAssessmentRecord } from '../../../domain/evidence-records.js';

export interface RecordReviewSupersessionRequest {
  readonly assessmentId: string;
  readonly receiptId: string;
  readonly candidateHeadSha: string;
  /** The run-journal key of the re-review expected to supersede the receipt. */
  readonly supersedingReviewKey: string;
  readonly nowIso?: string;
}

export type RecordReviewSupersessionResult =
  | { readonly outcome: 'recorded'; readonly assessment: EvidenceAssessmentRecord }
  | { readonly outcome: 'rejected'; readonly reason: string }
  /** The assessment store could not be read or written; the reason is a fixed code. */
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface RecordReviewSupersessionPort {
  recordReviewSupersession(request: RecordReviewSupersessionRequest): Promise<RecordReviewSupersessionResult>;
}
