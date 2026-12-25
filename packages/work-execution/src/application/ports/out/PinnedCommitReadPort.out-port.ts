/** The kind and the text of one path at one pinned commit, read-only. */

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

export interface PinnedCommitReadPort {
  readKind(request: PinnedCommitReadRequest): Promise<PinnedPathKind>;
  readText(request: PinnedCommitReadRequest): Promise<PinnedTextRead>;
}
