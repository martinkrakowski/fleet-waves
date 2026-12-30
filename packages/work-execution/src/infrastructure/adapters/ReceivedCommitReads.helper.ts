/**
 * Where a lane's committed work is read: a lane that works in a repository of its own is read in the project's clone,
 * and only at a commit the clone has received from it. A worktree lane is not handled here; it is read in its folder.
 *
 * The form, the received commit and the host come from the attempt record and the clone's path from the project's
 * profile, by the rule the receive step uses. Nothing is asked of the lane's folder.
 */

import { posix } from 'node:path';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ProjectProfileReadPort } from '../../application/ports/out/ProjectProfileReadPort.out-port.js';
import { laneFolderFormOf, type AttemptRecord, type AttemptRunnerRecord } from '../../domain/execution-records.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { isCleanAbsolutePath } from './WorktreeRecreateAdapter.adapter.js';

/** The commit is not the received head of the record: nothing was read, here or anywhere else. */
export class LaneCommitNotReceivedError extends Error {
  override readonly name = 'LaneCommitNotReceivedError';
  constructor() {
    super('The clone has not received this commit from the lane');
  }
}

/** The path of the clone that receives the attempt's commits, or null when it is not known. */
export type LaneClonePathOf = (attempt: AttemptRecord) => Promise<string | null>;

export interface ReceivedCommitSource {
  listAllAttempts(): Promise<readonly AttemptRecord[]>;
  readonly clonePathOf: LaneClonePathOf;
}

/** The clone recorded in the project's profile under the attempt's own host name; no other host's clone stands in. */
export function laneClonePathFromProfile(deps: {
  readonly findWorkOrderById: (id: string) => Promise<{ readonly projectId: string } | null>;
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
}): LaneClonePathOf {
  return async (attempt) => {
    const hostName = attempt.runner?.hostName;
    const workOrder = typeof hostName === 'string' ? await deps.findWorkOrderById(attempt.workOrderId) : null;
    if (typeof hostName !== 'string' || workOrder === null) {
      return null;
    }
    const clones = (await deps.profileRead.readProjectProfile(workOrder.projectId))?.clones ?? {};
    return Object.hasOwn(clones, hostName) ? (clones[hostName]?.path ?? null) : null;
  };
}

function hasReceived(attempt: AttemptRecord, commit: string): boolean {
  return attempt.laneFolder?.form === 'own' && attempt.laneFolder.receivedHead === commit;
}

/** The clone's path for a commit received from this attempt's own repository. Throws when there is none. */
export async function cloneWithReceivedCommit(
  attempt: AttemptRecord, commit: string, clonePathOf: LaneClonePathOf | undefined,
): Promise<string> {
  if (!hasReceived(attempt, commit)) {
    throw new LaneCommitNotReceivedError();
  }
  const clonePath = await clonePathOf?.(attempt);
  if (!isCleanAbsolutePath(clonePath)) {
    throw new Error('The clone of the lane is not known');
  }
  return clonePath;
}

/**
 * The same for a caller that names a folder and no attempt; null when no record says that the folder is a repository of
 * its own. The rounds of one lane share the folder and each keeps the head received from it, so any of them can match.
 */
export async function cloneForLaneFolder(
  source: ReceivedCommitSource, worktreePath: string, recordedHost: AttemptRunnerRecord | null | undefined, commit: string,
): Promise<string | null> {
  const folderOf = (path: string): string => posix.normalize(path).replace(/\/+$/, '');
  const folder = folderOf(worktreePath);
  const hostName = recordedHost?.hostName ?? null;
  const own = (await source.listAllAttempts()).filter((attempt) => {
    const attemptHost = attempt.runner?.hostName ?? null;
    return (
      laneFolderFormOf(attempt) === 'own' &&
      folderOf(attempt.worktreePath) === folder &&
      (hostName === null || attemptHost === null || hostName === attemptHost)
    );
  });
  const [first] = own;
  return first === undefined
    ? null
    : cloneWithReceivedCommit(own.find((attempt) => hasReceived(attempt, commit)) ?? first, commit, source.clonePathOf);
}

/** Throws unless the clone's own configuration can be read and holds nothing that could make git run or reach something. */
export async function assertCloneReadable(executor: CommandExecutorPort, clonePath: string, timeoutMs: number): Promise<void> {
  if ((await checkCloneConfigTrusted(executor, clonePath, timeoutMs)).outcome !== 'trusted') {
    throw new Error('The configuration of the clone is not trusted or could not be read');
  }
}

/**
 * One read of a received commit in the clone, with the pins every other call on a clone has. The commit's own
 * attributes apply, as they do in a lane's folder: whatever the clone has checked out must not change the answer.
 */
export async function runGitInClone(
  executor: CommandExecutorPort,
  clonePath: string,
  commit: string,
  gitArgs: readonly string[],
  options: CommandRunOptions & { readonly timeoutMs: number },
): Promise<CommandRunResult> {
  await assertCloneReadable(executor, clonePath, options.timeoutMs);
  return executor.run(['env', `GIT_ATTR_SOURCE=${commit}`, ...pinnedLocalGitArgv(clonePath, gitArgs)], options);
}
