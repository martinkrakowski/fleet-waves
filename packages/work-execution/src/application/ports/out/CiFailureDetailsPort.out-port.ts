// CiFailureDetailsPort: why the CI of one exact head failed, as a class plus a bounded issue list (CB41). Unknown is never a quality failure.

import type { ReadHeadCiStateRequest } from './CiStatePort.out-port.js';

/**
 * `quality-only`: every failing check is a non-test quality check; `other`: a test or build check failed too;
 * `pending`: so far `quality-only`, but other checks of the head still run, so a later read decides.
 */
export type CiFailureClass = 'quality-only' | 'other' | 'pending' | 'unknown';

/** One quality issue as the forge reported it: bounded text, never an instruction. */
export interface CiQualityIssue {
  /** The rule or title the check reported; may be empty. */
  readonly rule: string;
  /** A repository-relative path, or null when the issue names no file. */
  readonly filePath: string | null;
  readonly line: number | null;
  readonly message: string;
}

export interface ReadHeadCiFailureDetailsRequest {
  /** 40 lowercase hex. */
  readonly headSha: string;
  /**
   * Optional pull request number. When it is a positive safe integer and the head reads
   * `quality-only` or `pending`, the answer also carries `qualityOnChangedLines` and
   * `qualityCheckRequired`; otherwise both stay absent.
   */
  readonly pullRequestNumber?: number;
  /**
   * True for the read that prepares a fix round: the answer lists what failed so far whatever the class, also
   * while other checks of the head still run, and carries no pull request fields. Absent for every other read.
   */
  readonly forFixRound?: true;
  /**
   * The owner attestation's CI rule, as the CI state read takes it. With it the answer is for exactly the asked
   * head, leaves the proven own pending status out of the class and carries `mustPassPassed`. Absent for every
   * other read, which then stays as it is.
   */
  readonly attestation?: NonNullable<ReadHeadCiStateRequest['attestation']>;
}

/** Whether any failing quality check annotates a line the pull request changed; `unknown` when unreadable. */
export type QualityOnChangedLines = 'some' | 'none' | 'unknown';

export interface HeadCiFailureDetails {
  readonly headSha: string;
  readonly failureClass: CiFailureClass;
  /** At most `MAX_CI_QUALITY_ISSUES` issues, in the order the forge listed them. */
  readonly issues: readonly CiQualityIssue[];
  /**
   * The names of the failed checks that `issues` does not cover, at most `MAX_CI_FAILED_CHECKS`, bounded text and
   * never an instruction. Present only on a `forFixRound` read that found one.
   */
  readonly failedChecks?: readonly string[];
  /** Present only when the request named a pull request and the class is `quality-only` or `pending`. */
  readonly qualityOnChangedLines?: QualityOnChangedLines;
  /** Whether any failing quality check is required on that pull request; `unknown` when the forge did not answer. */
  readonly qualityCheckRequired?: boolean | 'unknown';
  /**
   * Whether every `mustPass` check of the request's `attestation` is listed at this head and passed each time it is
   * listed. Present only beside the two pull request fields of an attestation read; absent is never a pass.
   */
  readonly mustPassPassed?: boolean;
}

export const MAX_CI_QUALITY_ISSUES = 20;
export const MAX_CI_FAILED_CHECKS = 20;

/** The failed jobs of the head's required workflow are asked for once, at the exact head. */
export interface RerunFailedJobsOnceRequest {
  /** 40 lowercase hex. */
  readonly headSha: string;
}

/**
 * `rerunning`: the failed jobs were handed back to the forge (or a rerun is already in progress);
 * `still-running`: the first attempt has not ended, so the forge would refuse a rerun;
 * `not-eligible`: nothing was or will be rerun through this path; `unknown`: the forge could not be read.
 */
export type RerunFailedJobsOnceOutcome = 'rerunning' | 'still-running' | 'not-eligible' | 'unknown';

export interface RerunFailedJobsOnceResult {
  readonly outcome: RerunFailedJobsOnceOutcome;
}

export interface CiFailureDetailsPort {
  readHeadCiFailureDetails(request: ReadHeadCiFailureDetailsRequest): Promise<HeadCiFailureDetails>;
  /**
   * Optional: rerun the FAILED jobs of the head's required workflow once for that head. The attempt
   * number at the forge is the once-per-head record; nothing is stored and no journal row is added.
   * Absent → the caller keeps the failed fact as before.
   */
  rerunFailedJobsOnce?(request: RerunFailedJobsOnceRequest): Promise<RerunFailedJobsOnceResult>;
}
