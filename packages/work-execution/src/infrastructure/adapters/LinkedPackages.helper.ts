import { isAbsolute } from 'node:path';

import type { CommandRunOptions } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/**
 * The installed packages of a worktree that are only links to a folder outside it. Such a folder can change under a
 * check, and a check in a closed view does not see it at all, so the packages do not count as installed.
 */

const READ_TIMEOUT_MS = 60_000;
const REMOVE_TIMEOUT_MS = 120_000;
/** The removal ends itself on its host before the caller gives up, so a removal that was given up is over. */
const REMOVE_HOST_LIMIT = ['timeout', '-k', '5', '100'] as const;

/** How many folders down from the worktree the packages are looked for, and removed. */
const DEPTH = 5;

/**
 * Prints where every link among the packages leads, each group after the worktree's own resolved path: a `node_modules`
 * that is a link, its direct entries (the state file is one), and the entries of a scope or of `.bin`. `find -H`
 * follows only the worktree path itself, and `realpath -m` also answers for a link that leads nowhere.
 */
function linkTargetsArgv(worktreePath: string): string[] {
  return [
    'find', '-H', worktreePath, '-maxdepth', String(DEPTH),
    '-name', '.git', '-prune',
    '-o', '-type', 'l', '(', '-name', 'node_modules', '-o', '-path', '*/node_modules/*', ')',
    '-exec', 'realpath', '-mz', '--', worktreePath, '{}', '+',
    '-o', '-path', '*/node_modules/[!@.]*', '-prune',
    '-o', '-path', '*/node_modules/[@.]*/*', '-prune',
  ];
}

/** Why the packages were not repaired. The same end at two gates in a row stops the run for a person. */
export const PACKAGE_REFUSALS = {
  'odd-path': 'packages link out of the worktree, and its path is not its real path or not a checkout',
  'tracked-files': 'packages link out of the worktree, and git tracks files in node_modules',
  'not-removable': 'packages link out of the worktree, and node_modules could not be removed',
  'no-answer': 'packages link out of the worktree, and their removal gave no answer in time',
  'links-again': 'packages link out of the worktree again after an install',
} as const;
export type PackageRefusal = keyof typeof PACKAGE_REFUSALS;

/**
 * Removes the `node_modules` folders and prints how that ended. The folder entered must be the worktree itself, not a
 * link to one. `-execdir` removes each by its name from inside its parent, and `rm` takes a link away without touching
 * what it leads to. The state file goes first: a removal that is cut off then never leaves a tree that looks installed.
 */
const REMOVE_SCRIPT =
  '{ cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] && [ -e .git ] && [ -f package.json ] && [ -f yarn.lock ]; } || ' +
  '{ echo odd-path; exit 0; }; ' +
  "find . -mindepth 2 -maxdepth 2 -path ./node_modules/.yarn-state.yml -execdir rm -f -- '{}' + && " +
  `find . -maxdepth ${String(DEPTH)} -name .git -prune -o -name node_modules -prune -execdir rm -rf -- '{}' + && ` +
  'echo removed || echo not-removable';

/** Runs one command on the host of the worktree and returns what it printed, or null when it did not succeed. */
export type HostRead = (argv: readonly string[], options: CommandRunOptions) => Promise<string | null>;

/** `outside` when a link among the packages leads out of the worktree; `unknown` when that could not be read. */
export async function readPackageLinks(
  host: HostRead,
  worktreePath: string,
): Promise<'inside' | 'outside' | 'unknown'> {
  try {
    const output = await host(linkTargetsArgv(worktreePath), { cwd: worktreePath, timeoutMs: READ_TIMEOUT_MS });
    if (output === null) {
      return 'unknown';
    }
    if (output === '') {
      return 'inside';
    }
    const [root = '', ...targets] = output.split('\0');
    if (!isAbsolute(root) || root === '/' || targets.pop() !== '') {
      return 'unknown';
    }
    return targets.every((target) => target === root || target.startsWith(`${root}/`)) ? 'inside' : 'outside';
  } catch {
    return 'unknown';
  }
}

/**
 * Removes the worktree's `node_modules` folders, never what a link leads to. `trackedFiles` lists what git tracks in
 * them: with any such file, or without a clear answer, nothing is removed. `no-answer` may pass: the next gate tries once
 * more, and only the same end there stops the run.
 */
export async function removeLinkedPackages(
  host: HostRead,
  worktreePath: string,
  trackedFiles: (pathspecs: readonly string[]) => Promise<string | null>,
): Promise<'removed' | PackageRefusal> {
  try {
    const tracked = await trackedFiles([':(glob)**/node_modules', ':(glob)**/node_modules/**']);
    if (tracked === null) {
      return 'no-answer';
    }
    if (tracked !== '') {
      return 'tracked-files';
    }
    const answer = await host([...REMOVE_HOST_LIMIT, 'sh', '-c', REMOVE_SCRIPT, 'fleet-remove-packages', worktreePath], {
      cwd: worktreePath,
      timeoutMs: REMOVE_TIMEOUT_MS,
    });
    const end = answer?.trim();
    return end === 'removed' || end === 'odd-path' || end === 'not-removable' ? end : 'no-answer';
  } catch {
    return 'no-answer';
  }
}
