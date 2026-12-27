// Whether something stands where `git reset --hard` would write a committed path, asked of HEAD and not only of the
// index, on the host the reset runs on.

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { pinnedLocalGitArgv } from './GitClonePinning.helper.js';

/** `covered`: at least one committed path is covered. `unknown`: the question got no answer. */
export type CommittedPathCover = 'none' | 'covered' | 'unknown';

const TIMEOUT_MS = 60 * 1000;
const FOLDER_MODE = '040000';
/** A `git ls-tree` record of a submodule, which is a folder by right. */
const SUBMODULE_MODE = '160000';

/**
 * Reads NUL-separated records on stdin, `t/<path>` for a committed folder and `f/<path>` for a committed file or link,
 * and prints `covered`, never a path. A `t` path is covered when it is a link, is something other than a folder, or is a
 * folder with a `.git` of its own. An `f` path is covered when it is a folder and not a link. The worktree is a parameter
 * and the paths are data: neither is script text.
 */
const PROBE_ARGV = (worktreePath: string): string[] => [
  'sh',
  '-c',
  'cd -- "$1" && exec xargs -0 sh -c \'for r do p=./${r#?/}; case $r in ' +
    't/*) if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; } || [ -e "$p/.git" ]; then echo covered; exit 0; fi;; ' +
    '*) if [ -d "$p" ] && [ ! -L "$p" ]; then echo covered; exit 0; fi;; ' +
    'esac; done\' fleet-covered',
  'fleet-covered',
  worktreePath,
];

/** The NUL-separated records of one git listing; null when git does not answer it. */
async function readRecords(
  executor: CommandExecutorPort,
  worktreePath: string,
  args: readonly string[],
): Promise<string[] | null> {
  const run = await executor.run(pinnedLocalGitArgv(worktreePath, args), { timeoutMs: TIMEOUT_MS });
  if (run.exitCode !== 0 || run.error !== undefined) {
    return null;
  }
  return run.stdout.split('\0').filter((record) => record !== '');
}

/**
 * The probe's records for one `ls-tree` record. A committed folder that the index holds as one entry (a repository or a
 * file staged in its place) is asked about as a file too.
 */
function probeRecords(treeRecord: string, indexPaths: ReadonlySet<string>): string[] {
  const mode = treeRecord.slice(0, treeRecord.indexOf(' '));
  const entry = treeRecord.slice(treeRecord.indexOf('\t') + 1);
  if (mode === SUBMODULE_MODE) {
    return [];
  }
  if (mode !== FOLDER_MODE) {
    return [`f/${entry}`];
  }
  return indexPaths.has(entry) ? [`t/${entry}`, `f/${entry}`] : [`t/${entry}`];
}

export async function readCommittedPathCover(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<CommittedPathCover> {
  const committed = await readRecords(executor, worktreePath, ['ls-tree', '-r', '-t', '-z', 'HEAD']);
  const indexed = await readRecords(executor, worktreePath, ['ls-files', '--cached', '-z']);
  if (committed === null || indexed === null) {
    return 'unknown';
  }
  const indexPaths = new Set(indexed);
  const probe = await executor.run(PROBE_ARGV(worktreePath), {
    timeoutMs: TIMEOUT_MS,
    input: committed.flatMap((record) => probeRecords(record, indexPaths)).map((record) => `${record}\0`).join(''),
  });
  if (probe.exitCode !== 0 || probe.error !== undefined) {
    return 'unknown';
  }
  return probe.stdout === '' ? 'none' : 'covered';
}
