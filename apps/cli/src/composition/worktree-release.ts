/**
 * GCPARK1d: builds `ReleaseParkedWorktreesUseCase` from the conductor's stores,
 * the workspace adapter and the remote adapter. The use case is built here and
 * exposed on the runtime, but nothing runs it unless the operator invokes
 * `conductor worktrees release --yes`.
 *
 * One deadline serves every call of a release, including the push and the
 * archive, so it sits above the longest of them (the adapter's push timeout is
 * 120 s): 150 s. A hanging store read therefore holds one run's release for up
 * to 150 s, bounded by the sweep's release cap (8 runs by default).
 */

import { types } from 'node:util';
import {
  ParkedWorktreeRemoteAdapter,
  ReleaseParkedWorktreesUseCase,
  type AttemptRunnerRecord,
  type ExecutorForRecordedHostResult,
  type ProjectProfileReadPort,
  type ReleaseParkedWorktreesDependencies,
} from '@fleet/work-execution';

/** The per-call deadline of a release: above the push's own 120 s command timeout. */
export const WORKTREE_RELEASE_CALL_TIMEOUT_MS = 150_000;

export type WorktreeReleaseInput = Pick<
  ReleaseParkedWorktreesDependencies,
  'runRepo' | 'runJournal' | 'attemptRepo' | 'workOrderRepo' | 'executionJournal' | 'workspace'
> & {
  /** Required here: the remote adapter binds every push and read to the project's recorded clone. */
  readonly profileRead: ProjectProfileReadPort;
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
};

export function buildWorktreeRelease(input: WorktreeReleaseInput): ReleaseParkedWorktreesUseCase {
  return new ReleaseParkedWorktreesUseCase({
    runRepo: input.runRepo,
    runJournal: input.runJournal,
    attemptRepo: input.attemptRepo,
    workOrderRepo: input.workOrderRepo,
    executionJournal: input.executionJournal,
    profileRead: input.profileRead,
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
    remote: new ParkedWorktreeRemoteAdapter({
      executorForRecordedHost: input.executorForRecordedHost,
      profileRead: input.profileRead,
    }),
    // No installation policy switches a lane archive on yet.
    laneArchive: null,
    isProxy: types.isProxy,
    storeCallTimeoutMs: WORKTREE_RELEASE_CALL_TIMEOUT_MS,
  });
}
