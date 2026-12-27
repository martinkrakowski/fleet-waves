/** The kind and the text of one path, and a token search, at one pinned commit, read-only. */

export interface PinnedCommitReadRequest {
  /** The checkout the object is read from. */
  readonly repositoryPath: string;
  /** The pinned commit: 40 to 64 lowercase hex characters. */
  readonly commit: string;
  /** Repository-relative path, without `..` or control characters. */
  readonly path: string;
}

export type PinnedPathKind = 'blob' | 'tree' | 'absent' | 'unreadable';

export type PinnedTextRead =
  | { readonly status: 'read'; readonly text: string }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'oversized' };

export interface PinnedCommitTokenRequest {
  /** The checkout the history is read from. */
  readonly repositoryPath: string;
  /** The pinned commit: 40 to 64 lowercase hex characters. */
  readonly commit: string;
  /** The searched id: `[A-Z][A-Z0-9-]*[0-9][A-Za-z0-9-]*`. */
  readonly token: string;
}

export type PinnedTokenMention = 'mentioned' | 'not-mentioned' | 'unreadable';

export interface PinnedCommitTestsRequest {
  readonly repositoryPath: string;
  /** The pinned commit: 40 to 64 lowercase hex characters. */
  readonly commit: string;
  /** Changed modules: file name without extension, the name up to its first dot, and the package folder. */
  readonly modules: readonly { readonly name: string; readonly stem: string; readonly root: string }[];
}

export type PinnedTestsRead =
  | { readonly status: 'read'; readonly paths: readonly string[] }
  | { readonly status: 'unreadable' };

export interface PinnedCommitTitlesRequest {
  readonly repositoryPath: string;
  /** The pinned commit: 40 to 64 lowercase hex characters. */
  readonly commit: string;
  /** Required test titles from the brief, each without control characters, at most 300 characters. */
  readonly titles: readonly string[];
}

export type PinnedTitlesRead =
  | { readonly status: 'read'; readonly titles: readonly string[] }
  | { readonly status: 'unreadable' };

export interface PinnedCommitUnitRequest {
  readonly repositoryPath: string;
  /** The pinned commit: 40 to 64 lowercase hex characters. */
  readonly commit: string;
  /** The unit id: `[A-Z][A-Za-z0-9-]*[0-9][A-Za-z0-9-]*`, at most 128 characters. */
  readonly id: string;
}

export type PinnedMergedOrderRead =
  | { readonly status: 'read'; readonly order: string | null }
  | { readonly status: 'unreadable' };

export interface PinnedCommitReadPort {
  /**
   * The test files of the commit that import a module of their own package or are named after one. Optional so a port built
   * before it stays valid; an unbound port adds no warning.
   */
  findReferencingTests?(request: PinnedCommitTestsRequest): Promise<PinnedTestsRead>;
  /**
   * Which of the asked required test titles stand quoted in a test file of the pinned commit. Optional so a port built
   * before it stays valid.
   */
  findTestTitles?(request: PinnedCommitTitlesRequest): Promise<PinnedTitlesRead>;
  /**
   * The `Fleet work order <order>` line reachable from the pinned commit for the unit id, or null when there is none.
   * A shallow history without that line answers `unreadable`, because the line may stand in the part that is cut off.
   * Optional so a port built before it stays valid.
   */
  mergedUnitOrder?(request: PinnedCommitUnitRequest): Promise<PinnedMergedOrderRead>;
  readKind(request: PinnedCommitReadRequest): Promise<PinnedPathKind>;
  readText(request: PinnedCommitReadRequest): Promise<PinnedTextRead>;
  /** Whether a commit message reachable from the pinned commit names the token as a whole word, in any case. */
  commitMentionsToken(request: PinnedCommitTokenRequest): Promise<PinnedTokenMention>;
}
