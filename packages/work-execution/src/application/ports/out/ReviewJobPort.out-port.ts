// @generated outbound contract scaffold — refined for PASSTIME-A.
/**
 * ReviewJobPort: run ONE review as a detached job on the conductor host, and read the job's state.
 *
 * A job's state is never a review result. The verdict lives only in the evidence receipt that
 * `ReviewRequestPort.findReviewReceipt` returns for the same request id, attempt id and head; a job
 * that is running, finished, overdue, dead, lost or unreadable decides nothing, and a job that is not
 * known to have finished leaves the review intent pending. The `exit` a finished job carries holds an
 * outcome kind and fixed codes only, never reply text or findings.
 */

import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../../../domain/lane-run-journal.js';
import {
  REVIEW_NO_RECEIPT_REASONS,
  REVIEW_REQUEST_REFUSALS,
  type ReviewRequest,
  type ReviewRequestKind,
} from './ReviewRequestPort.out-port.js';

/** `review-<ULID>`: the request id the conductor mints for one review. */
export const REVIEW_JOB_REQUEST_ID_PATTERN = /^review-[0-9A-HJKMNP-TV-Z]{26}$/;

/** The deadline of a job, in whole seconds (the review transport itself allows 30 minutes). */
export const REVIEW_JOB_DEADLINE_MIN_SECONDS = 60;
export const REVIEW_JOB_DEADLINE_MAX_SECONDS = 2100;

/** What a finished job records: the outcome kind of `requestReview`; an unknown outcome or a throw is `error`. */
export const REVIEW_JOB_EXIT_KINDS = ['receipt', 'no-receipt', 'refused', 'error'] as const;
export type ReviewJobExitKind = (typeof REVIEW_JOB_EXIT_KINDS)[number];

/** The closed set of reason codes an exit may carry; anything else is never recorded. */
export const REVIEW_JOB_EXIT_ERROR_REASONS = ['delegate-failed', 'receipt-mismatch', 'invalid-job', 'threw'] as const;
export const REVIEW_JOB_EXIT_REASONS = [
  ...REVIEW_NO_RECEIPT_REASONS,
  ...REVIEW_REQUEST_REFUSALS,
  ...REVIEW_JOB_EXIT_ERROR_REASONS,
] as const;
export type ReviewJobExitReason = (typeof REVIEW_JOB_EXIT_REASONS)[number];

/** A detail is a fixed code in the run-journal reason-code shape, never free text. */
export const REVIEW_JOB_EXIT_DETAIL_PATTERN = LANE_RUN_JOURNAL_REASON_CODE_PATTERN;

export interface ReviewJobExit {
  readonly kind: ReviewJobExitKind;
  /** `null` for a `receipt`; a member of `REVIEW_JOB_EXIT_REASONS` otherwise. */
  readonly reason: ReviewJobExitReason | null;
  /** A fixed code matching `REVIEW_JOB_EXIT_DETAIL_PATTERN`, or `null`. */
  readonly detail: string | null;
}

export interface ReviewJob {
  /** `review-<ULID>`; the job directory's name. */
  readonly requestId: string;
  readonly attemptId: string;
  /** 40 lowercase hex. */
  readonly candidateHeadSha: string;
  readonly kind: ReviewRequestKind;
  /** Whole seconds, 60..2100. */
  readonly deadlineSeconds: number;
  /**
   * The already-redacted request exactly as `requestReview` receives it. It reaches the job on standard
   * input only (never argv, environment or a file), and its request id, attempt id, head and kind must
   * equal the fields above.
   */
  readonly request: ReviewRequest;
}

export type ReviewJobRefusal =
  | 'invalid-job'
  | 'deadline-out-of-range'
  | 'no-trusted-timeout'
  | 'job-dir-unwritable'
  /** The job directory exists for another head, attempt or kind, or its record cannot be read. */
  | 'job-dir-exists-other-head';

export type ReviewJobStartResult =
  | { readonly outcome: 'started'; readonly startedAtSec: number; readonly deadlineSec: number }
  /** The same request id, attempt, head and kind already has its job directory (running or ended). */
  | { readonly outcome: 'already-running'; readonly startedAtSec: number; readonly deadlineSec: number }
  | { readonly outcome: 'refused'; readonly reason: ReviewJobRefusal };

export interface ReviewJobStatusRequest {
  readonly requestId: string;
}

/**
 * Precedence: an `exit` record (`finished`), then a live process before the deadline (`running`), then the
 * deadline (`timeout`), then `died`. A missing job directory is `lost`; any unreadable or malformed record is
 * `unknown`. None of these is a review result.
 */
export type ReviewJobStatusResult =
  | { readonly state: 'running' | 'timeout' | 'died'; readonly startedAtSec: number; readonly deadlineSec: number }
  | { readonly state: 'finished'; readonly startedAtSec: number; readonly deadlineSec: number; readonly exit: ReviewJobExit }
  | { readonly state: 'lost' }
  | { readonly state: 'unknown' };

export interface ReviewJobPort {
  /** Start one detached review job; never throws, every refusal is a typed value. */
  start(job: ReviewJob): Promise<ReviewJobStartResult>;
  /** Read the state of one job; reads its own record only, never throws, never a receipt or a verdict. */
  status(request: ReviewJobStatusRequest): Promise<ReviewJobStatusResult>;
}
