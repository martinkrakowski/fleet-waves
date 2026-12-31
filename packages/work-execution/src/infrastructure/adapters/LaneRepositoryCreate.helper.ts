/**
 * Making a lane repository.
 *
 * It is built in a folder of its own next to the lane path, under a name nothing else uses, checked there, and then
 * renamed. A rename is one step, so whatever is at the lane path is either complete or not from here.
 *
 * The lane repository borrows the clone's objects (`objects/info/alternates`) and, when the clone is shallow, its
 * list of commits without parents; without that list git reports the borrowed history as damaged.
 */

import { randomUUID } from 'node:crypto';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { CreateLaneRepositoryRequest, LaneRepositoryTarget } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { STATUS_NESTED_GIT_ARG } from '@fleet/hostd-protocol';
import { checkCloneConfigTrusted, nestedRepositoryState, ownGitFolderArgv, pinnedLocalGitArgv, pinnedRemoteGitArgv } from './GitClonePinning.helper.js';
import {
  LANE_GIT_TIMEOUT_MS,
  LANE_LEFTOVER_MINUTES,
  answered,
  ask,
  checkHistory,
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
  type CloneFolders,
  type LanePath,
  type LaneReceiveLimits,
} from './LaneRepositoryGit.helper.js';

const CHECKOUT_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 120_000;
const MAIN_REF = 'refs/remotes/origin/main';
const COMMITTER_KEYS = '^(user|author|committer)\\.(name|email)$';

/** Leftovers of stopped calls for the same lane. `find` does not follow links. */
const SWEEP_ARGV = (folder: string, prefix: string): string[] => [
  'find', folder, '-mindepth', '1', '-maxdepth', '1', '-name', `${prefix}*`, '-mmin', `+${LANE_LEFTOVER_MINUTES}`,
  '-exec', 'rm', '-rf', '--', '{}', '+',
];
const BORROW_SCRIPT =
  'printf "%s\\n" "$2" > "$1/objects/info/alternates" || exit 1; if [ -e "$3" ]; then cp -- "$3" "$1/shallow"; fi';

/** The start of the name a lane folder has while its removal reads it once more. */
export const heldPrefix = (lanePath: string): string => `.fleet-held-${laneKey(lanePath)}-`;

/** The names next to the lane path under which a stopped removal left the lane folder. */
export async function heldFolders(executor: CommandExecutorPort, { parent, path }: LanePath): Promise<readonly string[]> {
  const argv = ['find', parent, '-mindepth', '1', '-maxdepth', '1', '-name', `${heldPrefix(path)}*`, '-print'];
  const listed = await succeed(executor, argv, 'set-aside-read');
  return listed
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.slice(line.lastIndexOf('/') + 1))
    .sort((a, b) => a.localeCompare(b));
}

/** Let the git folder use the clone's objects and know which of its commits have no parents there. */
export async function borrowHistory(executor: CommandExecutorPort, gitDir: string, clone: CloneFolders): Promise<void> {
  await succeed(executor, ['sh', '-c', BORROW_SCRIPT, 'fleet-borrow', gitDir, clone.objects, clone.shallow], 'borrow');
}

/** The template is empty, so the lane has no list of its own yet. A clone without a list gives none. */
const IGNORE_LIST_SCRIPT = '[ -e "$2/info/exclude" ] || exit 0; mkdir -p -- "$1/info" && cat -- "$2/info/exclude" > "$1/info/exclude"';

/** Exit 0: `.git` and its parts are plain, and exactly the clone's objects are borrowed. */
const OWN_REPOSITORY_SCRIPT =
  'cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] && [ ! -L .git ] && [ -d .git ] || exit 1; ' +
  'for p in objects refs objects/info; do [ ! -L ".git/$p" ] && [ -d ".git/$p" ] || exit 1; done; ' +
  'for p in HEAD config index objects/info/alternates; do [ ! -L ".git/$p" ] && [ -f ".git/$p" ] || exit 1; done; ' +
  '[ "$(cat .git/objects/info/alternates)" = "$2" ] || exit 1';

/** Whether the folder is a repository made here, with plain parts, that git uses and that borrows from exactly this object folder. */
export async function borrowsExactly(executor: CommandExecutorPort, path: string, objects: string): Promise<boolean> {
  return (await ask(executor, ['sh', '-c', OWN_REPOSITORY_SCRIPT, 'fleet-own', path, objects], 'lane-folder'))
    && ask(executor, ownGitFolderArgv(path), 'lane-folder');
}

/** The commit the lane's branch starts at. */
const startOf = (target: CreateLaneRepositoryRequest): string => target.headCommit ?? target.baseCommit;

