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

/** A project's shared clone on one host, for a question about all of its lanes. */
export type LaneRepositoryClone = Pick<LaneRepositoryTarget, 'clonePath' | 'repositoryAddress' | 'recordedHost'>;

export interface ListLaneBasesRequest extends LaneRepositoryClone {
  /** The lane folders to look for. A clone keeps no path, only a name made from it. */
  readonly worktreePaths: readonly string[];
}

export interface RemoveStaleReceivesRequest extends LaneRepositoryClone {
  /** Count only. */
  readonly dryRun: boolean;
}

/** The base commit a clone keeps for one lane folder, from the moment it is made until `releaseLaneBase`. */
export interface KeptLaneBase {
  readonly branchName: string;
  readonly baseCommit: string;
  /** Which of the requested folders it is kept for; `null` when for none of them. */
  readonly worktreePath: string | null;
}

export interface CreateLaneRepositoryRequest extends LaneRepositoryTarget {
  /**
   * Full id of the commit the lane's branch starts at, for work that goes on or for a folder that was lost. The clone
   * holds it, and it contains the base commit. Absent: the branch starts at the base commit.
   */
  readonly headCommit?: string;
}

export interface ReceiveLaneCommitRequest extends LaneRepositoryTarget {
  /** Full id of the one commit to receive. */
  readonly commit: string;
}

/** `baseCommit` is the base the lane has had until now. */
export interface ReplaceLaneCommitRequest extends LaneRepositoryTarget {
  /** The run the lane belongs to; the replaced commit is kept as `refs/archive/<runId>.<first 12 characters>`. */
  readonly runId: string;
  /** Full id of the commit the clone's branch is at: the last received one, or the head the lane was made at. */
  readonly replacedCommit: string;
  /** Full id of the commit that takes its place. It need not contain the replaced one. */
  readonly commit: string;
  /** Full id of the base `commit` is built on. The clone holds it. It may be the base the lane has had. */
  readonly newBaseCommit: string;
}

/** What is at a lane's path now. */
export type LaneFolderNow =
  | { readonly outcome: 'missing' }
  | {
      /** The repository the request names, and no other. */
      readonly outcome: 'present';
      /** Full id of the commit the lane is at. */
      readonly head: string;
      /** `null` when no branch is checked out. */
      readonly branch: string | null;
      /** Nothing is changed, staged or added since `head`, and no other repository lies inside. */
      readonly clean: boolean;
    };

export type LaneRepositoryFailure =
  | { readonly outcome: 'refused'; readonly reason: LaneRepositoryRefusal }
  | { readonly outcome: 'unknown'; readonly reason: string };

export type LaneRepositoryRefusal =
  | 'invalid-request'
  | 'clone-config-untrusted'
  | 'outside-worktree-root'
  /** The clone does not hold the base commit. */
  | 'base-missing'
  /** The clone does not hold the commit the lane is to start at. */
  | 'head-missing'
  | 'not-a-commit'
  /** The clone already has the branch, and no head was named. */
  | 'branch-exists'
  /** The clone's branch is not at the commit the caller named. */
  | 'branch-moved'
  /** The archive ref for the replaced commit names something else. It is left as it is. */
  | 'archive-ref-taken'
  /** Another lane folder uses the branch. */
  | 'branch-in-use'
  /** The clone keeps another base commit for this lane folder: it was made for that one, or was moved to it. */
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
  /** The lane folder is still there, or one is being made for it, so its base commit is still needed. */
  | 'lane-still-there'
  /**
   * Nothing is at the lane's path, but a removal that stopped left the folder next to it under a name of its own.
   * `releaseLaneBase` puts it back.
   */
  | 'lane-set-aside'
  /** The folder was no longer as it had been read when its removal looked once more. It is back at its path. */
  | 'lane-changed'
  /** Nothing is at the lane's path. */
  | 'lane-folder-missing'
  /** The lane's settings could make git run something, name another repository, or hide new files. */
  | 'lane-config-untrusted'
  /** The lane is at another commit than the caller named. */
  | 'lane-head-moved'
  /** The clone's branch is not at the lane's head. */
  | 'lane-not-received'
  /** The folder holds commits under another name, or another repository, that the clone does not have. */
  | 'lane-holds-other-work';

