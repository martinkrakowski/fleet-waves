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
  LaneArchiveAdapter,
  LaneRepositoryAdapter,
  ParkedWorktreeRemoteAdapter,
  ReleaseParkedWorktreesUseCase,
  WorktreeRecreateAdapter,
  type AttemptRunnerRecord,
  type ExecutorForRecordedHostResult,
  type LaneArchivePort,
  type ParkedWorktreeRemotePort,
  type ProjectProfileReadPort,
  type ReleaseParkedWorktreesDependencies,
} from '@fleet/work-execution';

/** The per-call deadline of a release: above the push's own 120 s command timeout. */
export const WORKTREE_RELEASE_CALL_TIMEOUT_MS = 150_000;

export type WorktreeReleaseInput = Pick<
  ReleaseParkedWorktreesDependencies,
  'runRepo' | 'runJournal' | 'attemptRepo' | 'workOrderRepo' | 'executionJournal' | 'workspace' | 'laneArchive'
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
    // Null is the policy's explicit "no lane archive".
    laneArchive: input.laneArchive,
    laneRepository: new LaneRepositoryAdapter({ executorForRecordedHost: input.executorForRecordedHost }),
    // Wired with or without an archive: a release that stops after taking edits out puts them back.
    savedEdits: new WorktreeRecreateAdapter({ executorForRecordedHost: input.executorForRecordedHost }),
    isProxy: types.isProxy,
    storeCallTimeoutMs: WORKTREE_RELEASE_CALL_TIMEOUT_MS,
  });
}

/** The remote tip of a run branch, read only: the adapter's push is not handed out. */
export type RemoteBranchHeadRead = NonNullable<ParkedWorktreeRemotePort['readRemoteBranchHead']>;

export function buildRemoteBranchHeadRead(
  input: Pick<WorktreeReleaseInput, 'executorForRecordedHost' | 'profileRead'>,
): RemoteBranchHeadRead {
  const remote = new ParkedWorktreeRemoteAdapter(input);
  return (request) => remote.readRemoteBranchHead(request);
}

/** The lane archive the policy switches on (`policy.conductor.reaper.archive.lanes`), or null when it is off. */
export function buildLaneArchive(
  lanes: { readonly root: string } | undefined,
  options: Omit<ConstructorParameters<typeof LaneArchiveAdapter>[0], 'archiveRoot'>,
): Required<LaneArchivePort> | null {
  return lanes === undefined ? null : new LaneArchiveAdapter({ ...options, archiveRoot: lanes.root });
}
