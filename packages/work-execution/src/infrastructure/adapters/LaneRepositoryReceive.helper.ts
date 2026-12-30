/**
 * Receiving one commit of a lane into the shared clone.
 *
 * Git never runs in the lane's repository. `git upload-pack` reads the configuration, `.git` file, alternates,
 * shallow list and links of the repository it serves, and the local transport removes the caller's `GIT_*` settings
 * from its environment (`git rev-parse --local-env-vars` lists them), so pins on the caller's side do not reach it.
 * Instead only the lane's object files are copied, by a stream with a size limit, into a repository made here. That
 * one has our configuration, no hooks and no refs.
 *
 * Git finds an object by the name of its file or by a pack's index, and does not compute that name again when it walks
 * a history. So the copy is never asked about the history: all its objects are packed and indexed into a second
 * repository made here, and `git index-pack` names each one by its content. Only that second repository borrows from the
 * clone, so there one name means one content.
 *
 * From there the commit is PUSHED into the clone. `git fetch` with `fsckObjects` leaves refused objects in the store,
 * and a second fetch then accepts them (git-config, `transfer.fsckObjects`). `git receive-pack` keeps what it
 * receives apart until the object checks and the check that nothing is missing have passed.
 *
 * Limit: a process of the lane that is still running can change the files while they are copied. It can only change
 * whether the commit arrives, not what arrives: the commit is named by its full id and every object is hashed again.
 */

import { randomUUID } from 'node:crypto';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReceiveLaneCommitRequest } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { borrowHistory } from './LaneRepositoryCreate.helper.js';
import {
  LANE_GIT_TIMEOUT_MS,
  LANE_LEFTOVER_MINUTES,
  answered,
  ask,
  laneKey,
  notKnown,
  objectType,
  physicalLanePath,
  readCloneFolders,
  readLaneRefs,
  refuse,
  requireTrustedClone,
  succeed,
} from './LaneRepositoryGit.helper.js';

export interface LaneReceiveLimits {
  /** Most bytes read from the lane's object files. */
  readonly maxBytes: number;
  /** Most seconds one step runs on the lane host. */
  readonly stepSeconds: number;
}
export const DEFAULT_LANE_RECEIVE_LIMITS: LaneReceiveLimits = { maxBytes: 256 * 1024 * 1024, stepSeconds: 300 };

/** Settings that change what a push into the clone checks or updates. */
const RECEIVE_CONFIG_KEYS: readonly RegExp[] = [/^receive\..+$/is, /^transfer\..+$/is];

/** The folder is private, and folders of stopped calls for the same lane are removed first. */
const STORE_SCRIPT =
  'umask 077; mkdir -p -- "$1" && find "$1" -mindepth 1 -maxdepth 1 -name "$2*" -mmin "+$4" -exec rm -rf -- {} + && ' +
  'mkdir -- "$1/$2$3"';

const NOT_A_LANE_REPOSITORY = 40;
const TOO_LARGE = 41;
/**
 * Copies the object files of the lane "$1" to the repository "$2", at most "$3" bytes. `tar` records a link or a pipe
 * and never opens it; both are refused afterwards, in the copy. Only packs with their index and loose objects stay:
 * every other file (alternates, commit graphs and more) would tell git something about the objects.
 */
const COPY_SCRIPT = [
  'umask 077',
  'cd -P -- "$1" && [ "$(pwd -P)" = "$1" ] || exit 1',
  `for p in .git .git/objects; do if [ -L "$p" ] || [ -f "$p" ]; then exit ${NOT_A_LANE_REPOSITORY}; fi; done`,
  'cd -P .git/objects || exit 1',
  `[ "$(pwd -P)" = "$1/.git/objects" ] || exit ${NOT_A_LANE_REPOSITORY}`,
  '{ tar -cf - --exclude=./info . 2>/dev/null; echo "$?" > "$2/tar-exit"; } | head -c "$(($3 + 1))" > "$2/lane.tar" || exit 1',
  `[ "$(wc -c < "$2/lane.tar")" -le "$3" ] || exit ${TOO_LARGE}`,
  '[ "$(cat "$2/tar-exit")" = 0 ] || exit 1',
  'cd -- "$2/objects" && tar -xf ../lane.tar --no-same-owner --no-same-permissions && rm -f ../lane.tar ../tar-exit || exit 1',
  'chmod -R u+rwX . || exit 1',
  `other=$(find . ! -type d ! -type f -print | head -n 1) && [ -z "$other" ] || exit ${NOT_A_LANE_REPOSITORY}`,
  "find . -type f ! -path './pack/pack-*.pack' ! -path './pack/pack-*.idx' ! -path './[0-9a-f][0-9a-f]/*' -exec rm -f -- {} + || exit 1",
  'mkdir -p info pack',
].join('\n');

