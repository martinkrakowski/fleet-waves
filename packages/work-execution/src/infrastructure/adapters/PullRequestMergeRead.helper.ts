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
const COMMITTER_PATTERN = /^committer .+ <[^>]*> (\d+) [+-]\d{4}$/;
const COMMIT_HEADER_KEYS = new Set(['tree', 'parent', 'author', 'committer', 'encoding', 'gpgsig']);

interface CommitHeader {
  readonly baseCommit: string;
  readonly mergedHead: string;
  readonly committedAtMs: number;
}

/** The one commit `git ls-remote` lists for exactly this ref, else null. */
function listedCommitOf(stdout: string, ref: string): string | null {
  if (typeof stdout !== 'string') {
    return null;
  }
  const [commit, listedRef, ...rest] = stdout.replace(/\n$/, '').split(/[\t\n]/);
  return commit !== undefined && BASE_COMMIT_PATTERN.test(commit) && listedRef === ref && rest.length === 0 ? commit : null;
}

/** The strict commit header: known keys only, two parents, one author and one valid committer timestamp. */
function parseCommitHeader(raw: string): CommitHeader | null {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) {
    return null;
  }
  const separator = raw.indexOf('\n\n');
  if (separator < 0) {
    return null;
  }
  const values = new Map<string, string[]>();
  let continuationKey: string | null = null;
  for (const line of raw.slice(0, separator).split('\n')) {
    if (line.startsWith(' ')) {
      if (continuationKey !== 'gpgsig') {
        return null;
      }
      continue;
    }
    const match = /^([a-z][a-z0-9-]*) (.+)$/.exec(line);
    if (match === null || !COMMIT_HEADER_KEYS.has(match[1]!)) {
      return null;
    }
    const key = match[1]!;
    const keyValues = values.get(key) ?? [];
    if (key !== 'parent' && keyValues.length > 0) {
      return null;
    }
    keyValues.push(match[2]!);
    values.set(key, keyValues);
    continuationKey = key === 'gpgsig' ? key : null;
  }
  const tree = values.get('tree');
  const parents = values.get('parent');
  const author = values.get('author');
  const committer = values.get('committer');
  if (tree?.length !== 1 || !BASE_COMMIT_PATTERN.test(tree[0]!) || parents?.length !== 2 ||
      !parents.every((parent) => BASE_COMMIT_PATTERN.test(parent)) || author?.length !== 1 || committer?.length !== 1) {
    return null;
  }
  const match = COMMITTER_PATTERN.exec(`committer ${committer[0]!}`);
  if (match === null) {
    return null;
  }
  const seconds = Number(match[1]);
  const committedAtMs = seconds * 1000;
  if (!Number.isFinite(seconds) || !Number.isSafeInteger(seconds) || seconds < 0 || !Number.isSafeInteger(committedAtMs)) {
    return null;
  }
  return { baseCommit: parents[0]!, mergedHead: parents[1]!, committedAtMs };
}

export async function readPullRequestMergeIn(
  executor: CommandExecutorPort,
  request: ReadPullRequestMergeRequest,
): Promise<ReadPullRequestMergeResult> {
  try {
    return await readPullRequestMerge(executor, request);
  } catch {
    return UNKNOWN;
  }
}

/** The bounded read behind the typed wrapper. */
async function readPullRequestMerge(
  executor: CommandExecutorPort,
  request: ReadPullRequestMergeRequest,
): Promise<ReadPullRequestMergeResult> {
  const { clonePath, pullRequestNumber, headCommit, expectedRepository } = request;
  if (
    !isAbsoluteNormalisedPath(clonePath) || typeof headCommit !== 'string' || !BASE_COMMIT_PATTERN.test(headCommit) ||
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
    return run.exitCode === 0 && run.error === undefined && typeof run.stdout === 'string' &&
      Buffer.byteLength(run.stdout, 'utf8') <= MAX_OUTPUT_BYTES ? run.stdout : null;
  };

  const ref = `refs/pull/${pullRequestNumber}/merge`;
  const listed = await executor.run(
    pinnedRemoteGitArgv(clonePath, 'ls-remote', ['--exit-code', 'origin', ref]), { timeoutMs: REMOTE_TIMEOUT_MS, maxBufferBytes: MAX_OUTPUT_BYTES },
  );
  if (listed.exitCode === 2 && listed.error === undefined) {
    return { outcome: 'missing' };
  }
  const mergeCommit = listed.exitCode === 0 && listed.error === undefined && typeof listed.stdout === 'string' &&
    Buffer.byteLength(listed.stdout, 'utf8') <= MAX_OUTPUT_BYTES ? listedCommitOf(listed.stdout, ref) : null;
  if (mergeCommit === null) {
    return UNKNOWN;
  }
  const fetchArgs = ['--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ref];
  if ((await succeeded(pinnedRemoteGitArgv(clonePath, 'fetch', fetchArgs), REMOTE_TIMEOUT_MS)) === null) {
    return UNKNOWN;
  }
  // The ref may have moved between the two calls; then the listed commit is not in the clone and nothing is known.
  const raw = await succeeded(pinnedLocalGitArgv(clonePath, ['cat-file', 'commit', mergeCommit]), READ_TIMEOUT_MS);
  const header = raw === null ? null : parseCommitHeader(raw);
  if (header === null) {
    return UNKNOWN;
  }
  if (header.mergedHead !== headCommit) {
    return { outcome: 'other-head' };
  }
  const diffArgs = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', headCommit, mergeCommit, '--'];
  const changed = await succeeded(pinnedLocalGitArgv(clonePath, diffArgs), READ_TIMEOUT_MS);
  return changed === null
    ? UNKNOWN
    : {
        outcome: 'read',
        mergeCommit,
        baseCommit: header.baseCommit,
        committedAtMs: header.committedAtMs,
        changedPaths: changed.split('\0').slice(0, -1),
      };
}
