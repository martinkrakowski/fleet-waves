/**
 * GCPARK1c: the git and ssh side of GCPARK1b's `ResumeRecreateWorkspace`.
 *
 * Every command is an argv array run through the recorded host's
 * `CommandExecutorPort` (local execFile or batch-mode ssh). No path or branch
 * is ever interpolated into a script: the two fixed scripts below receive
 * them as positional parameters. Every method validates before it runs a
 * command, treats an unanswered physical-path read as a refusal, and never
 * throws.
 *
 * Root containment of the patch and worktree paths for `applySavedPatch` and
 * `installWorktreeDependencies` rests on the caller's `resolveContainedPath`
 * check (GCPARK1b amendment 9); these two add a toplevel and config check.
 */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { WorktreeRecreatePort } from "../../application/ports/out/WorktreeRecreatePort.out-port.js";
import { PARK_PATCH_SUFFIX } from '../../application/use-cases/advance-lane-run/park-preserve.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isSafeParkBranchName } from '../../domain/park-release.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { resolvePhysicalPath } from './ResolvePhysicalPath.helper.js';
import { RECOVERY_GIT_CONFIG } from './WorkspaceAdapter.adapter.js';

/** One `yarn install --immutable` in the recreated worktree: its budget. */
export const WORKTREE_INSTALL_TIMEOUT_MS = 600_000;
const GIT_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 30_000;
/**
 * The per-call deadline the use case must be given: above the longest single
 * adapter method, which is the install after its pre-checks (one physical-path
 * probe, the config check and the toplevel read) plus the install itself
 * (30 + 60 + 60 + 600 = 750 s), with a minute of margin. A slow install is
 * then never reported as a timeout mid-run (a timeout after the intent entry
 * makes every retry refuse).
 */
export const WORKTREE_RECREATE_CALL_TIMEOUT_MS =
  PROBE_TIMEOUT_MS + 2 * GIT_TIMEOUT_MS + WORKTREE_INSTALL_TIMEOUT_MS + 60_000;

const INSTALL_MAX_BUFFER_BYTES = 1_048_576;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATH_LENGTH = 4096;

type Unknown = { readonly outcome: 'unknown'; readonly reason: string };
type Refused = { readonly outcome: 'refused'; readonly reason: string };
const unknown = (reason: string): Unknown => ({ outcome: 'unknown', reason });
const refused = (reason: string): Refused => ({ outcome: 'refused', reason });

interface SavedPatchRequest {
  readonly worktreePath: string;
  readonly patchPath: string;
  readonly recordedHost: AttemptRunnerRecord;
}

export interface WorktreeRecreateAdapterOptions {
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
}

/** An absolute path with no control characters, no empty, `.` or `..` segment; never the root. */
export function isCleanAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length <= 1 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const within = (root: string, path: string): boolean => path === root || path.startsWith(root + '/');
const dirnameOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));
const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** `[ ! -e "$1" ] && [ ! -L "$1" ]`: exit 0 means the path is free. */
const FREE_PATH_ARGV = (path: string): string[] => ['sh', '-c', '[ ! -e "$1" ] && [ ! -L "$1" ]', 'fleet-free', path];
/** `[ -f "$1" ] && [ ! -L "$1" ]`: exit 0 means a regular, non-symlink file. */
const REGULAR_FILE_ARGV = (path: string): string[] => ['sh', '-c', '[ -f "$1" ] && [ ! -L "$1" ]', 'fleet-file', path];
/**
 * The deepest existing ancestor of "$1" and its physical form (for a file,
 * its physical directory plus the file's own name), two lines; a symlink leaf
 * prints `symlink` instead. A root that is itself a symlink resolves through
 * `cd -P` in both this script and `resolvePhysicalPath`, so the two agree. The path is a parameter, never script text.
 */
const ANCESTOR_ARGV = (path: string): string[] => [
  'sh',
  '-c',
  'p="$1"; if [ -L "$p" ]; then echo symlink; exit 0; fi; ' +
    'while [ ! -e "$p" ] && [ ! -L "$p" ] && [ "$p" != / ]; do p=$(dirname -- "$p"); done; ' +
    'if [ -L "$p" ]; then echo symlink; exit 0; fi; ' +
    'printf "%s\\n" "$p"; ' +
    'if [ -d "$p" ]; then cd -P -- "$p" && pwd -P; ' +
    'else d=$(dirname -- "$p"); b=$(basename -- "$p"); cd -P -- "$d" && printf "%s/%s\\n" "$(pwd -P)" "$b"; fi',
  'fleet-ancestor',
  path,
];
/**
 * Reads NUL-separated paths on stdin and prints those that are a file or a link below "$1", still NUL-separated. The
 * worktree is a parameter and the paths are data: neither is script text.
 */
