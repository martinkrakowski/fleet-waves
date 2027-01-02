// @generated outbound contract scaffold — refined for migration step 1.
/**
 * WorkspacePort: prepare scoped Git worktrees and inspect them as typed
 * records without resetting user work. Worktree inspection belongs here, not
 * on the runner port; the first adapter uses reviewed Git subprocesses. The
 * edit-only commit (stage the change set, commit it on the checked-out
 * branch, move the branch by compare-and-swap) and the rebuild of an amended
 * commit on the published head are the commits this port makes.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { BaseBranchValue } from '../../../domain/base-branch.js';
import type { LaneRepositoryRefusal, LaneRepositoryTarget } from './LaneRepositoryPort.out-port.js';

export interface WorktreeInspectionRequest {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly expectedArtifactPaths: readonly string[];
  /**
   * H9b2. The attempt's recorded runner block, when the read is for a
   * recorded attempt: the recorded host is the truth, so the read goes
   * through that host's executor. A legacy record (no host name) keeps the
   * configured executor. Absent on reads that are not for a recorded
   * attempt.
   */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/**
 * Worktree inspection reported as a typed record, never as prose logs. Readiness
 * is not complete without this inspection (see docs/runbooks/runner-readiness.md).
 */
export interface WorktreeInspection {
  readonly worktreePath: string;
  readonly checkedOutCommit: string;
  readonly matchesBaseCommit: boolean;
  readonly uncommittedPaths: readonly string[];
  readonly untrackedPaths: readonly string[];
  readonly residueFromEarlierAttempts: readonly string[];
  readonly missingExpectedArtifacts: readonly string[];
}

/**
 * One edit-only commit (plan §3.3; 2026-10-16 plan, "Edit-only flow" step 4).
 */