export interface LaneRepositoryPort {
  /**
   * Make the lane's repository. It appears at its path complete or not at all, so a call can be repeated after a
   * crash. The clone gains one ref that keeps the base commit; `releaseLaneBase` removes it.
   *
   * With `headCommit` the clone's branch is made at that commit in the same step, or must be exactly there. The caller
   * records that commit as the last received one: the next result has to contain it.
   *
   * The lane gets the clone's local ignore list (`info/exclude`) as it is at this moment. Lines that the clone's list
   * gets later do not reach the lane, and the lane stays a known folder. Once a line of the lane's list is gone from
   * the clone's list, the folder is answered with `lane-config-untrusted`.
   */
  createLaneRepository(
    request: CreateLaneRepositoryRequest,
  ): Promise<{ readonly outcome: 'created' | 'already-created' } | LaneRepositoryFailure>;

  /** What is at the lane's path. Changes nothing. Anything but the repository the request names is refused. */
  readLaneFolder(request: LaneRepositoryTarget): Promise<LaneFolderNow | LaneRepositoryFailure>;

  /** Receive one commit of the lane into the clone, under the lane's branch. The lane folder is not trusted. */
  receiveLaneCommit(
    request: ReceiveLaneCommitRequest,
  ): Promise<{ readonly outcome: 'received' | 'already-received' } | LaneRepositoryFailure>;

  /**
   * Receive a commit of the lane in place of the last received one, for a branch that was rebuilt. The new commit
   * passes the same checks as any other, on the new base. Then the replaced commit is kept under its archive ref, and
   * then the branch and the kept base commit move together, only from exactly the named commits.
   *
   * What the caller writes into the attempt record, and when:
   *  1. Before the call: the intent, that is `replacedCommit`, `commit` and `newBaseCommit`, next to the unchanged base
   *     commit and last received commit.
   *  2. After `replaced` or `already-replaced`, in one write: the base commit becomes `newBaseCommit`, the last received
   *     commit becomes `commit`, and the intent is removed. Later calls name the new base commit.
   *
   * A record that still has the intent after a crash means the call may or may not have moved the branch. The caller
   * repeats it with the same values: `already-replaced` when it had, otherwise it is done now. After any `unknown` it
   * does the same. A `refused` moved nothing; at most the archive ref was written, which a repeated call uses again.
   * Without the intent, `base-differs` from `receiveLaneCommit` is the sign of a move that the record does not have.
   */
  replaceLaneCommit(
    request: ReplaceLaneCommitRequest,
  ): Promise<{ readonly outcome: 'replaced' | 'already-replaced'; readonly archiveRef: string } | LaneRepositoryFailure>;

  /**
   * The step before the lane folder is removed: the clone's branch names the lane's head, `commit`, and nothing the
   * lane keeps under another name is missing from the clone, what it fetched from elsewhere included. Receives the head when the clone does not have it; a
   * lane without a commit gets its branch at the base commit. Uncommitted files are not looked at. Can be repeated.
   */
  secureLaneWork(request: ReceiveLaneCommitRequest): Promise<{ readonly outcome: 'secured' } | LaneRepositoryFailure>;

  /**
   * Once the lane folder is gone, remove what stopped calls left beside it, then the ref that keeps the base commit.
   *
   * A folder that a stopped removal only set aside is not gone: it is put back to the lane's path, and the answer is
   * `lane-still-there`. When that fails the answer is unknown with the reason `lane-set-aside:<name>`: nothing was
   * deleted, and the folder is next to the lane's path under that name, unless it never left the path. A removal that cannot put it back answers the same.
   */
  releaseLaneBase(
    request: LaneRepositoryTarget,
  ): Promise<{ readonly outcome: 'released' | 'already-released' } | LaneRepositoryFailure>;

  /** Every base commit the clone keeps for a lane folder. Changes nothing and looks at no lane folder. */
  listLaneBases(
    request: ListLaneBasesRequest,
  ): Promise<{ readonly outcome: 'listed'; readonly bases: readonly KeptLaneBase[] } | LaneRepositoryFailure>;

  /**
   * Remove the folders that a receive made in the clone's git folder and never came back to delete. The clock of one
   * starts at the last entry the receive made in it; it runs for longer than all steps of a receive may take together.
   */
  removeStaleReceives(
    request: RemoveStaleReceivesRequest,
  ): Promise<{ readonly outcome: 'removed'; readonly count: number } | LaneRepositoryFailure>;
}
