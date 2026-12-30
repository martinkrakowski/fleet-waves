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

import { randomUUID } from 'node:crypto';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { WorktreeRecreatePort } from "../../application/ports/out/WorktreeRecreatePort.out-port.js";
import { PARK_PATCH_SUFFIX } from '../../application/use-cases/advance-lane-run/park-preserve.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isProtectedParkBranchName, isSafeParkBranchName } from '../../domain/park-release.js';
import { validateRecordedHost } from '../../domain/relaunch-plan-validation.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { readCommittedPathCover } from './CommittedPathCover.helper.js';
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
const OBJECT_TYPES: readonly string[] = ['commit', 'tree', 'blob', 'tag'];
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

interface AddWorktreeRequest {
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly commit: string;
  readonly recordedHost: AttemptRunnerRecord;
}

interface RecreateRequest {
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly expectedHead: string;
  readonly recordedHost: AttemptRunnerRecord;
}

type PreparedAdd =
  | { readonly outcome: 'ready'; readonly executor: CommandExecutorPort }
  | Refused
  | Unknown;

/** What ssh exits with when the connection fails; the command may or may not have run. */
const SSH_FAILURE_EXIT = 255;
/** No exit code of the command itself: a failed start, a timeout or a lost connection. Never a definite answer. */
const unanswered = (run: CommandRunResult): boolean =>
  run.exitCode === null || run.error !== undefined || run.exitCode === SSH_FAILURE_EXIT;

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
/**
 * Exit 0 when no pack of the object folder "$2" (as git names it, seen from the clone "$1") could hide an object: git
 * skips a pack it cannot open, or one without its index, and says nothing. A clone that borrows objects from another
 * folder is not looked into, so it does not pass.
 */
const PACKS_READABLE_ARGV = (clonePath: string, objects: string): string[] => [
  'sh',
  '-c',
  'cd -- "$1" && cd -- "$2" && [ ! -s info/alternates ] && for f in pack/*.idx pack/*.pack; do ' +
    '[ -e "$f" ] || [ -L "$f" ] || continue; b=${f%.*}; [ -r "$b.idx" ] && [ -r "$b.pack" ] || exit 1; done',
  'fleet-packs',
  clonePath,
  objects,
];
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
/** A porcelain status record with both columns set: staged, and the file differs from what is staged. */
const stagedAndChanged = (record: string): boolean => record[0] !== ' ' && record[1] !== ' ';
/** What `git check-attr` answers when nothing names a filter. `set` and `unset` can also be the name of a driver. */
const NO_FILTER = 'unspecified';
/** An attributes file in any folder. */
const ATTRIBUTES_FILE = /(?:^|\/)\.gitattributes$/;
const FILTER_DRIVER_KEYS = '^filter\\..*\\.(clean|smudge|process)$';
const NUMSTAT_RECORD = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/;
const nulList = (stdout: string): string[] => stdout.split('\0').filter((entry) => entry !== '');

