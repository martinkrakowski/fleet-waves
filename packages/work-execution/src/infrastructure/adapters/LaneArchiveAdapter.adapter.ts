/**
 * LaneArchiveAdapter: `LaneArchivePort` over a folder on the worktree's own host. One archive is
 *
 *   <archive root>/<run id>/<head, 12 hex>-<tree, 12 hex>-<record, 12 hex>/
 *     changes.diff                    base to the worktree's full state, uncommitted and untracked files included
 *     <run id>.<head, 12 hex>.bundle  the run's own commits, so history and messages survive (absent when it has none)
 *     brief.md                        the frozen brief (absent when it cannot be saved; `meta.json` then says why)
 *     left-out.json                   every file git ignores, which is not saved: path, size and reason, no content
 *     meta.json                       ids, base, head, tree, reason, digests, brief status, the secret-shape flag
 *
 * The base is the merge base with the default branch, so any up-to-date clone can restore: check out `baseCommit` and
 * apply `changes.diff`, or fetch the bundle for the commits. It is `main` for a run on a chain branch too: that branch may
 * be gone by the time of a restore. A clone without `origin/main` is refused as `no-base`.
 *
 * The name is the state (`record` covers the brief and the left-out list), so the same state is archived once and
 * another state gets its own folder. An archive is built under `.staging-*` beside its final name, proven there, moved
 * into place whole, and the folder that names it is flushed before the answer; nothing ever writes into a finished
 * one. A crash leaves at most a `.staging-*` folder, which is never read as an archive.
 *
 * The proof is the same for an archive just written and for one found, and takes nothing on trust from `meta.json`:
 * the folder holds exactly the files this state needs, each matches its recorded digest, the bundle holds every commit
 * of the run, and `changes.diff` applied to the base in an empty repository that holds the base's files and nothing
 * else gives the worktree's own tree id. (In the clone, git would take a binary file's content from the object store
 * instead of the diff, so a damaged diff could pass.) The worktree and the brief are read again at the end; a change in
 * between is a refusal.
 *
 * Sizes are read before anything is copied, and a state above the bound is refused, never cut off.
 *
 * With `restore` given, the same proof is run for what a resume does: the saved patch on HEAD (or HEAD alone) must give
 * the worktree's own tree too, or the answer is a refusal.
 *
 * Every command is an argv array run on the recorded host; no content, path or command output is reported, and no
 * saved content is read back to this process. Needs GNU coreutils, findutils 4.9, util-linux and grep with `-P` on
 * the host.
 */

import { createHash, randomBytes } from 'node:crypto';

import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import type {
  ArchiveLaneRequest,
  ArchiveLaneResult,
  LaneArchivePort,
  LaneArchiveRefusal,
  LaneArchiveUsage,
} from '../../application/ports/out/LaneArchivePort.out-port.js';
import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { WorkspacePort } from '../../application/ports/out/WorkspacePort.out-port.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { nestedRepositoryState, pinnedGitFolderArgv, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { judgeLaneArchiveRoot } from './LaneArchiveRoot.helper.js';
import { targetIsValid } from './LaneRepositoryAdapter.adapter.js';
import { LaneRepositoryStop } from './LaneRepositoryGit.helper.js';
import { readLaneFolder } from './LaneRepositoryRemove.helper.js';
import { resolvePhysicalPath } from './ResolvePhysicalPath.helper.js';
import { RECOVERY_GIT_CONFIG, isAbsoluteNormalisedPath } from './WorkspaceAdapter.adapter.js';

const COMMAND_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_REF = 'refs/remotes/origin/main';
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const SAFE_REASON = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,127}$/;
const LFS_OFF: readonly string[] = [
  '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
];
const DIFF_FILE = 'changes.diff';
const BRIEF_FILE = 'brief.md';
const META_FILE = 'meta.json';
const LEFT_OUT_FILE = 'left-out.json';
/** Most bytes one archive may hold, and most bytes of files one attempt may copy to make it. */
const DEFAULT_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_LEFT_OUT_ENTRIES = 20_000;
/** Folders a build or an install makes again: listed as one entry each. */
const REBUILDABLE = ['node_modules', 'dist', '.turbo', '.next', '.nitro', '.output', 'coverage'];
const KEY_LIKE_NAME = /^\.env|^\.(?:npmrc|netrc|pgpass)$|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc)$|^id_[a-z0-9]+$|secret|credential|passw|token|auth/i;
/** How a shell reports a command that SIGXFSZ ended: it reached its file size limit. */
const FILE_SIZE_EXIT = 128 + 25;
type AnsweredRun = CommandRunResult & { readonly exitCode: number };
/**
 * Copy `$2` in the folder `$1` to `$3`. The shell first stands in the folder and checks where it really stands, and `dd`
 * opens the file without following a link, so a link put there after the checks is an error, never another file's content.
 */
const COPY_PLAIN_FILE = 'cd -- "$1" && [ "$(pwd -P)" = "$1" ] && exec dd if="./$2" of="$3" iflag=nofollow bs=1M status=none';
/** One pattern for one pass over the saved content: which shape matched is not recorded. */
const SECRET_SHAPE = LANE_DIFF_SECRET_PATTERNS.map((pattern) => `(?:${pattern.regex.source})`).join('|');

export interface LaneArchiveAdapterOptions {
  /** The archive root from the installation policy: an absolute folder on every lane host. */
  readonly archiveRoot: string;
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
  /** Writes the bundle of the run's own commits; it also refuses a folder inside the clone or a worktree. */
  readonly workspace: Required<Pick<WorkspacePort, 'bundleWorktreeHead'>>;
  /** The size bound; default 256 MiB. A state above it is refused. */
  readonly maxArchiveBytes?: number;
}

