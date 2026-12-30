/**
 * Ending a lane repository: what the lane made is in the clone first, then the folder goes, then the kept base commit.
 *
 * `git worktree remove` knows nothing about a repository of its own, so the folder is removed here. It is first renamed
 * to a name only this lane uses and deleted under that name: the lane path holds the whole folder or nothing, and what a
 * stopped removal leaves behind is known by its name and deleted by `releaseLaneBase`.
 *
 * Unlike a receive, reading the state of the folder needs git inside it. So its parts and its settings are checked
 * first, with the same checks as when it was made.
 */

import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneFolderNow, LaneRepositoryTarget, ReceiveLaneCommitRequest } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { borrowsExactly, isUnchanged } from './LaneRepositoryCreate.helper.js';
import {
  LANE_GIT_TIMEOUT_MS,
  LANE_LEFTOVER_MINUTES,
  answered,
  laneKey,
  notKnown,
  objectType,
  pathIsFree,
  physicalLanePath,
  readCloneFolders,
  readLaneRefs,
  readRefs,
  refuse,
  requireTrustedClone,
  succeed,
  type LanePath,
  type LaneReceiveLimits,
  type LaneRefs,
} from './LaneRepositoryGit.helper.js';
import { receiveLaneCommit } from './LaneRepositoryReceive.helper.js';

const DELETE_TIMEOUT_MS = 300_000;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/;
/** Settings that hide changed or new files from `git status`. */
const HIDING_CONFIG_KEYS: readonly RegExp[] = [/^core\.(?:excludesfile|ignorestat)$/is];
/** More refs than this in one lane folder are not looked at one by one. */
const MAX_OTHER_REFS = 200;

const HOLDS_OTHER_REPOSITORIES = 40;
const HIDES_FILES = 41;
/**
 * Exit 0: no other working folder or nested repository keeps its history in "$1", and its local ignore list hides no new
 * file that the clone's list "$2" does not hide in the clone's worktrees too: both have the same lines, or every line of
 * the lane's list is in the clone's list and neither has a line that takes files out again (`!`).
 */
const NOTHING_ELSE_SCRIPT = [
  'cd -- "$1/.git" || exit 1',
  `for p in worktrees modules; do if [ -e "$p" ] || [ -L "$p" ]; then exit ${HOLDS_OTHER_REPOSITORIES}; fi; done`,
  '[ -e info/exclude ] || [ -L info/exclude ] || exit 0',
  '[ -f info/exclude ] && [ ! -L info/exclude ] && [ -r info/exclude ] || exit 1',
  `lines() { grep -vE '^[[:space:]]*(#|$)' -- "$1"; [ "$?" -le 1 ]; }`,
  'own=$(lines info/exclude) || exit 1',
  '[ -n "$own" ] || exit 0',
  `[ -f "$2" ] && clone=$(lines "$2") || exit ${HIDES_FILES}`,
  '[ "$own" != "$clone" ] || exit 0',
  `if printf '%s\\n%s\\n' "$own" "$clone" | grep -q '^!'; then exit ${HIDES_FILES}; fi`,
  `more=$(printf '%s\\n' "$own" | grep -vxF -e "$clone"); [ "$?" -eq 1 ] && [ -z "$more" ] || exit ${HIDES_FILES}`,
].join('\n');

const NOT_THE_FOLDER = 40;
const NOT_MOVED = 41;
/** Moves the lane folder "$2" in "$1" to "$3" and deletes it there. It must still borrow from "$4". */
const DELETE_SCRIPT = [
  `cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit ${NOT_THE_FOLDER}`,
  `[ ! -L "$2" ] && [ -d "$2" ] && [ ! -L "$2/.git" ] && [ -d "$2/.git" ] || exit ${NOT_THE_FOLDER}`,
  `[ "$(cat "$2/.git/objects/info/alternates")" = "$4" ] || exit ${NOT_THE_FOLDER}`,
  `mv -T -- "$2" "$3" || exit ${NOT_MOVED}`,
  'rm -rf --one-file-system -- "$3"',
].join('\n');

/** The names a lane folder has while it is being deleted, and while it is being made. */
const gonePrefix = (lanePath: string): string => `.fleet-gone-${laneKey(lanePath)}-`;
const newPrefix = (lanePath: string): string => `.fleet-new-${laneKey(lanePath)}-`;