/**
 * Stores every object of the repository "$1" in the empty repository "$2" under the name its content has. The rest of
 * the arguments is the git command to use. Nothing here depends on an object being good: it is only read and named.
 */
const RENAME_SCRIPT = [
  'umask 077',
  'copy=$1; store=$2; shift 2',
  'cd -- "$copy" || exit 1',
  `"$@" cat-file --batch-all-objects --unordered --buffer --batch-check='%(objectname)' > ids || exit 1`,
  '[ -s ids ] || exit 0',
  '"$@" pack-objects --stdout --quiet --window=0 < ids > all.pack || exit 1',
  'cd -- "$store" && "$@" index-pack --stdin < "$copy/all.pack" > index-name || exit 1',
].join('\n');

/** `timeout` runs on the lane host: ending the connection alone would leave the command running there. */
function limited(limits: LaneReceiveLimits, argv: readonly string[]): string[] {
  return ['timeout', '-k', '5', String(limits.stepSeconds), ...argv];
}
/** What `timeout` exits with when it ended the command, or had to kill it. */
const TIMEOUT_EXITS: readonly (number | null)[] = [124, 137];

async function runLimited(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  argv: readonly string[],
  what: string,
): Promise<CommandRunResult> {
  const run = await answered(executor, limited(limits, argv), what, { timeoutMs: limits.stepSeconds * 1000 + 30_000 });
  if (TIMEOUT_EXITS.includes(run.exitCode)) {
    throw notKnown(`${what}-timed-out`);
  }
  return run;
}

async function copyObjects(executor: CommandExecutorPort, limits: LaneReceiveLimits, lanePath: string, store: string): Promise<void> {
  const run = await runLimited(
    executor, limits, ['sh', '-c', COPY_SCRIPT, 'fleet-copy', lanePath, store, String(limits.maxBytes)], 'copy',
  );
  if (run.exitCode === NOT_A_LANE_REPOSITORY) {
    throw refuse('not-a-lane-repository');
  }
  if (run.exitCode === TOO_LARGE) {
    throw refuse('too-large');
  }
  if (run.exitCode !== 0) {
    throw notKnown('copy-failed');
  }
}

async function nameByContent(executor: CommandExecutorPort, limits: LaneReceiveLimits, copy: string, store: string): Promise<void> {
  const run = await runLimited(
    executor, limits, ['sh', '-c', RENAME_SCRIPT, 'fleet-rename', copy, store, ...pinnedLocalGitArgv('.', [])], 'objects-read',
  );
  if (run.exitCode !== 0) {
    throw notKnown('objects-read-failed');
  }
}

/** The commit must be on top of the base and of the lane's last result, with every object it needs. */
async function checkHistory(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  store: string,
  { baseCommit, commit }: ReceiveLaneCommitRequest,
  tip: string | undefined,
): Promise<void> {
  const contains = (ancestor: string) =>
    ask(executor, limited(limits, pinnedLocalGitArgv(store, ['merge-base', '--is-ancestor', ancestor, commit])), 'history');
  if (!(await contains(baseCommit))) {
    throw refuse('not-on-base');
  }
  if (tip !== undefined && !(await contains(tip))) {
    throw refuse('not-a-fast-forward');
  }
  const listed = await runLimited(
    executor, limits, pinnedLocalGitArgv(store, ['rev-list', '--objects', '--quiet', '--missing=print', commit, `^${baseCommit}`]), 'objects',
  );
  if (listed.exitCode !== 0) {
    throw notKnown('objects-failed');
  }
  if (listed.stdout !== '') {
    throw refuse('incomplete');
  }
}

