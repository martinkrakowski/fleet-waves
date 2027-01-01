/**
 * Reads the forge's merge commit of a pull request (`refs/pull/<n>/merge`), the tree its checks run on.
 *
 * Every command runs in the project's clone, never in a lane's folder. The fetch names no destination and writes no
 * FETCH_HEAD, so only objects are added; a worktree and a lane repository that borrows the clone's objects can both
 * read them. Any refused, failed or unreadable answer is `unknown`.
 */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReadPullRequestMergeRequest, ReadPullRequestMergeResult } from '../../application/ports/out/WorkspacePort.out-port.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv, pinnedRemoteGitArgv } from './GitClonePinning.helper.js';
import { BASE_COMMIT_PATTERN, isAbsoluteNormalisedPath } from './WorkspaceRequests.helper.js';

const READ_TIMEOUT_MS = 60_000;
const REMOTE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const UNKNOWN: ReadPullRequestMergeResult = { outcome: 'unknown' };

/** The one commit `git ls-remote` lists for exactly this ref, else null. */
function listedCommitOf(stdout: string, ref: string): string | null {
  const [commit, listedRef, ...rest] = stdout.replace(/\n$/, '').split(/[\t\n]/);
  return commit !== undefined && BASE_COMMIT_PATTERN.test(commit) && listedRef === ref && rest.length === 0 ? commit : null;
}

/** The parents in the header of a raw commit; the header ends at the first empty line. */
function parentsOf(rawCommit: string): readonly string[] {
  const header = rawCommit.split('\n\n', 1)[0]!;
  return header.split('\n').filter((line) => line.startsWith('parent ')).map((line) => line.slice('parent '.length));
}

export async function readPullRequestMergeIn(
  executor: CommandExecutorPort,
  request: ReadPullRequestMergeRequest,
): Promise<ReadPullRequestMergeResult> {
  const { clonePath, pullRequestNumber, headCommit, expectedRepository } = request;
  if (
    !isAbsoluteNormalisedPath(clonePath) || !BASE_COMMIT_PATTERN.test(headCommit) ||
    !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1
  ) {
    return UNKNOWN;
  }
  const config = await checkCloneConfigTrusted(executor, clonePath, READ_TIMEOUT_MS, expectedRepository);
  if (config.outcome !== 'trusted') {
    return UNKNOWN;
  }
  /** The output of one command that must succeed, else null. */
  const succeeded = async (argv: readonly string[], timeoutMs: number): Promise<string | null> => {
    const run = await executor.run(argv, { timeoutMs, maxBufferBytes: MAX_OUTPUT_BYTES });
    return run.exitCode === 0 && run.error === undefined ? run.stdout : null;
  };

  const ref = `refs/pull/${pullRequestNumber}/merge`;
  const listed = await executor.run(
    pinnedRemoteGitArgv(clonePath, 'ls-remote', ['--exit-code', 'origin', ref]), { timeoutMs: REMOTE_TIMEOUT_MS, maxBufferBytes: MAX_OUTPUT_BYTES },
  );
  if (listed.exitCode === 2 && listed.error === undefined) {
    return { outcome: 'missing' };
  }
  const mergeCommit = listed.exitCode === 0 && listed.error === undefined ? listedCommitOf(listed.stdout, ref) : null;
  if (mergeCommit === null) {
    return UNKNOWN;
  }
  const fetchArgs = ['--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ref];
  if ((await succeeded(pinnedRemoteGitArgv(clonePath, 'fetch', fetchArgs), REMOTE_TIMEOUT_MS)) === null) {
    return UNKNOWN;
  }
  // The ref may have moved between the two calls; then the listed commit is not in the clone and nothing is known.
  const raw = await succeeded(pinnedLocalGitArgv(clonePath, ['cat-file', 'commit', mergeCommit]), READ_TIMEOUT_MS);
  const [baseCommit, mergedHead, ...others] = raw === null ? [] : parentsOf(raw);
  if (baseCommit === undefined || !BASE_COMMIT_PATTERN.test(baseCommit) || mergedHead === undefined || others.length > 0) {
    return UNKNOWN;
  }
  if (mergedHead !== headCommit) {
    return { outcome: 'other-head' };
  }
  const diffArgs = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', headCommit, mergeCommit, '--'];
  const changed = await succeeded(pinnedLocalGitArgv(clonePath, diffArgs), READ_TIMEOUT_MS);
  return changed === null
    ? UNKNOWN
    : { outcome: 'read', mergeCommit, baseCommit, changedPaths: changed.split('\0').slice(0, -1) };
}
