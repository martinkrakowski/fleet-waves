// @generated outbound contract scaffold — refined for PASSTIME-A.
/**
 * ReviewJobPort: run ONE review as a detached job on the conductor host and read the job's state. A job's
 * state is never a review result: the verdict lives only in the receipt `ReviewRequestPort.findReviewReceipt`
 * returns for the same request id, attempt id and head, and a job that is not known to have finished leaves
 * the intent pending. A finished job's `exit` holds an outcome kind and fixed codes only, never reply text.
 *
 * The job runs with the executor's environment allow-list only, never the caller's full environment. The
 * caller must pass `--state-dir` in the CLI argv it injects and an explicit job environment carrying
 * everything the reviewer needs (review endpoint settings, runner configuration); without them the job
 * cannot reach its reviewer and records `error` or `no-receipt`, never a pass.
 */

import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../../../domain/lane-run-journal.js';
import {
  REVIEW_NO_RECEIPT_REASONS,
  REVIEW_REQUEST_REFUSALS,
  type ReviewRequest,
  type ReviewRequestKind,
} from './ReviewRequestPort.out-port.js';

export const REVIEW_JOB_REQUEST_ID_PATTERN = /^review-[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The deadline of a job, in whole seconds. The reviewer process is detached from the job's process group, so a
 * deadline kill cannot be relied on to end it: the job itself ends its reviewer 60 s before the deadline and
 * records the outcome. The minimum leaves one review its full 1800 s.
 */
export const REVIEW_JOB_DEADLINE_MIN_SECONDS = 1860;
export const REVIEW_JOB_DEADLINE_MAX_SECONDS = 2100;

/** How many detached reviews may run at once, in total and on one reviewer seat, unless the installation sets other limits. */
export const DETACHED_REVIEW_MAX_TOTAL = 6;
export const DETACHED_REVIEW_MAX_PER_SEAT = 2;
/** How long a reservation that no job consumed holds its slot, in seconds. */
export const DETACHED_REVIEW_TICKET_SECONDS = 120;
/** How long a waiting review keeps its place, in seconds since it was first refused. */
export const DETACHED_REVIEW_QUEUE_MAX_AGE_SECONDS = 7200;

/** The outcome kind of `requestReview`; an unknown outcome or a throw is `error`. */
export const REVIEW_JOB_EXIT_KINDS = ['receipt', 'no-receipt', 'refused', 'error'] as const;
export type ReviewJobExitKind = (typeof REVIEW_JOB_EXIT_KINDS)[number];

/** The closed set of exit reason codes. */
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
  readonly reason: ReviewJobExitReason | null;
  readonly detail: string | null;
}

export interface ReviewJob {
  /** `review-<ULID>`; the job directory's name. */
  readonly requestId: string;
  readonly attemptId: string;
  /** 40 lowercase hex. */
  readonly candidateHeadSha: string;
  readonly kind: ReviewRequestKind;
  /** Whole seconds, 1860..2100. */
  readonly deadlineSeconds: number;
  /** The redacted request as `requestReview` receives it (stdin only); its id, attempt, head and kind must equal the fields above. */
  readonly request: ReviewRequest;
}

export type ReviewJobRefusal =
  | 'invalid-job'
  | 'deadline-out-of-range'
  | 'no-trusted-timeout'
  /** No live reservation of this request id. */
  | 'no-reservation'
  | 'job-dir-unwritable'
  /** The job directory exists for another head, attempt or kind, or its record cannot be read. */
  | 'job-dir-exists-other-head';

export type ReviewJobStartResult =
  | { readonly outcome: 'started'; readonly startedAtSec: number; readonly deadlineSec: number }
  /** The same request id, attempt, head and kind already has its job directory (running or ended). */
  | { readonly outcome: 'already-running'; readonly startedAtSec: number; readonly deadlineSec: number }
  | { readonly outcome: 'refused'; readonly reason: ReviewJobRefusal };

export interface ReviewJobReserveRequest {
  /** The reviewer seat's id. */
  readonly seatKey: string;
  /** The request id `start` is called with; a review that waits asks again with the same one. */
  readonly requestId: string;
}

/** `full`: a bound is reached, an older review waits for the slot, or the count could not be established. */
export type ReviewJobReserveResult = { readonly outcome: 'reserved' } | { readonly outcome: 'full' };

export interface ReviewJobStatusRequest {
  readonly requestId: string;
}

/** Precedence: `exit` (finished), a live process (running, past the deadline too), the deadline (timeout), else died; no directory is lost, an unreadable record unknown. */
export type ReviewJobStatusResult =
  | { readonly state: 'running' | 'timeout' | 'died'; readonly startedAtSec: number; readonly deadlineSec: number }
  | { readonly state: 'finished'; readonly startedAtSec: number; readonly deadlineSec: number; readonly exit: ReviewJobExit }
  | { readonly state: 'lost' }
  | { readonly state: 'unknown' };

export interface ReviewJobPort {
  /** Reserve a slot for one review, oldest waiting review first; never throws, any doubt is `full`. */
  reserve(request: ReviewJobReserveRequest): Promise<ReviewJobReserveResult>;
  /** Start one detached review job, consuming its reservation; never throws, every refusal is a typed value. */
  start(job: ReviewJob): Promise<ReviewJobStartResult>;
  /** Read the state of one job; reads its own record only, never throws, never a receipt or a verdict. */
  status(request: ReviewJobStatusRequest): Promise<ReviewJobStatusResult>;
}
