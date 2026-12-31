// @generated outbound contract scaffold — refined for lane CO27.
/**
 * LaneEditSavePort: on the recorded host, write a worktree's tracked and
 * untracked changes (ignored paths excluded) as one commit object on a save
 * ref under `refs/fleet/saved/` in the lane's clone, without touching the
 * index, the working tree, the branch or any remote, and read back the ref's
 * tree digest beside the worktree's. An existing save ref with the same tree
 * is already saved and one with another tree is refused; an unreadable tree or
 * no recorded host is refused, never a guess. It pushes nothing to a remote and
 * holds no credential; results carry ids, codes and digests only.
 *
 * With `laneRepository` the lane folder is a git repository of its own. The tree
 * and the commit are made there, and the clone receives the commit under the save
 * ref with the checks of every other commit of such a lane. The answer is `saved`
 * only for a commit read back in the clone. `proveLaneRepository` is the question to ask before anything else reads the
 * folder of such a lane.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { LaneRepositoryTarget } from './LaneRepositoryPort.out-port.js';

export type LaneEditSaveRefusalCode =
  | 'invalid-request'
  | 'no-recorded-host'
  | 'host-not-routable'
  | 'unreadable-tree'
  /** The folder is no worktree of the clone, or not the lane repository the request names. */
  | 'worktree-not-in-clone'
  /** The clone refused the commit of a lane repository, for example because it is too large or not on its base. */
  | 'lane-commit-refused'
  | 'save-ref-conflict'
  | 'save-ref-invalid'
  | 'digest-mismatch';

export interface LaneEditSaveRequest {
  readonly recordedHost: AttemptRunnerRecord | null;
  /** Absolute path of the lane clone on that host. */
  readonly clonePath: string;
  /** Absolute path of the lane worktree on that host. */
  readonly worktreePath: string;
  /** `refs/fleet/saved/<name>`. */
  readonly saveRef: string;
  /** Fixed text: no path, no secret-shaped text. */
  readonly commitMessage: string;
  /** The lane as its attempt's record names it, when that says the folder is a repository of its own. */
  readonly laneRepository?: LaneRepositoryTarget;
}

export type LaneEditSaveResult =
  | {
      readonly outcome: 'saved';
      readonly saveRef: string;
      readonly commitId: string;
      readonly treeDigest: string;
      readonly worktreeTreeDigest: string;
    }
  | {
      readonly outcome: 'already-saved';
      readonly saveRef: string;
      readonly commitId: string;
      readonly treeDigest: string;
      readonly worktreeTreeDigest: string;
    }
  | { readonly outcome: 'refused'; readonly reason: LaneEditSaveRefusalCode }
  /** Transport failure or timeout; the save may or may not have happened. */
  | { readonly outcome: 'unknown'; readonly reason: string };

/** The lane folder and the record it has to match. */
export type LaneRepositoryProofRequest =
  Pick<LaneEditSaveRequest, 'recordedHost' | 'clonePath' | 'worktreePath'> & { readonly laneRepository: LaneRepositoryTarget };

export type LaneRepositoryProofResult = { readonly outcome: 'proved' } | Exclude<LaneEditSaveResult, { readonly saveRef: string }>;

export interface LaneEditSavePort {
  /** Whether the folder is exactly the lane repository the request names. Changes nothing. */
  proveLaneRepository(request: LaneRepositoryProofRequest): Promise<LaneRepositoryProofResult>;

  saveLaneEdits(request: LaneEditSaveRequest): Promise<LaneEditSaveResult>;
}