/** The lane folder as recorded, with the branch and the commit it is at. */
export interface LaneFolder {
  readonly lane: LanePath;
  /** The clone's object folder, the only one the lane borrows from. */
  readonly borrowed: string;
  readonly refs: LaneRefs;
  /** `null` when no branch is checked out. */
  readonly branch: string | null;
  readonly head: string;
}

/**
 * The lane folder, once it is proven to be the repository the record names; null when nothing is at its path. Every
 * command after this may run git in the folder.
 */
export async function readLaneFolder(executor: CommandExecutorPort, target: LaneRepositoryTarget): Promise<LaneFolder | null> {
  await requireTrustedClone(executor, target);
  const lane = await physicalLanePath(executor, target);
  if (lane.path !== target.worktreePath) {
    throw refuse('outside-worktree-root');
  }
  if (await pathIsFree(executor, lane.path)) {
    return null;
  }
  const refs = await readLaneRefs(executor, target, lane.path);
  if (refs.kept !== target.baseCommit) {
    throw refuse(refs.kept === undefined ? 'lane-not-known' : 'base-differs');
  }
  const { objects } = await readCloneFolders(executor, target.clonePath);
  if (!(await borrowsExactly(executor, lane.path, objects))) {
    throw refuse('not-a-lane-repository');
  }
  const config = await checkCloneConfigTrusted(executor, lane.path, LANE_GIT_TIMEOUT_MS, target.repositoryAddress, HIDING_CONFIG_KEYS);
  if (config.outcome === 'unknown') {
    throw notKnown('lane-config-unread');
  }
  const other = await answered(executor, ['sh', '-c', NOTHING_ELSE_SCRIPT, 'fleet-else', lane.path, `${dirname(objects)}/info/exclude`], 'lane-folder');
  if (config.outcome === 'refused' || other.exitCode === HIDES_FILES) {
    throw refuse('lane-config-untrusted');
  }
  if (other.exitCode === HOLDS_OTHER_REPOSITORIES) {
    throw refuse('lane-holds-other-work');
  }
  if (other.exitCode !== 0) {
    throw notKnown('lane-folder-failed');
  }
  const branch = await answered(executor, pinnedLocalGitArgv(lane.path, ['symbolic-ref', '-q', 'HEAD']), 'lane-head');
  // Exit 1: HEAD names a commit and no branch.
  if (branch.exitCode !== 0 && branch.exitCode !== 1) {
    throw notKnown('lane-head-failed');
  }
  const head = await succeed(executor, pinnedLocalGitArgv(lane.path, ['rev-parse', '--verify', 'HEAD^{commit}']), 'lane-head');
  if (!FULL_COMMIT.test(head)) {
    throw notKnown('lane-head-failed');
  }
  return {
    lane,
    borrowed: objects,
    refs,
    branch: branch.exitCode === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, '') : null,
    head: head.trim(),
  };
}

/** What is at the lane path, for a caller that goes on with the folder or makes it again. */
export async function readLaneFolderNow(executor: CommandExecutorPort, target: LaneRepositoryTarget): Promise<LaneFolderNow> {
  const folder = await readLaneFolder(executor, target);
  return folder === null
    ? { outcome: 'missing' }
    : { outcome: 'present', head: folder.head, branch: folder.branch, clean: await isUnchanged(executor, folder.lane.path) };
}

/** The clone's branch is at the lane's head, and a clone ref reaches every commit the lane keeps under another name. */
async function requireWorkInClone(executor: CommandExecutorPort, target: LaneRepositoryTarget, folder: LaneFolder): Promise<void> {
  const { clonePath, branchName } = target;
  const { tip } = await readLaneRefs(executor, target, folder.lane.path);
  if (tip !== folder.head) {
    throw refuse('lane-not-received');
  }
  const refs = await readRefs(executor, folder.lane.path, [], 'lane-refs');
  // What the lane fetched from the project's own repository is not its work.
  const others = [...refs].filter(([name]) => name !== `refs/heads/${branchName}` && !name.startsWith('refs/remotes/origin/'));
  const ids = [...new Set(others.map(([, id]) => id))].filter((id) => id !== folder.head);
  if (ids.length > MAX_OTHER_REFS) {
    throw refuse('lane-holds-other-work');
  }
  for (const id of ids) {
    const type = await objectType(executor, clonePath, id, 'other-refs');
    if (type !== 'commit' && type !== 'tag') {
      throw refuse('lane-holds-other-work');
    }
  }
  if (ids.length > 0) {
    const missing = await succeed(
      executor, pinnedLocalGitArgv(clonePath, ['rev-list', '--max-count=1', ...ids, '--not', '--exclude=refs/fleet/*', '--all']), 'other-refs',
    );
    if (missing !== '') {
      throw refuse('lane-holds-other-work');
    }
  }
}