/** Whether nothing is changed, staged or added in the folder, and no other repository lies inside. */
export async function isUnchanged(executor: CommandExecutorPort, path: string): Promise<boolean> {
  const nested = await nestedRepositoryState(executor, path, LANE_GIT_TIMEOUT_MS);
  if (nested === 'unknown') {
    throw notKnown('lane-index-unread');
  }
  const status = await succeed(
    executor,
    pinnedLocalGitArgv(path, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', STATUS_NESTED_GIT_ARG]),
    'lane-status',
  );
  return nested === 'absent' && status === '';
}

/** Whether the folder is this lane's repository as it was made: nothing committed, changed or added since. */
async function isAsMade(
  executor: CommandExecutorPort,
  path: string,
  target: CreateLaneRepositoryRequest,
  clone: CloneFolders,
): Promise<boolean> {
  if (!(await borrowsExactly(executor, path, clone.objects))) {
    return false;
  }
  const config = await checkCloneConfigTrusted(executor, path, LANE_GIT_TIMEOUT_MS, target.repositoryAddress);
  if (config.outcome === 'unknown') {
    throw notKnown('lane-config-unread');
  }
  if (config.outcome === 'refused') {
    return false;
  }
  const refs = await readRefs(executor, path, [], 'lane-refs');
  if (
    refs.size !== 2 ||
    refs.get(MAIN_REF) !== target.baseCommit ||
    refs.get(`refs/heads/${target.branchName}`) !== startOf(target)
  ) {
    return false;
  }
  const head = await answered(executor, pinnedLocalGitArgv(path, ['symbolic-ref', '-q', 'HEAD']), 'lane-head');
  if (head.exitCode !== 0 || head.stdout !== `refs/heads/${target.branchName}\n`) {
    return false;
  }
  return isUnchanged(executor, path);
}

/** The committer settings the clone carries itself; those of the user or the host reach the lane as before. */
async function copyCommitter(executor: CommandExecutorPort, clonePath: string, lanePath: string): Promise<void> {
  const read = await answered(
    executor, pinnedLocalGitArgv(clonePath, ['config', '-z', '--local', '--get-regexp', COMMITTER_KEYS]), 'committer',
  );
  // Exit 1: the clone has none.
  if (read.exitCode !== 0 && read.exitCode !== 1) {
    throw notKnown('committer-failed');
  }
  for (const entry of read.stdout.split('\0').filter((line) => line !== '')) {
    const cut = entry.indexOf('\n');
    if (cut > 0) {
      await succeed(
        executor, pinnedLocalGitArgv(lanePath, ['config', '--local', '--', entry.slice(0, cut), entry.slice(cut + 1)]), 'committer',
      );
    }
  }
}

/** Build the repository in `staging`. */
async function build(
  executor: CommandExecutorPort,
  staging: LanePath,
  target: CreateLaneRepositoryRequest,
  clone: CloneFolders,
): Promise<void> {
  const { baseCommit, branchName } = target;
  await succeed(
    executor,
    // An empty template: no hooks and no other files of the host.
    pinnedLocalGitArgv(staging.parent, [
      'init', '--quiet', '--template=', `--object-format=${baseCommit.length === 64 ? 'sha256' : 'sha1'}`,
      `--initial-branch=${branchName}`, '--', staging.path,
    ]),
    'init',
  );
  await borrowHistory(executor, `${staging.path}/.git`, clone);
  await succeed(executor, ['sh', '-c', IGNORE_LIST_SCRIPT, 'fleet-ignore', `${staging.path}/.git`, clone.gitDir], 'ignore-list');
  await succeed(executor, pinnedLocalGitArgv(staging.path, ['remote', 'add', '--', 'origin', target.repositoryAddress]), 'origin');
  await copyCommitter(executor, target.clonePath, staging.path);
  await succeed(executor, pinnedLocalGitArgv(staging.path, ['update-ref', '--stdin']), 'refs', {
    input: `create ${MAIN_REF} ${baseCommit}\ncreate refs/heads/${branchName} ${startOf(target)}\n`,
  });
  await succeed(
    executor,
    pinnedLocalGitArgv(staging.path, ['checkout', '--quiet', '--force', '--no-recurse-submodules', branchName, '--']),
    'checkout',
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (!(await isAsMade(executor, staging.path, target, clone))) {
    throw notKnown('checkout-not-clean');
  }
}

/** Make the ref that keeps the base commit again when it is gone. Another call may do the same at the same time. */
export async function keepLaneBase(executor: CommandExecutorPort, target: LaneRepositoryTarget, lanePath: string): Promise<void> {
  const { keepRef, kept } = await readLaneRefs(executor, target, lanePath);
  if (kept === undefined) {
    const input = `create ${keepRef} ${target.baseCommit}\n`;
    await answered(executor, pinnedLocalGitArgv(target.clonePath, ['update-ref', '--stdin']), 'keep-base', { input });
  }
  if (kept !== target.baseCommit && (await readLaneRefs(executor, target, lanePath)).kept !== target.baseCommit) {
    throw notKnown('base-not-kept');
  }
}

/** Build next to the lane path, then put the result there in one step. */
async function buildAndPlace(
  executor: CommandExecutorPort,
  lane: LanePath,
  target: CreateLaneRepositoryRequest,
  clone: CloneFolders,
): Promise<void> {
  const prefix = `.fleet-new-${laneKey(lane.path)}-`;
  await succeed(executor, SWEEP_ARGV(lane.parent, prefix), 'sweep');
  const name = prefix + randomUUID();
  const staging: LanePath = { parent: lane.parent, name, path: `${lane.parent}/${name}` };
  let placed = false;
  try {
    await build(executor, staging, target, clone);
    // A release that began before `staging` was there may have removed the ref since.
    await keepLaneBase(executor, target, lane.path);
    // -T: an existing folder is never moved into, and one with content is never replaced.
    placed = (await answered(executor, ['mv', '-T', '--', staging.path, lane.path], 'place')).exitCode === 0;
  } finally {
    if (!placed) {
      await executor.run(['rm', '-rf', '--', staging.path], { timeoutMs: LANE_GIT_TIMEOUT_MS }).catch(() => undefined);
    }
  }
  if (!placed) {
    throw (await pathIsFree(executor, lane.path)) ? notKnown('place-failed') : refuse('path-exists-other');
  }
}

/** The head the lane starts at must be a commit of the clone on top of the base, with every object it needs. */
async function checkHead(
  executor: CommandExecutorPort,
  target: CreateLaneRepositoryRequest,
  headCommit: string,
  limits: LaneReceiveLimits,
): Promise<void> {
  const type = await objectType(executor, target.clonePath, headCommit, 'head');
  if (type !== 'commit') {
    throw refuse(type === null ? 'head-missing' : 'not-a-commit');
  }
  await checkHistory(executor, limits, target.clonePath, { baseCommit: target.baseCommit, commit: headCommit });
}

/**
 * What the base commit is in the clone. The caller may have read it from the forge only, so a clone that does not have
 * it fetches its own `origin` once, as it does for a worktree. A fetch that fails leaves the answer as it was.
 */
async function baseTypeOf(executor: CommandExecutorPort, { clonePath, baseCommit }: CreateLaneRepositoryRequest): Promise<string | null> {
  const type = await objectType(executor, clonePath, baseCommit, 'base');
  if (type !== null) {
    return type;
  }
  await answered(executor, pinnedRemoteGitArgv(clonePath, 'fetch', ['--quiet', 'origin']), 'base-fetch', { timeoutMs: FETCH_TIMEOUT_MS });
  return objectType(executor, clonePath, baseCommit, 'base');
}

/** The clone must not hold another state of the lane's branch or base than the one the lane starts with. */
function requireUsableRefs(
  refs: Awaited<ReturnType<typeof readLaneRefs>>,
  { baseCommit, headCommit }: CreateLaneRepositoryRequest,
): void {
  if (refs.tip !== undefined && refs.tip !== headCommit) {
    throw refuse(headCommit === undefined ? 'branch-exists' : 'branch-moved');
  }
  if (refs.usedElsewhere) {
    throw refuse('branch-in-use');
  }
  if (refs.kept !== undefined && refs.kept !== baseCommit) {
    throw refuse('base-differs');
  }
}

export async function createLaneRepository(
  executor: CommandExecutorPort,
  target: CreateLaneRepositoryRequest,
  limits: LaneReceiveLimits,
): Promise<{ readonly outcome: 'created' | 'already-created' }> {
  const { clonePath, baseCommit, headCommit } = target;
  await requireTrustedClone(executor, target);
  const lane = await physicalLanePath(executor, target);
  const clone = await readCloneFolders(executor, clonePath);
  const type = await baseTypeOf(executor, target);
  if (type !== 'commit') {
    throw refuse(type === null ? 'base-missing' : 'not-a-commit');
  }
  if (headCommit !== undefined) {
    await checkHead(executor, target, headCommit, limits);
  }
  const refs = await readLaneRefs(executor, target, lane.path);
  // Without a head the branch must not exist in the clone; with one it is there, or is made there, at that head.
  if (!(await pathIsFree(executor, lane.path))) {
    if (refs.kept === baseCommit && refs.tip === headCommit && (await isAsMade(executor, lane.path, target, clone))) {
      return { outcome: 'already-created' };
    }
    throw refuse('path-exists-other');
  }
  if ((await heldFolders(executor, lane)).length > 0) {
    throw refuse('lane-set-aside');
  }
  requireUsableRefs(refs, target);
  // The only refs written to the clone, but for those of a fetch. `create` makes only a ref that is not there yet, and both are made or none.
  const missing = [
    ...(refs.kept === undefined ? [`create ${refs.keepRef} ${baseCommit}\n`] : []),
    ...(headCommit !== undefined && refs.tip === undefined ? [`create ${refs.branchRef} ${headCommit}\n`] : []),
  ];
  if (missing.length > 0) {
    await succeed(executor, pinnedLocalGitArgv(clonePath, ['update-ref', '--stdin']), 'keep-base', { input: missing.join('') });
  }
  await buildAndPlace(executor, lane, target, clone);
  return { outcome: 'created' };
}
