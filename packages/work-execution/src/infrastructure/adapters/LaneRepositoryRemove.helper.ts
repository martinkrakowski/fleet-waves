/**
 * Ending a lane repository: what the lane made is in the clone first, then the folder goes, then the kept base commit.
 *
 * `git worktree remove` knows nothing about a repository of its own, so the folder is removed here. It is first set
 * aside under a name only this lane uses, and what decided its removal is read once more there. When all of it is as it
 * was, and no file has been touched since that reading began, the folder gets a second name and is deleted under that
 * one; otherwise it goes back to the lane path. So the lane
 * path holds the whole folder or nothing, and the name of what a stopped removal left behind tells what it is:
 * `releaseLaneBase` puts a folder that was set aside back, and deletes one that has the second name.
 *
 * Unlike a receive, reading the state of the folder needs git inside it. So its parts and its settings are checked
 * first, with the same checks as when it was made.
 */

import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneFolderNow, LaneRepositoryTarget, ReceiveLaneCommitRequest } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { borrowsExactly, heldFolders, heldPrefix, isUnchanged } from './LaneRepositoryCreate.helper.js';
import {
  LANE_GIT_TIMEOUT_MS,
  LANE_LEFTOVER_MINUTES,
  answered,
  laneKey,
  notKnown,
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
/** More commits than this under names of the lane are not looked at. */
const MAX_NAMED_COMMITS = 20_000;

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
const TOUCHED = 42;
/**
 * `state <folder>` prints one line for everything below the folder: name, kind, inode, size and the time of the last
 * change, which no program can set. It runs no git and reads no file. A folder that cannot be listed has no state.
 */
const STATE_FUNCTION = [
  'state() {',
  `  sum=$({ { find "$1" -mindepth 1 -printf '%P %y %i %s %C@\\0' || echo unread >&3; } | LC_ALL=C sort -z | sha256sum; } 3>&1)`,
  '  case $sum in *unread*) return 1 ;; esac',
  `  printf '%s\n' "$sum"`,
  '}',
].join('\n');
/** Prints the state of the folder "$2" in "$1". */
const STATE_SCRIPT = [STATE_FUNCTION, 'cd -P -- "$1" && state "./$2"'].join('\n');
/** Moves the lane folder "$2" in "$1" to "$3". It must still borrow from "$4". */
const SET_ASIDE_SCRIPT = [
  `cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit ${NOT_THE_FOLDER}`,
  `[ ! -L "$2" ] && [ -d "$2" ] && [ ! -L "$2/.git" ] && [ -d "$2/.git" ] || exit ${NOT_THE_FOLDER}`,
  `[ "$(cat "$2/.git/objects/info/alternates")" = "$4" ] || exit ${NOT_THE_FOLDER}`,
  `mv -T -- "$2" "$3" || exit ${NOT_MOVED}`,
].join('\n');
/** Moves the folder "$2" in "$1" to "$3" and deletes it there, if it still has the state "$4". */
const DELETE_SCRIPT = [
  STATE_FUNCTION,
  `cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit ${NOT_THE_FOLDER}`,
  `[ "$(state "./$2")" = "$4" ] || exit ${TOUCHED}`,
  `mv -T -- "$2" "$3" || exit ${NOT_MOVED}`,
  'rm -rf --one-file-system -- "$3"',
].join('\n');
/** Moves "$2" in "$1" back to "$3", where nothing may be. Exit 0 as well when "$2" is not there: it was never moved. */
const PUT_BACK_SCRIPT = [
  `cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit ${NOT_THE_FOLDER}`,
  '[ -e "$2" ] || [ -L "$2" ] || exit 0',
  `[ ! -e "$3" ] && [ ! -L "$3" ] && mv -T -- "$2" "$3" || exit ${NOT_MOVED}`,
].join('\n');

const LANE_AGAIN = 40;
/**
 * Removes the ref "$5" while it names "$6", and makes it again when a folder for the lane is there by then: at its path
 * "$1/$2", or next to it in the making ("$3") or set aside ("$4"). One command does both, so a caller that ends in
 * between leaves no folder without its base. The rest of the arguments is the git command to use.
 */
const RELEASE_SCRIPT = [
  'cd -P -- "$1" || exit 1',
  'name=$2; new=$3; held=$4; ref=$5; base=$6; shift 6',
  '"$@" update-ref -d "$ref" "$base" || exit 1',
  // In this order: a folder in the making moves to the path. What cannot be listed counts as there.
  `beside=$(find . -mindepth 1 -maxdepth 1 '(' -name "$new*" -o -name "$held*" ')' -print) || beside=unread`,
  'if [ -z "$beside" ] && [ ! -e "$name" ] && [ ! -L "$name" ]; then exit 0; fi',
  // The making of the folder may have made the ref already: only what it names afterwards counts.
  `"$@" update-ref "$ref" "$base" '' 2>/dev/null`,
  `[ "$("$@" rev-parse --verify --quiet "$ref")" = "$base" ] && exit ${LANE_AGAIN}`,
  'exit 1',
].join('\n');

/** The names a lane folder has while it is being deleted, and while it is being made. */
const gonePrefix = (lanePath: string): string => `.fleet-gone-${laneKey(lanePath)}-`;
const newPrefix = (lanePath: string): string => `.fleet-new-${laneKey(lanePath)}-`;

/** The lane folder as recorded, with the branch and the commit it is at. */
export interface LaneFolder {
  readonly target: LaneRepositoryTarget;
  readonly lane: LanePath;
  /** The clone's object folder, the only one the lane borrows from. */
  readonly borrowed: string;
  readonly refs: LaneRefs;
  /** `null` when no branch is checked out. */
  readonly branch: string | null;
  readonly head: string;
  /** Every commit or other object the lane keeps under a name, by that name; entries of its stash by their number. */
  readonly named: ReadonlyMap<string, string>;
}

/** The refs of the repository at `path`, and with a stash also the entries below its newest one. */
async function readNamed(executor: CommandExecutorPort, path: string): Promise<ReadonlyMap<string, string>> {
  const named = await readRefs(executor, path, [], 'lane-refs');
  if (named.has('refs/stash')) {
    const listed = await succeed(executor, pinnedLocalGitArgv(path, ['rev-list', '--walk-reflogs', 'refs/stash', '--']), 'lane-stash');
    for (const [index, id] of listed.split('\n').filter((line) => line !== '').entries()) {
      named.set(`refs/stash@{${index}}`, id);
    }
  }
  return named;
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
    if ((await heldFolders(executor, lane)).length > 0) {
      throw refuse('lane-set-aside');
    }
    // A folder that was set aside may be put back while the read looks for it, so the path is
    // looked at again before it is called free.
    if (await pathIsFree(executor, lane.path)) {
      return null;
    }
  }
  return readFolderAt(executor, target, lane, lane.path);
}

