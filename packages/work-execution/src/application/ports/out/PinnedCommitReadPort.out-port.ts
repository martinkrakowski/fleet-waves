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

export interface PinnedCommitReadPort {
  readKind(request: PinnedCommitReadRequest): Promise<PinnedPathKind>;
  readText(request: PinnedCommitReadRequest): Promise<PinnedTextRead>;
  /** Whether a commit message reachable from the pinned commit names the token as a whole word, in any case. */
  commitMentionsToken(request: PinnedCommitTokenRequest): Promise<PinnedTokenMention>;
}
