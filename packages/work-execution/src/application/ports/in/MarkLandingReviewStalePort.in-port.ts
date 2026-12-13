/**
 * MarkLandingReviewStalePort marks one landing adoption `review-stale` after a
 * definitive carry refusal and asks, on the pull request, for a fresh review.
 * It acts only for an adoption stored as `live`: any other mode returns
 * `silent` with no write and no notice. It records which fresh review is
 * needed on the adoption only; the comment, label and attention summary never
 * name it. A repeat for the same head posts and records nothing more. It
 * never closes, merges, pushes or releases the adoption.
 */

export interface MarkLandingReviewStaleRequest {
  /** 64-hex lowercase digest of the repository. */
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  /** The pull request's current head, which differs from the reviewed head. */
  readonly headOid: string;
  /** The pull request's own changed paths at that head. */
  readonly prChangedPaths: readonly string[];
  /** The evidence project the attention item belongs to. */
  readonly projectId: string;
  /** ISO 8601 with an explicit zone; nothing is started at or after it. */
  readonly deadlineIso: string;
}

export type MarkLandingReviewStaleRefusalReason =
  | 'invalid-request'
  | 'record-unavailable'
  | 'head-not-moved'
  | 'conflict'
  | 'write-refused'
  | 'deadline-exceeded';

export type MarkLandingReviewStaleResult =
  /** The adoption is not live: nothing was read beyond the record, written or posted. */
  | { readonly outcome: 'silent' }
  | { readonly outcome: 'marked' | 'already-marked' }
  /** The record is stale but a notice step failed; a retry repeats only what is missing. */
  | { readonly outcome: 'notice-failed'; readonly step: 'comment' | 'label' | 'attention'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: MarkLandingReviewStaleRefusalReason };

export interface MarkLandingReviewStalePort {
  markStale(request: MarkLandingReviewStaleRequest): Promise<MarkLandingReviewStaleResult>;
}
