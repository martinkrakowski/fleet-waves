/**
 * BundleArchiveRefsPort: once per night, write each project's unpublished
 * archive refs (`refs/archive/*`, minus everything already on the default
 * branch) into one bundle file under an operator-configured destination,
 * verify the bundle before counting it written, then prune that project's
 * bundles older than the retention. A failure is journalled and raises an
 * attention item; it never throws and never blocks a conductor pass.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

export interface BundleArchiveProject {
  readonly projectId: string;
  /** The project's main clone on the worktree host (absolute). */
  readonly repositoryRoot: string;
  readonly recordedHost: AttemptRunnerRecord;
}

export interface BundleArchiveRefsRequest {
  readonly projects: readonly BundleArchiveProject[];
  /** Absolute directory; `<project>` is replaced by the project id. Null: the bundle is off. */
  readonly destination: string | null;
  /** Bundles whose date is more than this many days before `nowIso` are pruned. */
  readonly retentionDays: number;
  /** Default `origin/main`. */
  readonly defaultRef?: string;
  readonly nowIso: string;
  /** Project ids to leave out: reported skipped (`excluded`), no command run for them. */
  readonly excludeProjects?: readonly string[];
  /** Epoch ms after which no further project starts. */
  readonly deadlineAtMs?: number;
  /** Declared clones the caller could not list: each is a failed outcome, journalled like any other. */
  readonly unlisted?: readonly { readonly projectId: string; readonly hostName: string; readonly reason: string }[];
}

export type BundleArchiveProjectOutcome =
  | { readonly projectId: string; readonly status: 'written'; readonly bundle: string; readonly pruned: number; readonly pruneFailed: number }
  | { readonly projectId: string; readonly status: 'nothing-to-bundle' }
  | { readonly projectId: string; readonly status: 'failed'; readonly step: string; readonly reason?: string }
  | { readonly projectId: string; readonly status: 'skipped'; readonly reason: 'deadline' | 'excluded' };

export type BundleArchiveRefsResult =
  | { readonly outcome: 'completed'; readonly projects: readonly BundleArchiveProjectOutcome[] }
  | { readonly outcome: 'off'; readonly reason: 'no-destination' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' };

export interface BundleArchiveRefsPort {
  bundleArchiveRefs(request: BundleArchiveRefsRequest): Promise<BundleArchiveRefsResult>;
}
