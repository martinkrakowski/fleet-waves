/**
 * GCPARK1c: the one place the conductor and the fix-round composition build
 * GCPARK1b's `worktreeRecreate` dependencies, so the two cannot drift.
 *
 * Blocking budget: a recreate pass makes at most a dozen bounded calls and one
 * long one, the dependency install (`WORKTREE_INSTALL_TIMEOUT_MS`). The use
 * case's per-call deadline is therefore set ABOVE the install budget
 * (`WORKTREE_RECREATE_CALL_TIMEOUT_MS`); at its 15 s default a slow install
 * would be reported as a timeout after the intent entry was journalled, and
 * every retry would then refuse. The pass blocks for the install time plus the
 * short git calls (each at most a minute), nothing more.
 */

import { types } from 'node:util';
import {
  WORKTREE_RECREATE_CALL_TIMEOUT_MS,
  WorktreeRecreateWorkspace,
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
    workspace: new WorktreeRecreateWorkspace({ executorForRecordedHost: input.executorForRecordedHost }),
    isProxy: types.isProxy,
    storeCallTimeoutMs: WORKTREE_RECREATE_CALL_TIMEOUT_MS,
  };
}