export interface CommitLaneOutputRequest {
  readonly worktreePath: string;
  /** The HEAD the lane was dispatched on: 40 or 64 lowercase hex. The commit's only parent. */
  readonly expectedHead: string;
  /** The attempt id, written as the `Fleet-Attempt` trailer. */
  readonly attemptId: string;
  /** The model that implemented the change, written as `Implemented-By: agy <model>`. */
  readonly implementerModel: string;
  /**
   * The frozen brief's allowed path prefixes. The staged tree is re-checked
   * against them after staging, so a file written between the diff check and
   * staging is never committed; at least one non-empty string is required.
   */
  readonly allowedPathPrefixes: readonly string[];
  /**
   * SN1: the secret re-scan of the content that is staged, run after staging
   * and before the commit is written. `findings` refuses the commit and
   * `error` is an unknown (nothing is committed either way). Absent: the
   * path re-check alone applies.
   */
  readonly verifyStagedContent?: () => Promise<'clean' | 'findings' | 'error'>;
  /** The attempt's recorded runner block: the commit runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type CommitLaneOutputRefusal =
  | 'invalid-request'
  | 'outside-allowed-paths'
  | 'head-moved'
  | 'detached-head'
  | 'ref-moved'
  /** A merge, rebase or cherry-pick is in progress in the worktree: nothing is staged or committed. */
  | 'merge-state-present'
  /** The staged content re-scan found a finding: nothing is committed. */
  | 'staged-content-findings';

export type CommitLaneOutputResult =
  | { readonly outcome: 'committed'; readonly headCommit: string; readonly branchRef: string }
  /** HEAD is already this attempt's commit on top of `expectedHead` (a crash after the commit). */
  | { readonly outcome: 'already-committed'; readonly headCommit: string; readonly branchRef: string }
  /** The staged tree equals HEAD's tree: the lane changed nothing. */
  | { readonly outcome: 'nothing-to-commit' }
  | { readonly outcome: 'refused'; readonly reason: CommitLaneOutputRefusal }
  /** A git command failed or ended without an exit code; nothing is known to have moved. */
  | { readonly outcome: 'error'; readonly reason: string };

/**
 * K7-5a (owner decision K7-D7, "Start reserves first"): the request to create
 * one lane run's worktree at exactly the path the capacity reserve chose, on
 * a new branch at the work order's base, in the project profile's clone on
 * the reserved host.
 */
export interface PrepareLaneWorktreeRequest {
  /** The project profile's clone on the reserved host (absolute, normalised). */
  readonly clonePath: string;
  /** The reservation's worktree path (absolute, normalised, outside the clone). */
  readonly worktreePath: string;
  /**
   * The lane branch: `fleet/` + runId, or the sibling form `fleet/` + runId
   * + `-c1` or `-c2` for a fan-out candidate (candidate 0 keeps
   * `fleet/` + runId). Removal still accepts only `fleet/` + runId.
   */
  readonly branch: string;
  /** 40 lowercase hex: the work order's base. */
  readonly baseCommit: string;
  /** Routes the executor to the reserved host. */
  readonly recordedHost: AttemptRunnerRecord;
  /** The project's repository address; when set, the clone's `origin` URL must name it. */
  readonly expectedRepository?: string;
}

export type PrepareLaneWorktreeResult =
  | { readonly outcome: 'prepared' }
  /**
   * The path is already a worktree of this clone on `branch`, HEAD at
   * `baseCommit`, nothing uncommitted or untracked.
   */
  | { readonly outcome: 'already-prepared' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'invalid-request' | 'path-exists-other' | 'branch-exists-other' | 'git-refused';
    }
  /** The clone's own configuration is not trusted: key names only (masked, at most 16), never values. */
  | {
      readonly outcome: 'refused';
      readonly reason: 'clone-config-untrusted';
      readonly keys: readonly string[];
    }
  /** The executor did not answer (timeout, transport): the worktree may or may not exist. */
  | { readonly outcome: 'unknown' };

/**
 * The request to attach a salvage run's worktree to an existing local
 * `fleet/*` branch at an exact commit, without creating a branch, forcing a
 * checkout, hooks, fsmonitor or network access, and without touching any
 * other worktree or branch.
 */
export interface CheckoutExistingBranchWorktreeRequest {
  /** The project profile's clone on the reserved host (absolute, normalised). */
  readonly clonePath: string;
  /**
   * The reservation's worktree path (absolute, normalised, outside the clone).
   * A new worktree is made only where its parent directory exists and is
   * reached through no symlink.
   */
  readonly worktreePath: string;
  /** The safe conductor branch the salvage run already holds. */
  readonly branch: string;
  /** 40 lowercase hex: the exact commit the local branch tip must name. */
  readonly expectedHead: string;
  /** Routes the executor to the recorded host when present. An unused optional field is left out, never `undefined`. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type CheckoutExistingBranchWorktreeResult =
  | { readonly outcome: 'prepared' | 'already-prepared' }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'head-mismatch'
        | 'worktree-dirty'
        | 'branch-checked-out'
        | 'path-exists-other'
        | 'git-refused'
        | 'invalid-request';
    }
  /** The clone's own configuration is not trusted: key names only (masked, at most 16), never values. */
  | {
      readonly outcome: 'refused';
      readonly reason: 'clone-config-untrusted';
      readonly keys: readonly string[];
    }
  /**
   * An unanswered, timed-out or unparseable read, or a new worktree that does
   * not stand at the requested path: nothing is treated as clean or matching,
   * and nothing is removed.
   */
  | { readonly outcome: 'unknown' };

/**
 * CB-D2 (CB2): the request to resolve the tip of one lane run's base branch
 * on the forge, through the reserved host's executor, at start time. The
 * answer feeds the worktree's base commit and the frozen brief, so the
 * run's chain link starts exactly at its base's tip.
 */
export interface ResolveBaseTipRequest {
  /** The project profile's clone on the reserved host (absolute, normalised). */
  readonly clonePath: string;
  /** The resolved base branch (`main` or `chain/<name>`). */
  readonly baseBranch: BaseBranchValue;
  /** Routes the executor to the reserved host. */
  readonly recordedHost: AttemptRunnerRecord;
  /** The project's repository address; when set, the clone's `origin` URL must name it. */
  readonly expectedRepository?: string;
}

export type ResolveBaseTipResult =
  | { readonly outcome: 'resolved'; readonly tip: string }
  /** The base branch does not exist on the forge; never a fallback to `main`. */
  | { readonly outcome: 'missing' }
  /** The executor did not answer (timeout, transport): nothing is known. */
  | { readonly outcome: 'unknown' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'clone-config-untrusted';
      readonly keys: readonly string[];
    };

/** The request to read the forge's merge commit of one pull request into the clone. */
export interface ReadPullRequestMergeRequest {
  /** The project profile's clone on the reserved host (absolute, normalised). */
  readonly clonePath: string;
  readonly pullRequestNumber: number;
  /** The head the checks failed at (40 lowercase hex). */
  readonly headCommit: string;
  /** Routes the executor to the reserved host. */
  readonly recordedHost: AttemptRunnerRecord;
  /** The project's repository address; the clone's `origin` URL must name it. */
  readonly expectedRepository: string;
}

export type ReadPullRequestMergeResult =
  /** The merge commit is in the clone. Without changed paths the head already contains the base branch. */
  | {
      readonly outcome: 'read';
      readonly mergeCommit: string;
      readonly baseCommit: string;
      /** The merge commit's committer time, in Unix epoch milliseconds. */
      readonly committedAtMs: number;
      readonly changedPaths: readonly string[];
    }
  /** The forge holds no merge commit for the pull request. */
  | { readonly outcome: 'missing' }
  /** The merge commit belongs to another head than the asked one. */
  | { readonly outcome: 'other-head' }
  /** Something did not answer, refused or answered unreadably: nothing is known. */
  | { readonly outcome: 'unknown' };

/** The request to read whether the branch conflicts with the forge's `main`, and where. */
export interface ReadMainConflictRequest {
  /** The project profile's clone on the reserved host (absolute, normalised). */
  readonly clonePath: string;
  /** The head to compare (40 lowercase hex). */
  readonly headCommit: string;
  /** Routes the executor to the reserved host. */
  readonly recordedHost: AttemptRunnerRecord;
  /** The project's repository address; the clone's `origin` URL must name it. */
  readonly expectedRepository: string;
}

export type ReadMainConflictResult =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'lists-only' }
  | { readonly outcome: 'other' }
  | { readonly outcome: 'unknown' };

/**
 * BASE1b: the request to refresh one lane branch from `origin/main`: the lane's
 * own commits (`oldBaseCommit..headCommit`) are replayed onto the fetched tip of
 * `origin/main` and the branch ref moves by compare-and-swap.
 */
export interface RefreshFromMainRequest {
  /** The lane run's worktree (absolute, normalised). */
  readonly worktreePath: string;
  /** The base commit the lane branch was cut from (40 lowercase hex). */
  readonly oldBaseCommit: string;
  /** The head the branch is expected to hold (40 lowercase hex); when given, a different head is refused. */
  readonly headCommit?: string;
  /** The new head a completed refresh recorded; a branch tip equal to it on top of `origin/main` reads `refreshed` (crash recovery). */
  readonly refreshedHeadCommit?: string;
  /** Routes the executor to the host that owns the worktree. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type RefreshFromMainResult =
  | { readonly outcome: 'refreshed'; readonly newBaseCommit: string; readonly newHeadCommit: string }
  /** A lane commit did not apply: the pick was aborted and the branch restored. */
  | { readonly outcome: 'conflict' }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'dirty-worktree'
        | 'merge-state-present'
        | 'detached-head'
        | 'head-moved'
        | 'git-refused';
    }
  /** The executor did not answer (timeout, transport): nothing is known. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * EX-2a (D17): the request to remove one finished lane run's worktree. The
 * branch is the record of the run and is never touched; only the worktree
 * directory goes.
 */
export interface RemoveLaneWorktreeRequest {
  /** The project profile's clone the worktree belongs to (absolute, normalised). */
  readonly clonePath: string;
  /** The worktree root the worktree path must sit under (absolute, normalised). */
  readonly worktreeRoot: string;
  /** The worktree to remove (absolute, normalised, under `worktreeRoot`). */
  readonly worktreePath: string;
  /** The lane-run branch the worktree must be checked out on. */
  readonly branch: string;
  /** The attempt's recorded runner block: the removal runs on that host's executor. */
  readonly recordedHost: AttemptRunnerRecord;
}

export type RemoveLaneWorktreeResult =
  /** Removed; `branchTip` is the listed HEAD sha the removal answered. The branch is kept. */
  | { readonly outcome: 'removed'; readonly branchTip: string }
  /** The path is gone: nothing to remove. */
  | { readonly outcome: 'already-removed' }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'not-a-worktree'
        | 'branch-mismatch'
        | 'locked'
        | 'dirty'
        | 'git-refused';
    }
  /** The executor did not answer (timeout, transport): the worktree may or may not be removed. */
  | { readonly outcome: 'unknown' };