export async function secureLaneWork(
  executor: CommandExecutorPort,
  request: ReceiveLaneCommitRequest,
  limits: LaneReceiveLimits,
): Promise<{ readonly outcome: 'secured' }> {
  const { clonePath, baseCommit, commit } = request;
  const folder = await readLaneFolder(executor, request);
  if (folder === null) {
    throw refuse('lane-folder-missing');
  }
  if (folder.head !== commit) {
    throw refuse('lane-head-moved');
  }
  if (commit !== baseCommit) {
    await receiveLaneCommit(executor, request, limits);
  } else if (folder.refs.tip === undefined) {
    // A lane without a commit: the branch stays as the record of the run, as it does for a worktree.
    await succeed(
      executor, pinnedLocalGitArgv(clonePath, ['update-ref', '--stdin']), 'branch', { input: `create ${folder.refs.branchRef} ${baseCommit}\n` },
    );
  }
  await requireWorkInClone(executor, request, folder);
  return { outcome: 'secured' };
}

/** `requireWorkInClone` for a removal: the head is the one the caller has read and secured. */
export async function requireSecured(
  executor: CommandExecutorPort, target: LaneRepositoryTarget, folder: LaneFolder, expectedHead: string,
): Promise<void> {
  if (folder.head !== expectedHead) {
    throw refuse('lane-head-moved');
  }
  await requireWorkInClone(executor, target, folder);
}

/** False: the folder is gone from the lane path, but some of it is left under its temporary name. */
export async function deleteLaneFolder(executor: CommandExecutorPort, { lane, borrowed }: LaneFolder): Promise<boolean> {
  const temporary = `${gonePrefix(lane.path)}${randomUUID()}`;
  const run = await answered(
    executor, ['sh', '-c', DELETE_SCRIPT, 'fleet-delete', lane.parent, lane.name, temporary, borrowed], 'delete', { timeoutMs: DELETE_TIMEOUT_MS },
  );
  if (run.exitCode === NOT_THE_FOLDER) {
    throw refuse('not-a-lane-repository');
  }
  if (run.exitCode === NOT_MOVED) {
    throw notKnown('delete-failed');
  }
  return run.exitCode === 0 && (await pathIsFree(executor, `${lane.parent}/${temporary}`));
}

/**
 * Delete what stopped calls left beside the lane path. A folder that was being deleted held nothing the clone lacks.
 * One that was being made was never used by the lane; a young one may still be in the making.
 */
async function sweepLeftovers(executor: CommandExecutorPort, { parent, path }: LanePath): Promise<void> {
  const gone = ['-name', `${gonePrefix(path)}*`];
  const made = ['-name', `${newPrefix(path)}*`];
  const beside = ['find', parent, '-mindepth', '1', '-maxdepth', '1', '('];
  await succeed(
    executor,
    [...beside, ...gone, '-o', ...made, '-mmin', `+${LANE_LEFTOVER_MINUTES}`, ')', '-exec', 'rm', '-rf', '--one-file-system', '--', '{}', '+'],
    'leftovers',
    { timeoutMs: DELETE_TIMEOUT_MS },
  );
  if ((await succeed(executor, [...beside, ...gone, '-o', ...made, ')', '-print'], 'leftovers')) !== '') {
    throw refuse('lane-still-there');
  }
}

export async function releaseLaneBase(
  executor: CommandExecutorPort,
  target: LaneRepositoryTarget,
): Promise<{ readonly outcome: 'released' | 'already-released' }> {
  await requireTrustedClone(executor, target);
  const lane = await physicalLanePath(executor, target);
  if (!(await pathIsFree(executor, lane.path))) {
    throw refuse('lane-still-there');
  }
  await sweepLeftovers(executor, lane);
  const { keepRef, kept } = await readLaneRefs(executor, target, lane.path);
  if (kept === undefined) {
    return { outcome: 'already-released' };
  }
  if (kept !== target.baseCommit) {
    throw refuse('base-differs');
  }
  await succeed(executor, pinnedLocalGitArgv(target.clonePath, ['update-ref', '-d', keepRef, kept]), 'release-base');
  return { outcome: 'released' };
}
