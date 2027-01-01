/**
 * MainHistoryReadPort reads the first-parent commits of `main` in a day window
 * and the texts of named files at a commit, from the local bare mirror. It only
 * reads; it never fetches and keeps nothing between two calls. An old or
 * incomplete mirror answers `unknown`, never a short list. No method throws.
 */

/** One first-parent commit of `main` that falls inside the requested day. */
export interface MainHistoryCommit {
  readonly sha: string;
  /**
   * The head that a merge of two parents brought in, or the sha of the commit itself when it has one parent or none.
   * A day that holds a merge of more parents is `git-unread`, because no single head can be named.
   */
  readonly mergedHeadOid: string;
  /** Its own time, or the highest time of a commit before it on `main` when that is later. */
  readonly committedAtIso: string;
}

/** The question for the commits of one day window. */
export interface ReadMainCommitsRequest {
  readonly repositoryDigests: readonly string[];
  readonly dayStartIso: string;
  readonly dayEndIso: string;
  readonly deadlineIso: string;
}

export type MainHistoryUnknownReason =
  | 'bad-request'
  | 'no-mirror'
  | 'mirror-stale'
  | 'git-unread'
  | 'history-incomplete'
  | 'commit-missing';

export type ReadMainCommitsResult =
  | { readonly outcome: 'read'; readonly commits: readonly MainHistoryCommit[] }
  | { readonly outcome: 'unknown'; readonly reason: MainHistoryUnknownReason };

/** The question for the texts of files at one commit. */
export interface ReadFilesAtRequest {
  readonly repositoryDigests: readonly string[];
  readonly commit: string;
  readonly paths: readonly string[];
  readonly deadlineIso: string;
}

export type ReadFilesAtResult =
  /** `null` only for a path that the commit does not have; an object that the mirror lacks is `git-unread`. */
  | { readonly outcome: 'read'; readonly files: ReadonlyMap<string, string | null> }
  | { readonly outcome: 'unknown'; readonly reason: MainHistoryUnknownReason };

export interface MainHistoryReadPort {
  readMainCommits(request: ReadMainCommitsRequest): Promise<ReadMainCommitsResult>;
  readFilesAt(request: ReadFilesAtRequest): Promise<ReadFilesAtResult>;
}
