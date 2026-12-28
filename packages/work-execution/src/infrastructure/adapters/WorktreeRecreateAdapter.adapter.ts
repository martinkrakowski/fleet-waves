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

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { WorktreeRecreatePort } from "../../application/ports/out/WorktreeRecreatePort.out-port.js";
import { PARK_PATCH_SUFFIX } from '../../application/use-cases/advance-lane-run/park-preserve.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isProtectedParkBranchName, isSafeParkBranchName } from '../../domain/park-release.js';
import { validateRecordedHost } from '../../domain/relaunch-plan-validation.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { readCommittedPathCover } from './CommittedPathCover.helper.js';
import {
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  checkCloneConfigTrusted,
  pinnedLocalGitArgv,
} from './GitClonePinning.helper.js';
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

type PreparedWorkspace =
  | { readonly outcome: 'ready'; readonly executor: CommandExecutorPort; readonly physicalTarget: string }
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

/** The paths a `git apply --numstat -z` answer names, or null when the answer is not one. */
function numstatPaths(stdout: string): string[] | null {
  if (stdout === '') {
    return [];
  }
  // Every record of a `-z` answer ends with a NUL. An answer without one is not an answer, and a
  // record that is not a line count and a path is not a path either: a partial list would let a
  // patch look for fewer files than it holds.
  if (!stdout.endsWith('\0')) {
    return null;
  }
  const paths: string[] = [];
  for (const record of stdout.slice(0, -1).split('\0')) {
    const path = NUMSTAT_RECORD.exec(record)?.[1];
    if (path === undefined || path === '') {
      return null;
    }
    paths.push(path);
  }
  return paths;
}

/** The status codes git prints in the two columns of a porcelain record. */
const STATUS_CODES = ' MADRCUT?!';
/**
 * The records a porcelain status lists, or null when its output is not one at all: an empty answer
 * is a clean tree, every other answer is a list of NUL-terminated records of two status codes, a
 * space and a path. Output that does not have that shape is not an answer, so a tree whose status
 * is uncertain is never taken for a clean one.
 */