/**
 * KW3' (conductor plan §3.10.3): the request to remove one worktree under the
 * reaper's guards. The caller has read the worktree's facts; this call
 * re-reads them and removes only when every guard still holds. The branch is
 * the record of the run and is never touched.
 */
export interface RemoveWorktreeRequest {
  /** The registered clone the worktree belongs to (absolute, normalised). */
  readonly repositoryRoot: string;
  /** The worktree root the worktree path must sit under (absolute, normalised). */
  readonly worktreeRoot: string;
  /** The worktree to remove (absolute, normalised, under `worktreeRoot`). */
  readonly worktreePath: string;
  /** The HEAD the caller read; the removal refuses `head-moved` when it differs. */
  readonly expectedHead: string;
  /** The branch the worktree must be checked out on. */
  readonly expectedBranch: string;
  /**
   * The activity the caller read under its hold (KW2 `lastActivity.iso`),
   * or null when none was readable. The removal re-runs the bounded file
   * walk and refuses `busy` when the newest mtime moved past this value, or
   * when the walk cannot answer (conductor plan §3.10.3).
   */
  readonly expectedLastActivityIso: string | null;
  /** The attempt's recorded runner block: the removal runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
  /**
   * C2': the sealed-artifact-manifest coordinates the removal is gated on. A
   * `sealed` request carries the recorded manifest path and digest and is
   * removed only when the manifest on disk still verifies; `uncollected` is
   * always refused; `force-unsealed` carries a consumed owner approval
   * reference (or, for conductor gc of a terminal run whose branch was just
   * archived under `refs/archive/`, the token `archive-ref`) and still runs
   * every git and activity guard.
   */
  readonly manifest: RemoveWorktreeManifestCheck;
  /**
   * Present when the attempt's record says that the folder is a git repository of its own; it names the same clone,
   * root, folder and branch as the fields above. Every guard above still runs. In place of the clone's worktree list
   * the folder must be the repository this names, and the clone must hold the lane's work (`secureLaneWork`).
   */
  readonly laneRepository?: LaneRepositoryTarget;
}

/**
 * C2': the manifest coordinates one `removeWorktree` request is gated on.
 */
export type RemoveWorktreeManifestCheck =
  | {
      readonly kind: 'sealed';
      readonly attemptId: string;
      readonly manifestPath: string;
      readonly expectedManifestSha256: string;
    }
  | { readonly kind: 'uncollected' }
  | {
      readonly kind: 'force-unsealed';
      readonly attemptId: string;
      readonly approvalReference: string;
    };

/**
 * Why a removal was refused. The plan's seven facts (`head-moved`, `detached`,
 * `dirty`, `locked`, `busy`, `not-a-linked-worktree`, `path-refused`) plus the
 * three names this port already uses for a malformed request, a branch that is
 * not the expected one and a git failure (`invalid-request`,
 * `branch-mismatch`, `git-refused`).
 */
