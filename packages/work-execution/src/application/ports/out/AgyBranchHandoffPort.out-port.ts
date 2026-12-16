/**
 * AgyBranchHandoffPort is the outbound port that moves one branch to an agy
 * container clone and brings the committed branch back. The seed leg reads a
 * source repository and writes a fresh clone on the agy host; the fetch-back
 * leg reads that clone, validates what the lane committed inside a bare relay
 * repository and only then moves the relay's branch. Bytes travel as git
 * bundles. Nothing is pushed, pulled or force-updated.
 */

/** One handoff of one branch; both legs take the same request. */
export interface AgyBranchHandoffRequest {
  /** Absolute path of the repository the seed bundle is cut from (the relay for a fix round). */
  readonly sourceRepoPath: string;
  /** Absolute directory on the source host that holds the seed bundle. */
  readonly sourceTempDir: string;
  /** Absolute path of the bare relay repository that receives the fetched-back branch. */
  readonly relayBarePath: string;
  /** Absolute directory on the relay host that holds the fetch-back bundle. */
  readonly relayTempDir: string;
  /** Absolute path of the container clone on the agy host. */
  readonly agyClonePath: string;
  /** Absolute directory on the agy host that holds bundles and the base64 file. */
  readonly agyTempDir: string;
  /** Short branch name; the adapter builds `refs/heads/<branchName>`. */
  readonly branchName: string;
  /** Full lowercase 40-hex sha the branch is expected to point at before the lane ran. */
  readonly expectedParentHead: string;
  /** Repository-relative files or directories the lane's commits may touch (fetch-back only). */
  readonly ownedPaths: readonly string[];
}

/** Reason a seed was refused. */
export type AgySeedRefusal =
  | "invalid-branch"
  | "invalid-parent"
  | "invalid-path"
  | "branch-not-at-parent"
  | "destination-differs"
  | "bundle-too-large"
  | "bundle-empty"
  | "bundle-rejected";

/** Reason a fetch-back was refused. */
export type AgyFetchRefusal =
  | "invalid-branch"
  | "invalid-parent"
  | "invalid-path"
  | "missing-branch"
  | "not-descendant"
  | "branch-moved"
  | "bundle-too-large"
  | "bundle-empty"
  | "bundle-rejected"
  | "too-many-commits"
  | "merge-commit"
  | "outside-owned"
  | "forbidden-mode"
  | "forbidden-path"
  | "update-rejected";

/** Why a handoff could not be classified: a failed run, never a refusal. */
export type AgyHandoffUnknown = "timeout" | "max-buffer" | "spawn-error" | "transport";

/** Outcome of seeding the container clone. */
export type AgySeedCloneResult =
  | { readonly status: "seeded"; readonly head: string }
  | { readonly status: "already-seeded"; readonly head: string }
  | { readonly status: "refused"; readonly reason: AgySeedRefusal }
  | { readonly status: "unknown"; readonly reason: AgyHandoffUnknown };

/** Outcome of fetching the committed branch back. */
export type AgyFetchCommitResult =
  | { readonly status: "fetched"; readonly newHead: string }
  | { readonly status: "nothing-to-fetch" }
  | { readonly status: "refused"; readonly reason: AgyFetchRefusal }
  | { readonly status: "unknown"; readonly reason: AgyHandoffUnknown };

export interface AgyBranchHandoffPort {
  /** Create the container clone at the expected parent, or report it is already there. */
  seedContainerClone(request: AgyBranchHandoffRequest): Promise<AgySeedCloneResult>;
  /** Move the relay's branch from the expected parent to the lane's validated commits. */
  fetchCommitBack(request: AgyBranchHandoffRequest): Promise<AgyFetchCommitResult>;
}
