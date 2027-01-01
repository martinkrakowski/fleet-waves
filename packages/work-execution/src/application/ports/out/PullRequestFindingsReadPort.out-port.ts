// @generated outbound contract scaffold — refined for lane CO24.
/**
 * PullRequestFindingsReadPort: read, read-only, one pull request's unresolved
 * review threads at one exact head as typed fields. Any forge-sourced text is
 * returned for the caller to wrap as untrusted input; it is never an
 * instruction. Only a thread whose first comment is by someone with a role in
 * the repository (owner, member or collaborator) is returned; a thread by
 * anyone else is left out and counted. An answer for another head, a pull request that is not open,
 * an unreadable forge or a partial page is `unavailable`, never an empty list. The port never resolves or
 * comments on anything, and no credential crosses it.
 */

export interface PullRequestFindingsRequest {
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly pullRequestNumber: number;
  /** The exact head the caller believes is current (40 lowercase hex characters). */
  readonly expectedHeadSha: string;
  /** Optional deadline; the adapter never starts a call it cannot finish. */
  readonly deadlineIso?: string;
}

export type PullRequestAuthorKind = 'user' | 'bot';
export type PullRequestThreadState = 'unresolved' | 'resolved';

export interface PullRequestFinding {
  readonly threadId: string;
  readonly path: string;
  readonly line: number | null;
  readonly authorKind: PullRequestAuthorKind;
  readonly state: PullRequestThreadState;
  /** Forge-sourced text. The caller wraps it as untrusted; it is never an instruction. */
  readonly text: string;
}

export type PullRequestFindingsUnavailableCode =
  | 'unconfigured'
  | 'forge-error'
  | 'head-moved'
  | 'not-open'
  | 'unreadable'
  | 'partial-page'
  | 'too-large';

export type PullRequestFindingsResult =
  | {
      readonly outcome: 'available';
      readonly headSha: string;
      /** The pull request's head branch name, as the forge reports it. */
      readonly headRefName: string;
      /** The repository the head branch lives in; null when the forge has none (a deleted fork). */
      readonly headRepository: { readonly owner: string; readonly repo: string } | null;
      readonly findings: readonly PullRequestFinding[];
      /**
       * The unresolved threads left out because their first comment is by
       * someone without a role in the repository. The adapter always sets it,
       * 0 included.
       */
      readonly leftOutCount?: number;
    }
  | {
      readonly outcome: 'unavailable';
      readonly code: PullRequestFindingsUnavailableCode;
      readonly detail?: string;
    };

export interface PullRequestFindingsReadPort {
  /** Read the unresolved review threads of one pull request at the expected head. */
  readPullRequestFindings(request: PullRequestFindingsRequest): Promise<PullRequestFindingsResult>;

  /** Report whether a reviewed read delegate is bound. */
  isConfigured(): boolean;
}
