import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

/**
 * LaneArchivePort: save everything a lane's worktree holds that could not be rebuilt, prove the copy, and answer
 * where it is, so the worktree itself is no longer the only copy. It never changes the worktree, the clone's refs or
 * an existing archive. Nothing here decides that a worktree may go; a caller may take only an `archived` answer as
 * leave to go on, and any other answer means the worktree is still the only copy.
 *
 * `location` is opaque to callers: today a folder on the worktree's own host, later possibly an object-store key.
 */
export interface LaneArchivePort {
  archiveLane(request: ArchiveLaneRequest): Promise<ArchiveLaneResult>;
  /** What the archives of one host hold today. Read-only; nothing here deletes an archive. */
  laneArchiveUsage?(recordedHost: AttemptRunnerRecord): Promise<LaneArchiveUsage>;
}

export type LaneArchiveUsage =
  /** `bytes` counts every stored file, a leftover of an interrupted archive included. */
  | { readonly outcome: 'measured'; readonly archives: number; readonly bytes: number }
  | { readonly outcome: 'unknown' };

export interface ArchiveLaneRequest {
  readonly runId: string;
  readonly workOrderId: string;
  readonly attemptId: string;
  /** Why the run is parked, a short code; null when it is not parked or the code is not readable. */
  readonly parkedReason: string | null;
  /** The registered clone, its worktree root and the run's worktree (absolute, normalised). */
  readonly repositoryRoot: string;
  readonly worktreeRoot: string;
  readonly worktreePath: string;
  /** The HEAD the caller read; the archive must describe exactly this commit plus the uncommitted files. */
  readonly expectedHead: string;
  /** The frozen brief inside the worktree; null when the attempt records none. */
  readonly briefPath: string | null;
  /**
   * How a resume would rebuild the worktree from HEAD: the saved patch it applies, or null for HEAD alone. When it is
   * given, `archived` also means that this gives exactly the archived state, so nothing is lost on a resume.
   */
  readonly restore?: { readonly patchPath: string | null };
  readonly nowIso: string;
  /** The archive is written on this host and never leaves it. */
  readonly recordedHost: AttemptRunnerRecord;
}

export type LaneArchiveRefusal =
  | 'invalid-request'
  /** The archive root is a link, or equals, lies inside or contains the clone, a worktree root or a worktree. */
  | 'archive-root-unsafe'
  | 'not-a-lane-worktree'
  | 'head-moved'
  /** The run branch does not name the worktree's HEAD. */
  | 'branch-mismatch'
  /** HEAD and the default branch share no commit, so there is no base every clone has. */
  | 'no-base'
  /** The clone configures a filter program other than git-lfs: staging would run it. */
  | 'filter-configured'
  /** A git repository inside the worktree: git records its commit id only, not its files. */
  | 'nested-repository'
  /** The worktree changed while it was being archived. */
  | 'worktree-changed'
  /** Applying the diff to the base did not give the worktree's tree. */
  | 'not-reproducible'
  /** What a resume would rebuild is not the worktree's full state, for example an ignored file added by force. */
  | 'restore-incomplete'
  /** An archive of this state exists and its files no longer match their digests; it is left as it is. */
  | 'existing-archive-damaged';

export type ArchiveLaneResult =
  | {
      readonly outcome: 'archived';
      readonly location: string;
      /** The tree id of the worktree's full state, uncommitted and untracked files included. */
      readonly treeId: string;
      /** True when this exact state was archived before; nothing was written. */
      readonly existing: boolean;
      /** True when the saved content matches a secret shape, or could not be scanned. The content is never reported. */
      readonly secretShaped: boolean;
    }
  | { readonly outcome: 'refused'; readonly reason: LaneArchiveRefusal }
  /** A command did not answer or failed: nothing may be assumed saved. `step` is a fixed code. */
  | { readonly outcome: 'unknown'; readonly step: string };