type BriefMissing = 'not-recorded' | 'outside-worktree' | 'not-found' | 'not-a-plain-file';
type BriefStatus = { readonly status: 'saved' } | { readonly status: 'missing'; readonly reason: BriefMissing };
interface LeftOut {
  readonly path: string;
  readonly bytes: number;
  readonly reason: 'saved-as-brief' | 'key-like-name' | 'rebuildable' | 'ignored-by-git';
}
/** What an archive of the present state must hold beside the diff and the bundle. */
interface StateRecord {
  readonly brief: BriefStatus;
  readonly leftOut: { readonly entries: number; readonly bytes: number; readonly keyLike: number };
  /** Digests of `left-out.json` and, when it is saved, `brief.md`. */
  readonly sha256: Readonly<Record<string, string>>;
}

/** Ends an archive attempt with its answer; everything staged is removed on the way out. */
class Stop extends Error {
  constructor(readonly answer: Exclude<ArchiveLaneResult, { outcome: 'archived' }>) {
    super('lane archive stopped');
  }
}
const refused = (reason: LaneArchiveRefusal): Stop => new Stop({ outcome: 'refused', reason });
const unknown = (step: string): Stop => new Stop({ outcome: 'unknown', step });

export class LaneArchiveAdapter implements LaneArchivePort {
  constructor(private readonly options: LaneArchiveAdapterOptions) {}

  async archiveLane(request: ArchiveLaneRequest): Promise<ArchiveLaneResult> {
    try {
      const executor = this.checked(request);
      return await new LaneArchiveRun(executor, this.options, request).archive();
    } catch (error) {
      return error instanceof Stop ? error.answer : { outcome: 'unknown', step: 'threw' };
    }
  }

  async laneArchiveUsage(recordedHost: AttemptRunnerRecord): Promise<LaneArchiveUsage> {
    const { archiveRoot } = this.options;
    try {
      const resolved = this.options.executorForRecordedHost(recordedHost);
      if (!resolved.ok || !isAbsoluteNormalisedPath(archiveRoot)) {
        return { outcome: 'unknown' };
      }
      const options = { timeoutMs: COMMAND_TIMEOUT_MS, maxBufferBytes: MAX_OUTPUT_BYTES };
      const there = await resolved.executor.run(['test', '-e', archiveRoot], options);
      if (there.exitCode === 1 && there.error === undefined) {
        return { outcome: 'measured', archives: 0, bytes: 0 };
      }
      const listed = await resolved.executor.run(['find', archiveRoot, '-type', 'f', '-printf', '%s %f\\n'], options);
      if (there.exitCode !== 0 || listed.exitCode !== 0 || listed.error !== undefined) {
        return { outcome: 'unknown' };
      }
      const files = listed.stdout.split('\n').filter((line) => line !== '').map((line) => line.split(' ', 2));
      const bytes = files.reduce((sum, [size]) => sum + Number(size), 0);
      return Number.isSafeInteger(bytes)
        ? { outcome: 'measured', archives: files.filter(([, name]) => name === META_FILE).length, bytes }
        : { outcome: 'unknown' };
    } catch {
      return { outcome: 'unknown' };
    }
  }

  private checked(request: ArchiveLaneRequest): CommandExecutorPort {
    const paths = [this.options.archiveRoot, request.repositoryRoot, request.worktreeRoot, request.worktreePath];
    if (
      !paths.every((path) => isAbsoluteNormalisedPath(path)) ||
      !request.worktreePath.startsWith(`${request.worktreeRoot}/`) ||
      !LANE_RUN_ID_PATTERN.test(request.runId) ||
      !SAFE_ID.test(request.workOrderId) ||
      !SAFE_ID.test(request.attemptId) ||
      !OBJECT_ID.test(request.expectedHead) ||
      (typeof request.restore?.patchPath === 'string' && !isAbsoluteNormalisedPath(request.restore.patchPath)) ||
      !Number.isFinite(Date.parse(request.nowIso)) ||
      (request.laneRepository !== undefined && !namesTheSameFolder(request, request.laneRepository))
    ) {
      throw refused('invalid-request');
    }
    const resolved = this.options.executorForRecordedHost(request.recordedHost);
    if (!resolved.ok) {
      throw unknown('no-executor');
    }
    return resolved.executor;
  }
}

function namesTheSameFolder(request: ArchiveLaneRequest, target: NonNullable<ArchiveLaneRequest['laneRepository']>): boolean {
  return (
    targetIsValid(target) &&
    target.clonePath === request.repositoryRoot &&
    target.worktreeRoot === request.worktreeRoot &&
    target.worktreePath === request.worktreePath &&
    target.branchName === `fleet/${request.runId}`
  );
}

