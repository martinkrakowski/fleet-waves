/**
 * Receiving one commit of a lane into the shared clone, on top of its last result or in place of it.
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

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReceiveLaneCommitRequest, ReplaceLaneCommitRequest } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { CLONE_GIT_CONFIG_PINS, AS_RECORDED_GIT_ENV_VARS, pinnedGitFolderArgv, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { borrowHistory } from './LaneRepositoryCreate.helper.js';
import {
  LANE_GIT_TIMEOUT_MS,
  LANE_LEFTOVER_MINUTES,
  answered,
  checkHistory,
  laneKey,
  notKnown,
  objectType,
  physicalLanePath,
  readCloneFolders,
  readLaneRefs,
  readRefs,
  refuse,
  requireTrustedClone,
  runLimited,
  succeed,
  type CloneFolders,
  type LanePath,
  type LaneReceiveLimits,
} from './LaneRepositoryGit.helper.js';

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
    executor, limits, ['sh', '-c', RENAME_SCRIPT, 'fleet-rename', copy, store, ...pinnedGitFolderArgv('.', [])], 'objects-read',
  );
  if (run.exitCode !== 0) {
    throw notKnown('objects-read-failed');
  }
}

/** The receiving side as one command line of constants: git gives it to a shell, with the clone's path added. */
const RECEIVE_PACK = [
  'env', 'GIT_NO_LAZY_FETCH=1', ...AS_RECORDED_GIT_ENV_VARS, 'git', ...CLONE_GIT_CONFIG_PINS,
  '-c', 'receive.fsckObjects=true', '-c', 'receive.autogc=false', 'receive-pack',
].join(' ');

/** One ref of the clone: from the commit it must name now (undefined: it must not exist) to another one. */
interface RefMove {
  readonly ref: string;
  readonly from: string | undefined;
  readonly to: string;
}

