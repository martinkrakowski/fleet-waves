/**
 * LaneRepositoryPort: a lane works in a git repository of its own, in its own
 * folder, and borrows the existing history from the project's shared clone.
 * When the lane has a result, exactly one commit is received into the clone.
 *
 * Every answer is typed: `refused` names what was found, `unknown` means a read
 * or a write gave no usable answer and is never a success. No method throws.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

/** Which lane, on which host. */
export interface LaneRepositoryTarget {
  /** The project's shared clone (absolute, normalised). */
  readonly clonePath: string;
  /** The folder every lane folder of the project lies in. */
  readonly worktreeRoot: string;
  /** The lane's own folder: below `worktreeRoot`, outside the clone. Its parent must exist. */
  readonly worktreePath: string;
  /** Short branch name; `refs/heads/<branchName>` in both repositories. */
  readonly branchName: string;
  /** Full id of the commit the lane starts from. */
  readonly baseCommit: string;
  /** The project's repository address. The clone's `origin` must name it, and it becomes the lane's `origin`. */
  readonly repositoryAddress: string;
  readonly recordedHost: AttemptRunnerRecord;
}

export interface ReceiveLaneCommitRequest extends LaneRepositoryTarget {
  /** Full id of the one commit to receive. */
  readonly commit: string;
}

export type LaneRepositoryFailure =
  | { readonly outcome: 'refused'; readonly reason: LaneRepositoryRefusal }
  | { readonly outcome: 'unknown'; readonly reason: string };

export type LaneRepositoryRefusal =
  | 'invalid-request'
  | 'clone-config-untrusted'
  | 'outside-worktree-root'
  /** The clone does not hold the base commit. */
  | 'base-missing'
  | 'not-a-commit'
  /** The clone already has the branch. */
  | 'branch-exists'
  /** Another lane folder uses the branch. */
  | 'branch-in-use'
  /** This lane folder was made for another base commit. */
  | 'base-differs'
  /** Something else, or a lane that has already worked, is at the path. It is left as it is. */
  | 'path-exists-other'
  /** No lane repository was made at this path from this clone. */
  | 'lane-not-known'
  /** The lane's `.git` is not a plain folder with plain files in it. */
  | 'not-a-lane-repository'
  | 'too-large'
  /** The lane's own objects do not hold the commit. */
  | 'commit-missing'
  /** The commit is the base commit itself. */
  | 'no-new-commit'
  | 'not-on-base'
  /** An earlier result of the lane is not part of the commit's history. */
  | 'not-a-fast-forward'
  /** Objects the commit needs are in neither repository. */
  | 'incomplete'
  /** The object checks of the receiving side failed. */
  | 'objects-refused'
  /** The clone did not move the branch, for example because it is checked out there. */
  | 'branch-not-updated'
  /** The lane folder is still there, so its base commit is still needed. */
  | 'lane-still-there';

export interface LaneRepositoryPort {
  /**
   * Make the lane's repository. It appears at its path complete or not at all, so a call can be repeated after a
   * crash. The clone gains one ref that keeps the base commit; `releaseLaneBase` removes it.
   */
  createLaneRepository(
    request: LaneRepositoryTarget,
  ): Promise<{ readonly outcome: 'created' | 'already-created' } | LaneRepositoryFailure>;

  /** Receive one commit of the lane into the clone, under the lane's branch. The lane folder is not trusted. */
  receiveLaneCommit(
    request: ReceiveLaneCommitRequest,
  ): Promise<{ readonly outcome: 'received' | 'already-received' } | LaneRepositoryFailure>;

  /** Remove the ref that keeps the base commit, once the lane folder is gone. */
  releaseLaneBase(
    request: LaneRepositoryTarget,
  ): Promise<{ readonly outcome: 'released' | 'already-released' } | LaneRepositoryFailure>;
}
