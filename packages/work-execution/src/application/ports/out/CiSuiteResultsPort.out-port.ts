// CiSuiteResultsPort: what CI's required `gate` says about whole test suites at one exact head.

export interface ReadCiSuiteResultsRequest {
  /** 40 lowercase hex; an answer about any other commit is never used. */
  readonly headSha: string;
  /** The suite commands asked for (`CI_COVERED_SUITE_ARGV` only). */
  readonly suites: readonly (readonly string[])[];
}

/** One suite's result, in the order asked. */
export interface CiSuiteResult {
  /** `not-applicable`: CI skipped every suite and the change was read to be documents only. */
  readonly verdict: 'pass' | 'fail' | 'not-applicable';
  /** One short line naming the CI run and jobs; never log text. */
  readonly detail: string;
  /** On a failure: bounded, screened log text of the failing jobs. */
  readonly outputTail?: string;
  /** On a failure: the screened repo-relative files the log names. */
  readonly failingFiles?: readonly string[];
}

/**
 * `evaluated` with every suite `pass` only when `gate` and every suite job are successful at `headSha`.
 * `pending`: no decided `gate` there yet (none, running, being run again, unreadable). `unavailable`: CI ended
 * without deciding, or it left suites out of a change that is not documents only.
 */
export type ReadCiSuiteResultsResult =
  | { readonly outcome: 'evaluated'; readonly results: readonly CiSuiteResult[] }
  | { readonly outcome: 'pending'; readonly reason: string }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface CiSuiteResultsPort {
  readCiSuiteResults(request: ReadCiSuiteResultsRequest): Promise<ReadCiSuiteResultsResult>;
}