/** Move the refs in the clone, all of them or none, with the objects they need. */
async function pushToClone(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  store: string,
  gitDir: string,
  moves: readonly RefMove[],
): Promise<void> {
  const run = await runLimited(executor, limits, [
    'env', 'LC_ALL=C', 'GIT_ALLOW_PROTOCOL=file', 'GIT_NO_LAZY_FETCH=1', 'GIT_TERMINAL_PROMPT=0', ...AS_RECORDED_GIT_ENV_VARS,
    'git', '-C', store, ...CLONE_GIT_CONFIG_PINS, '--git-dir=.',
    'push', '--porcelain', '--atomic', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', '--no-signed',
    ...moves.map(({ ref, from }) => `--force-with-lease=${ref}:${from ?? ''}`), `--receive-pack=${RECEIVE_PACK}`,
    '--', gitDir, ...moves.map(({ ref, to }) => `${to}:${ref}`),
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

/**
 * Copy the lane's objects, name them by their content and find the commit among them. `work` then gets the repository
 * that holds them and borrows the clone's history; the repository is gone afterwards.
 */
async function withLaneObjects(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  lane: LanePath,
  clone: CloneFolders,
  commit: string,
  work: (store: string) => Promise<void>,
): Promise<void> {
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
    const type = await objectType(executor, store, commit, 'commit', pinnedGitFolderArgv);
    if (type !== 'commit') {
      throw refuse(type === null ? 'commit-missing' : 'not-a-commit');
    }
    await borrowHistory(executor, store, clone);
    await work(store);
  } finally {
    await executor.run(['rm', '-rf', '--', copy], { timeoutMs: LANE_GIT_TIMEOUT_MS }).catch(() => undefined);
  }
}

export async function receiveLaneCommit(
  executor: CommandExecutorPort,
  request: ReceiveLaneCommitRequest,
  limits: LaneReceiveLimits,
): Promise<{ readonly outcome: 'received' | 'already-received' }> {
  const { clonePath, baseCommit, commit } = request;
  await requireTrustedClone(executor, request, RECEIVE_CONFIG_KEYS);
  const lane = await physicalLanePath(executor, request);
  const { branchRef, kept, tip } = await readLaneRefs(executor, request, lane.path);
  if (kept !== baseCommit) {
    throw refuse(kept === undefined ? 'lane-not-known' : 'base-differs');
  }
  if (commit === baseCommit) {
    throw refuse('no-new-commit');
  }
  if (tip === commit) {
    return { outcome: 'already-received' };
  }
  const clone = await readCloneFolders(executor, clonePath);
  await withLaneObjects(executor, limits, lane, clone, commit, async (store) => {
    await checkHistory(executor, limits, store, request, tip, pinnedGitFolderArgv);
    await pushToClone(executor, limits, store, clone.gitDir, [{ ref: branchRef, from: tip, to: commit }]);
  });
  if ((await readLaneRefs(executor, request, lane.path)).tip !== commit) {
    throw notKnown('branch-not-confirmed');
  }
  return { outcome: 'received' };
}

/**
 * Receive one commit of the lane under a ref of its own that must not be there yet, for work that is saved beside the
 * lane's branch. The commit passes the same checks as any other; the branch and the kept base stay as they are.
 * The caller has read the lane folder before, with the base the clone keeps for it.
 */
export async function receiveLaneCommitAs(
  executor: CommandExecutorPort,
  request: ReceiveLaneCommitRequest,
  ref: string,
  limits: LaneReceiveLimits,
): Promise<void> {
  const { commit } = request;
  await requireTrustedClone(executor, request, RECEIVE_CONFIG_KEYS);
  const lane = await physicalLanePath(executor, request);
  const clone = await readCloneFolders(executor, request.clonePath);
  await withLaneObjects(executor, limits, lane, clone, commit, async (store) => {
    await checkHistory(executor, limits, store, request, undefined, pinnedGitFolderArgv);
    await pushToClone(executor, limits, store, clone.gitDir, [{ ref, from: undefined, to: commit }]);
  });
}

/** True: the archive ref names exactly this commit, directly. False: it is not there. Anything else is left alone and refused. */
async function archiveIsWritten(executor: CommandExecutorPort, clonePath: string, ref: string, commit: string): Promise<boolean> {
  const refs = await readRefs(executor, clonePath, [ref], 'archive-ref', '%(symref)');
  if (refs.size === 0) {
    return false;
  }
  if (refs.size !== 1 || refs.get(`${ref} `) !== commit) {
    throw refuse('archive-ref-taken');
  }
  return true;
}

/**
 * Move the kept base in a clone whose branch is at the new commit already. The clone checked the objects of that commit
 * when it took them, so the lane folder is not needed and not read. The base moves only while the branch and the archive
 * ref still name what was read. Whether it moved is decided by the read after it, so its exit code is not looked at.
 */
async function moveKeptBase(
  executor: CommandExecutorPort,
  clonePath: string,
  move: { readonly keepRef: string; readonly from: string; readonly to: string },
  unchanged: ReadonlyArray<readonly [ref: string, commit: string]>,
): Promise<void> {
  const lines = [...unchanged.map(([ref, commit]) => `verify ${ref} ${commit}`), `update ${move.keepRef} ${move.to} ${move.from}`];
  await answered(
    executor, pinnedLocalGitArgv(clonePath, ['update-ref', '--no-deref', '--stdin']), 'keep-ref', { input: `${lines.join('\n')}\n` },
  );
}

export async function replaceLaneCommit(
  executor: CommandExecutorPort,
  request: ReplaceLaneCommitRequest,
  limits: LaneReceiveLimits,
): Promise<{ readonly outcome: 'replaced' | 'already-replaced'; readonly archiveRef: string }> {
  const { clonePath, baseCommit, replacedCommit, commit, newBaseCommit } = request;
  await requireTrustedClone(executor, request, RECEIVE_CONFIG_KEYS);
  const lane = await physicalLanePath(executor, request);
  const { branchRef, keepRef, kept, tip } = await readLaneRefs(executor, request, lane.path);
  if (kept !== baseCommit && kept !== newBaseCommit) {
    throw refuse(kept === undefined ? 'lane-not-known' : 'base-differs');
  }
  // The name a saved head gets when the plain one is taken: a run can have more than one replaced commit.
  const archiveRef = `refs/archive/${request.runId}.${replacedCommit.slice(0, 12)}`;
  const archived = await archiveIsWritten(executor, clonePath, archiveRef, replacedCommit);
  // A branch that is at the new commit already was moved by an earlier call only if that call kept the replaced one.
  if (tip !== replacedCommit && !(tip === commit && archived)) {
    throw refuse('branch-moved');
  }
  if (tip === commit && kept === newBaseCommit) {
    return { outcome: 'already-replaced', archiveRef };
  }
  const baseType = await objectType(executor, clonePath, newBaseCommit, 'base');
  if (baseType !== 'commit') {
    throw refuse(baseType === null ? 'base-missing' : 'not-a-commit');
  }
  if (tip === commit) {
    await checkHistory(executor, limits, clonePath, { baseCommit: newBaseCommit, commit });
    await moveKeptBase(executor, clonePath, { keepRef, from: kept, to: newBaseCommit }, [[branchRef, commit], [archiveRef, replacedCommit]]);
  } else {
    const clone = await readCloneFolders(executor, clonePath);
    await withLaneObjects(executor, limits, lane, clone, commit, async (store) => {
      await checkHistory(executor, limits, store, { baseCommit: newBaseCommit, commit }, undefined, pinnedGitFolderArgv);
      if (!archived) {
        // The zero id: only a ref that is not there yet is made. The read after it decides.
        await answered(
          executor,
          pinnedLocalGitArgv(clonePath, [
            'update-ref', '--no-deref', '-m', 'fleet archive before replace', archiveRef, replacedCommit, '0'.repeat(replacedCommit.length),
          ]),
          'archive-ref',
        );
        if (!(await archiveIsWritten(executor, clonePath, archiveRef, replacedCommit))) {
          throw notKnown('archive-ref-failed');
        }
      }
      await pushToClone(executor, limits, store, clone.gitDir, [
        { ref: branchRef, from: tip, to: commit },
        { ref: keepRef, from: kept, to: newBaseCommit },
      ]);
    });
  }
  const after = await readLaneRefs(executor, request, lane.path);
  if (after.tip !== commit || after.kept !== newBaseCommit) {
    throw notKnown('branch-not-confirmed');
  }
  return { outcome: 'replaced', archiveRef };
}
