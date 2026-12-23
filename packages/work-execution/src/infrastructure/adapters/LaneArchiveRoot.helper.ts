// Where the lane archive may lie on a host. The policy judges the paths it knows as text; this judges them on the
// host itself, with every link resolved, before anything is written.

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { resolvePhysicalPath } from './ResolvePhysicalPath.helper.js';

/** The executing user's home folder, links resolved; an empty HOME is an error, never the current folder. */
const HOME_ARGV: readonly string[] = ['sh', '-c', '[ -n "$HOME" ] && cd -- "$HOME" && pwd -P'];

/**
 * `unsafe` when the archive root is or contains the home folder or one of `folders` (the clone, the worktree root).
 * A root INSIDE one of `folders` is the bundle check's answer, and a linked root is refused once it exists, so the
 * path as given is the physical one here. `unknown` when the host does not name every folder.
 */
export async function judgeLaneArchiveRoot(
  executor: CommandExecutorPort,
  archiveRoot: string,
  folders: readonly string[],
  timeoutMs: number,
): Promise<'safe' | 'unsafe' | 'unknown'> {
  const home = await executor.run([...HOME_ARGV], { timeoutMs });
  const homePath = home.exitCode === 0 && home.error === undefined ? home.stdout.trim() : '';
  const physical = await Promise.all(folders.map((folder) => resolvePhysicalPath(executor, folder, timeoutMs)));
  const known = [homePath, ...physical];
  if (known.some((path) => path === null || !path.startsWith('/'))) {
    return 'unknown';
  }
  const root = archiveRoot === '/' ? '/' : `${archiveRoot}/`;
  return known.some((path) => `${path}/`.startsWith(root)) ? 'unsafe' : 'safe';
}
