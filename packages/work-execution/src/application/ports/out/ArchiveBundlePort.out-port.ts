/**
 * ArchiveBundlePort: the git and file steps behind the nightly archive
 * bundle, run on the project's recorded host. Each step is one small, typed
 * operation so the caller can verify before it publishes and publish before
 * it prunes. Nothing here pushes, fetches or touches a branch.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

interface OnHost {
  readonly recordedHost: AttemptRunnerRecord;
}

export interface WriteArchivePartialRequest extends OnHost {
  readonly repositoryRoot: string;
  /** Absolute destination directory; created when missing. */
  readonly destinationDir: string;
  /** A plain file name (`[A-Za-z0-9._-]`), ending `.partial`. */
  readonly partialName: string;
  readonly defaultRef: string;
}

export type WriteArchivePartialResult =
  | { readonly outcome: 'written' }
  /** No `refs/archive/*` commit is missing from the default branch. */
  | { readonly outcome: 'nothing-to-bundle' }
  | { readonly outcome: 'failed'; readonly reason: string };

export interface VerifyArchivePartialRequest extends OnHost {
  readonly repositoryRoot: string;
  readonly destinationDir: string;
  readonly partialName: string;
}

export type VerifyArchivePartialResult =
  | { readonly outcome: 'verified' }
  | { readonly outcome: 'invalid' }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface PublishArchiveBundleRequest extends OnHost {
  readonly destinationDir: string;
  readonly partialName: string;
  readonly finalName: string;
}

export type ArchiveBundleStepResult =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'failed'; readonly reason: string };

export interface DiscardArchivePartialRequest extends OnHost {
  readonly destinationDir: string;
  readonly partialName: string;
}

export interface ListArchiveBundlesRequest extends OnHost {
  readonly destinationDir: string;
}

export type ListArchiveBundlesResult =
  | { readonly outcome: 'listed'; readonly names: readonly string[] }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface DeleteArchiveBundleRequest extends OnHost {
  readonly destinationDir: string;
  readonly name: string;
}

export interface ArchiveBundlePort {
  writePartial(request: WriteArchivePartialRequest): Promise<WriteArchivePartialResult>;
  verifyPartial(request: VerifyArchivePartialRequest): Promise<VerifyArchivePartialResult>;
  /** Rename a verified partial to its final name. */
  publish(request: PublishArchiveBundleRequest): Promise<ArchiveBundleStepResult>;
  discardPartial(request: DiscardArchivePartialRequest): Promise<ArchiveBundleStepResult>;
  listBundles(request: ListArchiveBundlesRequest): Promise<ListArchiveBundlesResult>;
  deleteBundle(request: DeleteArchiveBundleRequest): Promise<ArchiveBundleStepResult>;
}
