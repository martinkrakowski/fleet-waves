/**
 * What a clone keeps for lane repositories, read from the clone alone: the base commits of its lanes, and the folders a
 * receive works in. No lane folder is looked at and no git runs in one.
 */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { KeptLaneBase, LaneRepositoryClone } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import {
  LANE_BASE_REFS,
  LANE_LEFTOVER_MINUTES,
  laneKey,
  notKnown,
  pathIsFree,
  readCloneFolders,
  readRefs,
  requireTrustedClone,
  succeed,
} from './LaneRepositoryGit.helper.js';

const DELETE_TIMEOUT_MS = 300_000;
/** The end of the name of a ref that keeps a base: the branch, and the name made from the folder's path. */
const KEPT_BASE = /^\/(.+)\/([0-9a-f]{32})$/;
/** The names `receiveLaneCommit` gives its folders: the lane's key and a random id. */
const RECEIVE_FOLDER = String.raw`.*/[0-9a-f]{32}-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}`;

export async function listLaneBases(
  executor: CommandExecutorPort,
  clone: LaneRepositoryClone,
  worktreePaths: readonly string[],
): Promise<{ readonly outcome: 'listed'; readonly bases: readonly KeptLaneBase[] }> {
  await requireTrustedClone(executor, clone);
  const paths = new Map(worktreePaths.map((path) => [laneKey(path), path]));
  const refs = await readRefs(executor, clone.clonePath, [`${LANE_BASE_REFS}/`], 'lane-bases');
  const bases = [...refs].map(([ref, baseCommit]): KeptLaneBase => {
    const [, branchName, key] = KEPT_BASE.exec(ref.slice(LANE_BASE_REFS.length)) ?? [];
    if (branchName === undefined || key === undefined) {
      throw notKnown('lane-bases-failed');
    }
    return { branchName, baseCommit, worktreePath: paths.get(key) ?? null };
  });
  return { outcome: 'listed', bases };
}

/**
 * A receive makes its folder, fills it within a few limited steps and deletes it. The clock starts at the last entry it
 * made in the folder, so one that is still at work is never old enough.
 */
export async function removeStaleReceives(
  executor: CommandExecutorPort,
  clone: LaneRepositoryClone,
  dryRun: boolean,
): Promise<{ readonly outcome: 'removed'; readonly count: number }> {
  await requireTrustedClone(executor, clone);
  const folder = `${(await readCloneFolders(executor, clone.clonePath)).gitDir}/fleet-incoming`;
  if (await pathIsFree(executor, folder)) {
    return { outcome: 'removed', count: 0 };
  }
  const listed = await succeed(
    executor,
    [
      'find', folder, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-regextype', 'posix-extended', '-regex', RECEIVE_FOLDER,
      '-mmin', `+${LANE_LEFTOVER_MINUTES}`, '-print', ...(dryRun ? [] : ['-exec', 'rm', '-rf', '--one-file-system', '--', '{}', '+']),
    ],
    'stale-receives',
    { timeoutMs: DELETE_TIMEOUT_MS },
  );
  return { outcome: 'removed', count: listed.split('\n').filter((line) => line !== '').length };
}
