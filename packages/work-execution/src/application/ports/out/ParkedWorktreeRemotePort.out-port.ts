/**
 * ParkedWorktreeRemotePort (GCPARK1d): the remote side of releasing a parked
 * worktree: push one commit to the run branch (never forced, never a protected
 * branch) and read the remote branch back. Both methods are optional so an
 * adapter without them makes every release refuse `not-configured`; every
 * answer is typed and `unknown` is never treated as success.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

export interface ParkedWorktreeRemotePort {
  /** Push `headSha` to `refs/heads/<branchName>`; a fast-forward or no-op only, never a force. */
  pushBranch?(request: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
    readonly headSha: string;
    readonly branchName: string;
    /** The profile's default branch (never pushed to), when it declares one. */
    readonly defaultBranch?: string | null;
    /** The run's project: the adapter accepts only that project's recorded clone for the host. */
    readonly projectId: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<
    | { readonly outcome: 'pushed' }
    | { readonly outcome: 'refused'; readonly reason: string }
    | { readonly outcome: 'unknown'; readonly reason: string }
  >;
  /** `git ls-remote origin refs/heads/<branchName>`: the remote head, or null when the branch is absent. */
  readRemoteBranchHead?(request: {
    readonly repositoryRoot: string;
    readonly branchName: string;
    /** The run's project: the adapter accepts only that project's recorded clone for the host. */
    readonly projectId: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<
    | { readonly outcome: 'read'; readonly headSha: string | null }
    | { readonly outcome: 'unknown'; readonly reason: string }
  >;
}