/** The receiving side as one command line of constants: git gives it to a shell, with the clone's path added. */
const RECEIVE_PACK = [
  'env', 'GIT_NO_LAZY_FETCH=1', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', ...CLONE_GIT_CONFIG_PINS,
  '-c', 'receive.fsckObjects=true', '-c', 'receive.autogc=false', 'receive-pack',
].join(' ');

/** Move the branch in the clone from `tip` (or from nothing) to the commit, with its objects. */
async function pushToClone(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  store: string,
  gitDir: string,
  request: ReceiveLaneCommitRequest,
  tip: string | undefined,
): Promise<void> {
  const ref = `refs/heads/${request.branchName}`;
  const run = await runLimited(executor, limits, [
    'env', 'LC_ALL=C', 'GIT_ALLOW_PROTOCOL=file', 'GIT_NO_LAZY_FETCH=1', 'GIT_TERMINAL_PROMPT=0', ...RECORDED_OBJECTS_GIT_ENV_VARS,
    'git', '-C', store, ...CLONE_GIT_CONFIG_PINS,
    'push', '--porcelain', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', '--no-signed',
    `--force-with-lease=${ref}:${tip ?? ''}`, `--receive-pack=${RECEIVE_PACK}`, '--', gitDir, `${request.commit}:${ref}`,
  ], 'transfer');
  if (run.exitCode === 0) {
    return;
  }
  if (run.stderr.includes('fsck error in pack')) {
    throw refuse('objects-refused');
  }
  if (/^!\t.*\t\[(?:remote )?rejected\] (?!\(unpacker error\))/m.test(run.stdout)) {
    throw refuse('branch-not-updated');
  }
  throw notKnown('transfer-failed');
}

export async function receiveLaneCommit(
  executor: CommandExecutorPort,
  request: ReceiveLaneCommitRequest,
  limits: LaneReceiveLimits,
): Promise<{ readonly outcome: 'received' | 'already-received' }> {
  const { clonePath, baseCommit, commit } = request;
  await requireTrustedClone(executor, request, RECEIVE_CONFIG_KEYS);
  const lane = await physicalLanePath(executor, request);
  const { kept, tip } = await readLaneRefs(executor, request, lane.path);
  if (kept !== baseCommit) {
    throw refuse('lane-not-known');
  }
  if (commit === baseCommit) {
    throw refuse('no-new-commit');
  }
  if (tip === commit) {
    return { outcome: 'already-received' };
  }
  const clone = await readCloneFolders(executor, clonePath);
  const folder = `${clone.gitDir}/fleet-incoming`;
  const prefix = `${laneKey(lane.path)}-`;
  const id = randomUUID();
  const copy = `${folder}/${prefix}${id}`;
  const store = `${copy}/named`;
  try {
    await succeed(executor, ['sh', '-c', STORE_SCRIPT, 'fleet-store', folder, prefix, id, String(LANE_LEFTOVER_MINUTES)], 'store');
    for (const repository of [copy, store]) {
      await succeed(
        executor,
        pinnedLocalGitArgv(folder, [
          'init', '--quiet', '--bare', '--template=', `--object-format=${commit.length === 64 ? 'sha256' : 'sha1'}`, '--', repository,
        ]),
        'store',
      );
    }
    await copyObjects(executor, limits, lane.path, copy);
    await nameByContent(executor, limits, copy, store);
    // Asked before anything is borrowed, so a commit that only the clone has is not taken for the lane's.
    const type = await objectType(executor, store, commit, 'commit');
    if (type !== 'commit') {
      throw refuse(type === null ? 'commit-missing' : 'not-a-commit');
    }
    await borrowHistory(executor, store, clone);
    await checkHistory(executor, limits, store, request, tip);
    await pushToClone(executor, limits, store, clone.gitDir, request, tip);
  } finally {
    await executor.run(['rm', '-rf', '--', copy], { timeoutMs: LANE_GIT_TIMEOUT_MS }).catch(() => undefined);
  }
  if ((await readLaneRefs(executor, request, lane.path)).tip !== commit) {
    throw notKnown('branch-not-confirmed');
  }
  return { outcome: 'received' };
}