/** `readLaneFolder` for the folder of this lane at `path`: at the lane path, or set aside next to it. */
async function readFolderAt(executor: CommandExecutorPort, target: LaneRepositoryTarget, lane: LanePath, path: string): Promise<LaneFolder> {
  const refs = await readLaneRefs(executor, target, lane.path);
  if (refs.kept !== target.baseCommit) {
    throw refuse(refs.kept === undefined ? 'lane-not-known' : 'base-differs');
  }
  const { objects } = await readCloneFolders(executor, target.clonePath);
  if (!(await borrowsExactly(executor, path, objects))) {
    throw refuse('not-a-lane-repository');
  }
  const config = await checkCloneConfigTrusted(executor, path, LANE_GIT_TIMEOUT_MS, target.repositoryAddress, HIDING_CONFIG_KEYS);
  if (config.outcome === 'unknown') {
    throw notKnown('lane-config-unread');
  }
  const other = await answered(executor, ['sh', '-c', NOTHING_ELSE_SCRIPT, 'fleet-else', path, `${dirname(objects)}/info/exclude`], 'lane-folder');
  if (config.outcome === 'refused' || other.exitCode === HIDES_FILES) {
    throw refuse('lane-config-untrusted');
  }
  if (other.exitCode === HOLDS_OTHER_REPOSITORIES) {
    throw refuse('lane-holds-other-work');
  }
  if (other.exitCode !== 0) {
    throw notKnown('lane-folder-failed');
  }
  const branch = await answered(executor, pinnedLocalGitArgv(path, ['symbolic-ref', '-q', 'HEAD']), 'lane-head');
  // Exit 1: HEAD names a commit and no branch.
  if (branch.exitCode !== 0 && branch.exitCode !== 1) {
    throw notKnown('lane-head-failed');
  }
  const head = await succeed(executor, pinnedLocalGitArgv(path, ['rev-parse', '--verify', 'HEAD^{commit}']), 'lane-head');
  if (!FULL_COMMIT.test(head)) {
    throw notKnown('lane-head-failed');
  }
  return {
    target,
    lane,
    borrowed: objects,
    refs,
    branch: branch.exitCode === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, '') : null,
    head: head.trim(),
    named: await readNamed(executor, path),
  };
}

/** What is at the lane path, for a caller that goes on with the folder or makes it again. */
export async function readLaneFolderNow(executor: CommandExecutorPort, target: LaneRepositoryTarget): Promise<LaneFolderNow> {
  const folder = await readLaneFolder(executor, target);
  return folder === null
    ? { outcome: 'missing' }
    : { outcome: 'present', head: folder.head, branch: folder.branch, clean: await isUnchanged(executor, folder.lane.path) };
}

/**
 * The clone's branch is at the lane's head, and a clone ref reaches every commit the lane keeps under another name. That
 * includes what the lane fetched: the clone has it too once it has fetched the same.
 */
