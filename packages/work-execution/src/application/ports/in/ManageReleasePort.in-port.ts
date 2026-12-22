// @generated inbound contract scaffold — refined for lane CO14.
/**
 * ManageReleasePort installs, swaps and rolls back the built fleet-v2 release
 * that a scheduler unit executes through the `current` pointer. Without
 * `apply` it only reports the plan; with `apply` it needs a recorded owner
 * grant for this release action at the target sha (resolved and consumed
 * through ActionAuthorizationPort, never a free-text token) and it holds the
 * conductor driver lease from just before the repoint through the repoint, so
 * nothing is repointed or pruned while a driver is live. An install only adds a
 * new build, so it also runs beside a live driver. It never installs or edits a
 * scheduler unit, and no result carries a path or a grant id.
 */

export type ReleaseAction = 'install' | 'swap' | 'rollback';

export interface ManageReleaseRequest {
  readonly action: ReleaseAction;
  /** Absolute release root; holds <sha> build dirs and the `current` symlink. */
  readonly root: string;
  /** 40 lowercase hex; required for install and swap, null for rollback. */
  readonly sha: string | null;
  /** Absolute checkout of the fleet-v2 repo to build from; install only. */
  readonly source: string | null;
  /** How many verified builds to keep (>= 2). */
  readonly keep: number;
  readonly apply: boolean;
  /**
   * The coordination project whose recorded owner grants are consulted;
   * required when apply is true. It names where the grant lives, it is not
   * itself authority: the grant must be recorded, approved, unconsumed and
   * scoped to `release:<action>` at the target sha.
   */
  readonly projectId: string | null;
}

export type ManageReleaseRefusal =
  | 'invalid-request'
  | 'authority-required'
  | 'authority-refused'
  | 'authority-unknown'
  | /** The grant is bound to another release root than the one this release names. */ 'release-grant-root-mismatch'
  | /** The root's driver state directory cannot be determined (CLI binding). */ 'release-root-state-dir-unknown'
  | 'current-moved'
  | /** A driver is live; swap and rollback only, an install is allowed then. */ 'driver-lease-live'
  | 'lease-unknown'
  | 'not-found'
  | 'build-failed'
  | /** The grant was consumed before the build, and the build then failed; a retry resumes the same operation. */ 'build-failed-grant-spent'
  | /** Another run holds this operation (same action, sha and root). */ 'release-in-progress'
  | 'verify-failed'
  | /**
     * The repoint failed and the previous current-op marker could not be
     * restored either; the marker state around `current` is unknown and the
     * store refuses rather than let any marker claim an operation that did
     * not land.
     */ 'store-restore-failed'
  | 'store-unreadable'
  | /** The run journal's pending tail could not be folded into its snapshot before the served build changed. */ 'run-journal-compaction-failed'
  | 'failed';

export interface ManageReleasePlan {
  readonly outcome: 'planned';
  readonly action: ReleaseAction;
  readonly target: string | null;
  readonly current: string | null;
  readonly previous: string | null;
  readonly kept: readonly string[];
  readonly wouldPrune: readonly string[];
  readonly lease: 'live' | 'free';
}

export interface ManageReleaseApplied {
  readonly outcome: 'applied';
  readonly action: ReleaseAction;
  readonly target: string;
  /** The current link after the action: the new build for a swap or a rollback, the unmoved current for an install. */
  readonly current: string | null;
  readonly kept: readonly string[];
  readonly pruned: readonly string[];
  /** `unreadable` means the retention cleanup did not complete; never a silent success. */
  readonly pruneOutcome: 'pruned' | 'unreadable';
  readonly rebuilt: boolean;
}

export type ManageReleaseResult =
  | { readonly outcome: 'refused'; readonly reason: ManageReleaseRefusal }
  | ManageReleasePlan
  | ManageReleaseApplied;

export interface ManageReleasePort {
  manageRelease(request: ManageReleaseRequest): Promise<ManageReleaseResult>;
}