/** The paths a `git apply --numstat -z` names (a renamed file by its new name), or null when a record is not one. */
function numstatPaths(stdout: string): string[] | null {
  const paths = nulList(stdout).map((record) => NUMSTAT_RECORD.exec(record)?.[1]);
  return paths.every((entry): entry is string => entry !== undefined) ? paths : null;
}
const succeeded = (result: CommandRunResult): boolean => result.exitCode === 0 && result.error === undefined;
/** Exit 1 is git's own "no"; any other failure is no answer. */
const answeredNo = (result: CommandRunResult): false | null => (result.exitCode === 1 && result.error === undefined ? false : null);
/** One porcelain status record: two status columns, a space and a path. */
const STATUS_RECORD = /^[ MADRCUT?!]{2} [\s\S]+$/;
/** The records of a `status --porcelain=v1 -z` answer, or null when it is not one: every record ends with a NUL. */
function statusRecords(stdout: string): string[] | null {
  if (stdout === '') {
    return [];
  }
  const records = stdout.split('\0');
  return records.pop() === '' && records.every((record) => STATUS_RECORD.test(record)) ? records : null;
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

  /**
   * `rev-parse` exits 1 for a branch that is not there and for one it cannot read or whose commit is gone.
   * `show-ref --exists` exits 2 for the first alone. A git older than 2.43 lacks the option (exit 129) and
   * cannot tell: the branch counts as absent there, and git itself still refuses to make one over it.
   */
  private async refAbsent(
    executor: CommandExecutorPort,
    clonePath: string,
    branchName: string,
  ): Promise<{ readonly outcome: 'read'; readonly headSha: null } | Unknown> {
    const run = await executor.run(pinnedLocalGitArgv(clonePath, ['show-ref', '--exists', 'refs/heads/' + branchName]), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (unanswered(run)) {
      return unknown('read-failed');
    }
    return run.exitCode === 2 || run.exitCode === 129 ? { outcome: 'read', headSha: null } : unknown('ref-unreadable');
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
    if (unanswered(run)) {
      return unknown('read-failed');
    }
    if (run.exitCode === 1) {
      return await this.refAbsent(executor, clonePath, branchName);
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

  /**
   * Create the worktree on `branchName` at `expectedHead`, never moving the ref. A path that is already there is
   * refused (`path-exists`), unless `adoptExisting` is set and it is this clone's own worktree on that branch at that
   * commit: then it is taken as it is. With `adoptExisting` the answer also says whether the status lists nothing.
   */
  async createWorktreeFromRef(
    request: RecreateRequest & { readonly adoptExisting?: true },
  ): Promise<{ readonly outcome: 'recreated'; readonly clean?: boolean } | Refused | Unknown> {
    try {
      const created = await this.createWorktree(request);
      if (request.adoptExisting !== true) {
        return created;
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      const exists = created.outcome === 'refused' && created.reason === 'path-exists';
      const held = exists ? await this.adoptWorktree(executor, request) : created;
      if (held.outcome !== 'recreated') {
        return held;
      }
      const listed = await this.readStatusRecords(executor, request.worktreePath);
      return listed === null ? unknown('status-unanswered') : { outcome: 'recreated', clean: listed.length === 0 };
    } catch {
      return unknown('create-failed');
    }
  }

  private async createWorktree(request: RecreateRequest): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    const { clonePath, worktreeRoot, worktreePath, branchName, expectedHead, recordedHost } = request;
    const prepared = await this.prepareAdd(
      { clonePath, worktreeRoot, worktreePath, branchName, commit: expectedHead, recordedHost },
      'existing',
    );
    if (prepared.outcome !== 'ready') {
      return prepared;
    }
    const { executor } = prepared;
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
    if (unanswered(add)) {
      return unknown('worktree-add-unanswered');
    }
    if (add.exitCode !== 0) {
      return refused('git-refused');
    }
    return await this.verifyNewWorktree(executor, worktreePath, branchName, expectedHead, 'recreated', 'unknown');
  }

  /** The existing path must be a linked worktree of this clone, not reached through a link. Only reads. */
  private async adoptWorktree(
    executor: CommandExecutorPort,
    { clonePath, worktreePath, branchName, expectedHead }: RecreateRequest,
  ): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    const parent = await resolvePhysicalPath(executor, dirnameOf(worktreePath), PROBE_TIMEOUT_MS);
    const physical = await resolvePhysicalPath(executor, worktreePath, PROBE_TIMEOUT_MS);
    if (parent === null || physical !== parent + '/' + basenameOf(worktreePath)) {
      return refused('path-not-physical');
    }
    const foreign = await this.checkSharesClone(executor, clonePath, worktreePath);
    if (foreign !== null) {
      return foreign;
    }
    const checked = await this.checkWorktree(executor, worktreePath);
    return checked ?? (await this.verifyNewWorktree(executor, worktreePath, branchName, expectedHead, 'recreated', 'refused'));
  }

  /** The worktree's shared git folder must be the clone's. For a linked worktree git prints it as an absolute path. */
  private async checkSharesClone(
    executor: CommandExecutorPort,
    clonePath: string,
    worktreePath: string,
  ): Promise<null | Refused | Unknown> {
    const folders: string[] = [];
    for (const [path, question] of [[worktreePath, '--git-common-dir'], [clonePath, '--absolute-git-dir']] as const) {
      const answer = await executor.run(pinnedLocalGitArgv(path, ['rev-parse', question]), { timeoutMs: GIT_TIMEOUT_MS });
      if (unanswered(answer)) {
        return unknown('common-dir-unanswered');
      }
      const folder = answer.stdout.trim();
      if (answer.exitCode !== 0 || !isCleanAbsolutePath(folder)) {
        return refused('not-this-clones-worktree');
      }
      const physical = await resolvePhysicalPath(executor, folder, PROBE_TIMEOUT_MS);
      if (physical === null) {
        return unknown('common-dir-unanswered');
      }
      folders.push(physical);
    }
    return folders[0] === folders[1] ? null : refused('not-this-clones-worktree');
  }

  async createWorktreeOnNewBranch(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly startCommit: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'created' } | Refused | Unknown> {
    try {
      const host = validateRecordedHost((request as typeof request | null)?.recordedHost);
      if (!host.ok || host.value === null) {
        return refused('invalid-request');
      }
      const { clonePath, worktreeRoot, worktreePath, branchName, startCommit } = request;
      const prepared = await this.prepareAdd(
        { clonePath, worktreeRoot, worktreePath, branchName, commit: startCommit, recordedHost: host.value },
        'new',
      );
      if (prepared.outcome !== 'ready') {
        return prepared;
      }
      const { executor } = prepared;
      const commit = await this.commitExists(executor, clonePath, startCommit);
      if (commit !== null) {
        return commit;
      }
      const branch = await this.refHead(executor, clonePath, branchName);
      if (branch.outcome !== 'read') {
        return branch;
      }
      if (branch.headSha !== null) {
        return refused('branch-exists');
      }
      const add = await executor.run(
        pinnedLocalGitArgv(clonePath, ['worktree', 'add', '-b', branchName, '--', worktreePath, startCommit]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (unanswered(add)) {
        return unknown('worktree-add-unanswered');
      }
      if (add.exitCode !== 0) {
        // git makes the branch before the folder: a branch that is there now may be a half made one, and it is kept.
        const left = await this.refHead(executor, clonePath, branchName);
        return left.outcome === 'read' && left.headSha === null ? refused('git-refused') : unknown('worktree-add-incomplete');
      }
      return await this.verifyNewWorktree(executor, worktreePath, branchName, startCommit, 'created', 'unknown');
    } catch {
      return unknown('create-failed');
    }
  }

  /** Shared validation, host, clone-config, containment and free-path checks before adding a worktree. */
  private async prepareAdd(request: AddWorktreeRequest, branchKind: 'existing' | 'new'): Promise<PreparedAdd> {
    const { clonePath, worktreeRoot, worktreePath, branchName, commit, recordedHost } = request;
    if (
      !isCleanAbsolutePath(clonePath) ||
      !isCleanAbsolutePath(worktreeRoot) ||
      !isCleanAbsolutePath(worktreePath) ||
      !isSafeParkBranchName(branchName) ||
      typeof commit !== 'string' ||
      !COMMIT_SHA.test(commit) ||
      !worktreePath.startsWith(worktreeRoot + '/') ||
      within(clonePath, worktreePath)
    ) {
      return refused('invalid-request');
    }
    if (branchKind === 'new' && isProtectedParkBranchName(branchName)) {
      return refused('protected-branch');
    }
    const executor = this.executorFor(recordedHost);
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
    // Any other exit code is the shell's own failure, not an answer.
    if (unanswered(free) || (free.exitCode !== 0 && free.exitCode !== 1)) {
      return unknown('probe-failed');
    }
    if (free.exitCode !== 0) {
      return refused('path-exists');
    }
    return { outcome: 'ready', executor };
  }

  /**
   * Null when the clone holds `commit` as a commit, else the refusal or unknown answer. The batch form names a missing
   * object on stdout in fixed words, whatever the locale; its exit code does not tell a missing object from a failure.
   * git calls an object it could not read missing too, so that word counts only with nothing on stderr and every pack
   * readable.
   */
  private async commitExists(
    executor: CommandExecutorPort,
    clonePath: string,
    commit: string,
  ): Promise<Refused | Unknown | null> {
    const run = await executor.run(pinnedLocalGitArgv(clonePath, ['cat-file', '--batch-check']), {
      timeoutMs: GIT_TIMEOUT_MS,
      input: commit + '\n',
    });
    if (unanswered(run)) {
      return unknown('commit-unanswered');
    }
    if (run.exitCode !== 0) {
      return unknown('commit-unread');
    }
    if (run.stdout === `${commit} missing\n`) {
      const proven = run.stderr === '' && (await this.packsReadable(executor, clonePath));
      return proven ? refused('commit-missing') : unknown('commit-unread');
    }
    const [name, type] = run.stdout.split(' ');
    if (name !== commit || !OBJECT_TYPES.includes(type ?? '')) {
      return unknown('commit-unread');
    }
    return type === 'commit' ? null : refused('not-a-commit');
  }

  private async packsReadable(executor: CommandExecutorPort, clonePath: string): Promise<boolean> {
    const folder = await executor.run(pinnedLocalGitArgv(clonePath, ['rev-parse', '--git-path', 'objects']), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const objects = folder.stdout.replace(/\n$/, '');
    if (unanswered(folder) || folder.exitCode !== 0 || objects === '') {
      return false;
    }
    const packs = await executor.run(PACKS_READABLE_ARGV(clonePath, objects), { timeoutMs: PROBE_TIMEOUT_MS });
    return packs.exitCode === 0 && packs.error === undefined;
  }

  private async verifyNewWorktree<O extends 'created' | 'recreated'>(
    executor: CommandExecutorPort,
    worktreePath: string,
    branchName: string,
    expectedHead: string,
    outcome: O,
    mismatch: 'refused' | 'unknown',
  ): Promise<{ readonly outcome: O } | Refused | Unknown> {
    const head = await executor.run(pinnedLocalGitArgv(worktreePath, ['rev-parse', '--verify', 'HEAD']), { timeoutMs: GIT_TIMEOUT_MS });
    if (unanswered(head) || head.exitCode !== 0) {
      return unknown('verify-unanswered');
    }
    const branch = await executor.run(pinnedLocalGitArgv(worktreePath, ['symbolic-ref', '-q', 'HEAD']), { timeoutMs: GIT_TIMEOUT_MS });
    // Exit 1: the worktree is on no branch.
    if (unanswered(branch) || (branch.exitCode !== 0 && branch.exitCode !== 1)) {
      return unknown('verify-unanswered');
    }
    const mismatched = mismatch === 'unknown' ? unknown : refused;
    if (head.stdout.trim() !== expectedHead) {
      return mismatched('head-mismatch');
    }
    return branch.exitCode === 0 && branch.stdout.trim() === 'refs/heads/' + branchName
      ? { outcome }
      : mismatched('branch-mismatch');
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
    if (unanswered(top)) {
      return unknown('toplevel-unanswered');
    }
    return top.exitCode === 0 && top.stdout.trim() === physical ? null : refused('not-a-worktree-toplevel');
  }

  async applySavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    return this.runSavedPatch(request, 'apply', PARK_PATCH_SUFFIX);
  }

  /**
   * `applySavedPatch` that can be repeated: a tree that already holds the patch is left as it is and answered
   * `applied`. The forward patch is tried only on a tree whose status lists nothing, because a patch can fit twice.
   *
   * Assumption: one call at a time per worktree. The recreate steps run serialised under the conductor's lock; this
   * method takes none of its own, so two overlapping calls could both see a clean tree.
   */
  async ensureSavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    try {
      const opened = await this.openSavedPatch(request);
      if (opened.outcome !== 'open') {
        return opened;
      }
      const listed = await this.readStatusRecords(opened.executor, request.worktreePath);
      if (listed === null) {
        return unknown('status-unanswered');
      }
      if (listed.length === 0) {
        const applied = await this.applySavedPatch(request);
        // An ignored file is not in the status, so a clean tree can hold the patch too.
        if (applied.outcome !== 'refused' || applied.reason !== 'patch-does-not-apply') {
          return applied;
        }
      }
      const present = await this.patchIsPresent(opened.executor, request);
      if (present === null) {
        return unknown('patch-state-unread');
      }
      return present ? { outcome: 'applied' } : refused('patch-does-not-apply');
    } catch {
      return unknown('apply-failed');
    }
  }

  /**
   * Whether every file the patch names is the commit's file plus the patch, or null without an answer. A reverse
   * check alone proves less: an unrelated edit with the same lines passes it too. The files are read into an index
   * of its own, the patch is taken out there, and the rest must equal the commit. The worktree and its index are
   * not written. The index lives in a folder this method names and makes; `mkdir` refuses a name that is taken, and
   * only that folder is removed. No path that came from output is ever removed.
   */
  private async patchIsPresent(executor: CommandExecutorPort, { worktreePath, patchPath }: SavedPatchRequest): Promise<boolean | null> {
    const paths = await this.patchPaths(executor, { worktreePath, patchPath });
    if (paths === null) {
      return null;
    }
    const folder = `${dirnameOf(patchPath)}/.fleet-index-${randomUUID()}`;
    const made = await executor.run(['mkdir', '-m', '700', '--', folder], { timeoutMs: GIT_TIMEOUT_MS });
    if (!succeeded(made)) {
      return null;
    }
    try {
      const onIndex = (args: string[], options: { readonly input?: string } = {}) =>
        executor.run(
          ['env', `GIT_INDEX_FILE=${folder}/index`, ...pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, ...args]).slice(1)],
          { timeoutMs: GIT_TIMEOUT_MS, ...options },
        );
      if (!succeeded(await onIndex(['read-tree', 'HEAD']))) {
        return null;
      }
      const input = paths.map((path) => `${path}\0`).join('');
      if (!succeeded(await onIndex(['update-index', '--add', '--remove', '-z', '--stdin'], { input }))) {
        return null;
      }
      const reversed = await onIndex(['apply', '--cached', '-R', '--', patchPath]);
      if (!succeeded(reversed)) {
        return answeredNo(reversed);
      }
      const compared = await onIndex(['diff', '--cached', '--quiet', 'HEAD']);
      return succeeded(compared) || answeredNo(compared);
    } finally {
      await executor.run(['rm', '-rf', '--', folder], { timeoutMs: GIT_TIMEOUT_MS });
    }
  }

  /** The paths a saved patch names, or null without an answer. A renamed file: the reverse patch names the old path. */
  private async patchPaths(
    executor: CommandExecutorPort,
    { worktreePath, patchPath }: Pick<SavedPatchRequest, 'worktreePath' | 'patchPath'>,
  ): Promise<string[] | null> {
    const paths: string[] = [];
    for (const direction of [[], ['-R']]) {
      const numstat = await executor.run(
        pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', '--numstat', '-z', ...direction, '--', patchPath]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      const named = succeeded(numstat) ? numstatPaths(numstat.stdout) : null;
      if (named === null) {
        return null;
      }
      paths.push(...named);
    }
    return paths;
  }

  /**
   * Take exactly the edits of a saved patch out of the worktree, new files included. git checks every file against the
   * patch first and changes nothing when one differs, so an edit or a file the patch does not hold is never lost. The
   * index is then set to HEAD (no file is written), so staged edits do not linger in it. Before any of that the
   * worktree is asked what `readStagedDifference` asks, and anything but `none` answers `patch-does-not-apply`.
   */
  async revertSavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    return this.runSavedPatch(request, 'revert', '.patch');
  }

  /**
   * Whether the worktree holds what a saved patch cannot take out and bring back as it is. `present` covers five
   * cases: a changed or new `.gitattributes` (it rules how the other files are written), a changed path that goes through
   * a configured filter driver is kept as it is, a path whose staged content differs from the file on disk (the patch holds the file, not the staged content),
   * a staged removal whose file or link is still on disk (the patch holds no removal), and a committed path that
   * something stands in the place of (`readCommittedPathCover`; the reverse patch could not write it back there). An
   * entry with intent to add has no staged content. Nothing is changed.
   */
  async readStagedDifference(request: {
    readonly worktreePath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'none' | 'present' } | Unknown> {
    try {
      if (!isCleanAbsolutePath(request.worktreePath)) {
        return unknown('invalid-request');
      }
      const executor = this.executorFor(request.recordedHost);
      if (executor === null) {
        return unknown('host-unresolved');
      }
      if ((await this.checkWorktree(executor, request.worktreePath)) !== null) {
        return unknown('worktree-unread');
      }
      const outcome = await this.stagedDifference(executor, request.worktreePath);
      return outcome === 'unknown' ? unknown('difference-unread') : { outcome };
    } catch {
      return unknown('difference-unread');
    }
  }

  /**
   * One status read, which leaves the index as it is, then the disk for the staged removals and the covered committed
   * paths. An entry with intent to add has its first column empty. No answer and an exception are `unknown`.
   */
  private async stagedDifference(executor: CommandExecutorPort, worktreePath: string): Promise<'none' | 'present' | 'unknown'> {
    try {
      const listed = await this.readStatusRecords(executor, worktreePath);
      if (listed === null) {
        return 'unknown';
      }
      const paths = listed.map((record) => record.slice(3));
      // An untracked file has nothing staged: its two columns say only that it is new.
      const records = listed.filter((record) => !record.startsWith('??'));
      if (paths.some((entry) => ATTRIBUTES_FILE.test(entry)) || records.some(stagedAndChanged)) {
        return 'present';
      }
      const filtered = await this.anyFiltered(executor, worktreePath, paths);
      if (filtered !== 'none') {
        return filtered;
      }
      // A removed path has left the index, so its record says nothing about the file: the disk is asked.
      const removed = records.filter((record) => record.startsWith('D ')).map((record) => record.slice(3));
      const stillThere = await this.anyOnDisk(executor, worktreePath, removed);
      if (stillThere !== 'none') {
        return stillThere;
      }
      const cover = await readCommittedPathCover(executor, worktreePath);
      return cover === 'covered' ? 'present' : cover;
    } catch {
      return 'unknown';
    }
  }

  /** One status read, which leaves the index as it is, or null when there is no answer that is a list of records. */
  private async readStatusRecords(executor: CommandExecutorPort, worktreePath: string): Promise<string[] | null> {
    const status = await executor.run(
      pinnedLocalGitArgv(worktreePath, [
        ...RECOVERY_GIT_CONFIG,
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--untracked-files=all',
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    return succeeded(status) ? statusRecords(status.stdout) : null;
  }

  /** `present` when one of the paths names, in its attributes, a filter driver that is configured. */
  private async anyFiltered(
    executor: CommandExecutorPort,
    worktreePath: string,
    paths: readonly string[],
  ): Promise<'none' | 'present' | 'unknown'> {
    if (paths.length === 0) {
      return 'none';
    }
    const git = (args: readonly string[], input?: string) =>
      executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, ...args]), {
        timeoutMs: GIT_TIMEOUT_MS,
        ...(input === undefined ? {} : { input }),
      });
    const attributes = await git(['check-attr', '-z', '--stdin', 'filter'], paths.map((entry) => `${entry}\0`).join(''));
    if (attributes.exitCode !== 0 || attributes.error !== undefined) {
      return 'unknown';
    }
    // Each answer is a path, the attribute and its value.
    const named = attributes.stdout.split('\0').filter((_field, index) => index % 3 === 2 && _field !== NO_FILTER);
    if (named.length === 0) {
      return 'none';
    }
    const keys = await git(['config', '-z', '--includes', '--name-only', '--get-regexp', FILTER_DRIVER_KEYS]);
    // Exit 1: no driver is configured.
    if (keys.error !== undefined || (keys.exitCode !== 0 && keys.exitCode !== 1)) {
      return 'unknown';
    }
    const configured = new Set(nulList(keys.stdout).map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))));
    return named.some((driver) => configured.has(driver)) ? 'present' : 'none';
  }

  /** `present` when any of the paths is a file or a link in the worktree. */
  private async anyOnDisk(
    executor: CommandExecutorPort,
    worktreePath: string,
    paths: readonly string[],
  ): Promise<'none' | 'present' | 'unknown'> {
    if (paths.length === 0) {
      return 'none';
    }
    const run = await executor.run(PRESENT_FILES_ARGV(worktreePath), {
      timeoutMs: PROBE_TIMEOUT_MS,
      input: paths.map((entry) => `${entry}\0`).join(''),
    });
    if (run.exitCode !== 0 || run.error !== undefined) {
      return 'unknown';
    }
    return run.stdout === '' ? 'none' : 'present';
  }

  /** The host of a saved patch, once the patch and its worktree pass every check a use of them starts with. */
  private async openSavedPatch(
    request: SavedPatchRequest,
    suffix: string = PARK_PATCH_SUFFIX,
  ): Promise<{ readonly outcome: 'open'; readonly executor: CommandExecutorPort } | Refused | Unknown> {
    const { worktreePath, patchPath } = request;
    if (
      !isCleanAbsolutePath(worktreePath) ||
      !isCleanAbsolutePath(patchPath) ||
      within(worktreePath, patchPath) ||
      dirnameOf(patchPath) !== dirnameOf(worktreePath) ||
      !basenameOf(patchPath).startsWith(basenameOf(worktreePath) + '.') ||
      !patchPath.endsWith(suffix)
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
    if (unanswered(file)) {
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
      if (unanswered(added)) {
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
    if (unanswered(numstat)) {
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
    suffix: string,
  ): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    const forward = direction === 'apply' ? [] : ['-R'];
    const backward = direction === 'apply' ? ['-R'] : [];
    try {
      const { worktreePath, patchPath } = request;
      const opened = await this.openSavedPatch(request, suffix);
      if (opened.outcome !== 'open') {
        return opened;
      }
      const { executor } = opened;
      // No answer refuses too: nothing has been changed yet.
      if (direction === 'revert' && (await this.stagedDifference(executor, worktreePath)) !== 'none') {
        return refused('patch-does-not-apply');
      }
      const git = (args: readonly string[]) =>
        executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', ...args, '--', patchPath]), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
      const check = await git(['--check', ...forward]);
      if (unanswered(check)) {
        return unknown('apply-check-unanswered');
      }
      if (check.exitCode !== 0) {
        return refused('patch-does-not-apply');
      }
      const applied = await git(forward);
      if (unanswered(applied)) {
        return unknown('apply-unanswered');
      }
      if (applied.exitCode !== 0) {
        return refused('git-refused');
      }
      const reverse = await git(['--check', ...backward]);
      if (unanswered(reverse)) {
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
      if (unanswered(run)) {
        return unknown('install-unanswered');
      }
      // A fixed code: no command output reaches the reason.
      return run.exitCode === 0 ? { outcome: 'installed' } : refused('install-failed');
    } catch {
      return unknown('install-failed');
    }
  }
}
