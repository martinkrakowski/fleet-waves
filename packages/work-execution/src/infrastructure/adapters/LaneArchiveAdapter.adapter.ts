/**
 * LaneArchiveAdapter: `LaneArchivePort` over a folder on the worktree's own host. One archive is
 *
 *   <archive root>/<run id>/<head, 12 hex>-<tree, 12 hex>/
 *     changes.diff                    base to the worktree's full state, uncommitted and untracked files included
 *     <run id>.<head, 12 hex>.bundle  the run's own commits, so history and messages survive (absent when it has none)
 *     brief.md                        the frozen brief (absent when the worktree has none)
 *     meta.json                       ids, base, head, tree, reason, digests, the secret-shape flag
 *
 * The base is the merge base with the default branch, so any up-to-date clone can restore: check out `baseCommit` and
 * apply `changes.diff`, or fetch the bundle for the commits. Files git ignores are not saved.
 *
 * The name is the state, so the same state is archived once and another state gets its own folder. An archive is built
 * under `.staging-*` beside its final name, proven there, and moved into place whole; nothing ever writes into a
 * finished one. A crash leaves at most a `.staging-*` folder, which is never read as an archive.
 *
 * The proof: `changes.diff` is applied to the base in an empty repository that holds the base's files and nothing
 * else, and the tree id must equal the worktree's own. (In the clone, git would take a binary file's content from the
 * object store instead of the diff, so a damaged diff could pass.) The worktree is read again at the end; a change
 * in between is a refusal.
 *
 * With `restore` given, the same proof is run for what a resume does: the saved patch on HEAD (or HEAD alone) must give
 * the worktree's own tree too, or the answer is a refusal.
 *
 * Every command is an argv array run on the recorded host; no content, path or command output is reported, and no
 * saved content is read back to this process. Needs GNU coreutils and grep with `-P` on the host.
 */

