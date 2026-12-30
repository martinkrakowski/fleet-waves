/**
 * GCPARK1c: the one place the conductor and the fix-round composition build
 * GCPARK1b's `worktreeRecreate` dependencies, so the two cannot drift.
 *
 * Two deadlines, on purpose. Journal and repository reads and writes keep the
 * use case's short default (15 s), so a hanging store call holds a pass for
 * seconds, not minutes. Only the workspace calls (containment, ref read,
 * create, patch, install) get the long ceiling
 * (`WORKTREE_RECREATE_CALL_TIMEOUT_MS`, above the install method's 750 s of
 * pre-checks plus install), because a slow install reported as a timeout after
 * the intent entry was journalled would make every retry refuse. That ceiling
 * is per workspace call, not a pass-wide budget: a pass makes at most six
 * workspace calls (some more for a lane folder with a repository of its own), and the real bound on each is the command timeouts inside
 * the adapter (30, 60 and 600 s), which the executor enforces.
 */

import { types } from 'node:util';
import {
  LaneRepositoryAdapter,
  WORKTREE_RECREATE_CALL_TIMEOUT_MS,
  WorktreeRecreateAdapter,
  type ExecutorForRecordedHostResult,
  type AttemptRunnerRecord,
  type ResumeRecreateDependencies,
} from '@fleet/work-execution';

export type WorktreeRecreateInput = Pick<
  ResumeRecreateDependencies,
  'executionJournal' | 'attemptRepo' | 'workOrderRepo' | 'profileRead'
> & {
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
};

export function buildWorktreeRecreate(input: WorktreeRecreateInput): ResumeRecreateDependencies {
  return {
    executionJournal: input.executionJournal,
    attemptRepo: input.attemptRepo,
    ...(input.workOrderRepo !== undefined ? { workOrderRepo: input.workOrderRepo } : {}),
    ...(input.profileRead !== undefined ? { profileRead: input.profileRead } : {}),
    workspace: new WorktreeRecreateAdapter({ executorForRecordedHost: input.executorForRecordedHost }),
    laneRepository: new LaneRepositoryAdapter({ executorForRecordedHost: input.executorForRecordedHost }),
    isProxy: types.isProxy,
    workspaceCallTimeoutMs: WORKTREE_RECREATE_CALL_TIMEOUT_MS,
  };
}