const PRESENT_FILES_ARGV = (worktreePath: string): string[] => [
  'sh',
  '-c',
  'cd -- "$1" && exec xargs -0 sh -c \'for p do if [ -L "$p" ] || [ -f "$p" ]; then printf "%s\\0" "$p"; fi; done\' fleet-present',
  'fleet-present',
  worktreePath,
];
const NUMSTAT_RECORD = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/;
const nulList = (stdout: string): string[] => stdout.split('\0').filter((entry) => entry !== '');

/** The paths a `git apply --numstat -z` names (a renamed file by its new name), or null when a record is not one. */
function numstatPaths(stdout: string): string[] | null {
  const paths = nulList(stdout).map((record) => NUMSTAT_RECORD.exec(record)?.[1]);
  return paths.every((entry): entry is string => entry !== undefined) ? paths : null;
}
const INSTALL_ARGV = (path: string): string[] => [
  'sh',
  '-c',
  'cd -- "$1" && shift && exec "$@"',
  'fleet-install',
  path,
  'yarn',
  'install',
  '--immutable',
];

export class WorktreeRecreateAdapter implements WorktreeRecreatePort {
  constructor(private readonly options: WorktreeRecreateAdapterOptions) {}

  private executorFor(recordedHost: AttemptRunnerRecord): CommandExecutorPort | null {
    try {
      const resolved = this.options.executorForRecordedHost(recordedHost);
      return resolved.ok ? resolved.executor : null;
    } catch {
      return null;
    }
  }