import { randomBytes } from 'node:crypto';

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
import { CLONE_GIT_CONFIG_PINS, CLONE_LOCAL_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { judgeLaneArchiveRoot } from './LaneArchiveRoot.helper.js';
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
/** One pattern for one pass over the saved content: which shape matched is not recorded. */
const SECRET_SHAPE = LANE_DIFF_SECRET_PATTERNS.map((pattern) => `(?:${pattern.regex.source})`).join('|');

export interface LaneArchiveAdapterOptions {
  /** The archive root from the installation policy: an absolute folder on every lane host. */
  readonly archiveRoot: string;
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
  /** Writes the bundle of the run's own commits; it also refuses a folder inside the clone or a worktree. */
  readonly workspace: Required<Pick<WorkspacePort, 'bundleWorktreeHead'>>;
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
      (request.briefPath !== null && !isAbsoluteNormalisedPath(request.briefPath)) ||
      (typeof request.restore?.patchPath === 'string' && !isAbsoluteNormalisedPath(request.restore.patchPath)) ||
      !Number.isFinite(Date.parse(request.nowIso))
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

/** One archive attempt. */
class LaneArchiveRun {
  private readonly runDir: string;
  private readonly staging: string;
  /** Scratch space of this attempt, on the archive's filesystem: indexes, objects, the proof repository. */
  private readonly work: string;
  /** The clone's git directory, set once the worktree was proven to belong to it. */
  private gitDir = '';

  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: LaneArchiveAdapterOptions,
    private readonly request: ArchiveLaneRequest,
  ) {
    this.runDir = `${options.archiveRoot}/${request.runId}`;
    this.staging = `${this.runDir}/.staging-${randomBytes(8).toString('hex')}`;
    this.work = `${this.staging}/work`;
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
      await this.refuseNestedRepositories(base, treeId);
      await this.proveRestore(treeId);
      const final = `${this.runDir}/${request.expectedHead.slice(0, 12)}-${treeId.slice(0, 12)}`;
      const existing = await this.existing(final, treeId);
      if (existing !== null) {
        return existing;
      }
      const secretShaped = await this.stage(base, treeId);
      if ((await this.worktreeTree('index-again')) !== treeId || (await this.head()) !== request.expectedHead) {
        throw refused('worktree-changed');
      }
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
    const { repositoryRoot, worktreePath, expectedHead } = this.request;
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

  private async head(): Promise<string> {
    return this.objectId(await this.git(this.request.worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']), 'head');
  }

  private async mergeBase(): Promise<string> {
    const run = await this.git(this.request.worktreePath, ['merge-base', this.request.expectedHead, DEFAULT_REF]);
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
      await this.gitOk(worktreePath, ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], 'add-forced', env, present.join('\0'));
    }
    return this.objectId(await this.git(worktreePath, ['write-tree'], env), 'write-tree');
  }

  private async refuseNestedRepositories(base: string, treeId: string): Promise<void> {
    const raw = await this.gitOk(
      this.request.worktreePath, ['diff-tree', '-r', '-z', '--raw', '--no-renames', `${base}^{tree}`, treeId], 'diff-tree', this.scratchEnv('index'),
    );
    if (raw.split('\0').some((field) => /^:[0-7]{6} 160000 /.test(field))) {
      throw refused('nested-repository');
    }
  }

  /** The archive already at `final`, when every file still matches its digest; null when there is none. */
  private async existing(final: string, treeId: string): Promise<ArchiveLaneResult | null> {
    const there = await this.run(['test', '-e', final, '-o', '-L', final]);
    if (there.exitCode === 1) {
      return null;
    }
    if (there.exitCode !== 0) {
      throw unknown('existing');
    }
    const meta = await this.run(['cat', '--', `${final}/${META_FILE}`]);
    const read = meta.exitCode === 0 ? readMeta(meta.stdout) : null;
    if (read === null || read.treeId !== treeId || read.headCommit !== this.request.expectedHead) {
      throw refused('existing-archive-damaged');
    }
    const digests = await this.digests(final, Object.keys(read.sha256));
    if (digests === null || Object.entries(read.sha256).some(([name, digest]) => digests[name] !== digest)) {
      throw refused('existing-archive-damaged');
    }
    return { outcome: 'archived', location: final, treeId, existing: true, secretShaped: read.secretShaped };
  }

  /** Write and prove every file of the archive in the staging folder; answers the secret-shape flag. */
  private async stage(base: string, treeId: string): Promise<boolean> {
    const { request, staging } = this;
    await this.gitOk(
      request.worktreePath,
      ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `--output=${staging}/${DIFF_FILE}`, `${base}^{tree}`, treeId],
      'diff',
      this.scratchEnv('index'),
    );
    await this.prove('proof', base, `${staging}/${DIFF_FILE}`, treeId, 'not-reproducible');
    const files = [DIFF_FILE];
    const bundle = await this.bundle(staging, true);
    if (bundle !== null) {
      files.push(bundle);
    }
    if (await this.copyBrief()) {
      files.push(BRIEF_FILE);
    }
    const secretShaped = await this.secretShaped(files);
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
      sha256,
      secretShaped,
      sourceFolder: request.worktreePath,
      savedAtIso: request.nowIso,
    };
    await this.ok(['tee', '--', `${staging}/${META_FILE}`], 'meta', `${JSON.stringify(meta, null, 2)}\n`);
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
    await this.gitOk(proof, ['read-tree', baseTree], 'proof-read-tree');
    const size = await this.run(['test', '-s', diff]);
    if (size.exitCode === 0) {
      const applied = await this.git(proof, ['apply', '--cached', '--whitespace=nowarn', diff]);
      if (applied.exitCode !== 0) {
        throw refused(otherwise);
      }
    } else if (size.exitCode !== 1) {
      throw unknown('diff-size');
    }
    if (this.objectId(await this.git(proof, ['write-tree']), 'proof-write-tree') !== treeId) {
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

  /** Copy the brief when it is a plain file that really lies inside the worktree. */
  private async copyBrief(): Promise<boolean> {
    const { briefPath, worktreePath } = this.request;
    if (briefPath === null || !briefPath.startsWith(`${worktreePath}/`)) {
      return false;
    }
    const folder = briefPath.slice(0, briefPath.lastIndexOf('/'));
    if ((await resolvePhysicalPath(this.executor, folder, COMMAND_TIMEOUT_MS)) !== folder) {
      return false;
    }
    const plain = await this.run(['test', '-f', briefPath, '-a', '!', '-L', briefPath]);
    if (plain.exitCode === 1) {
      return false;
    }
    if (plain.exitCode !== 0) {
      throw unknown('brief');
    }
    await this.ok(['cp', '--', briefPath, `${this.staging}/${BRIEF_FILE}`], 'brief');
    return true;
  }

  /** True when the diff, the brief or any commit in the bundle holds a secret shape, or when that could not be told. */
  private async secretShaped(files: readonly string[]): Promise<boolean> {
    const { worktreePath, expectedHead } = this.request;
    const log = `${this.work}/log`;
    await this.gitOk(worktreePath, ['log', '-p', '-m', '--no-ext-diff', '--no-textconv', '--no-color', `--output=${log}`, expectedHead, `^${DEFAULT_REF}`], 'log');
    const scanned = [log, ...files.filter((name) => !name.endsWith('.bundle')).map((name) => `${this.staging}/${name}`)];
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
  }

  private scratchEnv(indexName: string): readonly string[] {
    return [`GIT_INDEX_FILE=${this.work}/${indexName}`, ...this.objectsEnv(`${this.work}/objects`)];
  }

  /** New objects go to `dir`; the clone's are only read. */
  private objectsEnv(dir: string): readonly string[] {
    return [`GIT_OBJECT_DIRECTORY=${dir}`, `GIT_ALTERNATE_OBJECT_DIRECTORIES=${this.gitDir}/objects`];
  }

  private gitArgv(dir: string, args: readonly string[], env: readonly string[]): string[] {
    return ['env', ...CLONE_LOCAL_GIT_ENV_VARS, ...env, 'git', '-C', dir, ...CLONE_GIT_CONFIG_PINS, ...RECOVERY_GIT_CONFIG, ...LFS_OFF, ...args];
  }

  private async git(dir: string, args: readonly string[], env: readonly string[] = [], input?: string): Promise<CommandRunResult> {
    return this.run(this.gitArgv(dir, args, env), input);
  }

  private async gitOk(dir: string, args: readonly string[], step: string, env: readonly string[] = [], input?: string): Promise<string> {
    return this.ok(this.gitArgv(dir, args, env), step, input);
  }

  private async ok(argv: readonly string[], step: string, input?: string): Promise<string> {
    const run = await this.run(argv, input);
    if (run.exitCode !== 0) {
      throw unknown(step);
    }
    return run.stdout;
  }

  /** One command; one that did not report an exit code ends the attempt. */
  private async run(argv: readonly string[], input?: string): Promise<CommandRunResult> {
    const run = await this.executor.run(argv, {
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxBufferBytes: MAX_OUTPUT_BYTES,
      ...(input !== undefined ? { input } : {}),
    });
    if (run.exitCode === null || run.error !== undefined || run.exitCode === 255) {
      throw unknown('unanswered');
    }
    return run;
  }

  private objectId(run: CommandRunResult, step: string): string {
    const id = run.stdout.trim();
    if (run.exitCode !== 0 || !OBJECT_ID.test(id)) {
      throw unknown(step);
    }
    return id;
  }
}

/** The fields of a stored `meta.json` an existing archive is judged by; null when they are not all there. */
function readMeta(text: string): { headCommit: unknown; treeId: unknown; secretShaped: boolean; sha256: Record<string, string> } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const { headCommit, treeId, secretShaped, sha256 } = raw as Record<string, unknown>;
  if (typeof sha256 !== 'object' || sha256 === null || !Object.hasOwn(sha256, DIFF_FILE)) {
    return null;
  }
  // A name is one of the three this adapter writes: a stored path never reaches a command.
  const named = Object.keys(sha256).every((name) => name === DIFF_FILE || name === BRIEF_FILE || /^run-[0-9A-Z]{26}\.[0-9a-f]{12}\.bundle$/.test(name));
  return named ? { headCommit, treeId, secretShaped: secretShaped !== false, sha256: sha256 as Record<string, string> } : null;
}
