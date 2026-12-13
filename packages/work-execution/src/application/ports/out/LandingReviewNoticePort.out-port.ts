/**
 * LandingReviewNoticePort (F223B9): tell people, on the pull request itself,
 * that the head changed since review and a fresh review is requested. Two
 * separate steps, comment first and label last, so a failure between them is
 * retried without repeating the comment. The comment text is fixed in the
 * adapter and never carries a path, a title, a refusal code or the kind of
 * review. It never closes, merges, pushes or edits a pull request's content.
 * A failed call is a value, never a throw.
 */

export interface LandingReviewNoticeRequest {
  readonly pullRequest: number;
  /** The head the notice is about; a pull request whose head is anything else refuses. */
  readonly headOid: string;
  /** An absolute deadline (epoch ms): no forge call starts after it. */
  readonly deadlineAtMs?: number;
}

export type LandingReviewNoticeStepResult =
  | { readonly outcome: 'done' | 'already-done' }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface LandingReviewNoticePort {
  /** One neutral comment, found again by a fixed marker so a repeat posts nothing. */
  postReviewRequestedComment(request: LandingReviewNoticeRequest): Promise<LandingReviewNoticeStepResult>;
  /** The `needs-re-review` label, last. */
  addNeedsReReviewLabel(request: LandingReviewNoticeRequest): Promise<LandingReviewNoticeStepResult>;
}
