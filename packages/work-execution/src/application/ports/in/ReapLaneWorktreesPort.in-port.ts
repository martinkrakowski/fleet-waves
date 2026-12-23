// @generated inbound contract scaffold — refined for EX-2b.
/**
 * ReapLaneWorktreesPort: on the operator's explicit request, list or remove
 * the clean worktree of every lane run that is terminal and whose work order
 * is terminal and whose attempts are all cancelled or collected with no held
 * reservation; never removes a dirty, locked or unlisted worktree and never
 * deletes a branch; a dry run removes nothing.
 */

export interface ReapLaneWorktreesRequest {
  /** Dry run: scan and list candidates exactly like a real run, but call no removal. */
  readonly dryRun: boolean;
  /**
   * C2': when true, a candidate whose artifacts were never sealed — or whose
   * sealed manifest no longer verifies — may still be removed, but only
   * through a scoped, consumed one-way owner approval. Every git and
   * activity guard still runs.
   */
  readonly forceUnsealed?: boolean;
  /**
   * Conductor gc only: a terminal run's worktree whose artifacts were never
   * collected is removed, without an owner approval, once its branch was
   * archived under `refs/archive/` in this very pass. Never set by a manual
   * reap.
   */
  readonly archiveUncollected?: boolean;
  /**
   * The final clean-up of runs that have just merged: records an intent before a merged run's worktree is touched and
   * the result after, as facts beside the merge. When the intent cannot be written nothing is removed. Without this
   * flag a pass only writes the result of a clean-up it finds begun.
   */
  readonly recordCleanup?: boolean;
  /** Clock override for tests; absent falls back to the system clock. */
  readonly nowIso?: string;
  /**
   * Bound on one pass: the scan stops after this many removals (or, on a dry
   * run, listed candidates), so a scheduled sweep never holds the driver for a
   * whole backlog. An integer from 1 to 1000; absent means unbounded.
   */
  readonly maxRemovals?: number;
  /** Epoch ms after which the scan starts no further run; absent means no limit. */
  readonly deadlineAtMs?: number;
  /** Run ids to pass over without evaluating (a previous sweep refused them); at most 4096. */
  readonly skipRunIds?: readonly string[];
  /**
   * The last run id evaluated by a previous bounded scan; the scan resumes
   * after it. Absent or null starts from the beginning; an id no longer in the
   * list also starts from the beginning.
   */
  readonly cursor?: string | null;
  /**
   * Bounds one pass to these run ids (each a well-formed run id; at most
   * 4096); every other run is neither evaluated nor reported. Absent scans
   * every run.
   */
  readonly runIds?: readonly string[];
}

/** One removed worktree: the run id and the kept branch's tip (null on a dry run). */
export interface RemovedLaneWorktreeEntry {
  readonly runId: string;
  /** The kept branch `fleet/<runId>`'s tip sha; null on a dry run, where nothing was removed. */
  readonly branchTip: string | null;
  /**
   * Present only when a merged run's dirty worktree was saved as a verified
   * patch before it was cleaned and removed; absent for a clean worktree.
   */
  readonly patchPath?: string;
}

/** A refused or skipped run, with its typed reason. */
export interface RefusedOrSkippedRunEntry {
  readonly runId: string;
  readonly reason: string;
}

/** One removed worktree whose post-removal journal append failed, with the failure reason. */
export interface ReapWorktreeJournalFailureEntry {
  readonly runId: string;
  readonly attemptId: string;
  readonly branchTip: string;
  readonly reason: string;
}

/**
 * C2': the result is a discriminated union so a malformed request or an
 * unreadable top-level store is a typed answer, never a throw.
 */
export type ReapLaneWorktreesResult =
  | {
      readonly outcome: 'reaped';
      readonly dryRun: boolean;
      /** Worktrees removed (or, on a dry run, that would be removed). */
      readonly removed: readonly RemovedLaneWorktreeEntry[];
      /** Worktrees already gone (the path is not listed): nothing to remove. */
      readonly alreadyRemoved: readonly { readonly runId: string }[];
      /** Eligible runs whose removal was refused or could not be decided (reason code). */
      readonly refused: readonly RefusedOrSkippedRunEntry[];
      /** Runs that are not removable candidates, with why. */
      readonly skipped: readonly RefusedOrSkippedRunEntry[];
      /** Removals whose post-removal journal append failed, one entry per removal with the failure reason. */
      readonly journalFailed: readonly ReapWorktreeJournalFailureEntry[];
      /** The last run id evaluated when the scan stopped early (budget or bound); absent or null when it reached the end of the run list. */
      readonly nextCursor?: string | null;
      /** Present only when above zero: runs the scan passed over because the request's `skipRunIds` (the sweeps' refused-run memo) named them; absent on older callers. */
      readonly memoSkipped?: number;
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' }
  | { readonly outcome: 'unknown'; readonly reason: 'store-unreadable' };

export interface ReapLaneWorktreesPort {
  reapLaneWorktrees(request: ReapLaneWorktreesRequest): Promise<ReapLaneWorktreesResult>;
}