async function requireWorkInClone(executor: CommandExecutorPort, target: LaneRepositoryTarget, folder: LaneFolder): Promise<void> {
  const { clonePath } = target;
  const { tip } = await readLaneRefs(executor, target, folder.lane.path);
  if (tip !== folder.head) {
    throw refuse('lane-not-received');
  }
  const ids = [...new Set(folder.named.values())].filter((id) => id !== folder.head);
  if (ids.length === 0) {
    return;
  }
  if (ids.length > MAX_NAMED_COMMITS) {
    throw refuse('lane-holds-other-work');
  }
  const input = `${ids.join('\n')}\n`;
  const types = await answered(executor, pinnedLocalGitArgv(clonePath, ['cat-file', '--batch-check=%(objectname) %(objecttype)']), 'other-refs', { input });
  const lines = types.stdout.split('\n').slice(0, -1);
  // Anything on stderr means that git could not read something it should have.
  if (types.exitCode !== 0 || types.stderr !== '' || lines.length !== ids.length) {
    throw notKnown('other-refs-failed');
  }
  if (!lines.every((line, index) => line === `${ids[index]} commit` || line === `${ids[index]} tag`)) {
    throw refuse('lane-holds-other-work');
  }
  const missing = await succeed(
    executor, pinnedLocalGitArgv(clonePath, ['rev-list', '--max-count=1', '--stdin', '--not', '--exclude=refs/fleet/*', '--all']), 'other-refs', { input },
  );
  if (missing !== '') {
    throw refuse('lane-holds-other-work');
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

/** The folder that was set aside is in every part the one that was read before, and the clone still holds its work. */
async function requireAsBefore(executor: CommandExecutorPort, folder: LaneFolder, held: string): Promise<void> {
  const now = await readFolderAt(executor, folder.target, folder.lane, held);
  if (now.head !== folder.head) {
    throw refuse('lane-head-moved');
  }
  await requireWorkInClone(executor, folder.target, now);
  const sameNames = now.named.size === folder.named.size && [...now.named].every(([name, id]) => folder.named.get(name) === id);
  if (now.branch !== folder.branch || !sameNames || !(await isUnchanged(executor, held))) {
    throw refuse('lane-changed');
  }
}

/** Put a folder that was set aside back to the lane path. When that is not known to have happened, the answer names it. */
async function putBack(executor: CommandExecutorPort, { parent, name }: LanePath, held: string): Promise<void> {
  const run = await answered(executor, ['sh', '-c', PUT_BACK_SCRIPT, 'fleet-put-back', parent, held, name], 'put-back').catch(() => null);
  if (run?.exitCode !== 0) {
    throw notKnown(`lane-set-aside:${held}`);
  }
}

/** False: the folder is gone from the lane path, but some of it is left under its temporary name. */
export async function deleteLaneFolder(executor: CommandExecutorPort, folder: LaneFolder): Promise<boolean> {
  const { lane, borrowed } = folder;
  const id = randomUUID();
  const held = heldPrefix(lane.path) + id;
  const gone = gonePrefix(lane.path) + id;
  let state: string;
  try {
    const moved = await answered(executor, ['sh', '-c', SET_ASIDE_SCRIPT, 'fleet-set-aside', lane.parent, lane.name, held, borrowed], 'set-aside');
    if (moved.exitCode === NOT_THE_FOLDER) {
      throw refuse('not-a-lane-repository');
    }
    if (moved.exitCode !== 0) {
      throw notKnown('set-aside-failed');
    }
    // Taken before the folder is read, so that a change during the reading counts as well.
    state = (await succeed(executor, ['sh', '-c', STATE_SCRIPT, 'fleet-state', lane.parent, held], 'lane-state', { timeoutMs: DELETE_TIMEOUT_MS })).trim();
    await requireAsBefore(executor, folder, `${lane.parent}/${held}`);
  } catch (error) {
    await putBack(executor, lane, held);
    throw error;
  }
  const run = await answered(executor, ['sh', '-c', DELETE_SCRIPT, 'fleet-delete', lane.parent, held, gone, state], 'delete', { timeoutMs: DELETE_TIMEOUT_MS });
  if (run.exitCode === TOUCHED) {
    await putBack(executor, lane, held);
    throw refuse('lane-changed');
  }
  if (run.exitCode === NOT_THE_FOLDER || run.exitCode === NOT_MOVED) {
    await putBack(executor, lane, held);
    throw notKnown('delete-failed');
  }
  return run.exitCode === 0 && (await pathIsFree(executor, `${lane.parent}/${gone}`));
}

/**
 * Delete what stopped calls left beside the lane path. A folder that was being deleted held nothing the clone lacks:
 * it had been read once more before it got that name. One that was being made was never used by the lane; a young one may still be in the making.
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
  const [held] = await heldFolders(executor, lane);
  if (held !== undefined) {
    // A removal stopped before it had read the folder once more. Back at its path, the folder is judged as any other.
    await putBack(executor, lane, held);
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
  // Making the folder asks for the ref once its files are next to the path, so one of the two sees what the other did.
  const release = await answered(executor, [
    'sh', '-c', RELEASE_SCRIPT, 'fleet-release', lane.parent, lane.name, newPrefix(lane.path), heldPrefix(lane.path), keepRef, kept,
    ...pinnedLocalGitArgv(target.clonePath, []),
  ], 'release-base');
  if (release.exitCode === LANE_AGAIN) {
    throw refuse('lane-still-there');
  }
  if (release.exitCode !== 0) {
    throw notKnown('release-base-failed');
  }
  return { outcome: 'released' };
}