/** One archive attempt. */
class LaneArchiveRun {
  private readonly runDir: string;
  private readonly staging: string;
  /** Scratch space of this attempt, on the archive's filesystem: indexes, objects, the proof repository. */
  private readonly work: string;
  /** The git directory whose objects the worktree uses, set once the worktree was proven to belong to the clone. */
  private gitDir = '';
  /**
   * Where the default branch is read. A repository of its own knows it only as it was when the lane began, so there the
   * clone answers, which holds the lane's commits too.
   */
  private readonly history: string;
  private readonly maxBytes: number;

  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: LaneArchiveAdapterOptions,
    private readonly request: ArchiveLaneRequest,
  ) {
    this.runDir = `${options.archiveRoot}/${request.runId}`;
    this.staging = `${this.runDir}/.staging-${randomBytes(8).toString('hex')}`;
    this.work = `${this.staging}/work`;
    this.maxBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
    this.history = request.laneRepository === undefined ? request.worktreePath : request.repositoryRoot;
  }

  async archive(): Promise<ArchiveLaneResult> {
    const { request } = this;
    await this.checkRoot();
    // Judged before anything is written: the bundle call resolves every link and knows every registered worktree.
    await this.bundle(this.runDir, false);
    await this.checkWorktree();
    const base = await this.mergeBase();
    await this.checkFilters();
    await this.makeStaging();
    try {
      const treeId = await this.worktreeTree('index');
      await this.checkChanges(base, treeId);
      await this.proveRestore(treeId);
      const record = await this.stageRecord();
      const name = [request.expectedHead, treeId, createHash('sha256').update(JSON.stringify(record)).digest('hex')];
      const final = `${this.runDir}/${name.map((id) => id.slice(0, 12)).join('-')}`;
      const existing = await this.existing(final, treeId, record);
      if (existing !== null) {
        await this.refuseChanged(treeId, record);
        return existing;
      }
      const secretShaped = await this.stage(base, treeId, record);
      await this.refuseChanged(treeId, record);
      await this.publish(final);
      return { outcome: 'archived', location: final, treeId, existing: false, secretShaped };
    } finally {
      // Only ever this attempt's own staging folder; gone already when it was moved into place.
      await this.run(['rm', '-rf', '--', this.staging]).catch(() => undefined);
    }
  }

  /** The archive root neither is nor contains the home folder, the clone or the worktree root. */
  private async checkRoot(): Promise<void> {
    const { repositoryRoot, worktreeRoot } = this.request;
    const judged = await judgeLaneArchiveRoot(this.executor, this.options.archiveRoot, [repositoryRoot, worktreeRoot], COMMAND_TIMEOUT_MS);
    if (judged === 'unknown') {
      throw unknown('archive-root');
    }
    if (judged === 'unsafe') {
      throw refused('archive-root-unsafe');
    }
  }

  /** The folder is the linked worktree of this clone that git lists at exactly this path, at the expected HEAD. */
  private async checkWorktree(): Promise<void> {
    const { repositoryRoot, worktreePath, expectedHead, laneRepository } = this.request;
    if (laneRepository !== undefined) {
      await this.checkLaneRepository(laneRepository);
      return;
    }
    const own = await this.git(worktreePath, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir']);
    const clone = await this.git(repositoryRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const [top, common, gitDir] = own.stdout.split('\n');
    if (own.exitCode !== 0 || clone.exitCode !== 0 || top !== worktreePath || common !== clone.stdout.trim() || gitDir === common) {
      throw refused('not-a-lane-worktree');
    }
    this.gitDir = common;
    if ((await this.head()) !== expectedHead) {
      throw refused('head-moved');
    }
  }

  /** The folder is the repository the request names, with its branch at the expected HEAD. */
  private async checkLaneRepository(target: NonNullable<ArchiveLaneRequest['laneRepository']>): Promise<void> {
    let folder: Awaited<ReturnType<typeof readLaneFolder>>;
    try {
      folder = await readLaneFolder(this.executor, target);
    } catch (error) {
      throw error instanceof LaneRepositoryStop && error.answer.outcome === 'refused' ? refused('not-a-lane-worktree') : unknown('lane-repository');
    }
    if (folder === null) {
      throw refused('not-a-lane-worktree');
    }
    if (folder.head !== this.request.expectedHead) {
      throw refused('head-moved');
    }
    this.gitDir = `${target.worktreePath}/.git`;
  }

  private async head(): Promise<string> {
    return this.objectId(await this.git(this.request.worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']), 'head');
  }

  private async mergeBase(): Promise<string> {
    const run = await this.git(this.history, ['merge-base', this.request.expectedHead, DEFAULT_REF]);
    if (run.exitCode === 1 || run.exitCode === 128) {
      throw refused('no-base');
    }
    return this.objectId(run, 'merge-base');
  }

  private async checkFilters(): Promise<void> {
    const run = await this.git(this.request.worktreePath, [
      'config', '--includes', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$',
    ]);
    if (run.exitCode === 1) {
      return;
    }
    if (run.exitCode !== 0) {
      throw unknown('filters');
    }
    if (run.stdout.split('\n').some((key) => key !== '' && !key.startsWith('filter.lfs.'))) {
      throw refused('filter-configured');
    }
  }

  private async makeStaging(): Promise<void> {
    const { archiveRoot } = this.options;
    await this.ok(['mkdir', '-p', '-m', '700', '--', archiveRoot], 'archive-root');
    // The root itself must be the folder the policy names, not a link to another one.
    if ((await resolvePhysicalPath(this.executor, archiveRoot, COMMAND_TIMEOUT_MS)) !== archiveRoot) {
      throw refused('archive-root-unsafe');
    }
    await this.ok(['mkdir', '-p', '-m', '700', '--', this.runDir], 'run-folder');
    if ((await resolvePhysicalPath(this.executor, this.runDir, COMMAND_TIMEOUT_MS)) !== this.runDir) {
      throw refused('archive-root-unsafe');
    }
    await this.ok(['chmod', '700', '--', this.runDir], 'run-folder');
    await this.ok(['mkdir', '-m', '700', '--', this.staging, this.work, `${this.work}/objects`], 'staging');
  }

  /**
   * The tree id of the worktree's full state, from a temporary index; blobs go to scratch space, never to the clone.
   * The index starts at HEAD rather than as a copy of the worktree's own, so an assume-unchanged bit hides no edit;
   * a file only that index knows (an ignored file added by force) is then added by name.
   */
  private async worktreeTree(indexName: string): Promise<string> {
    const { worktreePath } = this.request;
    const env = this.scratchEnv(indexName);
    await this.gitOk(worktreePath, ['read-tree', 'HEAD'], 'read-tree', env);
    if (this.request.laneRepository !== undefined) {
      // Every later step would read a repository checked out inside this one with that one's settings.
      const inner = await nestedRepositoryState(this.executor, worktreePath, COMMAND_TIMEOUT_MS, (_, args) => this.gitArgv(worktreePath, args, env));
      if (inner !== 'absent') {
        throw inner === 'present' ? refused('nested-repository') : unknown('nested-repository');
      }
    }
    await this.boundPending(env);
    await this.gitOk(worktreePath, ['add', '-A', '--', '.'], 'add', env);
    const inIndex = await this.gitOk(worktreePath, ['ls-files', '-z'], 'list-index');
    const added = new Set((await this.gitOk(worktreePath, ['ls-files', '-z'], 'list-added', env)).split('\0'));
    const forced = inIndex.split('\0').filter((path) => path !== '' && !added.has(path));
    const present: string[] = [];
    for (const path of forced) {
      // A tracked file deleted from disk is in the real index only; one that still exists is there on purpose.
      const probe = await this.run(['test', '-e', `${worktreePath}/${path}`, '-o', '-L', `${worktreePath}/${path}`]);
      if (probe.exitCode === 0) {
        present.push(path);
      } else if (probe.exitCode !== 1) {
        throw unknown('probe');
      }
    }
    if (present.length > 0) {
      this.bound(await this.fileBytes(present));
      await this.gitOk(worktreePath, ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], 'add-forced', env, present.join('\0'));
    }
    return this.objectId(await this.git(worktreePath, ['write-tree'], env), 'write-tree');
  }

  /** The files `git add` is about to copy, measured first. */
  private async boundPending(env: readonly string[]): Promise<void> {
    const { worktreePath } = this.request;
    // Exit 1 says that some file differs from the index, which is what is asked next.
    if ((await this.git(worktreePath, ['update-index', '-q', '--refresh'], env)).exitCode > 1) {
      throw unknown('refresh');
    }
    const list = async (args: readonly string[]) =>
      (await this.gitOk(worktreePath, ['ls-files', '-z', ...args], 'list-pending', env)).split('\0').filter((path) => path !== '');
    const deleted = new Set(await list(['-d']));
    this.bound(await this.fileBytes([...new Set(await list(['-m', '-o', '--exclude-standard']))].filter((path) => !deleted.has(path))));
  }

  private bound(bytes: number): void {
    if (!(bytes <= this.maxBytes)) {
      throw refused('too-large');
    }
  }

  /** The summed size of files of the worktree; links are measured, not followed. */
  private async fileBytes(paths: readonly string[]): Promise<number> {
    if (paths.length === 0) {
      return 0;
    }
    const sizes = await this.ok(['find', '-files0-from', '-', '-maxdepth', '0', '-printf', '%s\\n'], 'sizes', this.nulPaths(paths));
    return sumOf(sizes);
  }

  private nulPaths(paths: readonly string[]): string {
    return paths.map((path) => `${this.request.worktreePath}/${path.replace(/\/$/, '')}\0`).join('');
  }

  /** No nested repository among the changes, and neither the diff's content nor the run's commits are above the bound. */
  private async checkChanges(base: string, treeId: string): Promise<void> {
    const { worktreePath, expectedHead } = this.request;
    const env = this.scratchEnv('index');
    const raw = await this.gitOk(worktreePath, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', `${base}^{tree}`, treeId], 'diff-tree', env);
    const changes = raw.split('\0').flatMap((field) => {
      const change = /^:[0-7]{6} ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) /.exec(field);
      return change === null ? [] : [change];
    });
    if (changes.some(([, mode]) => mode === '160000')) {
      throw refused('nested-repository');
    }
    const blobs = changes.flatMap(([, , before, after]) => [before!, after!]).filter((id) => !/^0+$/.test(id));
    if (blobs.length > 0) {
      const input = `${blobs.join('\n')}\n`;
      this.bound(sumOf(await this.gitOk(worktreePath, ['cat-file', '--batch-check=%(objectsize)'], 'blob-sizes', env, input)));
    }
    this.bound(sumOf(await this.gitOk(this.history, ['rev-list', '--disk-usage', '--objects', expectedHead, `^${DEFAULT_REF}`], 'commit-sizes')));
  }

  /** The worktree still holds what was archived: the same tree and HEAD, and the same brief, which git may ignore. */
  private async refuseChanged(treeId: string, record: StateRecord): Promise<void> {
    const brief = await this.stageBrief(this.work);
    const digests = brief.status === 'saved' ? await this.digests(this.work, [BRIEF_FILE]) : {};
    if (
      JSON.stringify(brief) !== JSON.stringify(record.brief) ||
      digests?.[BRIEF_FILE] !== record.sha256[BRIEF_FILE] ||
      (await this.worktreeTree('index-again')) !== treeId ||
      (await this.head()) !== this.request.expectedHead
    ) {
      throw refused('worktree-changed');
    }
  }

  /** Write the brief and the left-out list into the staging folder. */
  private async stageRecord(): Promise<StateRecord> {
    const brief = await this.stageBrief(this.staging);
    const leftOut = await this.leftOut(brief);
    await this.ok(['tee', '--', `${this.staging}/${LEFT_OUT_FILE}`], 'left-out', `${JSON.stringify({ version: 1, entries: leftOut }, null, 1)}\n`);
    const sha256 = await this.digests(this.staging, brief.status === 'saved' ? [LEFT_OUT_FILE, BRIEF_FILE] : [LEFT_OUT_FILE]);
    if (sha256 === null) {
      throw unknown('digest');
    }
    const bytes = leftOut.reduce((sum, entry) => sum + entry.bytes, 0);
    return { brief, leftOut: { entries: leftOut.length, bytes, keyLike: leftOut.filter((entry) => entry.reason === 'key-like-name').length }, sha256 };
  }

  /** Every ignored file of the worktree with its size; a folder a build makes again is one entry. No file is opened. */
  private async leftOut(brief: BriefStatus): Promise<LeftOut[]> {
    const { worktreePath } = this.request;
    const status = await this.gitOk(
      worktreePath, ['status', '--porcelain=v1', '-z', '--no-renames', '--ignored=matching', '--untracked-files=all'], 'ignored', this.scratchEnv('index'),
    );
    const ignored = status.split('\0').filter((field) => field.startsWith('!! ')).map((field) => field.slice(3));
    if (ignored.length === 0) {
      return [];
    }
    const names = REBUILDABLE.flatMap((name, index) => [...(index === 0 ? [] : ['-o']), '-name', name]);
    const found = await this.ok(
      ['find', '-files0-from', '-', '-type', 'd', '(', ...names, ')', '-prune', '-printf', 'd 0 %p\\0', '-o', '!', '-type', 'd', '-printf', 'f %s %p\\0'],
      'ignored-files',
      this.nulPaths(ignored),
    );
    const briefPath = brief.status === 'saved' ? this.briefPath() : null;
    const files: LeftOut[] = [];
    const folders: string[] = [];
    for (const field of found.split('\0').filter((entry) => entry !== '')) {
      const [, kind, size, full] = /^([df]) (\d+) (.*)$/s.exec(field) ?? [];
      if (full === undefined || !full.startsWith(`${worktreePath}/`)) {
        throw unknown('ignored-files');
      }
      const path = full.slice(worktreePath.length + 1);
      if (kind === 'd') {
        folders.push(path);
      } else {
        const keyLike = KEY_LIKE_NAME.test(path.slice(path.lastIndexOf('/') + 1));
        files.push({ path, bytes: Number(size), reason: full === briefPath ? 'saved-as-brief' : keyLike ? 'key-like-name' : 'ignored-by-git' });
      }
    }
    if (files.length + folders.length > MAX_LEFT_OUT_ENTRIES) {
      throw refused('too-large');
    }
    if (folders.length > 0) {
      const sizes = await this.ok(['du', '-s', '-l', '-0', '--apparent-size', '-B1', '--files0-from=-'], 'ignored-folders', this.nulPaths(folders));
      const lines = sizes.split('\0');
      for (const [index, path] of folders.entries()) {
        const [size, full] = (lines[index] ?? '').split('\t');
        if (full !== `${worktreePath}/${path}` || !/^\d+$/.test(size ?? '')) {
          throw unknown('ignored-folders');
        }
        files.push({ path, bytes: Number(size), reason: 'rebuildable' });
      }
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /**
   * The archive already at `final`, once the same proof a new one gets holds for it; null when there is none. What it
   * must hold comes from the worktree as it is now, never from the archive's own `meta.json`.
   */
  private async existing(final: string, treeId: string, record: StateRecord): Promise<ArchiveLaneResult | null> {
    const there = await this.run(['test', '-e', final, '-o', '-L', final]);
    if (there.exitCode === 1) {
      return null;
    }
    if (there.exitCode !== 0) {
      throw unknown('existing');
    }
    const stored = await this.verify(final, treeId, record, 'existing-archive-damaged');
    const secretShaped = (await this.secretShaped(final, Object.keys(stored.sha256))) || stored.secretShaped;
    // A crash right after its move may have left the name unflushed.
    await this.flushName();
    return { outcome: 'archived', location: final, treeId, existing: true, secretShaped };
  }

  /** Write and prove every file of the archive in the staging folder; answers the secret-shape flag. */
  private async stage(base: string, treeId: string, record: StateRecord): Promise<boolean> {
    const { request, staging } = this;
    await this.gitOk(
      request.worktreePath,
      ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `--output=${staging}/${DIFF_FILE}`, `${base}^{tree}`, treeId],
      'diff',
      this.scratchEnv('index'),
    );
    const bundle = await this.bundle(staging, true);
    const files = [DIFF_FILE, ...(bundle === null ? [] : [bundle]), ...Object.keys(record.sha256)];
    const secretShaped = await this.secretShaped(staging, files);
    const sha256 = await this.digests(staging, files);
    if (sha256 === null) {
      throw unknown('digest');
    }
    const meta = {
      version: 1,
      runId: request.runId,
      workOrderId: request.workOrderId,
      attemptId: request.attemptId,
      parkedReason: request.parkedReason !== null && SAFE_REASON.test(request.parkedReason) ? request.parkedReason : null,
      baseCommit: base,
      headCommit: request.expectedHead,
      treeId,
      brief: record.brief,
      leftOut: record.leftOut,
      sha256,
      secretShaped,
      sourceFolder: request.worktreePath,
      savedAtIso: request.nowIso,
    };
    await this.ok(['tee', '--', `${staging}/${META_FILE}`], 'meta', `${JSON.stringify(meta, null, 2)}\n`);
    await this.verify(staging, treeId, record, 'not-reproducible');
    return secretShaped;
  }

  /** What a resume would rebuild from HEAD is the worktree's full state; nothing to prove when the caller does not say how. */
  private async proveRestore(treeId: string): Promise<void> {
    const { restore, expectedHead, worktreePath } = this.request;
    if (restore === undefined) {
      return;
    }
    if (restore.patchPath !== null) {
      await this.prove('restore', expectedHead, restore.patchPath, treeId, 'restore-incomplete');
    } else if (this.objectId(await this.git(worktreePath, ['rev-parse', '--verify', `${expectedHead}^{tree}`]), 'head-tree') !== treeId) {
      throw refused('restore-incomplete');
    }
  }

  /** The whole proof of the archive in `dir`; ends with `otherwise` when it does not hold. */
  private async verify(dir: string, treeId: string, record: StateRecord, otherwise: LaneArchiveRefusal): Promise<StoredMeta> {
    const { runId, expectedHead } = this.request;
    const bundle = `${runId}.${expectedHead.slice(0, 12)}.bundle`;
    const commits = await this.gitOk(this.history, ['rev-list', expectedHead, `^${DEFAULT_REF}`], 'own-commits');
    const listed = await this.ok(['find', dir, '-mindepth', '1', '-maxdepth', '1', '!', '-path', this.work, '-printf', '%y %s %f\\0'], 'list-archive');
    const entries = listed.split('\0').filter((entry) => entry !== '').map((entry) => entry.split(' ', 3));
    const names = entries.map(([, , name]) => name!);
    const required = [DIFF_FILE, META_FILE, ...Object.keys(record.sha256), ...(commits === '' ? [] : [bundle])];
    // A bundle is no longer required once the run's commits are in the default branch; the one saved before is judged all the same.
    if (entries.some(([kind]) => kind !== 'f') || required.some((name) => !names.includes(name)) || names.some((name) => name !== bundle && !required.includes(name))) {
      throw refused(otherwise);
    }
    this.bound(entries.reduce((sum, [, size]) => sum + Number(size), 0));
    const saved = names.filter((name) => name !== META_FILE);
    const read = readMeta(await this.ok(['cat', '--', `${dir}/${META_FILE}`], 'read-meta'));
    const digests = await this.digests(dir, saved);
    if (
      read === null ||
      digests === null ||
      read.runId !== runId ||
      read.treeId !== treeId ||
      read.headCommit !== expectedHead ||
      JSON.stringify([read.brief, read.leftOut]) !== JSON.stringify([record.brief, record.leftOut]) ||
      Object.keys(read.sha256).length !== saved.length ||
      saved.some((name) => read.sha256[name] !== digests[name] || (record.sha256[name] ?? digests[name]) !== digests[name]) ||
      (await this.git(this.history, ['merge-base', '--is-ancestor', read.baseCommit, DEFAULT_REF])).exitCode !== 0
    ) {
      throw refused(otherwise);
    }
    await this.prove('proof', read.baseCommit, `${dir}/${DIFF_FILE}`, treeId, otherwise);
    if (names.includes(bundle)) {
      await this.proveBundle(`${dir}/${bundle}`, commits, otherwise);
    }
    return read;
  }

  /** Unpack the bundle beside the archive: it names HEAD, and every commit of the run comes out of it, not of the clone. */
  private async proveBundle(file: string, commits: string, otherwise: LaneArchiveRefusal): Promise<void> {
    const { worktreePath, runId, expectedHead } = this.request;
    const objects = `${this.work}/bundle-objects`;
    await this.ok(['mkdir', '-p', '-m', '700', '--', objects], 'bundle-objects');
    const heads = await this.git(worktreePath, ['bundle', 'unbundle', file], this.objectsEnv(objects));
    if (heads.exitCode !== 0 || heads.stdout.trim() !== `${expectedHead} refs/heads/fleet/${runId}`) {
      throw refused(otherwise);
    }
    if (commits !== '') {
      const held = await this.gitOk(`${this.work}/proof`, ['cat-file', '--batch-check=%(objecttype)'], 'bundle-commits', [`GIT_OBJECT_DIRECTORY=${objects}`], commits, true);
      if (held.trimEnd().split('\n').some((type) => type !== 'commit')) {
        throw refused(otherwise);
      }
    }
  }

  /** `diff` applied to the tree of `base`, in an empty repository that holds that tree's files only, gives `treeId`. */
  private async prove(name: string, base: string, diff: string, treeId: string, otherwise: LaneArchiveRefusal): Promise<void> {
    const { worktreePath } = this.request;
    const proof = `${this.work}/${name}`;
    const format = base.length === 64 ? 'sha256' : 'sha1';
    await this.ok(this.gitArgv(this.work, ['init', '-q', '--bare', `--object-format=${format}`, proof], []), 'proof-init');
    const objects = await this.gitOk(worktreePath, ['rev-list', '--objects', '--no-object-names', `${base}^{tree}`], 'proof-list');
    // Built inside the proof repository: git makes the pack in its object directory first and renames it, which fails
    // when that is the clone's and the archive is on another disk.
    await this.gitOk(worktreePath, ['pack-objects', '-q', `${proof}/objects/pack/pack`], 'proof-pack', this.objectsEnv(`${proof}/objects`), objects);
    const baseTree = this.objectId(await this.git(worktreePath, ['rev-parse', '--verify', `${base}^{tree}`]), 'base-tree');
    await this.gitOk(proof, ['read-tree', baseTree], 'proof-read-tree', [], undefined, true);
    const size = await this.run(['test', '-s', diff]);
    if (size.exitCode === 0) {
      const applied = await this.git(proof, ['apply', '--cached', '--whitespace=nowarn', diff], [], undefined, true);
      if (applied.exitCode !== 0) {
        throw refused(otherwise);
      }
    } else if (size.exitCode !== 1) {
      throw unknown('diff-size');
    }
    if (this.objectId(await this.git(proof, ['write-tree'], [], undefined, true), 'proof-write-tree') !== treeId) {
      throw refused(otherwise);
    }
  }

  /** The run's own commits as a verified bundle in `dir` (null: it has none), or only the check that `dir` is safe. */
  private async bundle(dir: string, write: boolean): Promise<string | null> {
    const { request } = this;
    const result = await this.options.workspace.bundleWorktreeHead({
      repositoryRoot: request.repositoryRoot,
      runId: request.runId,
      head: request.expectedHead,
      bundleDir: dir,
      protectedRoots: [request.repositoryRoot, request.worktreeRoot, request.worktreePath],
      write,
      recordedHost: request.recordedHost,
    });
    if (result.outcome === 'bundled') {
      return result.path.slice(result.path.lastIndexOf('/') + 1);
    }
    if (result.outcome === 'refused') {
      // The request was validated, so all it can call invalid is a folder inside the clone.
      throw refused(result.reason === 'head-mismatch' ? 'branch-mismatch' : 'archive-root-unsafe');
    }
    if (result.reason === 'nothing-to-save') {
      return null;
    }
    throw unknown('bundle');
  }

  /** The recorded brief as an absolute path inside the worktree (a relative one is relative to it), or null. */
  private briefPath(): string | null {
    const { briefPath, worktreePath } = this.request;
    if (briefPath === null || briefPath === '') {
      return null;
    }
    const full = briefPath.startsWith('/') ? briefPath : `${worktreePath}/${briefPath}`;
    return isAbsoluteNormalisedPath(full) && full.startsWith(`${worktreePath}/`) ? full : null;
  }

  /** Copy the brief to `dir` when it is a plain file that really lies inside the worktree; otherwise say why it is missing. */
  private async stageBrief(dir: string): Promise<BriefStatus> {
    const missing = (reason: BriefMissing): BriefStatus => ({ status: 'missing', reason });
    const path = this.briefPath();
    if (path === null) {
      return missing((this.request.briefPath ?? '') === '' ? 'not-recorded' : 'outside-worktree');
    }
    const there = await this.run(['test', '-e', path, '-o', '-L', path]);
    if (there.exitCode === 1) {
      return missing('not-found');
    }
    const folder = path.slice(0, path.lastIndexOf('/'));
    if ((await resolvePhysicalPath(this.executor, folder, COMMAND_TIMEOUT_MS)) !== folder) {
      return missing('outside-worktree');
    }
    const plain = await this.run(['test', '-f', path, '-a', '!', '-L', path]);
    if (plain.exitCode === 1) {
      return missing('not-a-plain-file');
    }
    if (there.exitCode !== 0 || plain.exitCode !== 0) {
      throw unknown('brief');
    }
    this.bound(sumOf(await this.ok(['stat', '-c', '%s', '--', path], 'brief')));
    await this.ok(['sh', '-c', COPY_PLAIN_FILE, 'sh', folder, path.slice(folder.length + 1), `${dir}/${BRIEF_FILE}`], 'brief');
    return { status: 'saved' };
  }

  /** True when a saved file or any commit in the bundle holds a secret shape, or when that could not be told. */
  private async secretShaped(dir: string, files: readonly string[]): Promise<boolean> {
    const { expectedHead } = this.request;
    const log = `${this.work}/log`;
    const argv = this.gitArgv(this.history, ['log', '-p', '-m', '--no-ext-diff', '--no-textconv', '--no-color', `--output=${log}`, expectedHead, `^${DEFAULT_REF}`], []);
    // The text of a history can be far larger than its objects, and only writing it tells.
    const written = await this.run(['prlimit', `--fsize=${this.maxBytes}`, '--', ...argv]);
    if (written.exitCode !== 0) {
      throw unknown('log');
    }
    const scanned = [log, ...files.filter((name) => !name.endsWith('.bundle')).map((name) => `${dir}/${name}`)];
    const scan = await this.run(['env', 'LC_ALL=C', 'grep', '-aqP', '-e', SECRET_SHAPE, '--', ...scanned]);
    return scan.exitCode !== 1;
  }

  private async digests(dir: string, names: readonly string[]): Promise<Record<string, string> | null> {
    const run = await this.run(['sha256sum', '--', ...names.map((name) => `${dir}/${name}`)]);
    if (run.exitCode !== 0) {
      return null;
    }
    const lines = run.stdout.trimEnd().split('\n');
    const digests: Record<string, string> = {};
    for (const [index, name] of names.entries()) {
      const digest = /^([0-9a-f]{64}) /.exec(lines[index] ?? '')?.[1];
      if (digest === undefined) {
        return null;
      }
      digests[name] = digest;
    }
    return digests;
  }

  /** Flush the files, drop the scratch space, and move the whole folder to its final name without replacing one. */
  private async publish(final: string): Promise<void> {
    await this.ok(['rm', '-rf', '--', this.work], 'scratch');
    await this.ok(['chmod', '-R', 'go=', '--', this.staging], 'permissions');
    await this.ok(['sync', '-f', '--', this.staging], 'flush');
    await this.ok(['mv', '-T', '-n', '--', this.staging, final], 'publish');
    // `mv -n` succeeds without moving when the name is taken: the staging folder must be gone.
    const left = await this.run(['test', '-e', this.staging]);
    if (left.exitCode !== 1) {
      throw unknown('publish');
    }
    await this.flushName();
  }

  /** Flush the run folder itself: until then a crash could lose the name of an archive that was just moved into it. */
  private async flushName(): Promise<void> {
    await this.ok(['sync', '--', this.runDir], 'flush-name');
  }

  private scratchEnv(indexName: string): readonly string[] {
    return [`GIT_INDEX_FILE=${this.work}/${indexName}`, ...this.objectsEnv(`${this.work}/objects`)];
  }

  /** New objects go to `dir`; the clone's are only read. */
  private objectsEnv(dir: string): readonly string[] {
    return [`GIT_OBJECT_DIRECTORY=${dir}`, `GIT_ALTERNATE_OBJECT_DIRECTORIES=${this.gitDir}/objects`];
  }

  /**
   * One pinned git call in `dir`; with `bare`, the call names `dir`'s own
   * bare repository (`--git-dir=.`), which git with `safe.bareRepository=explicit`
   * uses only then. The extra settings and the environment keep their places.
   */
  private gitArgv(dir: string, args: readonly string[], env: readonly string[], bare = false): string[] {
    const pinned = (bare ? pinnedGitFolderArgv : pinnedLocalGitArgv)(dir, [...RECOVERY_GIT_CONFIG, ...LFS_OFF, ...args]);
    const atGit = pinned.indexOf('git');
    return [...pinned.slice(0, atGit), ...env, ...pinned.slice(atGit)];
  }

  private async git(dir: string, args: readonly string[], env: readonly string[] = [], input?: string, bare = false): Promise<AnsweredRun> {
    return this.run(this.gitArgv(dir, args, env, bare), input);
  }

  private async gitOk(dir: string, args: readonly string[], step: string, env: readonly string[] = [], input?: string, bare = false): Promise<string> {
    return this.ok(this.gitArgv(dir, args, env, bare), step, input);
  }

  private async ok(argv: readonly string[], step: string, input?: string): Promise<string> {
    const run = await this.run(argv, input);
    if (run.exitCode !== 0) {
      throw unknown(step);
    }
    return run.stdout;
  }

  /** One command; one that did not report an exit code ends the attempt. */
  private async run(argv: readonly string[], input?: string): Promise<AnsweredRun> {
    const run = await this.executor.run(argv, {
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxBufferBytes: MAX_OUTPUT_BYTES,
      ...(input !== undefined ? { input } : {}),
    });
    if (run.signal === 'SIGXFSZ' || run.exitCode === FILE_SIZE_EXIT) {
      throw refused('too-large');
    }
    if (run.exitCode === null || run.error !== undefined || run.exitCode === 255) {
      throw unknown('unanswered');
    }
    return { ...run, exitCode: run.exitCode };
  }

  private objectId(run: CommandRunResult, step: string): string {
    const id = run.stdout.trim();
    if (run.exitCode !== 0 || !OBJECT_ID.test(id)) {
      throw unknown(step);
    }
    return id;
  }
}

/** Whole numbers, one a line, summed; NaN (which no bound admits) when a line is anything else. */
function sumOf(text: string): number {
  return text.trimEnd().split('\n').reduce((sum, line) => sum + (/^\d+$/.test(line) ? Number(line) : Number.NaN), 0);
}

interface StoredMeta {
  readonly runId: unknown;
  readonly baseCommit: string;
  readonly headCommit: unknown;
  readonly treeId: unknown;
  readonly brief: unknown;
  readonly leftOut: unknown;
  readonly secretShaped: boolean;
  readonly sha256: Readonly<Record<string, unknown>>;
}

const isSafeId = (value: unknown): boolean => typeof value === 'string' && SAFE_ID.test(value);
const isObjectId = (value: unknown): boolean => typeof value === 'string' && OBJECT_ID.test(value);
const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * Every key this adapter writes into `meta.json`, with the shape its value has. The ids and the time are those of the
 * attempt that made the archive, so only their shape is judged: a later attempt may find the same state archived.
 */
const META_SHAPE: Readonly<Record<string, (value: unknown) => boolean>> = {
  version: (value) => value === 1,
  runId: isSafeId,
  workOrderId: isSafeId,
  attemptId: isSafeId,
  parkedReason: (value) => value === null || (typeof value === 'string' && SAFE_REASON.test(value)),
  baseCommit: isObjectId,
  headCommit: isObjectId,
  treeId: isObjectId,
  brief: isRecord,
  leftOut: isRecord,
  sha256: isRecord,
  secretShaped: (value) => typeof value === 'boolean',
  sourceFolder: (value) => typeof value === 'string' && isAbsoluteNormalisedPath(value),
  savedAtIso: (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)),
};

/** A stored `meta.json`; null unless it holds exactly the keys this adapter writes, each in its shape. */
function readMeta(text: string): StoredMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const meta = raw as Record<string, unknown>;
  const shape = Object.entries(META_SHAPE);
  if (Object.keys(meta).length !== shape.length || shape.some(([key, fits]) => !Object.hasOwn(meta, key) || !fits(meta[key]))) {
    return null;
  }
  return raw as StoredMeta;
}