function statusRecords(stdout: string): string[] | null {
  if (stdout === '') {
    return [];
  }
  if (!stdout.endsWith('\0')) {
    return null;
  }
  const records = stdout.slice(0, -1).split('\0');
  for (const record of records) {
    if (
      record.length < 4 ||
      record[2] !== ' ' ||
      !STATUS_CODES.includes(record[0]) ||
      !STATUS_CODES.includes(record[1])
    ) {
      return null;
    }
  }
  return records;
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

/**
 * One saved patch at a time per worktree, in this process. Two calls that overlap would both read a
 * clean tree and both pass the forward check, and the second one would write the same lines a second
 * time. The calls of one worktree wait for each other here, so the second one reads the tree the
 * first left behind.
 */
const patchLocks = new Map<string, Promise<void>>();

async function withPatchLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = patchLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = previous.then(() => held);
  patchLocks.set(key, chain);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (patchLocks.get(key) === chain) {
      patchLocks.delete(key);
    }
  }
}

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
    if (unanswered(run)) {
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

  /**
   * Create the worktree at `worktreePath` on `branchName` at `expectedHead`, never moving the ref. Without
   * `adoptExisting` a path that is already there is refused (`path-exists`) and nothing else changes. With it, a
   * path that is already there is adopted when it is this clone's own linked worktree at its physical path, with a
   * trusted configuration, on the run branch and at the expected head; the answer then says whether the tree is
   * clean, and a tree that is not clean is adopted as it is.
   */
  async createWorktreeFromRef(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
    readonly adoptExisting?: true;
  }): Promise<{ readonly outcome: 'recreated'; readonly clean?: boolean } | Refused | Unknown> {
    try {
      if (request.adoptExisting !== true) {
        return await this.createWorktree(request);
      }
      return await this.adoptOrCreateWorktree(request);
    } catch {
      return unknown('create-failed');
    }
  }

  /** The worktree as it is created today: a free path only, never an existing one. */
  private async createWorktree(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    const { clonePath, worktreeRoot, worktreePath, branchName, expectedHead, recordedHost } = request;
    const prepared = await this.prepareAdd(
      { clonePath, worktreeRoot, worktreePath, branchName, commit: expectedHead, recordedHost },
      'existing',
    );
    if (prepared.outcome !== 'ready') {
      return prepared;
    }
    return await this.addWorktree(prepared.executor, { clonePath, worktreePath, branchName, expectedHead });
  }

  /** The worktree add and the check of the worktree it made. */
  private async addWorktree(
    executor: CommandExecutorPort,
    request: {
      readonly clonePath: string;
      readonly worktreePath: string;
      readonly branchName: string;
      readonly expectedHead: string;
    },
  ): Promise<{ readonly outcome: 'recreated' } | Refused | Unknown> {
    const { clonePath, worktreePath, branchName, expectedHead } = request;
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
    return await this.verifyNewWorktree(executor, worktreePath, branchName, expectedHead, 'recreated');
  }

  /**
   * A free path is created as today; a path that is already there is adopted when it is this clone's own worktree.
   * Both answers carry whether the status command listed nothing.
   */
  private async adoptOrCreateWorktree(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'recreated'; readonly clean: boolean } | Refused | Unknown> {
    const { clonePath, worktreeRoot, worktreePath, branchName, expectedHead, recordedHost } = request;
    const prepared = await this.prepareWorkspace(
      { clonePath, worktreeRoot, worktreePath, branchName, commit: expectedHead, recordedHost },
      'existing',
    );
    if (prepared.outcome !== 'ready') {
      return prepared;
    }
    const { executor, physicalTarget } = prepared;
    const free = await executor.run(FREE_PATH_ARGV(worktreePath), { timeoutMs: PROBE_TIMEOUT_MS });
    if (unanswered(free) || (free.exitCode !== 0 && free.exitCode !== 1)) {
      return unknown('probe-failed');
    }
    if (free.exitCode === 0) {
      const created = await this.addWorktree(executor, { clonePath, worktreePath, branchName, expectedHead });
      if (created.outcome !== 'recreated') {
        return created;
      }
    } else {
      const adopted = await this.adoptWorktree(executor, {
        clonePath,
        worktreePath,
        branchName,
        expectedHead,
        physicalTarget,
      });
      if (adopted.outcome !== 'adopted') {
        return adopted;
      }
    }
    const clean = await this.cleanliness(executor, worktreePath);
    if (clean === 'unknown') {
      return unknown('status-unanswered');
    }
    return { outcome: 'recreated', clean: clean === 'clean' };
  }

  /**
   * The worktree that is already at the path: it must be this clone's own linked worktree, at its physical path and
   * not through a link, with a trusted configuration, on the run branch and at the expected head. Nothing is changed.
   */
  private async adoptWorktree(
    executor: CommandExecutorPort,
    request: {
      readonly clonePath: string;
      readonly worktreePath: string;
      readonly branchName: string;
      readonly expectedHead: string;
      readonly physicalTarget: string;
    },
  ): Promise<{ readonly outcome: 'adopted' } | Refused | Unknown> {
    const { clonePath, worktreePath, branchName, expectedHead, physicalTarget } = request;
    const physical = await resolvePhysicalPath(executor, worktreePath, PROBE_TIMEOUT_MS);
    if (physical === null || physical !== physicalTarget) {
      return refused('path-not-physical');
    }
    const top = await this.checkWorktreeTop(executor, worktreePath, physical);
    if (top !== null) {
      return top;
    }
    const config = await this.checkWorktreeConfig(executor, worktreePath);
    if (config !== null) {
      return config;
    }
    const shared = await this.sharesClone(executor, clonePath, worktreePath);
    if (shared === null) {
      return unknown('common-dir-unanswered');
    }
    if (!shared) {
      return refused('not-this-clones-worktree');
    }
    return await this.verifyNewWorktree(executor, worktreePath, branchName, expectedHead, 'adopted');
  }

  /** Whether the worktree and the clone share one git folder: a linked worktree of that clone does. */
  private async sharesClone(
    executor: CommandExecutorPort,
    clonePath: string,
    worktreePath: string,
  ): Promise<boolean | null> {
    const worktree = await executor.run(pinnedLocalGitArgv(worktreePath, ['rev-parse', '--git-common-dir']), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (unanswered(worktree)) {
      return null;
    }
    if (worktree.exitCode !== 0) {
      return false;
    }
    const clone = await executor.run(pinnedLocalGitArgv(clonePath, ['rev-parse', '--absolute-git-dir']), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (unanswered(clone)) {
      return null;
    }
    if (clone.exitCode !== 0) {
      return false;
    }
    // git may print the folder it shares relative to the worktree: only an absolute, clean path is accepted.
    const reported = worktree.stdout.trim();
    const reportedClone = clone.stdout.trim();
    if (!isCleanAbsolutePath(reported) || !isCleanAbsolutePath(reportedClone)) {
      return null;
    }
    const physicalCommon = await resolvePhysicalPath(executor, reported, PROBE_TIMEOUT_MS);
    const physicalClone = await resolvePhysicalPath(executor, reportedClone, PROBE_TIMEOUT_MS);
    if (physicalCommon === null || physicalClone === null) {
      return null;
    }
    return physicalCommon === physicalClone;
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
      return await this.verifyNewWorktree(executor, worktreePath, branchName, startCommit, 'created');
    } catch {
      return unknown('create-failed');
    }
  }

  /** Shared validation, host, clone-config and containment checks before a worktree is added or adopted. */
  private async prepareWorkspace(request: AddWorktreeRequest, branchKind: 'existing' | 'new'): Promise<PreparedWorkspace> {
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
    return { outcome: 'ready', executor, physicalTarget };
  }

  /** The same checks, and the path must be free: a path that is already there is refused. */
  private async prepareAdd(request: AddWorktreeRequest, branchKind: 'existing' | 'new'): Promise<PreparedWorkspace> {
    const prepared = await this.prepareWorkspace(request, branchKind);
    if (prepared.outcome !== 'ready') {
      return prepared;
    }
    const free = await prepared.executor.run(FREE_PATH_ARGV(request.worktreePath), { timeoutMs: PROBE_TIMEOUT_MS });
    // Any other exit code is the shell's own failure, not an answer.
    if (unanswered(free) || (free.exitCode !== 0 && free.exitCode !== 1)) {
      return unknown('probe-failed');
    }
    if (free.exitCode !== 0) {
      return refused('path-exists');
    }
    return prepared;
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

  private async verifyNewWorktree<O extends 'created' | 'recreated' | 'adopted'>(
    executor: CommandExecutorPort,
    worktreePath: string,
    branchName: string,
    expectedHead: string,
    outcome: O,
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
    if (head.stdout.trim() !== expectedHead) {
      return refused('head-mismatch');
    }
    return branch.exitCode === 0 && branch.stdout.trim() === 'refs/heads/' + branchName
      ? { outcome }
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
    const config = await this.checkWorktreeConfig(executor, worktreePath);
    if (config !== null) {
      return config;
    }
    return await this.checkWorktreeTop(executor, worktreePath, physical);
  }

  /** The worktree's own configuration must carry no key that could make git run a helper. */
  private async checkWorktreeConfig(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<null | Refused | Unknown> {
    const config = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
    if (config.outcome === 'refused') {
      return refused('clone-config-untrusted');
    }
    return config.outcome === 'trusted' ? null : unknown('clone-config-unread');
  }

  /** The worktree must be the top of a git repository at exactly its physical path. */
  private async checkWorktreeTop(
    executor: CommandExecutorPort,
    worktreePath: string,
    physical: string,
  ): Promise<null | Refused | Unknown> {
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
   * Take exactly the edits of a saved patch out of the worktree, new files included. git checks every file against the
   * patch first and changes nothing when one differs, so an edit or a file the patch does not hold is never lost. The
   * index is then set to HEAD (no file is written), so staged edits do not linger in it. Before any of that the
   * worktree is asked what `readStagedDifference` asks, and anything but `none` answers `patch-does-not-apply`.
   */
  async revertSavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    return this.runSavedPatch(request, 'revert', '.patch');
  }

  /**
   * Apply a saved patch only when the tree does not hold it yet. A tree that holds the patch's changes is left as it
   * is and answered `applied`, so a repeated step never applies the same patch twice. A tree that holds neither the
   * patch nor the state it applies to is refused and nothing is written.
   *
   * The status of the tree decides which check may answer: a tree that lists nothing is clean, so the patch is
   * applied as `applySavedPatch` does; a tree that lists something holds edits of its own, so the forward patch is
   * never tried there (a patch can apply twice) and only the proof that the patch is already there may answer.
   *
   * One call at a time holds the worktree, so two calls that overlap cannot both write the patch.
   */
  async ensureSavedPatch(request: SavedPatchRequest): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    try {
      const opened = await this.openSavedPatch(request);
      if (opened.outcome !== 'open') {
        return opened;
      }
      const { executor } = opened;
      // The lock is held on the physical worktree, so two names of one worktree wait for each other.
      const physical = await resolvePhysicalPath(executor, request.worktreePath, PROBE_TIMEOUT_MS);
      if (physical === null) {
        return unknown('path-unresolved');
      }
      return await withPatchLock(physical, async () => {
        const listed = await this.readStatusRecords(executor, request.worktreePath);
        if (listed === null) {
          return unknown('status-unanswered');
        }
        if (listed.length > 0) {
          return await this.patchAlreadyApplied(executor, request);
        }
        const check = await this.applyPatchCommand(executor, request, ['--check']);
        if (unanswered(check)) {
          return unknown('apply-check-unanswered');
        }
        if (check.exitCode !== 0) {
          return await this.patchAlreadyApplied(executor, request);
        }
        const applied = await this.applyPatchCommand(executor, request, []);
        if (unanswered(applied)) {
          return unknown('apply-unanswered');
        }
        if (applied.exitCode !== 0) {
          return refused('git-refused');
        }
        const proven = await this.patchIsPresent(executor, request);
        if (proven === 'present') {
          return { outcome: 'applied' };
        }
        return proven === 'absent' ? refused('patch-not-applied') : unknown('patch-state-unread');
      });
    } catch {
      return unknown('apply-failed');
    }
  }

  /** One `git apply` of the saved patch in the worktree. */
  private async applyPatchCommand(
    executor: CommandExecutorPort,
    { worktreePath, patchPath }: SavedPatchRequest,
    args: readonly string[],
  ): Promise<CommandRunResult> {
    return executor.run(pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', ...args, '--', patchPath]), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
  }

  /**
   * The patch is in the tree when the tree holds the base plus the patch for every path the patch touches, and
   * nothing else. A reverse check alone proves less: it shows only that the patch could be taken out of the tree
   * again, which an unrelated edit holding the same lines also satisfies.
   */
  private async patchAlreadyApplied(
    executor: CommandExecutorPort,
    request: SavedPatchRequest,
  ): Promise<{ readonly outcome: 'applied' } | Refused | Unknown> {
    const proven = await this.patchIsPresent(executor, request);
    if (proven === 'present') {
      return { outcome: 'applied' };
    }
    return proven === 'absent' ? refused('patch-does-not-apply') : unknown('patch-state-unread');
  }

  /**
   * Whether the worktree holds the saved patch. The proof runs on a temporary index of its own: it holds the base
   * (HEAD) with the worktree's current content for the paths the patch touches, the patch is taken out of it
   * again, and what is left is compared with the base. Equal means the tree holds the base plus the patch and
   * nothing else. The worktree and its own index are never touched, and the temporary index is removed again.
   */
  private async patchIsPresent(
    executor: CommandExecutorPort,
    request: SavedPatchRequest,
  ): Promise<'present' | 'absent' | 'unknown'> {
    const { worktreePath, patchPath } = request;
    const paths = await this.patchPaths(executor, request);
    if (paths === null) {
      return 'unknown';
    }
    if (paths.length === 0) {
      return 'absent';
    }
    const tempIndex = await this.tempIndexPath(executor, patchPath);
    if (tempIndex === null) {
      return 'unknown';
    }
    try {
      const indexGit = (...args: readonly string[]): string[] => [
        'env',
        ...CLONE_LOCAL_GIT_ENV_VARS,
        `GIT_INDEX_FILE=${tempIndex}`,
        'git',
        '-C',
        worktreePath,
        ...CLONE_GIT_CONFIG_PINS,
        ...RECOVERY_GIT_CONFIG,
        ...args,
      ];
      const base = await executor.run(indexGit('read-tree', 'HEAD'), { timeoutMs: GIT_TIMEOUT_MS });
      if (base.exitCode !== 0 || base.error !== undefined) {
        return 'unknown';
      }
      const staged = await executor.run(indexGit('update-index', '--add', '--remove', '-z', '--stdin'), {
        timeoutMs: GIT_TIMEOUT_MS,
        input: paths.map((entry) => `${entry}\0`).join(''),
      });
      if (staged.exitCode !== 0 || staged.error !== undefined) {
        return 'unknown';
      }
      const reversed = await executor.run(indexGit('apply', '--cached', '-R', '--', patchPath), { timeoutMs: GIT_TIMEOUT_MS });
      if (unanswered(reversed)) {
        return 'unknown';
      }
      if (reversed.exitCode !== 0) {
        return 'absent';
      }
      const compared = await executor.run(indexGit('diff', '--cached', '--quiet', 'HEAD'), { timeoutMs: GIT_TIMEOUT_MS });
      if (unanswered(compared)) {
        return 'unknown';
      }
      if (compared.exitCode === 0) {
        return 'present';
      }
      return compared.exitCode === 1 ? 'absent' : 'unknown';
    } finally {
      await executor.run(['rm', '-f', '--', tempIndex], { timeoutMs: GIT_TIMEOUT_MS });
    }
  }

  /** The paths a saved patch touches, or null when they cannot be read. */
  private async patchPaths(
    executor: CommandExecutorPort,
    { worktreePath, patchPath }: SavedPatchRequest,
  ): Promise<string[] | null> {
    const numstat = await executor.run(
      pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', '--numstat', '-z', '--', patchPath]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (unanswered(numstat) || numstat.exitCode !== 0) {
      return null;
    }
    return numstatPaths(numstat.stdout);
  }

  /** A fresh index file of its own beside the patch, or null when none can be made. */
  private async tempIndexPath(executor: CommandExecutorPort, patchPath: string): Promise<string | null> {
    const made = await executor.run(['mktemp', dirnameOf(patchPath) + '/.fleet-index.XXXXXX'], { timeoutMs: GIT_TIMEOUT_MS });
    if (made.exitCode !== 0 || made.error !== undefined) {
      return null;
    }
    const tempPath = made.stdout.trim();
    if (!isCleanAbsolutePath(tempPath)) {
      return null;
    }
    // git needs the index file absent: an empty file is a corrupt index.
    const removed = await executor.run(['rm', '-f', '--', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return removed.exitCode === 0 && removed.error === undefined ? tempPath : null;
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

  /**
   * The records the status command lists, or null when it does not answer. One status read, which leaves the index
   * as it is. An answer that is not a list of status records is no answer: a tree whose status is uncertain is
   * never taken for a clean one.
   */
  private async readStatusRecords(executor: CommandExecutorPort, worktreePath: string): Promise<string[] | null> {
    try {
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
      if (status.exitCode !== 0 || status.error !== undefined) {
        return null;
      }
      return statusRecords(status.stdout);
    } catch {
      return null;
    }
  }

  /**
   * `clean` when the status command listed nothing, `dirty` when it listed something, `unknown` when it did not
   * answer or failed.
   */
  private async cleanliness(executor: CommandExecutorPort, worktreePath: string): Promise<'clean' | 'dirty' | 'unknown'> {
    const listed = await this.readStatusRecords(executor, worktreePath);
    if (listed === null) {
      return 'unknown';
    }
    return listed.length === 0 ? 'clean' : 'dirty';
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