export type RemoveWorktreeRefusal =
  | 'invalid-request'
  | 'path-refused'
  | 'not-a-linked-worktree'
  | 'head-moved'
  | 'branch-mismatch'
  | 'detached'
  | 'dirty'
  | 'locked'
  | 'busy'
  | 'git-refused'
  /** C2': the attempt's artifacts were never sealed into a manifest. */
  | 'artifacts not collected'
  /** C2': a sealed artifact or the manifest itself changed since collection. */
  | 'artifacts changed since collection';

export type RemoveWorktreeResult =
  /** Removed; `branchTip` is the HEAD the removal answered. The branch is kept. */
  | { readonly outcome: 'removed'; readonly branchTip: string }
  /** A `LaneRepositoryRefusal` answers only a request with `laneRepository`. */
  | { readonly outcome: 'refused'; readonly reason: RemoveWorktreeRefusal | LaneRepositoryRefusal }
  /** The command ran, but the directory or its administrative entry is still there. */
  | { readonly outcome: 'partial'; readonly detail: 'directory-present' | 'admin-entry-present' }
  /** The executor did not answer: the worktree may or may not be removed. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * GB3: the request to preserve a refused dispatch's uncommitted tracked edits
 * as a patch file outside the worktree. The worktree root and the patch
 * destination's parent are canonicalized on the recorded host before any
 * command runs, and a destination that resolves inside the worktree, already
 * exists or is a symlink is refused before anything is written.
 */