  async readRefHead(request: {
    readonly clonePath: string;
    readonly branchName: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'read'; readonly headSha: string | null } | Unknown> {
    try {
      if (!isCleanAbsolutePath(request.clonePath) || !isSafeParkBranchName(request.branchName)) {
        return unknown('invalid-request');
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      const config = await checkCloneConfigTrusted(executor, request.clonePath, GIT_TIMEOUT_MS);
      if (config.outcome !== 'trusted') {
        return unknown('clone-config-not-trusted');
      }
      return await this.refHead(executor, request.clonePath, request.branchName);
    } catch {
      return unknown('read-failed');
    }
  }

  private async refHead(
    executor: CommandExecutorPort,
    clonePath: string,
    branchName: string,
  ): Promise<{ readonly outcome: 'read'; readonly headSha: string | null } | Unknown> {
    const run = await executor.run(
      pinnedLocalGitArgv(clonePath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branchName + '^{commit}']),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (run.exitCode === null || run.error !== undefined) {
      return unknown('read-failed');
    }
    if (run.exitCode === 1) {
      return { outcome: 'read', headSha: null };
    }
    const sha = run.stdout.trim();
    return run.exitCode === 0 && COMMIT_SHA.test(sha) ? { outcome: 'read', headSha: sha } : unknown('read-failed');
  }

  async resolveContainedPath(request: {
    readonly root: string;
    readonly path: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'contained' } | { readonly outcome: 'escaped' } | Unknown> {
    try {
      if (!isCleanAbsolutePath(request.root) || !isCleanAbsolutePath(request.path)) {
        return unknown('invalid-request');
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      const physicalRoot = await resolvePhysicalPath(executor, request.root, PROBE_TIMEOUT_MS);
      if (physicalRoot === null) {
        return unknown('root-unresolved');
      }
      // The root's own leaf may be a symlink: walk from its physical form so the
      // root and the path agree. A path outside the root is walked as given.
      const walked = request.path.startsWith(request.root + '/')
        ? physicalRoot + request.path.slice(request.root.length)
        : request.path;
      const run = await executor.run(ANCESTOR_ARGV(walked), { timeoutMs: PROBE_TIMEOUT_MS });
      if (run.exitCode !== 0 || run.error !== undefined) {
        return unknown('path-unresolved');
      }
      const lines = run.stdout.split('\n');
      if (lines[0] === 'symlink') {
        return { outcome: 'escaped' };
      }
      const ancestor = lines[0] ?? '';
      const physicalAncestor = (lines[1] ?? '').trim();
      if (!isCleanAbsolutePath(physicalAncestor) || !within(ancestor, walked)) {
        return unknown('path-unresolved');
      }
      const physical = physicalAncestor + walked.slice(ancestor.length);
      return physical.startsWith(physicalRoot + '/') ? { outcome: 'contained' } : { outcome: 'escaped' };
    } catch {
      return unknown('path-unresolved');
    }
  }

  async createWorktreeFromRef(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    try {
      const { clonePath, worktreeRoot, worktreePath, branchName, expectedHead } = request;
      if (
        !isCleanAbsolutePath(clonePath) ||
        !isCleanAbsolutePath(worktreeRoot) ||
        !isCleanAbsolutePath(worktreePath) ||
        !isSafeParkBranchName(branchName) ||
        !COMMIT_SHA.test(expectedHead) ||
        !worktreePath.startsWith(worktreeRoot + '/') ||
        within(clonePath, worktreePath)
      ) {
        return refused('invalid-request');
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      const config = await checkCloneConfigTrusted(executor, clonePath, GIT_TIMEOUT_MS);
      if (config.outcome === 'refused') {
        return refused('clone-config-untrusted');
      }
      if (config.outcome !== 'trusted') {
        return unknown('clone-config-unread');
      }
      // Fail closed: an unanswered physical-path read is a refusal, with no git call.
      const physicalRoot = await resolvePhysicalPath(executor, worktreeRoot, PROBE_TIMEOUT_MS);
      const physicalParent = await resolvePhysicalPath(executor, dirnameOf(worktreePath), PROBE_TIMEOUT_MS);
      const physicalClone = await resolvePhysicalPath(executor, clonePath, PROBE_TIMEOUT_MS);
      if (physicalRoot === null || physicalParent === null || physicalClone === null) {
        return refused('outside-worktree-root');
      }
      const physicalTarget = physicalParent + '/' + basenameOf(worktreePath);
      if (!within(physicalRoot, physicalParent) || within(physicalClone, physicalTarget)) {
        return refused('outside-worktree-root');
      }
      const free = await executor.run(FREE_PATH_ARGV(worktreePath), { timeoutMs: PROBE_TIMEOUT_MS });
      if (free.exitCode === null || free.error !== undefined) {
        return unknown('probe-failed');
      }
      if (free.exitCode !== 0) {
        return refused('path-exists');
      }
      const head = await this.refHead(executor, clonePath, branchName);
      if (head.outcome !== 'read') {
        return head;
      }
      if (head.headSha !== expectedHead) {
        return refused('head-mismatch');
      }
      const add = await executor.run(pinnedLocalGitArgv(clonePath, ['worktree', 'add', '--', worktreePath, branchName]), {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      if (add.exitCode === null || add.error !== undefined) {
        return unknown('worktree-add-unanswered');
      }
      if (add.exitCode !== 0) {
        return refused('git-refused');
      }
      return await this.verifyNewWorktree(executor, worktreePath, branchName, expectedHead);
    } catch {
      return unknown('create-failed');
    }
  }

  private async verifyNewWorktree(
    executor: CommandExecutorPort,
    worktreePath: string,
    branchName: string,
    expectedHead: string,
  ): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    const head = await executor.run(pinnedLocalGitArgv(worktreePath, ['rev-parse', '--verify', 'HEAD']), { timeoutMs: GIT_TIMEOUT_MS });
    if (head.exitCode === null || head.error !== undefined) {
      return unknown('verify-unanswered');
    }
    const branch = await executor.run(pinnedLocalGitArgv(worktreePath, ['symbolic-ref', '-q', 'HEAD']), { timeoutMs: GIT_TIMEOUT_MS });
    if (branch.exitCode === null || branch.error !== undefined) {
      return unknown('verify-unanswered');
    }
    if (head.exitCode !== 0 || head.stdout.trim() !== expectedHead) {
      return refused('head-mismatch');
    }
    return branch.exitCode === 0 && branch.stdout.trim() === 'refs/heads/' + branchName
      ? { outcome: 'recreated' }
      : refused('branch-mismatch');
  }

  /** The worktree must be a trusted git toplevel at exactly its physical path. */
  private async checkWorktree(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<null | Refused | Unknown> {
    const physical = await resolvePhysicalPath(executor, worktreePath, PROBE_TIMEOUT_MS);
    if (physical === null) {
      return refused('outside-worktree-root');
    }
    const config = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
    if (config.outcome === 'refused') {
      return refused('clone-config-untrusted');
    }
    if (config.outcome !== 'trusted') {
      return unknown('clone-config-unread');
    }
    const top = await executor.run(pinnedLocalGitArgv(worktreePath, ['rev-parse', '--show-toplevel']), { timeoutMs: GIT_TIMEOUT_MS });
    if (top.exitCode === null || top.error !== undefined) {
      return unknown('toplevel-unanswered');
    }
    return top.exitCode === 0 && top.stdout.trim() === physical ? null : refused('not-a-worktree-toplevel');
  }

  async applySavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    return this.runSavedPatch(request, 'apply');
  }

  /**
   * Take exactly the edits of a saved patch out of the worktree, new files included. git checks every file against the
   * patch first and changes nothing when one differs, so an edit or a file the patch does not hold is never lost. The
   * index is then set to HEAD (no file is written), so staged edits do not linger in it.
   */
  async revertSavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    return this.runSavedPatch(request, 'revert');
  }

  /** The host of a saved patch, once the patch and its worktree pass every check a use of them starts with. */
  private async openSavedPatch(
    request: SavedPatchRequest,
  ): Promise<{ readonly outcome: 'open'; readonly executor: CommandExecutorPort } | Refused | Unknown> {
    const { worktreePath, patchPath } = request;
    if (
      !isCleanAbsolutePath(worktreePath) ||
      !isCleanAbsolutePath(patchPath) ||
      within(worktreePath, patchPath) ||
      dirnameOf(patchPath) !== dirnameOf(worktreePath) ||
      !basenameOf(patchPath).startsWith(basenameOf(worktreePath) + '.') ||
      !patchPath.endsWith(PARK_PATCH_SUFFIX)
    ) {
      return refused('invalid-request');
    }
    const executor = this.executorFor(request.recordedHost);
    if (executor === null) {
      return unknown('host-unresolved');
    }
    const checked = await this.checkWorktree(executor, worktreePath);
    if (checked !== null) {
      return checked;
    }
    const file = await executor.run(REGULAR_FILE_ARGV(patchPath), { timeoutMs: PROBE_TIMEOUT_MS });
    if (file.exitCode === null || file.error !== undefined) {
      return unknown('probe-failed');
    }
    return file.exitCode === 0 ? { outcome: 'open', executor } : refused('patch-not-a-regular-file');
  }

  /**
   * Register again, with intent to add, the files of an applied patch that git ignores: applying writes such a file
   * but not the index, and git would then not know it. Only paths of the patch that are files or links on disk, are
   * in neither the index nor HEAD and are ignored are added. Running it again changes nothing.
   */
  async registerForcedFiles(request: SavedPatchRequest): Promise<{ readonly outcome: 'registered' } | Refused | Unknown> {
    try {
      const opened = await this.openSavedPatch(request);
      if (opened.outcome !== 'open') {
        return opened;
      }
      const ignored = await this.unregisteredIgnored(opened.executor, request);
      if (ignored.outcome !== 'listed') {
        return ignored;
      }
      if (ignored.paths.length === 0) {
        return { outcome: 'registered' };
      }
      const added = await opened.executor.run(
        pinnedLocalGitArgv(request.worktreePath, [
          ...RECOVERY_GIT_CONFIG,
          '--literal-pathspecs',
          'add',
          '-f',
          '-N',
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ]),
        { timeoutMs: GIT_TIMEOUT_MS, input: ignored.paths.join('\0') },
      );
      if (added.exitCode === null || added.error !== undefined) {
        return unknown('add-unanswered');
      }
      return added.exitCode === 0 ? { outcome: 'registered' } : refused('git-refused');
    } catch {
      return unknown('register-failed');
    }
  }

  /** The files of the patch that are on disk, in neither the index nor HEAD, and ignored by git. */
  private async unregisteredIgnored(
    executor: CommandExecutorPort,
    { worktreePath, patchPath }: SavedPatchRequest,
  ): Promise<{ readonly outcome: 'listed'; readonly paths: readonly string[] } | Refused | Unknown> {
    const git = (args: readonly string[], input?: string) =>
      executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, ...args]), {
        timeoutMs: GIT_TIMEOUT_MS,
        ...(input === undefined ? {} : { input }),
      });
    const numstat = await git(['apply', '--numstat', '-z', '--', patchPath]);
    if (numstat.exitCode === null || numstat.error !== undefined) {
      return unknown('patch-paths-unread');
    }
    const named = numstat.exitCode === 0 ? numstatPaths(numstat.stdout) : null;
    if (named === null) {
      return refused('patch-paths-unreadable');
    }
    const index = await git(['ls-files', '-z']);
    if (index.exitCode !== 0 || index.error !== undefined) {
      return unknown('index-unread');
    }
    // A committed path the lane took out of its index stays out of it.
    const committed = await git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
    if (committed.exitCode !== 0 || committed.error !== undefined) {
      return unknown('head-unread');
    }
    const known = new Set([...nulList(index.stdout), ...nulList(committed.stdout)]);
    const unregistered = named.filter((entry) => !known.has(entry));
    if (unregistered.length === 0) {
      return { outcome: 'listed', paths: [] };
    }
    const present = await executor.run(PRESENT_FILES_ARGV(worktreePath), {
      timeoutMs: PROBE_TIMEOUT_MS,
      input: unregistered.map((entry) => `${entry}\0`).join(''),
    });
    if (present.exitCode !== 0 || present.error !== undefined) {
      return unknown('files-unread');
    }
    const onDisk = nulList(present.stdout);
    if (onDisk.length === 0) {
      return { outcome: 'listed', paths: [] };
    }
    // `./` keeps a leading colon from being read as pathspec magic; `--no-index` keeps a name with pattern
    // characters from matching an index entry. `check-ignore` does not accept `--literal-pathspecs`.
    const ignored = await git(['check-ignore', '--no-index', '-z', '--stdin'], onDisk.map((entry) => `./${entry}\0`).join(''));
    if (ignored.error !== undefined || (ignored.exitCode !== 0 && ignored.exitCode !== 1)) {
      return unknown('ignore-rules-unread');
    }
    return { outcome: 'listed', paths: nulList(ignored.stdout).map((entry) => entry.slice(2)) };
  }

  private async runSavedPatch(
    request: SavedPatchRequest,
    direction: 'apply' | 'revert',
  ): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    const forward = direction === 'apply' ? [] : ['-R'];
    const backward = direction === 'apply' ? ['-R'] : [];
    try {
      const { worktreePath, patchPath } = request;
      const opened = await this.openSavedPatch(request);
      if (opened.outcome !== 'open') {
        return opened;
      }
      const { executor } = opened;
      const git = (args: readonly string[]) =>
        executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', ...args, '--', patchPath]), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
      const check = await git(['--check', ...forward]);
      if (check.exitCode === null || check.error !== undefined) {
        return unknown('apply-check-unanswered');
      }
      if (check.exitCode !== 0) {
        return refused('patch-does-not-apply');
      }
      const applied = await git(forward);
      if (applied.exitCode === null || applied.error !== undefined) {
        return unknown('apply-unanswered');
      }
      if (applied.exitCode !== 0) {
        return refused('git-refused');
      }
      const reverse = await git(['--check', ...backward]);
      if (reverse.exitCode === null || reverse.error !== undefined) {
        return unknown('verify-unanswered');
      }
      if (reverse.exitCode !== 0) {
        return refused('patch-not-applied');
      }
      if (direction === 'revert') {
        const unstaged = await executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'reset', '--mixed', '-q']), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        if (unstaged.exitCode !== 0 || unstaged.error !== undefined) {
          return unknown('index-not-reset');
        }
      }
      return { outcome: 'applied' };
    } catch {
      return unknown('apply-failed');
    }
  }

  async installWorktreeDependencies(request: {
    readonly worktreePath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'installed' } | Refused | Unknown> {
    try {
      if (!isCleanAbsolutePath(request.worktreePath)) {
        return refused('invalid-request');
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      const checked = await this.checkWorktree(executor, request.worktreePath);
      if (checked !== null) {
        return checked;
      }
      const run = await executor.run(INSTALL_ARGV(request.worktreePath), {
        timeoutMs: WORKTREE_INSTALL_TIMEOUT_MS,
        maxBufferBytes: INSTALL_MAX_BUFFER_BYTES,
      });
      if (run.exitCode === null || run.error !== undefined) {
        return unknown('install-unanswered');
      }
      // A fixed code: no command output reaches the reason.
      return run.exitCode === 0 ? { outcome: 'installed' } : refused('install-failed');
    } catch {
      return unknown('install-failed');
    }
  }
}
