// @generated inbound contract scaffold — refined for GCU3.
/**
 * ReapOrphanWorktreesPort: on the operator's explicit request, report and
 * (with `dryRun: false`) remove registered worktrees no run owns. Helper
 * worktrees, detached worktrees, dirty, locked, busy or recently active
 * worktrees and worktrees any live run, attempt or reservation names are never
 * touched. Unregistered directories and plain files under a worktree root are
 * only reported. Unpublished work is archived under `refs/archive/*` and read
 * back before any removal; the branch is kept. Every unreadable answer is a
 * typed outcome, never a removal.
 *
 * A folder that is a git repository of its own is not registered. It is told by the attempts' records and by the base
 * commit the clone keeps for it, and reported apart. It is removed under the same conditions as a worktree, and only
 * when its record is found, names it as such, and its work order is merged or stopped.
 */

export interface ReapOrphanWorktreesRequest {
  /** Dry run: classify and report exactly like a real run, but write no ref and remove nothing. */
  readonly dryRun: boolean;
  /** Idle hours a worktree must have shown before it is removable; an integer 1..8760, default 168. */
  readonly retentionHours?: number;
  /** Removal bound for one pass; an integer 1..1000, default 20. Dry runs list every candidate. */
  readonly maxRemovals?: number;
  /** Epoch ms after which the scan starts no further inspection or removal; absent means no limit. */
  readonly deadlineAtMs?: number;
  /** Scan only the clones recorded on these host names; absent scans every host. */
  readonly hostNames?: readonly string[];
  /** Clock override for tests; absent falls back to the system clock. */
  readonly nowIso?: string;
  /** Extends the sweep's lease before each removal; false (lease gone) stops all removals. */
  readonly renew?: () => Promise<boolean>;
}

/** Counts per class over every configured clone's worktree root; paths appear only in the two lists. */
export interface ReapOrphanWorktreesCounts {
  /** Clones scanned. */
  readonly clones: number;
  /**
   * Hosts left unscanned because their clone entry differs from, or is missing under, the host that holds their
   * worktrees. Absent when there are none.
   */
  readonly hostsFailed?: number;
  /** Registered worktrees directly under a worktree root. */
  readonly registered: number;
  /** Names starting with a helper prefix: never touched. */
  readonly helperPrefixed: number;
  /** Directories under a root that git does not list and that are no lane repository: reported only. */
  readonly unregisteredDirs: number;
  /** Non-directory entries under a root: reported only. */
  readonly nonDirFiles: number;
  /** Named by a live run, attempt or held reservation: never touched. */
  readonly liveReferenced: number;
  /** Detached HEAD: never touched. */
  readonly detachedHead: number;
  /** Dirty (tracked, untracked or unmerged), locked or mid-operation: never touched. */
  readonly dirtyOrBusy: number;
  /** Active within the retention window, or activity unknown: never touched. */
  readonly recentOrActive: number;
  /** Registered but the directory is gone (prunable): reported only, never pruned. */
  readonly prunable: number;
  /** Eligible registered orphans (a dry run lists them in `wouldRemove`). */
  readonly eligible: number;
  readonly removed: number;
  /** Eligible but refused by the archive step or the removal's own re-check. */
  readonly refused: number;
  /** A per-worktree read or call that did not answer; nothing was removed for it. */
  readonly unknown: number;
}

/**
 * A lane folder that is a git repository of its own. `owned`: a run, an open attempt or a reservation names it.
 * `ended`: its record is found and closed, so it is judged like a registered orphan. `no-record`: the clone keeps a base
 * commit for it and no record names it. `no-base`: a record names it and the clone keeps nothing for it. `unread`: what
 * the clone keeps could not be read. The last three stay for a person.
 */
export interface OwnLaneFolderView {
  readonly projectId: string;
  readonly path: string;
  readonly state: 'owned' | 'ended' | 'no-record' | 'no-base' | 'unread';
}

/** What a pass found of lane repositories, over all scanned clones. */
export interface OwnLaneOrphans {
  readonly folders: readonly OwnLaneFolderView[];
  /**
   * Base commits released: the folder is gone, and the work order is merged or stopped. The clock is the retention
   * period; it starts at the last write to the attempt's record.
   */
  readonly basesReleased: number;
  /** Base commits that stay although their folder is gone, by branch, with the reason; `no-record` stays for a person. */
  readonly basesKept: readonly { readonly projectId: string; readonly branchName: string; readonly reason: string }[];
  /** Folders of stopped receives deleted (a dry run: that would be). */
  readonly staleReceives: number;
  /** Why something could not be read or deleted, by code. */
  readonly problems: readonly string[];
}

export type ReapOrphanWorktreesResult =
  | {
      readonly outcome: 'completed';
      readonly dryRun: boolean;
      /** True when the removal bound or the deadline stopped the scan: more may remain. */
      readonly capped: boolean;
      readonly counts: ReapOrphanWorktreesCounts;
      /** Eligible worktree paths (dry run only; empty on a live run). */
      readonly wouldRemove: readonly string[];
      readonly removedPaths: readonly string[];
      /** Absent while no attempt's record names a lane repository. */
      readonly own?: OwnLaneOrphans;
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' }
  | {
      readonly outcome: 'unknown';
      readonly reason:
        | 'not-configured'
        | 'store-unreadable'
        | 'listing-unreadable'
        | 'record-malformed'
        | 'timeout'
        /** A removal did not answer in time and may still be running: the caller must keep its lease. */
        | 'removal-timeout'
        | 'lease-lost';
      /** Worktrees removed before the pass stopped (paths only). */
      readonly removedPaths: readonly string[];
    };

export interface ReapOrphanWorktreesPort {
  reapOrphanWorktrees(request: ReapOrphanWorktreesRequest): Promise<ReapOrphanWorktreesResult>;
}