export interface PreserveWorktreeEditsRequest {
  /** The attempt's recorded worktree root (absolute). */
  readonly worktreePath: string;
  /** Absolute path OUTSIDE the worktree where the patch file is written. */
  readonly patchPath: string;
  /** The attempt's recorded runner block: the preserve runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type PreserveWorktreeEditsResult =
  | { readonly outcome: 'preserved'; readonly patchPath: string; readonly patchBytes: number }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'patch-path-inside-worktree'
        | 'nothing-to-preserve'
        | 'destination-exists'
        | 'git-refused';
    }
  | { readonly outcome: 'error'; readonly reason: string };

/**
 * GB3: the request to discard one worktree's uncommitted tracked edits back to
 * its recorded head. The reset runs on the recorded host's executor and is
 * refused before it runs when restoring a tracked path could overwrite or
 * remove an untracked path; untracked files stay untouched.
 */
export interface ResetWorktreeToHeadRequest {
  /** The attempt's recorded worktree root (absolute). */
  readonly worktreePath: string;
  /** The attempt's recorded runner block: the reset runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type ResetWorktreeToHeadResult =
  | { readonly outcome: 'reset'; readonly headCommit: string }
  | {
      readonly outcome: 'refused';
      readonly reason: 'invalid-request' | 'untracked-obstructs' | 'git-refused';
    }
  | { readonly outcome: 'error'; readonly reason: string };

/**
 * SN1: the request to remove untracked files (`git clean -fd`) from one
 * worktree after its tracked edits were preserved elsewhere, so a refused
 * dispatch's untracked residue never leaks into the next attempt's worktree.
 * Tracked paths are never touched.
 */
export interface RemoveUntrackedFilesRequest {
  /** The attempt's recorded worktree root (absolute). */
  readonly worktreePath: string;
  /** The attempt's recorded runner block: the clean runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type RemoveUntrackedFilesResult =
  | { readonly outcome: 'removed' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'git-refused' }
  | { readonly outcome: 'error'; readonly reason: string };

/**
 * GB3: the request to verify whether a preserved patch matches the worktree
 * (`git apply --check -R <patchPath>`).
 */
export interface VerifySavedPatchRequest {
  /** The attempt's recorded worktree root (absolute). */
  readonly worktreePath: string;
  /** Absolute path OUTSIDE the worktree where the patch file was preserved. */
  readonly patchPath: string;
  /** The attempt's recorded runner block: the check runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/**
 * The request to archive one worktree's HEAD before the worktree is removed:
 * decide whether the HEAD is already published or patch-equivalent to the
 * default branch, and otherwise write `refs/archive/<runId>` in the main
 * clone pointing at it.
 */
export interface ArchiveWorktreeHeadRequest {
  /** The registered clone the worktree belongs to (absolute, normalised). */
  readonly repositoryRoot: string;
  /** The run id the archive ref is named for; ref-safe characters only. */
  readonly runId: string;
  /** The HEAD the caller read (40+ lowercase hex); the archive ref points exactly here. */
  readonly head: string;
  /** The remote-tracking default branch, e.g. `origin/main`. */
  readonly defaultRef: string;
  /** False: only classify; write no ref (the caller is not yet sure the removal is allowed). */
  readonly writeRef: boolean;
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type ArchiveWorktreeHeadResult =
  /** HEAD is reachable from the default branch: nothing to archive. */
  | { readonly outcome: 'published' }
  /** Every commit of HEAD has a patch-equivalent on the default branch (`git cherry` shows no `+`). */
  | { readonly outcome: 'patch-equivalent' }
  /** Unpublished work, and `refs/archive/<runId>` now points at HEAD (verified). */
  | { readonly outcome: 'archived'; readonly ref: string }
  /** Unpublished work and `writeRef` was false: nothing written. */
  | { readonly outcome: 'unpublished' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'unknown-commit' }
  /** The executor did not answer, or a command failed: nothing may be assumed archived. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * The request to save one worktree's HEAD as a git bundle before a clean,
 * terminal, never-published worktree is removed after its grace period.
 */
export interface BundleWorktreeHeadRequest {
  /** The registered clone the worktree belongs to (absolute, normalised). */
  readonly repositoryRoot: string;
  /** The run id; the bundle holds the run's branch `fleet/<runId>`. */
  readonly runId: string;
  /** The HEAD the caller read (40+ lowercase hex); the bundle must carry exactly this tip. */
  readonly head: string;
  /** Absolute directory the bundle is written into (created when absent). */
  readonly bundleDir: string;
  /** False: only check the request; write nothing. */
  readonly write: boolean;
  /**
   * Absolute directories the bundle directory must not equal, lie inside or contain, once every symlink
   * is resolved: the clone, its worktree root, the pool root and any extra cleanup root. The clone's
   * registered worktrees are added by the adapter.
   */
  readonly protectedRoots: readonly string[];
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type BundleWorktreeHeadResult =
  /** The bundle exists at `path`, passed `git bundle verify` and lists the head. */
  | { readonly outcome: 'bundled'; readonly path: string }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'head-mismatch' | 'bundle-dir-unsafe' }
  /** The executor did not answer, or a command or the verification failed: nothing may be assumed saved. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * KW2 (D18): the request to list one registered clone's worktrees. The read
 * runs on the recorded host's executor. A clone that is not registered is
 * never read (D18: no host-wide scan, no unregistered repository).
 */
export interface ListWorktreesRequest {
  /** The registered clone to list (absolute, normalised). */
  readonly repositoryRoot: string;
  /** The attempt's recorded runner block: the read runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/** One worktree of one clone, as `git worktree list --porcelain` reports it. */
export interface ListedWorktree {
  /** The worktree path as git lists it (absolute). */
  readonly path: string;
  /** The entry's HEAD sha, or null when the list carried none. */
  readonly head: string | null;
  /** The checked-out branch without `refs/heads/`, or null when detached. */
  readonly branch: string | null;
  /** The worktree is locked (`git worktree lock`); the reaper never touches it. */
  readonly locked: boolean;
  /** The administrative entry is stale (its directory is gone); never pruned here. */
  readonly prunable: boolean;
}

export type ListWorktreesResult =
  | { readonly outcome: 'listed'; readonly worktrees: readonly ListedWorktree[] }
  /** The command did not answer, or answered unreadably: nothing is known. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * KW2 (D18): the request to read one worktree's removal facts. Every fact is
 * true, false or unknown, and unknown is never true (conductor plan §3.10.2).
 */
export interface InspectWorktreeForRemovalRequest {
  /** The registered clone the worktree belongs to (absolute, normalised). */
  readonly repositoryRoot: string;
  /** The worktree to inspect (absolute, normalised). */
  readonly worktreePath: string;
  /** The repository's remote-tracking default branch, e.g. `origin/main`. */
  readonly defaultRef: string;
  /** The attempt's recorded runner block: the read runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
  /** Present when the attempt's record says that the folder is a git repository of its own, see `RemoveWorktreeRequest`. */
  readonly laneRepository?: LaneRepositoryTarget;
}

/** One worktree's porcelain status, counted. Ignored paths are never counted. */
export interface WorktreeStatusCounts {
  /** Tracked paths with a change (staged or not), unmerged paths excluded. */
  readonly tracked: number;
  /** Untracked paths (`??`). */
  readonly untracked: number;
  /** Paths in a merge state (`UU`, `AA`, `DD`, `AU`, `UA`, `DU`, `UD`). */
  readonly unmerged: number;
}

/** One worktree's last activity: the newest of the reflog, the index and the tree walk. */
export interface WorktreeLastActivity {
  /** The newest activity time as an ISO 8601 string, or null when none was readable. */
  readonly iso: string | null;
  /** The bounded tree walk did not finish (or a read was unreadable): `quiet` is unknown, never true. */
  readonly unknown: boolean;
}

/** Every fact the reaper needs about one worktree. */
export interface WorktreeRemovalFacts {
  readonly path: string;
  readonly head: string | null;
  /** The checked-out branch, or null when HEAD is detached. */
  readonly branch: string | null;
  readonly detached: boolean;
  /** HEAD is reachable from `defaultRef`; null when the answer is unknown. */
  readonly headOnDefault: boolean | null;
  readonly status: WorktreeStatusCounts;
  readonly locked: boolean;
  /** The in-progress operation files present in the worktree's git directory. */
  readonly inProgressOperations: readonly string[];
  /**
   * A live process on the worktree's host has its current directory inside the worktree. `null` when the probe
   * could not answer (callers treat that as busy); absent on adapters that do not probe.
   */
  readonly processInside?: boolean | null;
  readonly lastActivity: WorktreeLastActivity;
  /** The worktree's size in bytes, or null when the measurement ran out of budget. */
  readonly sizeBytes: number | null;
}

export type InspectWorktreeForRemovalResult =
  | { readonly outcome: 'inspected'; readonly facts: WorktreeRemovalFacts }
  /** A `LaneRepositoryRefusal` answers only a request with `laneRepository`; `lane-folder-missing` means it is gone. */
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'not-a-linked-worktree' | LaneRepositoryRefusal }
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * KW2: the request to read the free space of the filesystem holding a path.
 */
export interface ReadFilesystemSpaceRequest {
  /** An absolute path on the filesystem to measure. */
  readonly path: string;
  /** The attempt's recorded runner block: the read runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type ReadFilesystemSpaceResult =
  | { readonly outcome: 'read'; readonly freeBytes: number; readonly totalBytes: number }
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * SN2: the request of one strict-descendant probe. `ancestorCommit` is the
 * expected checkout (the recorded base or the prior attempt's sealed head);
 * `descendantCommit` is the commit the worktree currently has checked out.
 */
export interface IsStrictDescendantRequest {
  /** The disposable worktree to probe. */
  readonly worktreePath: string;
  /** The commit the probe requires as an ancestor. */
  readonly ancestorCommit: string;
  /** The commit the probe requires as a strict descendant of the ancestor. */
  readonly descendantCommit: string;
  /**
   * H9b2. The dispatching runner's recorded block: the probe runs on the
   * host that holds the worktree. Absent or null keeps the configured
   * executor (legacy mode).
   */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/**
 * SN2: the answer of one strict-descendant probe. `refused` means the
 * request itself was malformed and no command ran; `unknown` means the
 * probe could not be answered (an executor error, a timeout or a git
 * failure other than the ancestor answer); `not-descendant` is a real
 * negative answer, including the equal-SHA case.
 */
export type IsStrictDescendantResult =
  | { readonly outcome: 'strict-descendant' }
  | { readonly outcome: 'not-descendant' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' }
  | { readonly outcome: 'unknown'; readonly reason: string };

/** The request to compare one round's head with the head its run has published. */
export interface KeepPublishedHeadRequest {
  readonly worktreePath: string;
  /** The full id of the run's published head (lowercase hex). */
  readonly publishedHead: string;
  /** The attempt id, written as the `Fleet-Attempt` trailer of a rebuilt commit. */
  readonly attemptId: string;
  /** Null: only compare. A branch name: rebuild an amended commit on it; the worktree must have it checked out. */
  readonly rebuildOnBranch: string | null;
  /** The attempt's recorded runner block: the commands run on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type KeepPublishedHeadResult =
  /** The checked-out head is the published head or a descendant of it. */
  | { readonly outcome: 'contained' }
  /** The head replaced the published commit: both have the same single parent and different content. */
  | { readonly outcome: 'amended' }
  /** The branch now holds a new commit with the amended content and the published head as its only parent. */
  | { readonly outcome: 'rebuilt'; readonly headCommit: string }
  /** The head does not contain the published one and is not (or no longer safely) an amended commit; nothing moved. */
  | { readonly outcome: 'replaced' }
  /** A malformed request, or a git command without a usable answer. */
  | { readonly outcome: 'error'; readonly reason: string };

/** The request to take unwanted lines out of the messages of the commits a lane made itself. */
export interface CleanCommitMessagesRequest {
  readonly worktreePath: string;
  /** The full id of the head the round was dispatched at; it and everything before it stay as they are. */
  readonly sinceCommit: string;
  /** The attempt's recorded runner block: the commands run on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type CleanCommitMessagesResult =
  /** No commit of the round carries such a line; nothing was written. */
  | { readonly outcome: 'clean' }
  /** The branch holds the same commits (tree, author, committer, dates, order) without those lines. */
  | { readonly outcome: 'cleaned'; readonly headCommit: string }
  /** The commits cannot be rewritten safely; the branch was not moved. */
  | {
      readonly outcome: 'left';
      readonly reason: 'not-linear' | 'too-many-commits' | 'already-pushed' | 'message-fixed' | 'worktree-busy' | 'head-moved';
    }
  /** A malformed request, or a git command without a usable answer; the branch was not moved. */
  | { readonly outcome: 'error' };

/**
 * GCU3: the request to list the entries directly under one worktree root, so
 * the orphan sweep can report directories and files git does not know. A
 * read only: it never removes, prunes or follows anything.
 */
export interface ListWorktreeRootEntriesRequest {
  /** The worktree root to list (absolute, normalised). */
  readonly worktreeRoot: string;
  /** The recorded runner block: the read runs on that host's executor. */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/** One entry directly under a worktree root: its plain name and whether it is a directory. */
export interface WorktreeRootEntry {
  /** The entry's name: no `/`, no NUL, never empty. */
  readonly name: string;
  /** `dir` for a directory; `file` for everything else, symlinks included. */
  readonly kind: 'dir' | 'file';
}

export type ListWorktreeRootEntriesResult =
  | { readonly outcome: 'listed'; readonly entries: readonly WorktreeRootEntry[] }
  /** The command did not answer, or answered unreadably: nothing is known. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * GCU3: the request to remove one registered worktree no run owns. It carries
 * every field of `RemoveWorktreeRequest` except the lane repository and the sealed-artifact manifest:
 * an orphan has no attempt and therefore no manifest. Every other guard (the
 * path containment, HEAD, branch, clean, lock, in-progress and bounded
 * activity re-reads) is the same as `removeWorktree`'s.
 */
export type RemoveOrphanWorktreeRequest = Omit<RemoveWorktreeRequest, 'manifest' | 'laneRepository'>;

/** The same answers as `removeWorktree`; the manifest refusals cannot occur here. */
export type RemoveOrphanWorktreeResult = RemoveWorktreeResult;

export interface WorkspacePort {
  /** Inspect the worktree as a typed record; part of readiness, once per prepared environment. */
  inspectWorktree(request: WorktreeInspectionRequest): Promise<WorktreeInspection>;

  /**
   * SN2: read-only probe of whether `descendantCommit` strictly descends
   * from `ancestorCommit` in the given worktree (`git cat-file -t` on both,
   * then `git merge-base --is-ancestor`). Never writes; a malformed request
   * is `refused` before any command, and every unanswered probe is
   * `unknown`, never a pass.
   */
  isStrictDescendant?(request: IsStrictDescendantRequest): Promise<IsStrictDescendantResult>;

  /**
   * GB3: preserve the worktree's uncommitted tracked edits as a patch file
   * outside it (`git diff --binary HEAD`). Refuses before any command when the
   * patch path is not absolute, lies inside the worktree (including through a
   * symlink alias of its parent) or already exists; writes atomically without
   * following links or overwriting files.
   */
  preserveWorktreeEdits?(request: PreserveWorktreeEditsRequest): Promise<PreserveWorktreeEditsResult>;

  /**
   * GB3: verify that one preserved patch matches the worktree
   * (`git apply --check -R <patchPath>`).
   */
  verifySavedPatch?(request: VerifySavedPatchRequest): Promise<boolean>;

  /**
   * GCPARK1d: true only when the saved patch is byte-identical to the diff the
   * worktree would be saved as right now (the same generator as
   * `preserveWorktreeEdits`). Read-only: it never writes, moves or removes the
   * saved patch. Any failure, or a missing patch, is false.
   */
  verifySavedPatchExact?(request: VerifySavedPatchRequest): Promise<boolean>;

  /**
   * GB3: discard the worktree's tracked modifications back to HEAD
   * (`git reset --hard`, no ref argument), leaving untracked files untouched.
   * Refuses before resetting when restoring a tracked path would overwrite or
   * remove an untracked path. Also refuses with `untracked-obstructs`, changing
   * nothing, when a folder stands at the path of a committed file or link
   * (whatever it holds, staged files included), or a committed folder is now a
   * link or anything else that is not a folder, holds a `.git` of its own, or
   * is one entry in the index. Committed means in HEAD, also for a path the
   * index no longer holds; submodules are not asked about. Without an answer to
   * that question the result is `git-refused`. After resetting, verifies the
   * untracked paths are unchanged.
   */
  resetWorktreeToHead?(request: ResetWorktreeToHeadRequest): Promise<ResetWorktreeToHeadResult>;

  /**
   * SN1: remove untracked files (`git clean -fd`) from one worktree, after
   * its tracked edits were preserved. Never touches tracked paths; a non-zero
   * git exit is a refusal, a run without an exit code or with an error
   * (a timeout included) is an error.
   */
  removeUntrackedFiles?(request: RemoveUntrackedFilesRequest): Promise<RemoveUntrackedFilesResult>;

  /** Read a text file from the worktree, locally or remotely. Returns null if missing. */
  readWorktreeFile?(
    worktreePath: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null>;

  /**
   * Edit-only seats only (plan §3.3): stage the worktree's change set and
   * commit it on the checked-out branch, with `expectedHead` as the only
   * parent, moving the branch by compare-and-swap. Never pushes.
   */
  commitLaneOutput?(request: CommitLaneOutputRequest): Promise<CommitLaneOutputResult>;

  /**
   * Compare the worktree's head with the head its run has published. With `rebuildOnBranch`, an amended commit
   * is written again with the same tree on top of the published head, and the local branch moves to it by
   * compare-and-swap; index and files stay as they are. Never pushes, never fetches.
   */
  keepPublishedHead?(request: KeepPublishedHeadRequest): Promise<KeepPublishedHeadResult>;

  /**
   * Write the lane's own commits since `sinceCommit` again without co-author lines, session lines and tool credits,
   * and move the checked-out branch by compare-and-swap once the new head is proved to hold the same tree; index and
   * files stay as they are. Never pushes. Safe to repeat: cleaned commits read as `clean`.
   */
  cleanCommitMessages?(request: CleanCommitMessagesRequest): Promise<CleanCommitMessagesResult>;

  /**
   * K7-5a (K7-D7): create the run's worktree at the reserved path on a new
   * branch at the base; never forces, never removes, never resets. A
   * worktree already prepared exactly this way reads as `already-prepared`,
   * so a retried start is safe.
   */
  prepareLaneWorktree?(request: PrepareLaneWorktreeRequest): Promise<PrepareLaneWorktreeResult>;

  /**
   * Check out an existing local `fleet/*` branch at an exact commit in a new
   * worktree, or recognise a worktree already prepared exactly this way as
   * `already-prepared`. Never creates or deletes a branch, never forces,
   * never removes, prunes or resets anything, and never reaches the network.
   */
  checkoutExistingBranchWorktree?(
    request: CheckoutExistingBranchWorktreeRequest,
  ): Promise<CheckoutExistingBranchWorktreeResult>;

  /**
   * CB-D2 (CB2): resolve the tip of the run's base branch on the forge,
   * through the reserved host's executor. A base branch that does not exist
   * on the forge is `missing`, never a fallback to `main`.
   */
  resolveBaseTip?(request: ResolveBaseTipRequest): Promise<ResolveBaseTipResult>;

  /**
   * Fetch the forge's merge commit of a pull request (base branch and head) into the clone, so that every lane of the
   * clone can read it, and answer its base parent and the files it adds to the head. Writes objects only: no ref, no
   * index and no file changes, and nothing runs in the lane's folder.
   */
  readPullRequestMerge?(request: ReadPullRequestMergeRequest): Promise<ReadPullRequestMergeResult>;

  /**
   * Read whether the branch conflicts with the forge's `main`, and where. Writes no ref, no index and no file, and
   * nothing runs in the lane's folder.
   */
  readMainConflict?(request: ReadMainConflictRequest): Promise<ReadMainConflictResult>;

  /**
   * BASE1b: replay the lane's commits onto the fetched tip of `origin/main`
   * (never a rebase, never a merge commit). A conflict aborts the pick and
   * restores the branch; success moves the branch ref by compare-and-swap.
   * A tip other than the recorded head is `head-moved`, except the recorded refreshed head.
   */
  refreshFromMain?(request: RefreshFromMainRequest): Promise<RefreshFromMainResult>;

  /**
   * EX-2a (D17): remove one finished lane run's clean worktree, keeping its
   * branch. The Rules: never `--force`, never delete or touch a branch,
   * never `prune`, never `worktree move` — the only write is `git worktree
   * remove <path>` with no flags. Every command runs through the recorded
   * host's executor: when the recorded host is not named, or no host
   * executor is configured, nothing runs. A path git does not list as a
   * worktree of the clone, a locked worktree, a dirty worktree or a
   * worktree checked out on a branch other than the requested one is
   * refused, never removed. Gitdir linkage is proven by the `worktree list`
   * check: git itself lists the path as a worktree of this clone (E6,
   * conductor-plan :146).
   */
  removeLaneWorktree?(request: RemoveLaneWorktreeRequest): Promise<RemoveLaneWorktreeResult>;

  /**
   * KW3' (conductor plan §3.10.3): remove one worktree after re-reading HEAD,
   * the branch, the porcelain status, the lock, the in-progress operation
   * files and the bounded file walk in this one executor call, and only then
   * run `git worktree remove <path>`. Never `--force`, never a branch
   * command, never `prune`, never `rm`, never a fetch or a push. A refusal
   * removes nothing; `partial` means the command ran but the directory or its
   * administrative entry is still there; `unknown` means the executor did not
   * answer. The branch is always kept.
   */
  removeWorktree?(request: RemoveWorktreeRequest): Promise<RemoveWorktreeResult>;

  /**
   * Before a removal: classify the worktree's HEAD against the default branch
   * and, for unpublished work, write `refs/archive/<runId>` in the main clone.
   * It only ever creates or re-verifies that one ref.
   */
  archiveWorktreeHead?(request: ArchiveWorktreeHeadRequest): Promise<ArchiveWorktreeHeadResult>;

  /**
   * Save the run branch's tip as a verified git bundle under `bundleDir`
   * (written to a temporary name, verified, then moved into place). It never
   * touches a ref, the worktree or the branch.
   */
  bundleWorktreeHead?(request: BundleWorktreeHeadRequest): Promise<BundleWorktreeHeadResult>;

  /**
   * KW2 (D18): list one registered clone's worktrees. Read-only: it never
   * prunes, removes, locks or fetches anything, and it never scans a host.
   */
  listWorktrees?(request: ListWorktreesRequest): Promise<ListWorktreesResult>;

  /**
   * KW2 (D18): read one worktree's removal facts — HEAD, branch or detached,
   * the ancestor answer against the default branch, the porcelain status
   * counts, the lock, the in-progress operations, the last activity and the
   * budgeted size.
   */
  inspectWorktreeForRemoval?(
    request: InspectWorktreeForRemovalRequest,
  ): Promise<InspectWorktreeForRemovalResult>;

  /**
   * GCU3: list the entries directly under a worktree root, as directories or
   * other files. Read-only; an unanswered or unparseable command is `unknown`.
   */
  listWorktreeRootEntries?(
    request: ListWorktreeRootEntriesRequest,
  ): Promise<ListWorktreeRootEntriesResult>;

  /**
   * GCU3: remove one registered worktree no run owns, after the same re-reads
   * as `removeWorktree` but without the artifact-manifest gate. Never
   * `--force`, never a branch command, never `prune`, never `rm`.
   */
  removeOrphanWorktree?(request: RemoveOrphanWorktreeRequest): Promise<RemoveOrphanWorktreeResult>;

  /**
   * KW2: read the free and total bytes of the filesystem holding a path.
   */
  readFilesystemSpace?(
    request: ReadFilesystemSpaceRequest,
  ): Promise<ReadFilesystemSpaceResult>;
}

/**
 * Thrown when a worktree file read is asked for a path that is not a safe
 * worktree-relative path (absolute, `..` escape, NUL, or not a non-empty
 * string). The read is refused before any command runs, so the runner host
 * never sees the path.
 */
export class WorktreePathRefusedError extends Error {
  readonly relativePath: string;

  constructor(relativePath: string, reason: string) {
    super(`Refused worktree-relative path ${relativePath}: ${reason}`);
    this.name = 'WorktreePathRefusedError';
    this.relativePath = relativePath;
  }
}
