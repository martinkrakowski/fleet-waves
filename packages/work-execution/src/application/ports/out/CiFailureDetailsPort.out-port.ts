// CiFailureDetailsPort: why the CI of one exact head failed, as a class plus a bounded issue list (CB41). Unknown is never a quality failure.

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
}

export interface HeadCiFailureDetails {
  readonly headSha: string;
  readonly failureClass: CiFailureClass;
  /** At most `MAX_CI_QUALITY_ISSUES` issues, in the order the forge listed them. */
  readonly issues: readonly CiQualityIssue[];
}

export const MAX_CI_QUALITY_ISSUES = 20;

export interface CiFailureDetailsPort {
  readHeadCiFailureDetails(request: ReadHeadCiFailureDetailsRequest): Promise<HeadCiFailureDetails>;
}
