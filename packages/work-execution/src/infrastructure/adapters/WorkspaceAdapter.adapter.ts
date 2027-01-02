// @generated adapter scaffold — implemented for migration station O3 (reviewed git subprocesses).
/**
 * WorkspaceAdapter implements WorkspacePort. It inspects a Git worktree as a
 * typed record through reviewed `git` subprocesses; every read leaves the
 * worktree untouched (no resets, no checkouts, no cleanup) and the one write
 * is `commitLaneOutput`: stage, `commit-tree`, `update-ref` by
 * compare-and-swap; never a push, a reset or a checkout. Unreadable state is
 * an error, never a silent guess.
 *
 * Every command runs through the configured `CommandExecutorPort` (local or
 * ssh) with an explicit wall-clock budget: git commands, existence probes
 * and file reads each get 60 s; a run that exceeds its budget is killed and
 * reported as a failure, never a success. The former direct `sshHost` seam
 * is gone: transport selection is the
 * executor's job, made once from the installation configuration and not
 * re-decided here per call. In particular, once a worktree ssh host is
 * configured, git runs through that ssh transport even when the worktree
 * path also exists locally — the legacy `existsSync` probe is no longer part
 * of the transport decision (documented, tested change).
 */

import { GIT_CONFIG_ARGS } from './LaneDiffCheckAdapter.adapter.js';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { types } from 'node:util';

import {
  WorktreePathRefusedError,
  type CheckoutExistingBranchWorktreeRequest,
  type ReadPullRequestMergeRequest,
  type ReadPullRequestMergeResult,
  type ReadMainConflictRequest,
  type ReadMainConflictResult,
  type CheckoutExistingBranchWorktreeResult,
  type CleanCommitMessagesRequest,
  type CleanCommitMessagesResult,
  type IsStrictDescendantRequest,
  type IsStrictDescendantResult,
  type KeepPublishedHeadRequest,
  type KeepPublishedHeadResult,
  type RemoveUntrackedFilesRequest,
  type RemoveUntrackedFilesResult,
  type ResolveBaseTipRequest,
  type ResolveBaseTipResult,
  type RefreshFromMainRequest,
  type RefreshFromMainResult,
  type WorktreeInspection,
  type WorktreeInspectionRequest,
  type WorkspacePort,
} from '../../application/ports/out/WorkspacePort.out-port.js';
import type {
  ArtifactManifestRemovalCheckResult,
  VerifyArtifactManifestRequest,
} from '../../application/ports/out/AttemptArtifactPort.out-port.js';
import { parseBaseBranch } from '../../domain/base-branch.js';
import { INSPECTION_STATUS_GIT_ARGS, STATUS_NESTED_GIT_ARG } from '@fleet/hostd-protocol';
import { isSafeSshHost, snapshotPlainData } from '@fleet/shared';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord, LaneFolderRecord } from '../../domain/execution-records.js';
import { validateWorktreeRelativePath } from '../../domain/worktree-path.js';
import { isFixedProtectedPath, pathUnderPrefix } from '../../domain/lane-diff-check.js';
import { isSyncGeneratedBarrelPath } from '../../domain/lane-run-packages.js';
import { isSafeConductorBranch } from '../../domain/lane-run-records.js';
import { readPlainRecordWithOptionalKeys } from '../../domain/plain-record-reads.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { physicalPathArgv, resolvePhysicalPath } from './ResolvePhysicalPath.helper.js';
import { readCommittedPathCover } from './CommittedPathCover.helper.js';
import {
  checkCloneConfigTrusted,
  pinnedLocalGitArgv,
  nestedRepositoryState,
  hasOwnGitFolder,
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  AS_RECORDED_GIT_ENV_VARS,
  pinnedRemoteGitArgv,
} from './GitClonePinning.helper.js';
import { recordedFormOfFolder, type LaneFolderRecordSource } from './ReceivedCommitReads.helper.js';
import { readNestedCommits } from './NestedCommits.helper.js';
import { hostVerbsOf } from './HostVerbs.helper.js';
import { noteShadowMismatch, noteVerbFallback } from './PassPhaseRecorder.adapter.js';
import {
  buildWorktreeInspection,
  inspectWorktreeViaVerb,
  unquotePorcelainPath,
  worktreeInspectionsEqual,
} from './WorktreeInspectVerb.helper.js';
import { isValidAgyModel } from './AgyRunnerAdapter.adapter.js';
import type {
  CommitLaneOutputRequest,
  CommitLaneOutputResult,
  InspectWorktreeForRemovalRequest,
  InspectWorktreeForRemovalResult,
  ArchiveWorktreeHeadRequest,
  ArchiveWorktreeHeadResult,
  BundleWorktreeHeadRequest,
  BundleWorktreeHeadResult,
  ListWorktreesRequest,
  ListWorktreeRootEntriesRequest,
  ListWorktreeRootEntriesResult,
  ListWorktreesResult,
  PrepareLaneWorktreeRequest,
  PrepareLaneWorktreeResult,
  PreserveWorktreeEditsRequest,
  PreserveWorktreeEditsResult,
  ReadFilesystemSpaceRequest,
  ReadFilesystemSpaceResult,
  RemoveLaneWorktreeRequest,
  RemoveLaneWorktreeResult,
  RemoveOrphanWorktreeRequest,
  RemoveOrphanWorktreeResult,
  RemoveWorktreeRequest,
  RemoveWorktreeResult,
  ResetWorktreeToHeadRequest,
  ResetWorktreeToHeadResult,
  VerifySavedPatchRequest,
  WorktreeLastActivity,
  WorktreeRootEntry,
  WorktreeStatusCounts,
} from '../../application/ports/out/WorkspacePort.out-port.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { LaneRepositoryTarget } from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { AttemptArtifactAdapter } from './AttemptArtifactAdapter.adapter.js';
import { targetIsValid } from './LaneRepositoryAdapter.adapter.js';
import { readPullRequestMergeIn } from './PullRequestMergeRead.helper.js';
import { joinExportLists, readMainConflictIn } from './ExportListConflict.helper.js';
import { LaneRepositoryStop } from './LaneRepositoryGit.helper.js';
import { deleteLaneFolder, readLaneFolder, requireSecured, type LaneFolder } from './LaneRepositoryRemove.helper.js';
import {
  worktreeRootRefusal,
  BASE_COMMIT_PATTERN,
  isAbsoluteNormalisedPath,
  prepareLaneWorktreeRequestIsValid,
  removeLaneWorktreeRequestIsValid,
  removeWorktreePathRefusal,
  removeWorktreeRequestIsValid,
  removeWorktreeManifestIsValid,
  snapshotRemoveWorktreeRequest,
  snapshotRemoveUntrackedRequest,
  isCommitSha,
  snapshotStrictDescendantRequest,
  readBundleProtectedRoots,
  isBoundedAbsolutePath,
  snapshotInspectRequest,
  snapshotRefreshFromMainRequest,
} from './WorkspaceRequests.helper.js';

export {
  isAbsoluteNormalisedPath,
  prepareLaneWorktreeRequestIsValid,
  removeLaneWorktreeRequestIsValid,
  worktreeRootRefusal,
} from './WorkspaceRequests.helper.js';

/**
 * Adapter-layer helper for resolving one caller-supplied path against a
 * worktree root. This is the single containment point for every worktree
 * target path built from caller input: the worktree must be an absolute
 * path that is not the filesystem root, an absolute candidate is accepted
 * only when it lies inside the worktree itself, and the resulting relative
 * candidate must pass the domain check before anything is joined and run.
 */

/**
 * Resolve one target path under `worktreePath`. Returns the absolute target
 * path, or throws `WorktreePathRefusedError` before any command runs.
 *
 * - The worktree root is stripped of trailing slashes; an empty result
 *   (`/`, `//`, `''`) or a relative worktree path is refused.
 * - An absolute candidate is rewritten to its worktree-relative form when it
 *   starts with `root + '/'`; any other absolute candidate is refused.
 * - The relative candidate must pass `validateWorktreeRelativePath`.
 */
export function resolveWorktreeTarget(worktreePath: string, candidate: string): string {
  const rootRefusal = worktreeRootRefusal(worktreePath);
  if (rootRefusal !== null) {
    throw new WorktreePathRefusedError(candidate, rootRefusal);
  }
  const trimmedWorktreeRoot = worktreePath.replace(/\/+$/, '');
  let relative = candidate;
  if (relative.startsWith('/') && relative.startsWith(`${trimmedWorktreeRoot}/`)) {
    relative = relative.slice(trimmedWorktreeRoot.length + 1);
  }
  const refusedReason = validateWorktreeRelativePath(relative);
  if (refusedReason !== null) {
    throw new WorktreePathRefusedError(candidate, refusedReason);
  }
  return path.join(worktreePath, relative);
}

function stripTrailingSlashes(entry: string): string {
  let end = entry.length;
  while (end > 0 && entry[end - 1] === '/') {
    end -= 1;
  }
  return entry.slice(0, end);
}

function pathOrAncestorInSet(path: string, set: ReadonlySet<string>): boolean {
  let prefix = path;
  for (;;) {
    if (set.has(prefix)) return true;
    const slash = prefix.lastIndexOf('/');
    if (slash === -1) break;
    prefix = prefix.slice(0, slash);
  }
  return false;
}

/**
 * GB3: true when restoring the tracked `trackedPaths` (the paths `git reset
 * --hard` would write) could overwrite or remove an untracked path in
 * `untrackedFiles`. The dangerous shapes are a tracked path masked by an
 * untracked file or directory at that path or above it, and an untracked path
 * sitting at a tracked path or below one: in both cases reset would have to
 * replace or delete the untracked entry to restore the tracked one.
 */
export function resetWouldDestroyUntracked(
  trackedPaths: readonly string[],
  untrackedFiles: readonly string[],
): boolean {
  const untracked = new Set(untrackedFiles);
  for (const tracked of trackedPaths) {
    if (pathOrAncestorInSet(tracked, untracked)) {
      return true;
    }
  }
  const trackedSet = new Set(trackedPaths);
  for (const untrackedFile of untrackedFiles) {
    if (pathOrAncestorInSet(untrackedFile, trackedSet)) {
      return true;
    }
  }
  return false;
}

export interface WorkspaceAdapterOptions {
  /**
   * Executor owning the worktree's host commands. Every git command,
   * existence probe and file read runs through it, locally or over the ssh
   * transport the executor carries.
   */
  readonly executor?: CommandExecutorPort;
  /**
   * H9b2. When given, a request carrying a recorded runner block (reads,
   * brief placement, manifest sealing, worktree prepare and commit) goes
   * through this helper, which confirms a named host, resolves an alias-only
   * record through the installation or refuses it (D2), and keeps the legacy
   * executor otherwise. A request with no recorded block (manual prepare)
   * keeps `executor`.
   */
  readonly executorForRecordedHost?: (
    recorded: AttemptRunnerRecord | null | undefined,
  ) => ExecutorForRecordedHostResult;
  /**
   * C2': the fail-closed artifact-manifest check behind `removeWorktree`'s
   * manifest gate. When omitted, the adapter builds its own
   * `AttemptArtifactAdapter` over the same executors and answers through
   * `checkArtifactManifestForRemoval`.
   */
  readonly checkArtifactManifest?: (
    request: VerifyArtifactManifestRequest,
  ) => Promise<ArtifactManifestRemovalCheckResult>;
  /**
   * The argv (run inside the worktree on its host) that regenerates the sync-generated barrels
   * when `refreshFromMain` meets a replay conflict on barrels alone. Defaults to `yarn sync`.
   */
  readonly barrelRegenerationArgv?: readonly string[];
  /**
   * The attempt records, which say whether a lane folder is a repository of its own or a linked worktree. The steps on
   * saved edits ask them, never the folder. A folder without a record, or without this option, is told by git itself.
   */
  readonly laneRecords?: LaneFolderRecordSource;
}

/** Residue markers a previous attempt may have left in the worktree. */
const laneResidueFiles = ['.lane/brief.md', '.lane/brief-manifest.json', '.lane/notes.md'];

/** Wall-clock budget for one read-only git command in the worktree. */
const GIT_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for the base-commit fetch when the clone lacks it. */
const GIT_FETCH_TIMEOUT_MS = 120 * 1000;
/** The barrel regeneration of a refresh is capped at 3 minutes (sync is offline: it reads the manifest and writes files). */
const BARREL_REGENERATION_TIMEOUT_MS = 3 * 60 * 1000;
/** The marker hexagen writes first in a generated barrel; package roots add ` \u2014 <description>` after it. */
const GENERATED_BARREL_HEADER = '// @generated by @hexagen/sync';
const DEFAULT_BARREL_REGENERATION_ARGV: readonly string[] = ['yarn', 'sync'];

/** Wall-clock budget for one existence probe (`test -e`). */
const PROBE_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for one file read (`cat`). */
const CAT_TIMEOUT_MS = 60 * 1000;

/** Porcelain status pairs that mean a path is in a merge state, never counted as tracked. */
const UNMERGED_STATUS_PAIRS = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);

/** The in-progress operation files probed in a worktree's git directory, in probe order. */
const IN_PROGRESS_OPERATION_FILES = [
  'rebase-merge',
  'rebase-apply',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
];

/** The commit's argv hardening (2026-10-16 plan, step 4): no hooks, no signing, no fsmonitor. */
const COMMIT_GIT_CONFIG: readonly string[] = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'core.fsmonitor=false',
];

/**
 * SN2: the hardened git prefix of the ancestry probe, the same replace-ref
 * and grafts override the lane diff check uses (`env GIT_NO_REPLACE_OBJECTS=1
 * GIT_GRAFT_FILE=<never-existing path> git --no-replace-objects`), plus the
 * clone pins of `GitClonePinning.helper.ts`. The overrides travel in the argv
 * so they reach a remote git over ssh too.
 */
const ANCESTRY_GIT_PREFIX = [
  'env',
  // Ambient config injected through the environment is cleared, like the
  // lane diff check's pinned `-c` overrides that follow `-C <worktree>`.
  '-u',
  'GIT_CONFIG_COUNT',
  '-u',
  'GIT_CONFIG_PARAMETERS',
  'GIT_NO_REPLACE_OBJECTS=1',
  'GIT_GRAFT_FILE=/nonexistent/fleet-v2-ancestry-probe-no-grafts',
  ...CLONE_LOCAL_GIT_ENV_VARS,
  'git',
  '--no-replace-objects',
] as const;

/** The full hardened argv of one ancestry-probe git command. */
function ancestryGitArgv(worktreePath: string, argv: readonly string[]): string[] {
  return [
    ...ANCESTRY_GIT_PREFIX,
    '-C',
    worktreePath,
    ...GIT_CONFIG_ARGS,
    ...CLONE_GIT_CONFIG_PINS,
    ...argv,
  ];
}

/**
 * C2': the hardened prefix every git read inside `removeWorktree` runs under:
 * the clone pins of `GitClonePinning.helper.ts` (no protocol transport, no
 * lazy fetch, no terminal prompt, no hooks, no fsmonitor, a fixed ssh
 * command), no optional locks and `protocol.allow=never`. Reads only — the
 * removal itself is `git worktree remove` with the clone pins.
 */
const REMOVAL_GIT_READ_PREFIX = [
  'env',
  ...CLONE_LOCAL_GIT_ENV_VARS,
  ...AS_RECORDED_GIT_ENV_VARS,
  'git',
  '--no-optional-locks',
  ...CLONE_GIT_CONFIG_PINS,
  '-c',
  'protocol.allow=never',
] as const;

/** C2': the bounded output buffer of one hardened git read. */
const REMOVAL_READ_MAX_BUFFER_BYTES = 1_048_576;

/** The bounded output buffer of the activity file walk: a lane worktree with `node_modules` lists ~40k files at ~47 bytes per line. */
const REMOVAL_WALK_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** The full argv of one hardened git read. */
function removalGitReadArgv(repoOrWorktreePath: string, gitArgs: readonly string[]): string[] {
  return [...REMOVAL_GIT_READ_PREFIX, '-C', repoOrWorktreePath, ...gitArgs];
}

/** Bounds of the plain-data snapshot of one executor result. */
const COMMAND_RESULT_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 1,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: REMOVAL_READ_MAX_BUFFER_BYTES,
});
const COMMAND_RESULT_REQUIRED: readonly string[] = ['exitCode', 'signal', 'stdout', 'stderr'];
const COMMAND_RESULT_OPTIONAL: readonly string[] = ['error', 'errorCode', 'commandEnded'];
const COMMAND_RESULT_ERROR_CODES: ReadonlySet<unknown> = new Set(['timeout', 'max-buffer', 'spawn-error']);

/** An executor answer that is refused: every caller reads this as unknown. */
function failedCommandResult(error: string): CommandRunResult {
  return { signal: null, stdout: '', stderr: '', exitCode: null, error };
}

/**
 * Snapshot one executor result once at the boundary and validate its shape.
 * A Proxy, accessor or wrong primitive is refused without reading any trap or
 * getter; anything malformed is an unanswered result, never trusted output.
 */
function snapshotCommandRunResult(raw: unknown): CommandRunResult {
  const snap = snapshotPlainData(raw, types.isProxy, COMMAND_RESULT_SNAPSHOT_LIMITS);
  const record = snap.ok
    ? readPlainRecordWithOptionalKeys(snap.value, COMMAND_RESULT_REQUIRED, COMMAND_RESULT_OPTIONAL)
    : null;
  if (record === null) {
    return failedCommandResult('hostile-result');
  }
  const { exitCode, signal, stdout, stderr, error, errorCode, commandEnded } = record;
  const wellTyped = [
    exitCode === null || Number.isSafeInteger(exitCode),
    signal === null || typeof signal === 'string',
    typeof stdout === 'string' && typeof stderr === 'string',
    error === undefined || typeof error === 'string',
    errorCode === undefined || COMMAND_RESULT_ERROR_CODES.has(errorCode),
    commandEnded === undefined || typeof commandEnded === 'boolean',
  ].every(Boolean);
  return wellTyped ? (record as unknown as CommandRunResult) : failedCommandResult('hostile-result');
}

/**
 * One executor whose every result is snapshotted before any caller reads it.
 * A rejected run is an unanswered result.
 */
function snapshottingCommandExecutor(executor: CommandExecutorPort): CommandExecutorPort {
  return {
    run: async (argv, options) => {
      try {
        const run = snapshotCommandRunResult(await executor.run(argv, options));
        // An exit code beside a signal or an error is a contradiction, never an answer.
        return run.exitCode === null || isCheckoutAnswered(run) ? run : failedCommandResult('contradictory-result');
      } catch {
        return failedCommandResult('executor-threw');
      }
    },
  };
}

/**
 * C2': one hardened git read. A thrown executor rejection is answered as an
 * unanswered `CommandRunResult` (`exitCode: null`), which every caller reads
 * as unknown — it never propagates and never embeds stderr.
 */
async function runRemovalGitRead(
  executor: CommandExecutorPort,
  repoOrWorktreePath: string,
  gitArgs: readonly string[],
): Promise<CommandRunResult> {
  try {
    return await executor.run(
      removalGitReadArgv(repoOrWorktreePath, gitArgs),
      { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES },
    );
  } catch {
    return { signal: null, stdout: '', stderr: '', exitCode: null, error: 'executor-threw' };
  }
}

/**
 * C2': the executor the activity and size reads run through: every `git -C`
 * argv is rewritten onto the hardened read prefix, and every other subprocess
 * call is bounded. `inspectWorktreeForRemoval` and `removeWorktree` run
 * through it; `removeLaneWorktree` issues its own calls with the clone pins.
 */
function removalActivityExecutor(executor: CommandExecutorPort): CommandExecutorPort {
  return {
    run: async (argv, options) => {
      if (argv[0] === 'git' && argv[1] === '-C' && typeof argv[2] === 'string') {
        return runRemovalGitRead(executor, argv[2], argv.slice(3));
      }
      return executor.run(argv, {
        ...(options ?? {}),
        ...(options?.maxBufferBytes === undefined ? { maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES } : {}),
      });
    },
  };
}

/**
 * The lane repository a removal request names, undefined when it names none, or null when it is malformed or does not
 * name the same clone and folder as the request itself.
 */
function requestedLaneRepository(
  raw: unknown,
  same: { readonly clonePath: string; readonly worktreePath: string; readonly worktreeRoot?: string; readonly branchName?: string },
): LaneRepositoryTarget | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    const target = snapshotPlainDataRecord(raw) as unknown as LaneRepositoryTarget | null;
    const agrees = target !== null && Object.entries(same).every(([key, value]) => target[key as keyof typeof same] === value);
    return agrees && targetIsValid(target) ? target : null;
  } catch {
    return null;
  }
}

/** The clone's list entry a worktree would have, for a lane repository: git has no lock for it. */
function laneFolderEntry({ lane, head, branch }: LaneFolder): ListedWorktreeEntry {
  return { path: lane.path, head, branch, locked: false, prunable: false };
}

const CWD_PERMISSION_DENIED_LINE = /^find: [\u2018'`"]?\/proc\/\d+\/cwd[\u2019'`"]?: Permission denied$/;
// An entry directly in `/proc/<pid>` (often `net` or `cwd`), or the folder itself, that is gone. Either the process
// has ended, or only its main thread has: its other threads can still work in a folder, which only their own `cwd`
// links under `/proc/<pid>/task` show.
const ENDED_PROCESS_LINE =
  /^find: [\u2018'`"]?\/proc\/(\d+)(?:\/[a-z_]+)?[\u2019'`"]?: No such (?:file or directory|process)$/;
// The same for the thread folders of such a process, where nothing is left once the process has ended.
const ENDED_THREAD_LINE =
  /^find: [\u2018'`"]?\/proc\/\d+\/task(?:\/\d+(?:\/[a-z_]+)?)?[\u2019'`"]?: No such (?:file or directory|process)$/;
/** The most processes whose threads one probe reads; more give no answer. */
const MAX_ENDED_PROCESSES = 1000;

const messageLines = (stderr: string): string[] =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * The processes a `/proc` scan found ended, wholly or in their main thread, when every message is one of those or a
 * `Permission denied` on a `/proc/<pid>/cwd` link; `null` for any other message, and for none.
 */
function endedProcesses(stderr: string): string[] | null {
  const lines = messageLines(stderr);
  const pids = new Set<string>();
  for (const line of lines) {
    const pid = ENDED_PROCESS_LINE.exec(line)?.[1];
    if (pid !== undefined) pids.add(pid);
    else if (!CWD_PERMISSION_DENIED_LINE.test(line)) return null;
  }
  return lines.length > 0 ? [...pids] : null;
}

/** True when every message names a thread that ended, and there is one. */
function onlyEndedThreads(stderr: string): boolean {
  const lines = messageLines(stderr);
  return lines.length > 0 && lines.every((line) => ENDED_THREAD_LINE.test(line));
}

/** One entry of `git worktree list --porcelain`, as far as this adapter reads it. */
interface ListedWorktreeEntry {
  readonly path: string;
  /** The entry's `HEAD` sha, or null when the list did not carry one. */
  readonly head: string | null;
  /** The checked-out branch without `refs/heads/`, or null when detached. */
  readonly branch: string | null;
  readonly locked: boolean;
  /** The administrative entry is stale (`prunable <reason>`); never pruned here. */
  readonly prunable: boolean;
}

function isIgnoredPorcelainLine(line: string): boolean {
  return (
    line === 'bare' ||
    line === 'detached' ||
    line.startsWith('branch ') ||
    line === 'annotation' ||
    line.startsWith('annotation ')
  );
}

function applyPorcelainAttribute(
  current: ListedWorktreeEntry,
  line: string,
): ListedWorktreeEntry | null {
  if (line.startsWith('HEAD ')) {
    return { ...current, head: line.slice('HEAD '.length).trim() };
  }
  if (line.startsWith('branch refs/heads/')) {
    return {
      ...current,
      branch: unquotePorcelainPath(line.slice('branch refs/heads/'.length).trim()),
    };
  }
  if (line === 'locked' || line.startsWith('locked ')) {
    return { ...current, locked: true };
  }
  if (line === 'prunable' || line.startsWith('prunable ')) {
    return { ...current, prunable: true };
  }
  if (isIgnoredPorcelainLine(line)) {
    return current;
  }
  return null;
}

/**
 * Strict-enough parse of `git worktree list --porcelain`: entries split on
 * blank lines, each starting with `worktree <path>`, optionally followed by
 * `HEAD <sha>`, `branch refs/heads/<name>` or `detached`, and an optional
 * `locked` (with or without a reason).
 */
export function parseWorktreeList(stdout: string): ListedWorktreeEntry[] | null {
  if (stdout.trim() === '') return null;
  const entries: ListedWorktreeEntry[] = [];
  let current: ListedWorktreeEntry | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      const rawPath = line.slice('worktree '.length).trim();
      if (rawPath === '') return null;
      current = {
        path: unquotePorcelainPath(rawPath),
        head: null,
        branch: null,
        locked: false,
        prunable: false,
      };
      entries.push(current);
      continue;
    }
    if (current === null) return null;
    const updated = applyPorcelainAttribute(current, line);
    if (updated === null) return null;
    current = updated;
    entries[entries.length - 1] = current;
  }
  return entries.length > 0 ? entries : null;
}

/** The listed entry whose path is exactly `targetPath`, or null. */
function listedWorktreeAt(entries: readonly ListedWorktreeEntry[], targetPath: string): ListedWorktreeEntry | null {
  return entries.find((entry) => entry.path === targetPath) ?? null;
}

const CHECKOUT_EXPECTED_HEAD_PATTERN = /^[0-9a-f]{40}$/;
/** The request's own required fields; `recordedHost` is the only optional one. */
const CHECKOUT_REQUEST_REQUIRED: readonly string[] = ['clonePath', 'worktreePath', 'branch', 'expectedHead'];
const CHECKOUT_RECORDED_HOST_REQUIRED: readonly string[] = [
  'kind', 'remotePort', 'host', 'agent', 'model', 'variant',
];
/** Absent in records written before these fields existed; an explicit `undefined` is refused by the snapshot. */
const CHECKOUT_RECORDED_HOST_OPTIONAL: readonly string[] = ['hostName', 'useFreeSeats'];
const CHECKOUT_RECORDED_HOST_STRINGS: readonly string[] = ['host', 'hostName', 'agent', 'model', 'variant'];
/**
 * One complete entry of `git worktree list --porcelain`, taken verbatim. The
 * shared parser skips what it does not know; the checkout trusts only entries
 * with a path, a commit and either a local branch or `detached`, unpadded.
 */
const CHECKOUT_LISTED_ENTRY =
  /^worktree .*\S\nHEAD (?:[0-9a-f]{40}|[0-9a-f]{64})\n(?:branch refs\/heads\/\S+|detached)(?:\nlocked(?: .+)?)?(?:\nprunable(?: .+)?)?$/;
/** Resource bounds of the single plain-data snapshot of a checkout request. */
const CHECKOUT_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 16,
  maxNodes: 64,
  maxStringLength: 4096,
});
/** Untracked lane artifacts a resumed worktree may carry; every other status line refuses. */
const CHECKOUT_IGNORED_UNTRACKED: ReadonlySet<string> = new Set([
  '.lane/', '.lane/brief.md', '.lane/brief-manifest.json',
]);

/** Whether the recorded host block of a checkout request is plain and bounded. */
function validCheckoutRecordedHost(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  const record = readPlainRecordWithOptionalKeys(
    value,
    CHECKOUT_RECORDED_HOST_REQUIRED,
    CHECKOUT_RECORDED_HOST_OPTIONAL,
  );
  if (record === null) {
    return false;
  }
  if (record['kind'] !== 'opencode' && record['kind'] !== 'agy') {
    return false;
  }
  const port = record['remotePort'];
  if (port !== null && (typeof port !== 'number' || !Number.isSafeInteger(port))) {
    return false;
  }
  if (record['useFreeSeats'] !== undefined && typeof record['useFreeSeats'] !== 'boolean') {
    return false;
  }
  return CHECKOUT_RECORDED_HOST_STRINGS.every((key) => {
    const field = record[key];
    return field === undefined || field === null || (typeof field === 'string' && field.length <= 512);
  });
}

/**
 * The single hostile-input snapshot and validation of one
 * `checkoutExistingBranchWorktree` request. Nothing but `snapshotPlainData`
 * touches the raw value; every field is read from its copy. Every refusal
 * returns null (the caller answers `refused/invalid-request` without running a
 * command), never throws and never echoes an input value.
 */
function snapshotCheckoutRequest(request: unknown): CheckoutExistingBranchWorktreeRequest | null {
  const snap = snapshotPlainData(request, types.isProxy, CHECKOUT_SNAPSHOT_LIMITS);
  const record = snap.ok
    ? readPlainRecordWithOptionalKeys(snap.value, CHECKOUT_REQUEST_REQUIRED, ['recordedHost'])
    : null;
  if (record === null) {
    return null;
  }
  if (Object.hasOwn(record, 'recordedHost') && !validCheckoutRecordedHost(record['recordedHost'])) {
    return null;
  }
  if (!isBoundedAbsolutePath(record['clonePath']) || !isBoundedAbsolutePath(record['worktreePath'])) {
    return null;
  }
  const clonePath = record['clonePath'] as string;
  const worktreePath = record['worktreePath'] as string;
  if (worktreePath === clonePath || worktreePath.startsWith(`${clonePath}/`)) {
    return null;
  }
  if (!isSafeConductorBranch(record['branch'])) {
    return null;
  }
  if (typeof record['expectedHead'] !== 'string' || !CHECKOUT_EXPECTED_HEAD_PATTERN.test(record['expectedHead'])) {
    return null;
  }
  return record as unknown as CheckoutExistingBranchWorktreeRequest;
}

/** Whether `target` is one of `roots` or lies below one of them. */
function isAtOrBelowAny(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => target === root || target.startsWith(`${root}/`));
}

/** Whether a command reported its own exit code and nothing beside it that casts doubt on its output. */
function isCheckoutAnswered(run: CommandRunResult): boolean {
  return run.exitCode !== null && run.signal === null && run.error === undefined && run.errorCode === undefined;
}

/** A directory's physical path, `no-directory` when the shell cannot enter it, `unknown` without a usable answer. */
type CheckoutDirectory = { readonly physical: string } | 'no-directory' | 'unknown';

/**
 * The physical path of one directory. Unlike `resolvePhysicalPath`, a missing
 * directory and an unanswered question are told apart: the caller refuses the
 * first and reports the second as unknown.
 */
async function checkoutDirectory(executor: CommandExecutorPort, directory: string): Promise<CheckoutDirectory> {
  const run = await executor.run(physicalPathArgv(directory), {
    timeoutMs: GIT_TIMEOUT_MS,
    maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES,
  });
  if (!isCheckoutAnswered(run)) {
    return 'unknown';
  }
  // `cd` fails with 1 or 2 depending on the shell; any other code (ssh's 255) is no answer about the directory.
  if (run.exitCode === 1 || run.exitCode === 2) {
    return 'no-directory';
  }
  const physical = run.stdout.slice(0, -1);
  return run.exitCode === 0 && run.stdout.endsWith('\n') && isPhysicalPathLine(physical)
    ? { physical }
    : 'unknown';
}

/** Where the clone and the requested worktree path really are on the host. */
interface CheckoutLocation {
  readonly clone: string;
  /** The physical path of the requested path itself, or null when it is no directory. */
  readonly target: string | null;
  /**
   * The physical parent with the requested last component kept, so a symlink
   * to another worktree never takes that worktree's path. Null without a parent.
   */
  readonly requested: string | null;
}

/** The physical location of one checkout, or null when a question had no usable answer. */
async function checkoutLocation(
  executor: CommandExecutorPort,
  clonePath: string,
  worktreePath: string,
): Promise<CheckoutLocation | null> {
  const clone = await checkoutDirectory(executor, clonePath);
  const target = await checkoutDirectory(executor, worktreePath);
  const parent = await checkoutDirectory(executor, path.dirname(worktreePath));
  // The clone has answered a git read, so a clone that cannot be entered is no usable answer.
  if (typeof clone === 'string' || target === 'unknown' || parent === 'unknown') {
    return null;
  }
  return {
    clone: clone.physical,
    target: target === 'no-directory' ? null : target.physical,
    requested: parent === 'no-directory' ? null : path.join(parent.physical, path.basename(worktreePath)),
  };
}

/** One porcelain status line: two status columns, a space and a path. */
const CHECKOUT_STATUS_LINE = /^[ MADRCU?!T][ MADRCU?!T] .+$/;
/** One commit line of `rev-parse`, taken verbatim. */
const CHECKOUT_HEAD_LINE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/;

/** Whether one porcelain status line names an ignored untracked lane artifact. */
function isIgnoredLaneUntracked(line: string): boolean {
  return (
    line.slice(0, 2) === '??' &&
    CHECKOUT_IGNORED_UNTRACKED.has(unquotePorcelainPath(line.slice(3)))
  );
}

/**
 * The porcelain status of one worktree. Only an exactly empty answer is
 * clean; every line of a nonempty answer must be a porcelain status record,
 * or the answer is malformed and the status is unknown. A padded answer
 * (`"\n"`, `" \n"`) or one without its last line end is malformed output,
 * never a clean worktree.
 */
function parseCheckoutStatus(
  stdout: string,
  allowLaneUntracked: boolean,
): 'clean' | 'dirty' | 'unknown' {
  if (stdout === '') {
    return 'clean';
  }
  if (!stdout.endsWith('\n')) {
    return 'unknown';
  }
  let other = false;
  for (const line of stdout.slice(0, -1).split('\n')) {
    if (!CHECKOUT_STATUS_LINE.test(line)) {
      return 'unknown';
    }
    if (allowLaneUntracked && isIgnoredLaneUntracked(line)) {
      continue;
    }
    other = true;
  }
  return other ? 'dirty' : 'clean';
}

/** The outcome of resolving one worktree path in the clone's `worktree list`. */
type ListedLaneWorktree =
  | { readonly kind: 'entry'; readonly entry: ListedWorktreeEntry }
  | { readonly kind: 'not-listed' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'refused' };

/**
 * One extracted step of `commitLaneOutput`: either the step's data, or the
 * result that ends the method (`failure`).
 */
type LaneCommitStep<T> = { readonly data: T } | { readonly failure: CommitLaneOutputResult };

/**
 * Step 3 of `removeLaneWorktree`: find the worktree — git must list the
 * path (or its physical form) as a worktree of this clone. A failed or
 * exit-code-less list is `unknown`, a non-zero exit is `refused`, an
 * unparsable listing is `unknown`.
 */
async function listedLaneWorktree(
  executor: CommandExecutorPort,
  clonePath: string,
  worktreePath: string,
): Promise<ListedLaneWorktree> {
  const listRun = await executor.run(
    pinnedLocalGitArgv(clonePath, ['worktree', 'list', '--porcelain']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (listRun.exitCode === null || listRun.error !== undefined) {
    return { kind: 'unknown' };
  }
  if (listRun.exitCode !== 0) {
    return { kind: 'refused' };
  }
  const listed = parseWorktreeList(listRun.stdout);
  if (listed === null) {
    return { kind: 'unknown' };
  }
  const entry = listedWorktreeAt(listed, worktreePath);
  if (entry !== null) {
    return { kind: 'entry', entry };
  }
  // A symlinked worktree path (macOS `/var/folders/...` →
  // `/private/var/...`) is listed under its physical form; accept
  // either, as `alreadyPreparedOutcome` does. Unresolvable falls back
  // to the path as given.
  const physicalWorktreePath = await resolvePhysicalPath(executor, worktreePath, GIT_TIMEOUT_MS);
  if (physicalWorktreePath !== null && physicalWorktreePath !== worktreePath) {
    const physicalEntry = listedWorktreeAt(listed, physicalWorktreePath);
    if (physicalEntry !== null) {
      return { kind: 'entry', entry: physicalEntry };
    }
  }
  return { kind: 'not-listed' };
}

/**
 * Steps 6–7 of `removeLaneWorktree`: only a clean worktree goes — nothing
 * uncommitted and no untracked file (`--untracked-files=all` lists every
 * untracked file; ignored files are not listed and are lost on removal, as
 * K-WT accepts) — then one `worktree remove` call with no flags. The branch
 * is kept. The removal answers the branch tip the list showed, so the reap
 * can journal it.
 */
async function removeCleanListedWorktree(
  executor: CommandExecutorPort,
  clonePath: string,
  worktreePath: string,
  branchTip: string,
): Promise<RemoveLaneWorktreeResult> {
  const statusRun = await executor.run(
    pinnedLocalGitArgv(worktreePath, ['status', '--porcelain', '--untracked-files=all', STATUS_NESTED_GIT_ARG]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (statusRun.exitCode === null || statusRun.error !== undefined) {
    return { outcome: 'unknown' };
  }
  if (statusRun.exitCode !== 0) {
    return { outcome: 'refused', reason: 'git-refused' };
  }
  if (statusRun.stdout.trim() !== '') {
    return { outcome: 'refused', reason: 'dirty' };
  }
  const nested = await nestedRepositoryState(executor, worktreePath, GIT_TIMEOUT_MS);
  if (nested !== 'absent') {
    return nested === 'present' ? { outcome: 'refused', reason: 'git-refused' } : { outcome: 'unknown' };
  }
  const removeRun = await executor.run(
    pinnedLocalGitArgv(clonePath, ['worktree', 'remove', worktreePath]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (removeRun.exitCode === null || removeRun.error !== undefined) {
    return { outcome: 'unknown' };
  }
  if (removeRun.exitCode !== 0) {
    return { outcome: 'refused', reason: 'git-refused' };
  }
  return { outcome: 'removed', branchTip };
}
const COMMIT_HEAD_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** More commits than this in one round are left as they are: every one costs a command on the lane host. */
const CLEANED_COMMITS_MAX = 20;
const COMMIT_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// The one place that decides which lines a commit message of this platform must not carry (a co-author or session
// line, a tool credit, a session link), and the rewrite of one raw commit object without them. Pure.

/** Each pattern reads one whole line from its start; a mention further in the line does not match. */
const UNWANTED_LINES: readonly RegExp[] = [
  /^\s*co-authored-by\s*:/i,
  /^\s*claude-session\s*:/i,
  // The tool credit, with or without an emoji before it: it names a link or Claude.
  /^[^\p{L}\p{N}]*generated with\b.*(?:https?:\/\/|\bclaude\b)/iu,
  // A session link alone on its line, with or without a label. The label starts with a letter: signs before it have
  // one reading, so a line is read in linear time.
  /^[^\p{L}\p{N}]*(?:\p{L}[\p{L}-]*:\s*)?<?https?:\/\/claude\.ai\/\S+\s*$/iu,
];

/** Headers that a rewrite cannot carry over unchanged: a signature covers the message, an encoding its bytes. */
const FIXED_HEADERS = /^(?:gpgsig|gpgsig-sha256|encoding|mergetag) /m;

function isUnwantedCommitLine(line: string): boolean {
  return UNWANTED_LINES.some((pattern) => pattern.test(line));
}

/** The message without such lines and without the blank lines they leave at its end, else the same text. */
function withoutUnwantedLines(message: string): string {
  const lines = message.split('\n');
  const kept = lines.filter((line) => !isUnwantedCommitLine(line));
  if (kept.length === lines.length) {
    return message;
  }
  while (kept.at(-1) === '') {
    kept.pop();
  }
  return [...kept, ''].join('\n');
}

/** Whether the message of this raw commit object has such a line. */
function carriesUnwantedLine(raw: string): boolean {
  return raw.slice(raw.indexOf('\n\n') + 2).split('\n').some(isUnwantedCommitLine);
}

/** The id git gives to this commit object, in the hash that `like` (an id of the same repository) uses. */
function commitObjectId(raw: string, like: string): string {
  const bytes = Buffer.from(raw, 'utf8');
  return createHash(like.length === 64 ? 'sha256' : 'sha1')
    .update(`commit ${bytes.length}\0`).update(bytes).digest('hex');
}

/**
 * One raw commit object on `parent` instead of `oldParent` and without the unwanted lines; tree, author, committer
 * and dates are the same bytes. Null when it cannot be rewritten faithfully or nothing but such lines would be left.
 */
function cleanedCommitObject(raw: string, oldParent: string, parent: string): string | null {
  const end = raw.indexOf('\n\n');
  const header = raw.slice(0, end + 1);
  const message = withoutUnwantedLines(raw.slice(end + 2));
  const subject = raw.slice(end + 2).split('\n', 1)[0]!;
  if (end < 0 || FIXED_HEADERS.test(header) || isUnwantedCommitLine(subject) || message.trim() === '') {
    return null;
  }
  return header.replace(`\nparent ${oldParent}\n`, `\nparent ${parent}\n`) + '\n' + message;
}

/**
 * The commit message of one edit-only attempt: a subject line and the two
 * trailers, nothing else.
 */
export function editOnlyCommitMessage(attemptId: string, implementerModel: string): string {
  return 'fleet: edit-only lane output for ' + attemptId + '\n\n' +
    'Implemented-By: agy ' + implementerModel + '\n' +
    'Fleet-Attempt: ' + attemptId + '\n';
}

/** The commit message of an amended round's content rebuilt on the published head. */
export function rebuiltCommitMessage(attemptId: string): string {
  return 'fleet: lane output for ' + attemptId + ' on the published head\n\nFleet-Attempt: ' + attemptId + '\n';
}

export { isSafeSshHost };

const RAW_DIFF_TREE_META = /^:[0-7]{6} [0-7]{6} [0-9a-f]{40} [0-9a-f]{40} [ACDMTUX]$/;

/**
 * Strict parse of `git diff-tree -r --no-renames -z` raw output: null unless the
 * text is empty or ends in NUL and splits into complete (meta, path) pairs with
 * a well-formed meta and a non-empty path.
 */
function parseRawDiffTree(stdout: string): { readonly dstMode: string; readonly path: string }[] | null {
  if (stdout === '') return [];
  if (!stdout.endsWith('\0')) return null;
  const fields = stdout.slice(0, -1).split('\0');
  if (fields.length % 2 !== 0) return null;
  const entries: { readonly dstMode: string; readonly path: string }[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const meta = fields[index] ?? '';
    const path = fields[index + 1] ?? '';
    if (!RAW_DIFF_TREE_META.test(meta) || path === '') return null;
    entries.push({ dstMode: meta.slice(1).split(' ')[1] ?? '', path });
  }
  return entries;
}

/**
 * Step 1 of `commitLaneOutput`: the request validation alone, before any
 * command runs — the worktree root, the expected head, the attempt id, the
 * implementer model and non-empty allowed-path prefixes.
 */
function commitRequestIsInvalid(request: CommitLaneOutputRequest): boolean {
  const worktreeRefusal = worktreeRootRefusal(request.worktreePath);
  const allowedPathPrefixes = request.allowedPathPrefixes;
  const prefixesValid =
    allowedPathPrefixes.length > 0 &&
    allowedPathPrefixes.every((prefix) => typeof prefix === 'string' && prefix !== '');
  return (
    worktreeRefusal !== null ||
    COMMIT_HEAD_PATTERN.test(request.expectedHead) !== true ||
    COMMIT_ATTEMPT_ID_PATTERN.test(request.attemptId) !== true ||
    isValidAgyModel(request.implementerModel) !== true ||
    prefixesValid !== true
  );
}

/**
 * Step 7b of `commitLaneOutput`: the staged-tree check. Raw `-z` output:
 * ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0" per entry.
 * Parsed strictly: anything that is not a sequence of complete, well-formed
 * records refuses (fail closed). A symlink (120000) or gitlink (160000) is
 * never committed, nor a protected path, nor anything outside the prefixes.
 */
function stagedTreeOutsideAllowedPaths(diffStdout: string, allowedPathPrefixes: readonly string[]): boolean {
  const entries = parseRawDiffTree(diffStdout);
  return (
    entries === null ||
    entries.some(
      (entry) =>
        entry.dstMode === '120000' ||
        entry.dstMode === '160000' ||
        isFixedProtectedPath(entry.path) ||
        allowedPathPrefixes.some((prefix) => pathUnderPrefix(entry.path, prefix)) !== true,
    )
  );
}

function patchPathRefusal(patchPath: unknown, worktreePath: string): 'invalid-request' | 'patch-path-inside-worktree' | null {
  if (typeof patchPath !== 'string' || !patchPath.startsWith('/') || patchPath.includes('\0')) {
    return 'invalid-request';
  }
  const trimmedRoot = worktreePath.replace(/\/+$/, '');
  if (patchPath === trimmedRoot || patchPath.startsWith(`${trimmedRoot}/`)) {
    return 'patch-path-inside-worktree';
  }
  return null;
}

/** True only for one absolute physical path line, as `resolvePhysicalPath` decodes it. */
function isPhysicalPathLine(value: string | null): value is string {
  return value !== null && value.startsWith('/') && !/[\n\r\0]/.test(value);
}

/**
 * Require a regular, non-symlink patch file whose physically resolved parent
 * is outside the physically resolved worktree. Returns the physical parent for
 * the exact diff generator, or null when any check fails or throws.
 */
async function regularPatchOutsideWorktree(
  executor: CommandExecutorPort,
  patchPath: string,
  worktreePath: string,
): Promise<string | null> {
  const regular = await executor.run(
    ['sh', '-c', '[ -f "$1" ] && [ ! -L "$1" ]', 'fleet-patch-file', patchPath],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (regular.exitCode !== 0 || regular.error !== undefined) {
    return null;
  }
  const physicalRoot = await resolvePhysicalPath(executor, worktreePath, GIT_TIMEOUT_MS);
  const physicalParent = await resolvePhysicalPath(executor, path.dirname(patchPath), GIT_TIMEOUT_MS);
  if (
    !isPhysicalPathLine(physicalRoot) ||
    !isPhysicalPathLine(physicalParent) ||
    physicalParent === physicalRoot ||
    physicalParent.startsWith(`${physicalRoot}/`)
  ) {
    return null;
  }
  if (!(await physicalParentOutsideWorktree(executor, worktreePath, physicalParent))) {
    return null;
  }
  return physicalParent;
}

/**
 * Compare the physical parent with the worktree's physical root on the host,
 * where trailing spaces in a directory name survive the command boundary.
 */
async function physicalParentOutsideWorktree(
  executor: CommandExecutorPort,
  worktreePath: string,
  physicalParent: string,
): Promise<boolean> {
  const containment = await executor.run(
    [
      'sh',
      '-c',
      'root=$(cd -- "$1" && pwd -P) || exit 1; case "$2" in "$root"|"$root"/*) exit 1;; esac',
      'fleet-patch-outside',
      worktreePath,
      physicalParent,
    ],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  return containment.exitCode === 0 && containment.error === undefined;
}

/**
 * Hardening overrides for recovery git commands (plan GB3): ignore repo fsmonitor,
 * hooks, external diff drivers, prefixes and colors.
 */
export const RECOVERY_GIT_CONFIG: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'color.ui=false',
];

const FILTER_DRIVER_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

function filterDriverOverrides(drivers: readonly string[]): string[] {
  const overrides: string[] = [];
  for (const driver of drivers) {
    overrides.push(
      '-c', `filter.${driver}.clean=`,
      '-c', `filter.${driver}.smudge=`,
      '-c', `filter.${driver}.process=`,
      '-c', `filter.${driver}.required=false`,
    );
  }
  return overrides;
}

function parseFilterDrivers(stdout: string): Set<string> | null {
  const drivers = new Set<string>(['lfs']);
  for (const key of stdout.split('\0')) {
    if (key === '') continue;
    const match = /^filter\.(.+)\.(?:clean|smudge|process)$/.exec(key);
    if (match === null) continue;
    const driver = match[1] ?? '';
    if (!FILTER_DRIVER_NAME_PATTERN.test(driver)) {
      return null;
    }
    drivers.add(driver);
  }
  return drivers;
}

async function collectFilterDriverOverrides(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<string[] | null> {
  const result = await executor.run(
    pinnedLocalGitArgv(worktreePath, [
      ...RECOVERY_GIT_CONFIG,
      'config',
      '-z',
      '--includes',
      '--name-only',
      '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process)$',
    ]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (result.exitCode === 1) {
    return filterDriverOverrides(['lfs']);
  }
  if (result.exitCode !== 0 || result.error !== undefined) {
    return null;
  }
  const drivers = parseFilterDrivers(result.stdout);
  if (drivers === null) {
    return null;
  }
  return filterDriverOverrides([...drivers].sort((a, b) => a.localeCompare(b)));
}

/**
 * GB3: extracts literal pathspecs for tracked paths' top-level directories
 * or root file paths, so `ls-files --others -z` does not walk ignored
 * directories (like `node_modules`) that hold no tracked paths.
 */
export function topLevelTrackedPathspecs(trackedPaths: readonly string[]): string[] {
  const topLevels = new Set<string>();
  for (const p of trackedPaths) {
    if (p === '') continue;
    const slash = p.indexOf('/');
    const top = slash === -1 ? p : p.slice(0, slash);
    if (top !== '') {
      topLevels.add(`:(literal)${top}`);
    }
  }
  return [...topLevels].sort((a, b) => a.localeCompare(b));
}

async function queryUntrackedPaths(
  runGitFn: (args: readonly string[]) => Promise<string>,
  pathspecs: readonly string[],
): Promise<string[]> {
  const fullRun =
    pathspecs.length === 0
      ? ''
      : await runGitFn([...RECOVERY_GIT_CONFIG, 'ls-files', '--others', '-z', '--', ...pathspecs]);
  const dirsRun = await runGitFn([
    ...RECOVERY_GIT_CONFIG,
    'ls-files',
    '--others',
    '--directory',
    '-z',
  ]);
  return parseUntrackedListing(fullRun, dirsRun);
}

export function parseUntrackedListing(stdoutA: string, stdoutB: string): string[] {
  return [
    ...new Set(
      [...stdoutA.split('\0'), ...stdoutB.split('\0')]
        .map((entry) => stripTrailingSlashes(entry))
        .filter((entry) => entry !== ''),
    ),
  ].sort((a, b) => a.localeCompare(b));
}

/** The paths of one NUL-separated index listing; null when git does not answer it. */
async function readIndexPaths(executor: CommandExecutorPort, argv: readonly string[]): Promise<ReadonlySet<string> | null> {
  const run = await executor.run(argv, { timeoutMs: GIT_TIMEOUT_MS });
  if (run.exitCode !== 0 || run.error !== undefined) {
    return null;
  }
  return new Set(run.stdout.split('\0').filter((entry) => entry !== ''));
}

/**
 * The paths of the worktree's own index, and those of them with no file there any more. `diff-files` also lists a path
 * that is now a folder or lies behind a link, which `ls-files --deleted` counts as present; only the latter lists a
 * missing file of a conflict that has no version of our side. Null when git does not answer.
 */
async function readOwnIndex(
  executor: CommandExecutorPort,
  ownGit: (...args: readonly string[]) => string[],
): Promise<{ readonly own: ReadonlySet<string>; readonly gone: ReadonlySet<string> } | null> {
  const own = await readIndexPaths(executor, ownGit('ls-files', '-z'));
  const deleted = await readIndexPaths(executor, ownGit('ls-files', '-z', '--deleted'));
  const replaced = await readIndexPaths(executor, ownGit('diff-files', '-z', '--name-only', '--no-renames', '--diff-filter=D'));
  return own === null || deleted === null || replaced === null ? null : { own, gone: new Set([...deleted, ...replaced]) };
}

/**
 * Stage the worktree as it stands into the temporary index: HEAD, `add -A`, then by name the ignored files that were
 * added by force, which only the worktree's own index knows (it is read, never written). A path that HEAD holds is
 * not one of them, since `add -A` dropped it because no file is there, and neither is a path that is gone, so nothing
 * below a folder is added by name. False when git does not answer or refuses, when adding by name took in anything
 * but those paths, or when `ownRepository` (the folder, when it is no linked worktree) holds a checked out repository.
 */
async function stageWorktree(
  executor: CommandExecutorPort,
  indexGit: (...args: readonly string[]) => string[],
  ownGit: (...args: readonly string[]) => string[],
  ownRepository: string | null,
): Promise<boolean> {
  const succeeds = async (argv: readonly string[], input?: string): Promise<boolean> => {
    const run = await executor.run(argv, { timeoutMs: GIT_TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
    return run.exitCode === 0 && run.error === undefined;
  };
  if (!(await succeeds(indexGit('read-tree', 'HEAD')))) {
    return false;
  }
  // Staging would read a repository checked out inside this one with that one's settings.
  for (const git of ownRepository === null ? [] : [indexGit, ownGit]) {
    if ((await nestedRepositoryState(executor, ownRepository!, GIT_TIMEOUT_MS, (_, args) => git(...args))) !== 'absent') {
      return false;
    }
  }
  const committed = await readIndexPaths(executor, indexGit('ls-files', '-z'));
  if (committed === null || !(await succeeds(indexGit('add', '-A', '--', '.')))) {
    return false;
  }
  const staged = await readIndexPaths(executor, indexGit('ls-files', '-z'));
  const index = await readOwnIndex(executor, ownGit);
  if (staged === null || index === null) {
    return false;
  }
  const forced = [...index.own].filter((entry) => !staged.has(entry) && !index.gone.has(entry) && !committed.has(entry));
  if (forced.length === 0) {
    return true;
  }
  const byName = indexGit('--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul');
  if (!(await succeeds(byName, forced.join('\0')))) {
    return false;
  }
  const after = await readIndexPaths(executor, indexGit('ls-files', '-z'));
  const expected = new Set([...staged, ...forced]);
  return after !== null && after.size === expected.size && [...after].every((entry) => expected.has(entry));
}

/**
 * The bound on one path answer, in bytes: the host filesystem caps a path at
 * 4096 bytes, and a path of many multibyte characters is over that cap long
 * before it holds 4096 characters.
 */
const MAX_ONE_LINE_PATH_BYTES = 4096;
const SCRATCH_FOLDER_NAME = /^\.fleet-index\.[A-Za-z0-9]{6}$/;

/** The recorded form of a lane folder; null when no attempt is recorded for it. */
type RecordedLaneForm = LaneFolderRecord['form'] | null;

/** Strip only the final line feed of one command answer; keep trailing spaces. */
function stripFinalLineFeed(stdout: string): string {
  return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
}

/**
 * Check one command answer once: one line holding one absolute path of at most
 * 4096 bytes. Every later use takes this checked value. Anything else answers
 * null (a typed `git-refused` at the caller); plain text carries no object,
 * accessor or trap, and nothing throws.
 */
function parseOneAbsolutePath(stdout: unknown): string | null {
  if (typeof stdout !== 'string') {
    return null;
  }
  const value = stripFinalLineFeed(stdout);
  return value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= MAX_ONE_LINE_PATH_BYTES &&
    !/[\r\n\0]/.test(value) &&
    path.isAbsolute(value)
    ? value
    : null;
}

/** The scratch folder must sit directly below the asked parent with the asked six-character suffix. */
function isAskedScratchFolder(scratch: string, template: string): boolean {
  return path.dirname(scratch) === path.dirname(template) && SCRATCH_FOLDER_NAME.test(path.basename(scratch));
}

/**
 * The double-quoted C-string form git accepts in GIT_ALTERNATE_OBJECT_DIRECTORIES:
 * colons, spaces, quotes and backslashes stay literal. A line feed is already
 * refused by the one-line path parser.
 */
function quoteAlternateObjects(objectsPath: string): string {
  return `"${objectsPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Remove only the scratch folder it asked for, then the temporary patch file. */
async function refuseAfterScratch(
  executor: CommandExecutorPort,
  scratch: string,
  tempPath: string,
): Promise<{ readonly outcome: 'git-refused' }> {
  await executor.run(['rm', '-rf', '--', scratch], { timeoutMs: GIT_TIMEOUT_MS });
  await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
  return { outcome: 'git-refused' };
}

/**
 * Create the scratch folder, verify its name, read the shared object store and
 * create its isolated `objects` folder. Null on any refusal; an unexpected
 * scratch path is never removed or written. A lane recorded as a repository of
 * its own is refused unless its only git folder is the one in its place.
 */
async function openScratchObjects(
  executor: CommandExecutorPort,
  physicalParent: string,
  worktreePath: string,
  recordedForm: RecordedLaneForm,
): Promise<{
  readonly scratch: string;
  readonly objects: string;
  readonly alternate: string;
  /** Recorded as a repository of its own, or git uses one git folder here: not a linked worktree. */
  readonly ownRepository: boolean;
} | null> {
  const scratchTemplate = path.join(physicalParent, '.fleet-index.XXXXXX');
  const created = await executor.run(['mktemp', '-d', scratchTemplate], { timeoutMs: GIT_TIMEOUT_MS });
  if (created.exitCode !== 0 || created.error !== undefined) {
    return null;
  }
  const scratch = parseOneAbsolutePath(created.stdout);
  if (scratch === null || !isAskedScratchFolder(scratch, scratchTemplate)) {
    return null;
  }
  const discard = async (): Promise<null> => {
    await executor.run(['rm', '-rf', '--', scratch], { timeoutMs: GIT_TIMEOUT_MS });
    return null;
  };
  const store = await executor.run(
    pinnedLocalGitArgv(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (store.exitCode !== 0 || store.error !== undefined) {
    return discard();
  }
  const lines = typeof store.stdout === 'string' ? stripFinalLineFeed(store.stdout).split('\n') : [];
  const [commonDir = null, gitDir] = lines.map(parseOneAbsolutePath);
  if (commonDir === null || gitDir === null || lines.length > 2) {
    return discard();
  }
  const oneGitFolder = gitDir === undefined || gitDir === commonDir;
  if (recordedForm === 'own') {
    const physicalRoot = await resolvePhysicalPath(executor, worktreePath, GIT_TIMEOUT_MS);
    if (physicalRoot === null || !oneGitFolder || commonDir !== path.join(physicalRoot, '.git')) {
      return discard();
    }
  }
  const objects = path.join(scratch, 'objects');
  const mkdir = await executor.run(['mkdir', objects], { timeoutMs: GIT_TIMEOUT_MS });
  if (mkdir.exitCode !== 0 || mkdir.error !== undefined) {
    return discard();
  }
  // Only a linked worktree has a git folder apart from the shared one, wherever either of them lies.
  const ownRepository = recordedForm === 'own' || oneGitFolder;
  return { scratch, objects, alternate: quoteAlternateObjects(path.join(commonDir, 'objects')), ownRepository };
}

/**
 * The one diff generator of a worktree's change set (tracked edits,
 * untracked files and ignored files added by force against HEAD, from a TEMPORARY index) written to a fresh
 * temp file beside `physicalParent`. `writeAndVerifyPatch` saves its output
 * and `verifySavedPatchExact` compares it with a saved patch, so the two can
 * never differ in argv or configuration. The caller owns `tempPath`
 * (move or remove it); the scratch folder holding the temporary index and its
 * objects is removed here: the removal is attempted once, and a failed
 * removal leaves that folder on disk without deleting `tempPath`. The clone's
 * store is never written.
 */
async function generateWorktreeDiff(
  executor: CommandExecutorPort,
  physicalParent: string,
  worktreePath: string,
  recordedForm: RecordedLaneForm,
): Promise<{ readonly outcome: 'diff'; readonly tempPath: string; readonly empty: boolean } | { readonly outcome: 'git-refused' }> {
  const mkTemp = await executor.run(
    ['mktemp', path.join(physicalParent, '.fleet-patch.XXXXXX')],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (mkTemp.exitCode !== 0 || mkTemp.error !== undefined) {
    return { outcome: 'git-refused' };
  }
  const tempPath = parseOneAbsolutePath(mkTemp.stdout);
  if (tempPath === null) {
    return { outcome: 'git-refused' };
  }
  // SN1: untracked files are part of the preserved change set. They are
  // staged into a TEMPORARY index (the worktree's own index is never touched)
  // and diffed against HEAD from there, so the patch holds the tracked edits
  // and the new files alike before anything resets or cleans the worktree.
  const scratchSetup = await openScratchObjects(executor, physicalParent, worktreePath, recordedForm);
  if (scratchSetup === null) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return { outcome: 'git-refused' };
  }
  const { scratch, objects, alternate, ownRepository } = scratchSetup;
  const filterOverrides = await collectFilterDriverOverrides(executor, worktreePath);
  if (filterOverrides === null) {
    return refuseAfterScratch(executor, scratch, tempPath);
  }
  const indexGit = (...args: readonly string[]): string[] => [
    'env',
    ...CLONE_LOCAL_GIT_ENV_VARS,
    ...AS_RECORDED_GIT_ENV_VARS,
    `GIT_INDEX_FILE=${path.join(scratch, 'index')}`,
    `GIT_OBJECT_DIRECTORY=${objects}`,
    `GIT_ALTERNATE_OBJECT_DIRECTORIES=${alternate}`,
    'git',
    '-C',
    worktreePath,
    ...CLONE_GIT_CONFIG_PINS,
    ...RECOVERY_GIT_CONFIG,
    ...filterOverrides,
    ...args,
  ];
  const ownGit = (...args: readonly string[]): string[] =>
    pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, ...filterOverrides, ...args]);
  if (!(await stageWorktree(executor, indexGit, ownGit, ownRepository ? worktreePath : null))) {
    return refuseAfterScratch(executor, scratch, tempPath);
  }
  const diffRun = await executor.run(
    indexGit('diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', `--output=${tempPath}`),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  await executor.run(['rm', '-rf', '--', scratch], { timeoutMs: GIT_TIMEOUT_MS });
  if (diffRun.exitCode !== 0 || diffRun.error !== undefined) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return { outcome: 'git-refused' };
  }
  const sizeCheck = await executor.run(['test', '-s', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
  if (sizeCheck.exitCode === 1) {
    return { outcome: 'diff', tempPath, empty: true };
  }
  if (sizeCheck.exitCode !== 0 || sizeCheck.error !== undefined) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return { outcome: 'git-refused' };
  }
  return { outcome: 'diff', tempPath, empty: false };
}

export async function writeAndVerifyPatch(
  executor: CommandExecutorPort,
  physicalParent: string,
  patchPath: string,
  worktreePath: string,
  recordedForm: RecordedLaneForm,
): Promise<'preserved' | 'destination-exists' | 'nothing-to-preserve' | 'git-refused'> {
  const generated = await generateWorktreeDiff(executor, physicalParent, worktreePath, recordedForm);
  if (generated.outcome !== 'diff') {
    return 'git-refused';
  }
  const tempPath = generated.tempPath;
  if (generated.empty) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return 'nothing-to-preserve';
  }
  const move = await executor.run(['mv', '-n', tempPath, patchPath], { timeoutMs: GIT_TIMEOUT_MS });
  if (move.exitCode !== 0 || move.error !== undefined) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return 'git-refused';
  }
  const tempCheck = await executor.run(['test', '-e', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
  if (tempCheck.exitCode === 0) {
    await executor.run(['rm', '-f', tempPath], { timeoutMs: GIT_TIMEOUT_MS });
    return 'destination-exists';
  }
  const verify = await executor.run(
    pinnedLocalGitArgv(worktreePath, [...RECOVERY_GIT_CONFIG, 'apply', '--check', '-R', patchPath]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (verify.exitCode !== 0 || verify.error !== undefined) {
    await executor.run(['rm', '-f', patchPath], { timeoutMs: GIT_TIMEOUT_MS });
    return 'git-refused';
  }
  return 'preserved';
}

/** The ref whose commits a run bundle leaves out: every clone of the repository already has them. */
const BUNDLE_DEFAULT_REF = 'refs/remotes/origin/main';

/** The most paths one physical-path call carries (it bounds the length of one remote command line). */
const PHYSICAL_PATHS_PER_CALL = 200;

/** One line per operand: its physical path, or an empty line when it cannot be entered. */
const PHYSICAL_PATHS_SCRIPT = 'for p in "$@"; do (cd -- "$p" 2>/dev/null && pwd -P) || echo; done';

/**
 * The physical path of each of `paths` (null for one that cannot be entered), in one host call per 200 paths, or
 * null when a call did not answer. One call per path made the judgement of a bundle directory cost one ssh round
 * trip per registered worktree: 11 s for 414 of them, twice per bundle.
 */
async function resolvePhysicalPaths(
  executor: CommandExecutorPort,
  paths: readonly string[],
): Promise<readonly (string | null)[] | null> {
  const resolved: (string | null)[] = [];
  for (let start = 0; start < paths.length; start += PHYSICAL_PATHS_PER_CALL) {
    const chunk = paths.slice(start, start + PHYSICAL_PATHS_PER_CALL);
    const run = await executor.run(['sh', '-c', PHYSICAL_PATHS_SCRIPT, 'sh', ...chunk], { timeoutMs: PROBE_TIMEOUT_MS });
    if (run.exitCode !== 0 || run.error !== undefined) {
      return null;
    }
    const lines = run.stdout.split('\n');
    // A path holding a line break would shift every later answer: the count must match exactly.
    if (lines.length !== chunk.length + 1 || lines[chunk.length] !== '') {
      return null;
    }
    resolved.push(...lines.slice(0, chunk.length).map((line) => (line.startsWith('/') ? line : null)));
  }
  return resolved;
}

/** The clone's own settings, read by name before a refresh runs its first git command. */
async function refreshConfigRefusal(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<RefreshFromMainResult | null> {
  const check = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
  if (check.outcome === 'refused') {
    return { outcome: 'refused', reason: 'git-refused' };
  }
  if (check.outcome === 'unknown') {
    return { outcome: 'unknown', reason: 'worktree configuration could not be read' };
  }
  return null;
}

function parseWorktreeStatusCounts(stdout: string): WorktreeStatusCounts {
  let tracked = 0;
  let untracked = 0;
  let unmerged = 0;
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    if (line.startsWith('?? ')) {
      untracked += 1;
    } else if (UNMERGED_STATUS_PAIRS.has(line.slice(0, 2))) {
      unmerged += 1;
    } else {
      tracked += 1;
    }
  }
  return { tracked, untracked, unmerged };
}

function parseDuKilobytes(stdout: string): number | null {
  const lines = stdout.split('\n').filter((line) => line.trim() !== '');
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) return null;
  const kilobytes = Number.parseInt(lastLine.trim().split(/\s+/)[0] ?? '', 10);
  if (!Number.isSafeInteger(kilobytes) || kilobytes < 0) return null;
  return kilobytes;
}

function parseFilesystemKilobytes(field: string | undefined): number | null {
  if (field === undefined || !/^\d+$/.test(field)) {
    return null;
  }
  const kilobytes = Number.parseInt(field, 10);
  if (!Number.isSafeInteger(kilobytes) || kilobytes < 0) {
    return null;
  }
  return kilobytes;
}

function parseReflogTimestamp(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  const match = /@\{([^}]+)\}/.exec(trimmed);
  const dateString = match !== null ? match[1]! : trimmed;
  const ms = Date.parse(dateString);
  return Number.isNaN(ms) ? null : ms;
}

/** The resolution summary of the index and file `stat` readings. */
type StatReadings = {
  readonly newestMs: number | null;
  /** True when any reading at `newestMs` has no sub-second part. */
  readonly newestCoarse: boolean;
  /** True when any reading has a sub-second part. */
  readonly anyFractional: boolean;
};

const EMPTY_STAT_READINGS: StatReadings = {
  newestMs: null,
  newestCoarse: false,
  anyFractional: false,
};

/** Fold one decoded `stat` reading into the resolution summary. */
function foldStatReading(
  readings: StatReadings,
  reading: { readonly ms: number; readonly fractional: boolean },
): StatReadings {
  const anyFractional = readings.anyFractional || reading.fractional;
  if (readings.newestMs === null || reading.ms > readings.newestMs) {
    return { newestMs: reading.ms, newestCoarse: !reading.fractional, anyFractional };
  }
  if (reading.ms === readings.newestMs && !reading.fractional) {
    return { newestMs: readings.newestMs, newestCoarse: true, anyFractional };
  }
  return { ...readings, anyFractional };
}

const GNU_STAT_MTIME_PATTERN =
  /^(\d+)[ \t]+\d{4}-\d{2}-\d{2}[ \t]+\d{2}:\d{2}:\d{2}(?:\.(\d+))?[ \t]+[+-]\d{4}$/;
const BSD_STAT_MTIME_PATTERN = /^(\d+)[ \t]+(\d+)\.(\d+)$/;
const WHOLE_SECOND_STAT_MTIME_PATTERN = /^(\d+)(?:[ \t]+(\d+))?$/;

/** One complete `stat` answer as milliseconds and its timestamp resolution. */
function statMtimeFromSeconds(
  secondsToken: string,
  fraction: string | undefined,
): { readonly ms: number; readonly fractional: boolean } | null {
  const seconds = Number.parseInt(secondsToken, 10);
  if (!Number.isSafeInteger(seconds)) {
    return null;
  }
  const fractionMillis =
    fraction === undefined
      ? 0
      : Number.parseInt(fraction.padEnd(3, '0').slice(0, 3), 10);
  const ms = seconds * 1000 + fractionMillis;
  if (!Number.isSafeInteger(ms)) {
    return null;
  }
  // An all-zero fraction is a filesystem that stores whole seconds.
  return { ms, fractional: fraction !== undefined && /[1-9]/.test(fraction) };
}

/**
 * One `stat` answer as milliseconds. The first token is the whole-second epoch
 * (`%Y` / `%m`); the sub-second part comes from the same line when the host
 * prints it (GNU `%y`: `2026-01-01 00:00:00.123456789 +0000`, BSD `%Fm`:
 * `1767225600.123456`). Only the complete GNU, BSD and whole-second layouts
 * are accepted, so a corrupt extra field cannot masquerade as a fine reading.
 * A host that prints only whole seconds yields whole seconds and
 * `fractional: false`; the removal re-check judges resolution by the newest
 * reading rather than by every reading. Whole-second readings alone cannot
 * tell a write made in the same second as the caller's inspection from the
 * inspected state, so the removal re-check compares at millisecond precision.
 */
function parseStatMtime(line: string): { readonly ms: number; readonly fractional: boolean } | null {
  const trimmed = line.trim();
  const gnu = GNU_STAT_MTIME_PATTERN.exec(trimmed);
  if (gnu !== null) {
    return statMtimeFromSeconds(gnu[1]!, gnu[2]);
  }
  const bsd = BSD_STAT_MTIME_PATTERN.exec(trimmed);
  if (bsd !== null) {
    if (bsd[1] !== bsd[2]) {
      return null;
    }
    return statMtimeFromSeconds(bsd[1]!, bsd[3]);
  }
  const wholeSecond = WHOLE_SECOND_STAT_MTIME_PATTERN.exec(trimmed);
  if (wholeSecond !== null) {
    if (wholeSecond[2] !== undefined && wholeSecond[1] !== wholeSecond[2]) {
      return null;
    }
    return statMtimeFromSeconds(wholeSecond[1]!, undefined);
  }
  return null;
}

async function readReflogActivityMs(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<number | null> {
  const reflogRun = await executor.run(
    ['git', '-C', worktreePath, 'reflog', 'show', '-1', '--date=iso-strict', '--format=%gD', 'HEAD'],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (reflogRun.exitCode === 0 && reflogRun.error === undefined) {
    return parseReflogTimestamp(reflogRun.stdout);
  }
  return null;
}

async function detectStatFlavour(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<'gnu' | 'bsd' | null> {
  const gnuStatRun = await executor.run(['stat', '-c', '%Y', worktreePath], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (gnuStatRun.exitCode === 0 && gnuStatRun.error === undefined) {
    return 'gnu';
  }
  const bsdStatRun = await executor.run(['stat', '-f', '%m', worktreePath], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (bsdStatRun.exitCode === 0 && bsdStatRun.error === undefined) {
    return 'bsd';
  }
  return null;
}

async function readIndexActivityMs(
  executor: CommandExecutorPort,
  worktreePath: string,
  flavour: 'gnu' | 'bsd',
): Promise<{ readonly ms: number; readonly fractional: boolean } | null> {
  const indexPathRun = await executor.run(
    ['git', '-C', worktreePath, 'rev-parse', '--git-path', 'index'],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (indexPathRun.exitCode !== 0 || indexPathRun.error !== undefined) {
    return null;
  }
  let indexPath = indexPathRun.stdout.trim();
  if (!indexPath.startsWith('/')) {
    indexPath = path.join(worktreePath, indexPath);
  }
  const indexStatRun = await executor.run(
    flavour === 'gnu' ? ['stat', '-c', '%Y %y', indexPath] : ['stat', '-f', '%m %Fm', indexPath],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (
    indexStatRun.exitCode !== 0 ||
    indexStatRun.error !== undefined ||
    indexStatRun.stdout.trim() === ''
  ) {
    return null;
  }
  return parseStatMtime(indexStatRun.stdout.trim());
}

async function walkTreeActivity(
  executor: CommandExecutorPort,
  worktreePath: string,
  flavour: 'gnu' | 'bsd',
): Promise<StatReadings & { readonly unknown: boolean }> {
  const walkArgv =
    flavour === 'gnu'
      ? ['find', worktreePath, '-name', '.git', '-prune', '-o', '-type', 'f', '-exec', 'stat', '-c', '%Y %y', '{}', '+']
      : ['find', worktreePath, '-name', '.git', '-prune', '-o', '-type', 'f', '-exec', 'stat', '-f', '%m %Fm', '{}', '+'];
  const walkRun = await executor.run(walkArgv, {
    timeoutMs: GIT_TIMEOUT_MS,
    maxBufferBytes: REMOVAL_WALK_MAX_BUFFER_BYTES,
  });
  let readings: StatReadings = EMPTY_STAT_READINGS;
  let malformedLine = false;
  for (const line of walkRun.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const lineMtime = parseStatMtime(trimmed);
    if (lineMtime === null) {
      malformedLine = true;
      continue;
    }
    readings = foldStatReading(readings, lineMtime);
  }
  const unknown =
    malformedLine || walkRun.exitCode === null || walkRun.error !== undefined || walkRun.exitCode !== 0;
  return { ...readings, unknown };
}

export class WorkspaceAdapter implements WorkspacePort {
  constructor(private readonly options?: WorkspaceAdapterOptions) {}

  /**
   * C2': the fail-closed manifest check behind `removeWorktree`'s gate. When
   * composition supplied one, it is used; otherwise a private
   * `AttemptArtifactAdapter` over the same executors answers.
   */
  private checkArtifactManifest(
    request: VerifyArtifactManifestRequest,
  ): Promise<ArtifactManifestRemovalCheckResult> {
    const supplied = this.options?.checkArtifactManifest;
    if (supplied !== undefined) {
      return supplied(request);
    }
    const fallback = new AttemptArtifactAdapter({
      ...(this.options?.executor !== undefined ? { executor: this.options.executor } : {}),
      ...(this.options?.executorForRecordedHost !== undefined
        ? { executorForRecordedHost: this.options.executorForRecordedHost }
        : {}),
    });
    return fallback.checkArtifactManifestForRemoval(request);
  }

  /**
   * When given, a request carrying a recorded runner block (reads, brief
   * placement, manifest sealing, worktree prepare and commit) goes through
   * this helper, which confirms a named host, resolves an alias-only record
   * through the installation or refuses it (D2), and keeps the legacy
   * executor otherwise. A request with no recorded block (manual prepare)
   * keeps `executor`. The executor is the only transport; without one there
   * is nothing to run.
   */
  private executorFor(
    recordedHost?: AttemptRunnerRecord | null,
  ): CommandExecutorPort {
    if (
      this.options?.executorForRecordedHost !== undefined &&
      recordedHost !== null &&
      recordedHost !== undefined
    ) {
      const resolved = this.options.executorForRecordedHost(recordedHost);
      if (!resolved.ok) {
        throw new Error(resolved.reason);
      }
      return resolved.executor;
    }
    const executor = this.options?.executor;
    if (executor === undefined) {
      throw new Error('WorkspaceAdapter requires a configured CommandExecutorPort executor');
    }
    return executor;
  }

  async inspectWorktree(request: WorktreeInspectionRequest): Promise<WorktreeInspection> {
    const { worktreePath } = request;
    const executor = this.executorFor(request.recordedHost);
    // Every caller-supplied expected-artifact path is contained here: an
    // absolute or escaping entry is refused before any verb or ssh call.
    const trimmedRoot = worktreePath.replace(/\/+$/, '');
    const expectedRelativePaths = request.expectedArtifactPaths.map((expectedPath) =>
      path.posix.relative(trimmedRoot, resolveWorktreeTarget(worktreePath, expectedPath)),
    );

    // Before any git call, including the host verb, the worktree's own
    // configuration is read by key name only; a configuration that could make
    // git run a helper is refused, and an unreadable one is unknown. No key
    // name, value or worktree path is ever carried into the refusal message.
    const configCheck = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome === 'refused') {
      throw new Error('Unable to inspect: the clone configuration holds settings that are not trusted');
    }
    if (configCheck.outcome !== 'trusted') {
      throw new Error('Unable to inspect: the clone configuration could not be read');
    }

    // The names above come from whatever repository git finds; for a lane of its own that must be the one in the folder.
    if (await this.lacksOwnGitFolder(executor, request)) {
      throw new Error('Unable to inspect: the lane has no git folder of its own');
    }

    const verbs = hostVerbsOf(executor);
    if (verbs === undefined) {
      return this.inspectWorktreeSsh(request, executor);
    }
    const viaVerb = () =>
      inspectWorktreeViaVerb(verbs, {
        worktreePath,
        baseCommit: request.baseCommit,
        residueFiles: laneResidueFiles,
        expectedArtifactPaths: request.expectedArtifactPaths,
        expectedRelativePaths,
      });
    if (verbs.mode === 'on') {
      const answer = await viaVerb();
      if (answer.kind === 'ok') return answer.inspection;
      noteVerbFallback();
      return this.inspectWorktreeSsh(request, executor);
    }
    const sshInspection = await this.inspectWorktreeSsh(request, executor);
    let agrees = false;
    try {
      const answer = await viaVerb();
      agrees = answer.kind === 'ok' && worktreeInspectionsEqual(sshInspection, answer.inspection);
    } catch {
      agrees = false;
    }
    if (!agrees) noteShadowMismatch();
    return sshInspection;
  }

  private async inspectWorktreeSsh(
    request: WorktreeInspectionRequest,
    executor: CommandExecutorPort,
  ): Promise<WorktreeInspection> {
    const { worktreePath, baseCommit } = request;

    // A nested repository has a configuration of its own, and its changes are
    // not part of the status below: with one checked out the state is unknown.
    const nested = await nestedRepositoryState(executor, worktreePath, GIT_TIMEOUT_MS);
    if (nested === 'unknown') {
      throw new Error('Unable to inspect: the nested repositories of the worktree could not be read');
    }
    if (nested === 'present') {
      throw new Error('Unable to inspect: a nested repository is checked out in the worktree');
    }

    let checkedOutCommit: string;
    try {
      checkedOutCommit = (await this.runGit(worktreePath, ['rev-parse', 'HEAD'], executor)).trim();
    } catch (error) {
      throw new Error(`Unable to read HEAD commit in ${worktreePath}: ${String(error)}`, {
        cause: error,
      });
    }

    let statusOutput: string;
    try {
      statusOutput = await this.runGit(
        worktreePath,
        INSPECTION_STATUS_GIT_ARGS,
        executor,
      );
    } catch (error) {
      throw new Error(`Unable to read git status in ${worktreePath}: ${String(error)}`, {
        cause: error,
      });
    }

    const residueFromEarlierAttempts: string[] = [];
    for (const residueFile of laneResidueFiles) {
      const residuePath = path.join(worktreePath, residueFile);
      if (await this.pathExists(worktreePath, residuePath, executor)) residueFromEarlierAttempts.push(residueFile);
    }

    const missingExpectedArtifacts: string[] = [];
    for (const expectedPath of request.expectedArtifactPaths) {
      const absolutePath = resolveWorktreeTarget(worktreePath, expectedPath);
      if (!(await this.pathExists(worktreePath, absolutePath, executor))) {
        missingExpectedArtifacts.push(expectedPath);
      }
    }

    return buildWorktreeInspection(
      worktreePath,
      baseCommit,
      checkedOutCommit,
      statusOutput,
      residueFromEarlierAttempts,
      missingExpectedArtifacts,
    );
  }

  /** Read-only git in the worktree, through the executor, within its budget. */
  private async runGit(
    worktreePath: string,
    args: readonly string[],
    executor: CommandExecutorPort,
  ): Promise<string> {
    const result = await executor.run(pinnedLocalGitArgv(worktreePath, args), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed in ${worktreePath}: exit ${String(result.exitCode)}` +
          (result.stderr.trim() !== '' ? `: ${result.stderr.trim()}` : ''),
      );
    }
    return result.stdout;
  }

  /**
   * SN2: `git cat-file -t` on both commits, then `git merge-base
   * --is-ancestor`. Every command runs through the recorded host's executor
   * with the shared git budget. `exit 0` on the merge-base is the only pass;
   * `exit 1` is a real negative; a command that never answered (`exitCode`
   * null, an error or a timeout), a thrown executor rejection, a failed
   * `cat-file`, or an empty type output is `unknown` — never a pass.
   */
  async isStrictDescendant(request: IsStrictDescendantRequest): Promise<IsStrictDescendantResult> {
    const snap = snapshotStrictDescendantRequest(request);
    if (snap === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const { worktreePath } = snap;
    const ancestorCommit = snap['ancestorCommit'] as string;
    const descendantCommit = snap['descendantCommit'] as string;
    if (ancestorCommit === descendantCommit) {
      return { outcome: 'not-descendant' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap['recordedHost'] as AttemptRunnerRecord | null | undefined);
    } catch (error) {
      return { outcome: 'unknown', reason: `the probe's executor could not be resolved: ${String(error)}` };
    }
    try {
      if (await this.lacksOwnGitFolder(executor, snap)) {
        return { outcome: 'unknown', reason: 'the lane has no git folder of its own' };
      }
      for (const commit of [ancestorCommit, descendantCommit]) {
        const type = await executor.run(ancestryGitArgv(worktreePath, ['cat-file', '-t', commit]), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        if (type.exitCode === null || type.error !== undefined) {
          return { outcome: 'unknown', reason: `git cat-file -t ${commit} never answered` };
        }
        if (type.exitCode !== 0) {
          return { outcome: 'unknown', reason: `git cat-file -t ${commit} failed with exit ${String(type.exitCode)}` };
        }
        if (type.stdout.trim() === '') {
          return { outcome: 'unknown', reason: `git cat-file -t ${commit} answered with no type` };
        }
        if (type.stdout.trim() !== 'commit') {
          return { outcome: 'not-descendant' };
        }
      }
      const ancestor = await executor.run(
        ancestryGitArgv(worktreePath, ['merge-base', '--is-ancestor', ancestorCommit, descendantCommit]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (ancestor.exitCode === null || ancestor.error !== undefined) {
        return { outcome: 'unknown', reason: 'git merge-base --is-ancestor never answered' };
      }
      if (ancestor.exitCode === 0) {
        return this.refuseForeignParents(executor, worktreePath, ancestorCommit, descendantCommit);
      }
      if (ancestor.exitCode === 1) {
        return { outcome: 'not-descendant' };
      }
      return {
        outcome: 'unknown',
        reason: `git merge-base --is-ancestor failed with exit ${String(ancestor.exitCode)}`,
      };
    } catch (error) {
      return { outcome: 'unknown', reason: `the strict-descendant probe threw: ${String(error)}` };
    }
  }

  /**
   * SN2: after a passing ancestry answer, any merge commit in
   * `ancestor..descendant` (a second parent the lane brought in) makes the
   * range not adoptable. `rev-list --min-parents=2 --max-count=1` prints at
   * most one line; an unanswered or failed probe is `unknown`, never a pass.
   */
  private async refuseForeignParents(
    executor: CommandExecutorPort,
    worktreePath: string,
    ancestorCommit: string,
    descendantCommit: string,
  ): Promise<IsStrictDescendantResult> {
    const merges = await executor.run(
      ancestryGitArgv(worktreePath, [
        'rev-list',
        '--min-parents=2',
        '--max-count=1',
        `${ancestorCommit}..${descendantCommit}`,
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (merges.exitCode === null || merges.error !== undefined) {
      return { outcome: 'unknown', reason: 'git rev-list --min-parents=2 never answered' };
    }
    if (merges.exitCode !== 0) {
      return {
        outcome: 'unknown',
        reason: `git rev-list --min-parents=2 failed with exit ${String(merges.exitCode)}`,
      };
    }
    return merges.stdout.trim() === '' ? { outcome: 'strict-descendant' } : { outcome: 'not-descendant' };
  }

  async keepPublishedHead(request: KeepPublishedHeadRequest): Promise<KeepPublishedHeadResult> {
    const { worktreePath, publishedHead, attemptId, rebuildOnBranch } = request;
    if (
      worktreeRootRefusal(worktreePath) !== null || !COMMIT_HEAD_PATTERN.test(publishedHead) ||
      !COMMIT_ATTEMPT_ID_PATTERN.test(attemptId) || rebuildOnBranch === ''
    ) {
      return { outcome: 'error', reason: 'invalid request' };
    }
    try {
      const executor = this.executorFor(request.recordedHost);
      if (await this.lacksOwnGitFolder(executor, request)) {
        return { outcome: 'error', reason: 'the lane has no git folder of its own' };
      }
      const compared = await this.comparePublishedHead(executor, worktreePath, publishedHead);
      if (compared.outcome !== 'amended') {
        return compared;
      }
      if (rebuildOnBranch === null) {
        return { outcome: 'amended' };
      }
      return await this.rebuildOnPublishedHead(executor, request, compared, 'refs/heads/' + rebuildOnBranch);
    } catch {
      return { outcome: 'error', reason: 'the published head could not be compared' };
    }
  }

  /** The read half of `keepPublishedHead`; an amended head comes with its id and tree. */
  private async comparePublishedHead(
    executor: CommandExecutorPort,
    worktreePath: string,
    publishedHead: string,
  ): Promise<
    | Extract<KeepPublishedHeadResult, { outcome: 'contained' | 'replaced' | 'error' }>
    | { readonly outcome: 'amended'; readonly head: string; readonly tree: string }
  > {
    const git = (args: readonly string[]): Promise<CommandRunResult> =>
      executor.run(ancestryGitArgv(worktreePath, args), { timeoutMs: GIT_TIMEOUT_MS });
    const read = async (args: readonly string[]): Promise<string> => {
      const run = await git(args);
      if (run.exitCode !== 0 || run.error !== undefined || run.stdout.trim() === '') {
        throw new Error('git ' + args[0] + ' failed');
      }
      return run.stdout.trim();
    };
    const head = await read(['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!COMMIT_HEAD_PATTERN.test(head)) {
      return { outcome: 'error', reason: 'HEAD is unreadable' };
    }
    const ancestry = await git(['merge-base', '--is-ancestor', publishedHead, head]);
    if (ancestry.error !== undefined || (ancestry.exitCode !== 0 && ancestry.exitCode !== 1)) {
      return { outcome: 'error', reason: 'git merge-base failed' };
    }
    if (ancestry.exitCode === 0) {
      return { outcome: 'contained' };
    }
    // `<commit> <parent>...`: an amended commit has the published commit's one parent.
    const parentsOf = async (commit: string): Promise<readonly string[]> =>
      (await read(['rev-list', '--parents', '--max-count=1', commit])).split(' ').slice(1);
    const parents = await parentsOf(head);
    const publishedParents = await parentsOf(publishedHead);
    if (parents.length !== 1 || publishedParents.length !== 1 || parents[0] !== publishedParents[0]) {
      return { outcome: 'replaced' };
    }
    const tree = await read(['rev-parse', '--verify', head + '^{tree}']);
    // The same content under another message: a rebuilt commit would be empty.
    if (tree === (await read(['rev-parse', '--verify', publishedHead + '^{tree}']))) {
      return { outcome: 'replaced' };
    }
    return { outcome: 'amended', head, tree };
  }

  /** The write half of `keepPublishedHead`: one commit and one compare-and-swap of the checked-out branch. */
  private async rebuildOnPublishedHead(
    executor: CommandExecutorPort,
    request: KeepPublishedHeadRequest,
    amended: { readonly head: string; readonly tree: string },
    expectedBranchRef: string,
  ): Promise<KeepPublishedHeadResult> {
    const { worktreePath, publishedHead, attemptId } = request;
    const configCheck = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome === 'refused' || configCheck.outcome === 'unknown') {
      return { outcome: 'error', reason: 'worktree configuration is untrusted or could not be read' };
    }
    const checkedOut = await this.laneCommitHeadAndBranch(executor, worktreePath);
    if ('failure' in checkedOut) {
      return checkedOut.failure.outcome === 'error' ? checkedOut.failure : { outcome: 'replaced' };
    }
    if (checkedOut.data.head !== amended.head || checkedOut.data.branchRef !== expectedBranchRef) {
      return { outcome: 'replaced' };
    }
    const mergeState = await this.laneCommitMergeState(executor, worktreePath);
    if (mergeState !== null) {
      return mergeState.outcome === 'error' ? mergeState : { outcome: 'replaced' };
    }
    const written = await this.laneCommitWrite(
      executor, worktreePath, amended.tree, publishedHead, rebuiltCommitMessage(attemptId),
    );
    if ('failure' in written) {
      return { outcome: 'error', reason: 'git commit-tree failed' };
    }
    const swapped = await this.laneCommitRefSwap(
      executor, worktreePath, expectedBranchRef, written.data, amended.head, attemptId,
    );
    return swapped.outcome === 'committed'
      ? { outcome: 'rebuilt', headCommit: swapped.headCommit }
      : { outcome: 'replaced' };
  }

  async cleanCommitMessages(request: CleanCommitMessagesRequest): Promise<CleanCommitMessagesResult> {
    const { worktreePath, sinceCommit } = request;
    if (worktreeRootRefusal(worktreePath) !== null || !COMMIT_HEAD_PATTERN.test(sinceCommit)) {
      return { outcome: 'error' };
    }
    try {
      const executor = this.executorFor(request.recordedHost);
      const git = async (args: readonly string[]): Promise<string> => {
        const run = await executor.run(ancestryGitArgv(worktreePath, args), { timeoutMs: GIT_TIMEOUT_MS });
        if (run.exitCode !== 0 || run.error !== undefined) {
          throw new Error('git ' + args[0] + ' failed');
        }
        return run.stdout;
      };
      // Newest first, `<commit> <parent>...`.
      const limit = '--max-count=' + String(CLEANED_COMMITS_MAX + 1);
      const listed = (await git(['rev-list', '--topo-order', '--parents', limit, 'HEAD', '^' + sinceCommit])).trim();
      const commits = listed === '' ? [] : listed.split('\n').map((line) => line.split(' '));
      const raws: string[] = [];
      for (const [commit] of commits) {
        raws.push(await git(['cat-file', 'commit', commit!]));
      }
      if (!raws.some(carriesUnwantedLine)) {
        return { outcome: 'clean' };
      }
      if (commits.length > CLEANED_COMMITS_MAX) {
        return { outcome: 'left', reason: 'too-many-commits' };
      }
      if (commits.some((ids, index) => ids.length !== 2 || ids[1] !== (commits[index + 1]?.[0] ?? sinceCommit))) {
        return { outcome: 'left', reason: 'not-linear' };
      }
      const head = commits[0]![0]!;
      const unpushed = await git(['rev-list', '--count', head, '^' + sinceCommit, '--not', '--remotes']);
      if (unpushed.trim() !== String(commits.length)) {
        return { outcome: 'left', reason: 'already-pushed' };
      }
      return await this.writeCleanedCommits(executor, request, commits.map(([commit]) => commit!), raws);
    } catch {
      return { outcome: 'error' };
    }
  }

  /** The write half of `cleanCommitMessages`: `commits` and their raw objects, newest first. */
  private async writeCleanedCommits(
    executor: CommandExecutorPort,
    request: CleanCommitMessagesRequest,
    commits: readonly string[],
    raws: readonly string[],
  ): Promise<CleanCommitMessagesResult> {
    const { worktreePath, sinceCommit } = request;
    const head = commits[0]!;
    if ((await this.lacksOwnGitFolder(executor, request)) ||
      (await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS)).outcome !== 'trusted') {
      return { outcome: 'error' };
    }
    const checkedOut = await this.laneCommitHeadAndBranch(executor, worktreePath);
    if ('failure' in checkedOut || (await this.laneCommitMergeState(executor, worktreePath)) !== null) {
      return { outcome: 'left', reason: 'worktree-busy' };
    }
    if (checkedOut.data.head !== head) {
      return { outcome: 'left', reason: 'head-moved' };
    }
    // Every object is made before the first one is written; its id proves that it was read and written byte for byte.
    const cleaned: { readonly id: string; readonly raw: string }[] = [];
    let parent = sinceCommit;
    for (let index = commits.length - 1; index >= 0; index -= 1) {
      const raw = cleanedCommitObject(raws[index]!, commits[index + 1] ?? sinceCommit, parent);
      if (raw === null || commitObjectId(raws[index]!, head) !== commits[index]) {
        return { outcome: 'left', reason: 'message-fixed' };
      }
      parent = commitObjectId(raw, head);
      cleaned.push({ id: parent, raw });
    }
    for (const { id, raw } of cleaned) {
      const written = await this.runCommitGit(executor, worktreePath, ['hash-object', '-t', 'commit', '-w', '--stdin'], raw);
      if (!written.ok || written.stdout.trim() !== id) {
        return { outcome: 'error' };
      }
    }
    const trees = await this.runCommitGit(executor, worktreePath, ['rev-parse', head + '^{tree}', parent + '^{tree}']);
    const [oldTree, newTree] = trees.ok ? trees.stdout.trim().split('\n') : [];
    if (oldTree === undefined || oldTree !== newTree) {
      return { outcome: 'error' };
    }
    const swapped = await this.runCommitGit(
      executor, worktreePath, ['update-ref', '-m', 'fleet clean commit messages', checkedOut.data.branchRef, parent, head],
    );
    return swapped.ok ? { outcome: 'cleaned', headCommit: parent } : { outcome: 'left', reason: 'head-moved' };
  }

  /** Existence of one absolute path in the worktree's filesystem. */
  private async pathExists(
    worktreePath: string,
    targetPath: string,
    executor: CommandExecutorPort,
  ): Promise<boolean> {
    const result = await executor.run(['test', '-e', targetPath], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new Error(
        `Unable to probe ${targetPath}: exit ${String(result.exitCode)}` +
          (result.error !== undefined ? `: ${result.error}` : ''),
      );
    }
    return result.exitCode === 0;
  }

  async readWorktreeFile(
    worktreePath: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    // Containment lives in the shared adapter helper: the worktree must be
    // an absolute path that is not the filesystem root, an absolute candidate
    // is accepted only when it lies inside the worktree itself, and the
    // relative form must pass the domain check — all before any command.
    const targetPath = resolveWorktreeTarget(worktreePath, relativePath);
    const executor = this.executorFor(recordedHost);
    const result = await executor.run(['cat', targetPath], { timeoutMs: CAT_TIMEOUT_MS });
    // A null exit code (spawn failure, timeout) is a failed read, not an
    // absent file; only exit 1 and friends mean "no such file".
    if (result.exitCode === null) {
      throw new Error(
        `Unable to read ${targetPath}` + (result.error !== undefined ? `: ${result.error}` : ''),
      );
    }
    return result.exitCode === 0 ? result.stdout : null;
  }

  /**
   * One commit command in the worktree with the commit hardening: no hooks,
   * no signing, no fsmonitor. `ok: false` when the command failed or never
   * reported an exit code, with a fixed reason that never carries stderr or
   * a path.
   */
  private async runCommitGit(
    executor: CommandExecutorPort,
    worktreePath: string,
    args: readonly string[],
    input?: string,
  ): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
    const result = await executor.run(pinnedLocalGitArgv(worktreePath, [...COMMIT_GIT_CONFIG, ...args]), {
      timeoutMs: GIT_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
    if (result.exitCode !== 0 || result.error !== undefined) {
      return { ok: false, reason: 'git ' + args[0] + ' failed' };
    }
    return { ok: true, stdout: result.stdout };
  }

  /**
   * Stage the whole checked change set, write the staged tree and read
   * HEAD's tree. The one shared HEAD-tree comparison for both of its uses:
   * the nothing-to-commit check on the main path and the ownership proof of
   * the already-committed path.
   */
  private async stageAndCompareWithHeadTree(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<{ ok: true; tree: string; headTree: string } | { ok: false; reason: string }> {
    // Stage the whole checked change set. Ignored files are never staged.
    const addRun = await this.runCommitGit(executor, worktreePath, ['add', '-A', '--', '.']);
    if (!addRun.ok) return { ok: false, reason: addRun.reason };
    const treeRun = await this.runCommitGit(executor, worktreePath, ['write-tree']);
    if (!treeRun.ok) return { ok: false, reason: treeRun.reason };
    const headTreeRun = await this.runCommitGit(executor, worktreePath, ['rev-parse', '--verify', 'HEAD^{tree}']);
    if (!headTreeRun.ok) return { ok: false, reason: headTreeRun.reason };
    return { ok: true, tree: treeRun.stdout.trim(), headTree: headTreeRun.stdout.trim() };
  }

  /**
   * Step 2 of `commitLaneOutput`: the commit runs on the recorded host's
   * executor when there is one.
   */
  private laneCommitExecutor(request: CommitLaneOutputRequest): LaneCommitStep<CommandExecutorPort> {
    try {
      return { data: this.executorFor(request.recordedHost) };
    } catch {
      return { failure: { outcome: 'error', reason: 'worktree host could not be resolved' } };
    }
  }

  /**
   * Steps 3–4 of `commitLaneOutput`: read HEAD, then the checked-out
   * branch, refusing a detached head.
   */
  private async laneCommitHeadAndBranch(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<LaneCommitStep<{ head: string; branchRef: string }>> {
    // 3. Read HEAD.
    const headRun = await this.runCommitGit(executor, worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!headRun.ok) return { failure: { outcome: 'error', reason: headRun.reason } };
    const head = headRun.stdout.trim();

    // 4. The checked-out branch, else a detached head is refused.
    const branchRun = await this.runCommitGit(executor, worktreePath, ['symbolic-ref', '-q', 'HEAD']);
    if (!branchRun.ok) return { failure: { outcome: 'refused', reason: 'detached-head' } };
    const branchRef = branchRun.stdout.trim();
    if (branchRef.startsWith('refs/heads/') !== true) {
      return { failure: { outcome: 'refused', reason: 'detached-head' } };
    }
    return { data: { head, branchRef } };
  }

  /**
   * Steps 6–7b of `commitLaneOutput`: stage the change set, write the
   * staged tree and compare it with HEAD's tree (the shared comparison
   * helper), then re-check the tree that is actually about to be committed
   * against the allowed-path prefixes.
   */
  private async laneCommitStagedTree(
    executor: CommandExecutorPort,
    worktreePath: string,
    expectedHead: string,
    allowedPathPrefixes: readonly string[],
    verifyStagedContent?: CommitLaneOutputRequest['verifyStagedContent'],
  ): Promise<LaneCommitStep<{ tree: string }>> {
    // 6–7. Stage the change set, write the staged tree and compare it with
    // HEAD's tree (the shared comparison helper).
    const stagedTree = await this.stageAndCompareWithHeadTree(executor, worktreePath);
    if (!stagedTree.ok) return { failure: { outcome: 'error', reason: stagedTree.reason } };
    const tree = stagedTree.tree;
    if (tree === stagedTree.headTree) {
      return { failure: { outcome: 'nothing-to-commit' } };
    }

    // 7b. The diff check ran before staging; re-check the tree that is
    // actually about to be committed, so a file written between the check
    // and `add -A` is refused here. Nothing is committed and no ref moves;
    // the staged index is left as it is (no reset).
    const diffTreeRun = await this.runCommitGit(
      executor,
      worktreePath,
      ['diff-tree', '-r', '--no-renames', '-z', expectedHead, tree],
    );
    if (!diffTreeRun.ok) return { failure: { outcome: 'error', reason: diffTreeRun.reason } };
    if (stagedTreeOutsideAllowedPaths(diffTreeRun.stdout, allowedPathPrefixes)) {
      return { failure: { outcome: 'refused', reason: 'outside-allowed-paths' } };
    }

    // 7c. SN1: the paths passed; the staged CONTENT is scanned for secrets
    // too, so a secret written between the diff check and staging is never
    // committed. Nothing is committed and no ref moves.
    if (verifyStagedContent !== undefined) {
      let verdict: 'clean' | 'findings' | 'error';
      try {
        verdict = await verifyStagedContent();
      } catch {
        verdict = 'error';
      }
      if (verdict === 'findings') {
        return { failure: { outcome: 'refused', reason: 'staged-content-findings' } };
      }
      if (verdict !== 'clean') {
        return { failure: { outcome: 'error', reason: 'the staged content re-scan could not run' } };
      }
    }
    return { data: { tree } };
  }

  /**
   * SN1: refuse while `MERGE_HEAD`, `REBASE_HEAD` or `CHERRY_PICK_HEAD`
   * exists (exit 0 of `rev-parse --verify -q`; exit 1 is absent; anything
   * else is an error). `null` means none exists.
   */
  private async laneCommitMergeState(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<CommitLaneOutputResult | null> {
    for (const ref of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      const probe = await executor.run(
        pinnedLocalGitArgv(worktreePath, [...COMMIT_GIT_CONFIG, 'rev-parse', '--verify', '-q', ref]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (probe.error !== undefined || probe.exitCode === null) {
        return { outcome: 'error', reason: 'git rev-parse failed' };
      }
      if (probe.exitCode === 0) {
        return { outcome: 'refused', reason: 'merge-state-present' };
      }
      if (probe.exitCode !== 1) {
        return { outcome: 'error', reason: 'git rev-parse failed' };
      }
    }
    return null;
  }

  /**
   * Step 8 of `commitLaneOutput`: write the commit — the dispatch head is
   * the only parent.
   */
  private async laneCommitWrite(
    executor: CommandExecutorPort,
    worktreePath: string,
    tree: string,
    expectedHead: string,
    commitMessage: string,
  ): Promise<LaneCommitStep<string>> {
    const commitRun = await this.runCommitGit(
      executor,
      worktreePath,
      ['commit-tree', tree, '-p', expectedHead, '--no-gpg-sign', '-m', commitMessage],
    );
    if (!commitRun.ok) return { failure: { outcome: 'error', reason: commitRun.reason } };
    const commit = commitRun.stdout.trim();
    if (COMMIT_HEAD_PATTERN.test(commit) !== true) {
      return { failure: { outcome: 'error', reason: 'git commit-tree failed' } };
    }
    return { data: commit };
  }

  /**
   * Step 9 of `commitLaneOutput`: move the branch by compare-and-swap —
   * git refuses when the branch moved since `expectedHead`, and then
   * nothing was moved.
   */
  private async laneCommitRefSwap(
    executor: CommandExecutorPort,
    worktreePath: string,
    branchRef: string,
    commit: string,
    expectedHead: string,
    attemptId: string,
  ): Promise<CommitLaneOutputResult> {
    const updateRun = await this.runCommitGit(
      executor,
      worktreePath,
      ['update-ref', '-m', 'fleet edit-only commit ' + attemptId, branchRef, commit, expectedHead],
    );
    if (!updateRun.ok) return { outcome: 'refused', reason: 'ref-moved' };

    // 10. Done.
    return { outcome: 'committed', headCommit: commit, branchRef };
  }

  async commitLaneOutput(request: CommitLaneOutputRequest): Promise<CommitLaneOutputResult> {
    // 1. Validate before any command runs.
    if (commitRequestIsInvalid(request)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The commit runs on the recorded host's executor when there is one.
    const executorStep = this.laneCommitExecutor(request);
    if ('failure' in executorStep) return executorStep.failure;
    const executor = executorStep.data;

    const { worktreePath } = request;

    // 2b. Read the clone's own configuration before any staging or commit.
    const configCheck = await checkCloneConfigTrusted(executor, worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome === 'refused') {
      return { outcome: 'error', reason: 'worktree configuration is untrusted' };
    }
    if (configCheck.outcome === 'unknown') {
      return { outcome: 'error', reason: 'worktree configuration could not be read' };
    }
    try {
      if (await this.lacksOwnGitFolder(executor, request)) {
        return { outcome: 'error', reason: 'the lane has no git folder of its own' };
      }
    } catch {
      return { outcome: 'error', reason: 'the attempt records could not be read' };
    }

    // 3–4. Read HEAD and the checked-out branch.
    const headAndBranch = await this.laneCommitHeadAndBranch(executor, worktreePath);
    if ('failure' in headAndBranch) return headAndBranch.failure;
    const { head, branchRef } = headAndBranch.data;

    // 5. HEAD must be the dispatch head; a crash after the commit reads as
    // already-committed instead of a head-moved refusal (the ownership
    // proof lives in `alreadyCommittedOutcome`).
    if (head !== request.expectedHead) {
      return this.alreadyCommittedOutcome(executor, request, worktreePath, head, branchRef);
    }

    // 5b. SN1: a merge, rebase or cherry-pick in progress is never staged
    // or committed over.
    const mergeState = await this.laneCommitMergeState(executor, worktreePath);
    if (mergeState !== null) return mergeState;

    // 6–7b. Stage the change set, compare the staged tree with HEAD's tree
    // and re-check the allowed-path prefixes on the committed tree.
    const stagedTree = await this.laneCommitStagedTree(
      executor,
      worktreePath,
      request.expectedHead,
      request.allowedPathPrefixes,
      request.verifyStagedContent,
    );
    if ('failure' in stagedTree) return stagedTree.failure;

    // 8. Write the commit: the dispatch head is the only parent.
    const commitStep = await this.laneCommitWrite(
      executor,
      worktreePath,
      stagedTree.data.tree,
      request.expectedHead,
      editOnlyCommitMessage(request.attemptId, request.implementerModel),
    );
    if ('failure' in commitStep) return commitStep.failure;

    // 9–10. Move the branch by compare-and-swap, then report the commit.
    return this.laneCommitRefSwap(
      executor,
      worktreePath,
      branchRef,
      commitStep.data,
      request.expectedHead,
      request.attemptId,
    );
  }

  /**
   * The already-committed path: HEAD moved past `expectedHead` and the
   * commit must be proven to be this adapter's — the dispatch head as the
   * only parent, this adapter's exact message, and a worktree holding
   * nothing beyond that commit. A foreign commit carrying the trailer never
   * passes.
   */
  private async alreadyCommittedOutcome(
    executor: CommandExecutorPort,
    request: CommitLaneOutputRequest,
    worktreePath: string,
    head: string,
    branchRef: string,
  ): Promise<CommitLaneOutputResult> {
    const parentsRun = await this.runCommitGit(executor, worktreePath, ['show', '-s', '--format=%P', 'HEAD']);
    if (!parentsRun.ok) return { outcome: 'error', reason: parentsRun.reason };
    const parents = parentsRun.stdout.trim();
    if (parents !== request.expectedHead) {
      return { outcome: 'refused', reason: 'head-moved' };
    }
    const messageRun = await this.runCommitGit(executor, worktreePath, ['show', '-s', '--format=%B', 'HEAD']);
    if (!messageRun.ok) return { outcome: 'error', reason: messageRun.reason };
    const expectedMessage = editOnlyCommitMessage(request.attemptId, request.implementerModel);
    // Trailing whitespace only: a leading newline or space is an agent-written body.
    if (messageRun.stdout.replace(/\s+$/u, '') !== expectedMessage.replace(/\s+$/u, '')) {
      return { outcome: 'refused', reason: 'head-moved' };
    }
    const ownershipTree = await this.stageAndCompareWithHeadTree(executor, worktreePath);
    if (!ownershipTree.ok) return { outcome: 'error', reason: ownershipTree.reason };
    if (ownershipTree.tree !== ownershipTree.headTree) {
      return { outcome: 'refused', reason: 'head-moved' };
    }
    return { outcome: 'already-committed', headCommit: head, branchRef };
  }

  /**
   * K7-5a (K7-D7, "Start reserves first"): create the run's worktree at
   * exactly the path the capacity reserve chose, on a new branch at the
   * work order's base, in the project's clone, through the reserved host's
   * executor. One `worktree add` with no `--force`; a worktree already
   * prepared exactly this way reads as `already-prepared` so a retried
   * start is safe. It never removes, resets or checks out anything.
   */
  async prepareLaneWorktree(request: PrepareLaneWorktreeRequest): Promise<PrepareLaneWorktreeResult> {
    // 1. Validate before any command runs (no executor call on a bad request).
    if (prepareLaneWorktreeRequestIsValid(request) !== true) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The write runs on the reserved host's executor; an unresolvable
    //    host is a transport failure: the worktree may or may not exist.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return { outcome: 'unknown' };
    }

    const { clonePath, worktreePath, branch, baseCommit } = request;

    try {
      // 2b. The clone's own configuration is read (names only) before any
      //     other command; an untrusted key refuses, an unanswered read is unknown.
      const configCheck = await checkCloneConfigTrusted(
        executor,
        clonePath,
        GIT_TIMEOUT_MS,
        request.expectedRepository,
      );
      if (configCheck.outcome === 'refused') {
        return { outcome: 'refused', reason: configCheck.reason, keys: configCheck.keys };
      }
      if (configCheck.outcome === 'unknown') {
        return { outcome: 'unknown' };
      }

      // 3. Already there? A path that exists must be exactly what a prior
      //    start of this run would have made; anything else is refused.
      if (await this.pathExists(worktreePath, worktreePath, executor)) {
        return await this.alreadyPreparedOutcome(executor, clonePath, worktreePath, branch, baseCommit);
      }

      // 4. Branch taken elsewhere? (`--verify --quiet`: exit 1 means free.)
      const branchRun = await executor.run(
        pinnedLocalGitArgv(clonePath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (branchRun.exitCode === null || branchRun.error !== undefined) {
        return { outcome: 'unknown' };
      }
      if (branchRun.exitCode === 0) {
        return { outcome: 'refused', reason: 'branch-exists-other' };
      }
      if (branchRun.exitCode !== 1) {
        return { outcome: 'refused', reason: 'git-refused' };
      }

      // 5. Ensure the base commit exists in the clone before creating a
      //    worktree on it. A clone that has never fetched the base refuses
      //    `worktree add`; fetch the default remote (`origin`) — never a
      //    caller-supplied ref — and check again. A null exit or an error
      //    on either command is `unknown`, as in step 6.
      const catFileRun = await executor.run(
        pinnedLocalGitArgv(clonePath, ['cat-file', '-e', `${baseCommit}^{commit}`]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (catFileRun.exitCode === null || catFileRun.error !== undefined) {
        return { outcome: 'unknown' };
      }
      if (catFileRun.exitCode !== 0) {
        const fetchRun = await executor.run(
          pinnedRemoteGitArgv(clonePath, 'fetch', ['--quiet', 'origin']),
          { timeoutMs: GIT_FETCH_TIMEOUT_MS },
        );
        if (fetchRun.exitCode === null || fetchRun.error !== undefined) {
          return { outcome: 'unknown' };
        }
        const catFileAfterFetchRun = await executor.run(
          pinnedLocalGitArgv(clonePath, ['cat-file', '-e', `${baseCommit}^{commit}`]),
          { timeoutMs: GIT_TIMEOUT_MS },
        );
        if (catFileAfterFetchRun.exitCode === null || catFileAfterFetchRun.error !== undefined) {
          return { outcome: 'unknown' };
        }
        if (catFileAfterFetchRun.exitCode !== 0) {
          return { outcome: 'refused', reason: 'git-refused' };
        }
      }

      // 6. Create: one call, no `--force`. A non-zero exit refuses; a thrown
      //    or unanswered command is `unknown` — the worktree may or may not exist.
      const addRun = await executor.run(
        pinnedLocalGitArgv(clonePath, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (addRun.exitCode === null || addRun.error !== undefined) {
        return { outcome: 'unknown' };
      }
      return addRun.exitCode === 0
        ? { outcome: 'prepared' }
        : { outcome: 'refused', reason: 'git-refused' };
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /** Checkout step: the local branch tip must name `expectedHead` exactly. */
  private async checkoutBranchTip(
    executor: CommandExecutorPort,
    clonePath: string,
    branch: string,
    expectedHead: string,
  ): Promise<'ok' | 'head-mismatch' | 'unknown'> {
    const run = await runRemovalGitRead(executor, clonePath, [
      'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`,
    ]);
    if (!isCheckoutAnswered(run)) {
      return 'unknown';
    }
    if (run.exitCode !== 0) {
      return 'head-mismatch';
    }
    return this.checkoutHeadLine(run.stdout, expectedHead);
  }

  /** Whether one `rev-parse` answer names `expectedHead`; anything but one commit line is unknown. */
  private checkoutHeadLine(stdout: string, expectedHead: string): 'ok' | 'head-mismatch' | 'unknown' {
    if (!CHECKOUT_HEAD_LINE.test(stdout)) {
      return 'unknown';
    }
    return stdout === `${expectedHead}\n` ? 'ok' : 'head-mismatch';
  }

  /** Checkout step: the clone's listed worktrees, or null when unreadable. */
  private async checkoutWorktreeList(
    executor: CommandExecutorPort,
    clonePath: string,
  ): Promise<ListedWorktreeEntry[] | null> {
    const run = await runRemovalGitRead(executor, clonePath, ['worktree', 'list', '--porcelain']);
    if (!isCheckoutAnswered(run) || run.exitCode !== 0) {
      return null;
    }
    // Git ends every entry with an empty line, so a listing cut short does not parse.
    const complete = run.stdout.endsWith('\n\n')
      && run.stdout.slice(0, -2).split('\n\n').every((entry) => CHECKOUT_LISTED_ENTRY.test(entry));
    return complete ? parseWorktreeList(run.stdout) : null;
  }

  /** Checkout step: one hardened porcelain status read of `worktreePath`. */
  private async checkoutCleanStatus(
    executor: CommandExecutorPort,
    worktreePath: string,
    allowLaneUntracked: boolean,
  ): Promise<'clean' | 'dirty' | 'unknown'> {
    const run = await runRemovalGitRead(executor, worktreePath, [
      'status', '--porcelain', '--untracked-files=all', STATUS_NESTED_GIT_ARG,
    ]);
    return isCheckoutAnswered(run) && run.exitCode === 0
      ? parseCheckoutStatus(run.stdout, allowLaneUntracked)
      : 'unknown';
  }

  /** Checkout step: `done` when the worktree stands at `expectedHead` with a clean status. */
  private async checkoutStateOutcome(
    executor: CommandExecutorPort,
    worktreePath: string,
    expectedHead: string,
    done: 'prepared' | 'already-prepared',
  ): Promise<CheckoutExistingBranchWorktreeResult> {
    const headRun = await runRemovalGitRead(executor, worktreePath, ['rev-parse', 'HEAD']);
    if (!isCheckoutAnswered(headRun) || headRun.exitCode !== 0) {
      return { outcome: 'unknown' };
    }
    const head = this.checkoutHeadLine(headRun.stdout, expectedHead);
    if (head !== 'ok') {
      return head === 'unknown' ? { outcome: 'unknown' } : { outcome: 'refused', reason: 'head-mismatch' };
    }
    const status = await this.checkoutCleanStatus(executor, worktreePath, done === 'already-prepared');
    if (status === 'unknown') {
      return { outcome: 'unknown' };
    }
    return status === 'dirty' ? { outcome: 'refused', reason: 'worktree-dirty' } : { outcome: done };
  }

  /**
   * Checkout step: what already stands at the requested path. Null when the
   * path is free: no listed worktree, no file or folder, and no symlink, not
   * even one that points at nothing.
   */
  private async checkoutExistingPathOutcome(
    executor: CommandExecutorPort,
    listed: readonly ListedWorktreeEntry[],
    location: CheckoutLocation,
    request: CheckoutExistingBranchWorktreeRequest,
  ): Promise<CheckoutExistingBranchWorktreeResult | null> {
    const { clonePath, worktreePath, branch, expectedHead } = request;
    if (location.target !== null && isAtOrBelowAny(location.target, [clonePath, location.clone])) {
      return { outcome: 'refused', reason: 'path-exists-other' };
    }
    const entry = listed.find((item) => item.path === worktreePath || item.path === location.requested);
    if (entry !== undefined) {
      // A listed path that now leads elsewhere (replaced by a symlink) is not that worktree.
      const leadsElsewhere = location.target !== null && location.target !== entry.path;
      return leadsElsewhere || entry.branch !== branch
        ? { outcome: 'refused', reason: 'path-exists-other' }
        : this.checkoutStateOutcome(executor, worktreePath, expectedHead, 'already-prepared');
    }
    for (const probe of ['-e', '-L']) {
      const run = await executor.run(['test', probe, worktreePath], { timeoutMs: PROBE_TIMEOUT_MS });
      if (!isCheckoutAnswered(run) || (run.exitCode !== 0 && run.exitCode !== 1)) {
        return { outcome: 'unknown' };
      }
      if (run.exitCode === 0) {
        return { outcome: 'refused', reason: 'path-exists-other' };
      }
    }
    return null;
  }

  /** Checkout step: refuse when any other listed worktree already holds `branch`. */
  private async checkoutBranchElsewhereOutcome(
    executor: CommandExecutorPort,
    listed: readonly ListedWorktreeEntry[],
    branch: string,
  ): Promise<CheckoutExistingBranchWorktreeResult | null> {
    const holder = listed.find((entry) => entry.branch === branch);
    if (holder === undefined) {
      return null;
    }
    const status = await this.checkoutCleanStatus(executor, holder.path, false);
    if (status === 'unknown') {
      return { outcome: 'unknown' };
    }
    return status === 'dirty'
      ? { outcome: 'refused', reason: 'worktree-dirty' }
      : { outcome: 'refused', reason: 'branch-checked-out' };
  }

  /**
   * Checkout step: the re-check after the add. Git follows a parent or target
   * that was swapped for a symlink after the checks, so the worktree may stand
   * elsewhere: that is unknown, never prepared, and nothing is removed.
   */
  private async checkoutPostAddOutcome(
    executor: CommandExecutorPort,
    worktreePath: string,
    expectedHead: string,
  ): Promise<CheckoutExistingBranchWorktreeResult> {
    const placed = await checkoutDirectory(executor, worktreePath);
    if (typeof placed === 'string' || placed.physical !== worktreePath) {
      return { outcome: 'unknown' };
    }
    return this.checkoutStateOutcome(executor, worktreePath, expectedHead, 'prepared');
  }

  /** Checkout step: the one `worktree add` write; null when it succeeded. */
  private async checkoutAddWorktree(
    executor: CommandExecutorPort,
    clonePath: string,
    worktreePath: string,
    branch: string,
  ): Promise<CheckoutExistingBranchWorktreeResult | null> {
    const run = await executor.run(
      pinnedLocalGitArgv(clonePath, ['-c', 'protocol.allow=never', 'worktree', 'add', worktreePath, branch]),
      { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES },
    );
    if (!isCheckoutAnswered(run)) {
      return { outcome: 'unknown' };
    }
    return run.exitCode === 0 ? null : { outcome: 'refused', reason: 'git-refused' };
  }

  /**
   * Check out an existing local `fleet/*` branch at an exact commit. The
   * request is snapshotted once through `snapshotPlainData(request,
   * types.isProxy)` and every git read goes through `runRemovalGitRead` with
   * bounded bytes and a wall-clock budget; an unparseable or unanswered read
   * is `unknown`, never clean or matching. The only write is one `git worktree
   * add` with no `-b`, no `--force`, no hooks, no fsmonitor and no network, and
   * only where the physical path is exactly the requested one.
   */
  async checkoutExistingBranchWorktree(
    request: CheckoutExistingBranchWorktreeRequest,
  ): Promise<CheckoutExistingBranchWorktreeResult> {
    const valid = snapshotCheckoutRequest(request);
    if (valid === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(valid.recordedHost);
    } catch {
      return { outcome: 'unknown' };
    }
    executor = snapshottingCommandExecutor(executor);
    const { clonePath, worktreePath, branch, expectedHead } = valid;
    try {
      const configCheck = await checkCloneConfigTrusted(executor, clonePath, GIT_TIMEOUT_MS);
      if (configCheck.outcome === 'refused') {
        return { outcome: 'refused', reason: configCheck.reason, keys: configCheck.keys };
      }
      if (configCheck.outcome === 'unknown') {
        return { outcome: 'unknown' };
      }
      const tip = await this.checkoutBranchTip(executor, clonePath, branch, expectedHead);
      if (tip !== 'ok') {
        return tip === 'unknown' ? { outcome: 'unknown' } : { outcome: 'refused', reason: 'head-mismatch' };
      }
      const listed = await this.checkoutWorktreeList(executor, clonePath);
      if (listed === null) {
        return { outcome: 'unknown' };
      }
      const location = await checkoutLocation(executor, clonePath, worktreePath);
      if (location === null) {
        return { outcome: 'unknown' };
      }
      const existing = await this.checkoutExistingPathOutcome(executor, listed, location, valid);
      if (existing !== null) {
        return existing;
      }
      const elsewhere = await this.checkoutBranchElsewhereOutcome(executor, listed, branch);
      if (elsewhere !== null) {
        return elsewhere;
      }
      // Nothing is written through a symlinked or missing parent, or into the clone or another worktree.
      if (location.requested !== worktreePath || isAtOrBelowAny(worktreePath, listed.map((entry) => entry.path))) {
        return { outcome: 'refused', reason: 'path-exists-other' };
      }
      const addFailure = await this.checkoutAddWorktree(executor, clonePath, worktreePath, branch);
      if (addFailure !== null) {
        return addFailure;
      }
      return this.checkoutPostAddOutcome(executor, worktreePath, expectedHead);
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /**
   * CB-D2 (CB2): resolve the tip of one lane run's base branch on the forge,
   * through the reserved host's executor. The only command is a hardened
   * `git ls-remote --exit-code origin refs/heads/<baseBranch>`; exit 2 is a
   * missing base; a resolved tip is the single listed 40-hex head of exactly
   * that ref. Nothing is fetched, no stderr reaches the result, and any
   * other answer is `unknown` — never a guess.
   */
  async resolveBaseTip(request: ResolveBaseTipRequest): Promise<ResolveBaseTipResult> {
    // 1. Validate before any command runs (no executor call on a bad request).
    if (
      !isAbsoluteNormalisedPath(request.clonePath) ||
      parseBaseBranch(request.baseBranch) === undefined
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The read runs on the reserved host's executor; an unresolvable host
    //    or a throw is unknown — nothing is known to have been read.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return { outcome: 'unknown' };
    }

    const ref = `refs/heads/${request.baseBranch}`;
    try {
      const configCheck = await checkCloneConfigTrusted(
        executor,
        request.clonePath,
        GIT_TIMEOUT_MS,
        request.expectedRepository,
      );
      if (configCheck.outcome === 'refused') {
        return { outcome: 'refused', reason: configCheck.reason, keys: configCheck.keys };
      }
      if (configCheck.outcome === 'unknown') {
        return { outcome: 'unknown' };
      }
      const run = await executor.run(
        pinnedRemoteGitArgv(request.clonePath, 'ls-remote', ['--exit-code', 'origin', ref]),
        { timeoutMs: GIT_FETCH_TIMEOUT_MS },
      );
      if (run.exitCode === null || run.error !== undefined) {
        return { outcome: 'unknown' };
      }
      if (run.exitCode === 2) {
        return { outcome: 'missing' };
      }
      if (run.exitCode !== 0) {
        return { outcome: 'unknown' };
      }
      // One line, one trailing newline stripped: `<40 lowercase hex><TAB>refs/heads/<baseBranch>`.
      const lines = run.stdout.replace(/\n$/, '').split('\n');
      if (lines.length !== 1) {
        return { outcome: 'unknown' };
      }
      const fields = lines[0]!.split('\t');
      if (fields.length !== 2) {
        return { outcome: 'unknown' };
      }
      const [tip, listedRef] = fields;
      if (tip === undefined || !BASE_COMMIT_PATTERN.test(tip) || listedRef !== ref) {
        return { outcome: 'unknown' };
      }
      return { outcome: 'resolved', tip };
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /** Fetch a pull request's merge commit into the clone and read what it adds to the head. */
  async readPullRequestMerge(request: ReadPullRequestMergeRequest): Promise<ReadPullRequestMergeResult> {
    try {
      return await readPullRequestMergeIn(this.executorFor(request.recordedHost), request);
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /** Read whether the branch conflicts with the forge's `main`, and where. */
  async readMainConflict(request: ReadMainConflictRequest): Promise<ReadMainConflictResult> {
    try {
      return await readMainConflictIn(this.executorFor(request.recordedHost), request);
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /**
   * BASE1b: refresh one lane branch from `origin/main` by replaying the lane's
   * own commits (`oldBaseCommit..head`, merges excluded) onto the fetched tip,
   * never a rebase and never a merge commit. The branch ref moves only at the
   * end, by compare-and-swap (`update-ref` with the old head); every earlier
   * failure restores the branch checkout. A head that already contains
   * `origin/main` is already refreshed (a replay after a crash), whatever
   * head the caller recorded. Every git
   * argv is explicit and pinned (no hooks, no signing); an unanswered command
   * is `unknown`, never a guess; no stderr reaches the result.
   */
  async refreshFromMain(request: RefreshFromMainRequest): Promise<RefreshFromMainResult> {
    const snap = snapshotRefreshFromMainRequest(request);
    if (snap === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const { worktreePath, oldBaseCommit } = snap;
    const expectedHead = snap.headCommit;
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap.recordedHost);
    } catch {
      return { outcome: 'unknown', reason: 'worktree host could not be resolved' };
    }
    const configRefusal = await refreshConfigRefusal(executor, worktreePath);
    if (configRefusal !== null) {
      return configRefusal;
    }
    // The clone holds what it received from a lane repository, and no step replaces that by a branch rebuilt on main.
    try {
      if ((await this.recordedFormOf(snap)) === 'own') {
        return { outcome: 'refused', reason: 'git-refused' };
      }
    } catch {
      return { outcome: 'unknown', reason: 'the attempt records could not be read' };
    }
    const git = async (
      args: readonly string[],
      remote = false,
    ): Promise<{ readonly exitCode: number; readonly stdout: string } | null> => {
      const argv = remote
        ? pinnedRemoteGitArgv(worktreePath, 'fetch', args)
        : pinnedLocalGitArgv(worktreePath, ['-c', 'commit.gpgSign=false', ...args]);
      const run = await executor.run(argv, { timeoutMs: remote ? GIT_FETCH_TIMEOUT_MS : GIT_TIMEOUT_MS });
      if (run.exitCode === null || run.error !== undefined) {
        return null;
      }
      return { exitCode: run.exitCode, stdout: run.stdout };
    };
    const unknown = (reason: string): RefreshFromMainResult => ({ outcome: 'unknown', reason });
    try {
      // 1. Preconditions: clean tree, no operation in progress, a checked-out branch, the expected head.
      const status = await git(['status', '--porcelain', STATUS_NESTED_GIT_ARG]);
      if (status === null) {
        return unknown('git status did not answer');
      }
      if (status.exitCode !== 0) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      if (status.stdout.trim() !== '') {
        return { outcome: 'refused', reason: 'dirty-worktree' };
      }
      const nested = await nestedRepositoryState(executor, worktreePath, GIT_TIMEOUT_MS);
      if (nested !== 'absent') {
        return nested === 'present'
          ? { outcome: 'refused', reason: 'git-refused' }
          : unknown('nested repositories could not be read');
      }
      for (const ref of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
        const probe = await git(['rev-parse', '--verify', '-q', ref]);
        if (probe === null) {
          return unknown('git rev-parse did not answer');
        }
        if (probe.exitCode === 0) {
          return { outcome: 'refused', reason: 'merge-state-present' };
        }
        if (probe.exitCode !== 1) {
          return { outcome: 'refused', reason: 'git-refused' };
        }
      }
      const symbolic = await git(['symbolic-ref', '-q', 'HEAD']);
      if (symbolic === null) {
        return unknown('git symbolic-ref did not answer');
      }
      const branchRef = symbolic.stdout.trim();
      if (symbolic.exitCode === 1 || (symbolic.exitCode === 0 && !branchRef.startsWith('refs/heads/'))) {
        return { outcome: 'refused', reason: 'detached-head' };
      }
      if (symbolic.exitCode !== 0) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      const branch = branchRef.slice('refs/heads/'.length);
      const headRun = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
      if (headRun === null) {
        return unknown('git rev-parse did not answer');
      }
      const oldHead = headRun.stdout.trim();
      if (headRun.exitCode !== 0 || !BASE_COMMIT_PATTERN.test(oldHead)) {
        return { outcome: 'refused', reason: 'git-refused' };
      }

      // 2. The new base: the fetched tip of origin/main.
      const fetched = await git(['--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], true);
      if (fetched === null) {
        return unknown('git fetch did not answer');
      }
      if (fetched.exitCode !== 0) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      const baseRun = await git(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
      if (baseRun === null) {
        return unknown('git rev-parse did not answer');
      }
      const newBase = baseRun.stdout.trim();
      if (baseRun.exitCode !== 0 || !BASE_COMMIT_PATTERN.test(newBase)) {
        return { outcome: 'refused', reason: 'git-refused' };
      }

      // 3. The branch tip must be the recorded lane head exactly. The one exception is crash
      // recovery: the run's own journalled refresh result names the new head and the tip equals it.
      if (expectedHead !== undefined && expectedHead !== oldHead) {
        if (snap.refreshedHeadCommit !== undefined && snap.refreshedHeadCommit === oldHead) {
          const onMain = await git(['merge-base', '--is-ancestor', newBase, oldHead]);
          if (onMain === null) {
            return unknown('git merge-base did not answer');
          }
          if (onMain.exitCode === 0) {
            return { outcome: 'refreshed', newBaseCommit: newBase, newHeadCommit: oldHead };
          }
        }
        return { outcome: 'refused', reason: 'head-moved' };
      }

      // 4. The lane's own commits, oldest first, merges excluded.
      const owns = await git(['merge-base', '--is-ancestor', oldBaseCommit, oldHead]);
      if (owns === null) {
        return unknown('git merge-base did not answer');
      }
      if (owns.exitCode !== 0) {
        return { outcome: 'refused', reason: owns.exitCode === 1 ? 'head-moved' : 'git-refused' };
      }
      const listed = await git(['rev-list', '--reverse', '--no-merges', `${oldBaseCommit}..${oldHead}`]);
      if (listed === null) {
        return unknown('git rev-list did not answer');
      }
      const commits = listed.stdout.split('\n').filter((line) => line !== '');
      if (listed.exitCode !== 0 || commits.some((commit) => !BASE_COMMIT_PATTERN.test(commit))) {
        return { outcome: 'refused', reason: 'git-refused' };
      }

      // 5. Replay on a detached checkout of the new base; the branch ref is untouched until the end.
      const detached = await git(['checkout', '--quiet', '--detach', newBase]);
      if (detached === null) {
        return unknown('git checkout did not answer');
      }
      if (detached.exitCode !== 0) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      // Back on the branch; one retry, and the answer says whether HEAD is attached again.
      const restore = async (): Promise<boolean> => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const back = await git(['checkout', '--quiet', branch, '--']);
          if (back !== null && back.exitCode === 0) {
            return true;
          }
        }
        return false;
      };
      const detachedUnknown = (): RefreshFromMainResult => unknown('branch checkout did not complete');
      // Resolve a barrel-only replay conflict by running sync, never by choosing a side. Every
      // conflicted barrel must carry the generated header on both sides; sync may change nothing
      // but those barrels; only those barrels are staged. Any failure restores the pre-sync state
      // and returns false, leaving the pick for the caller to abort.
      const hasGeneratedHeader = (firstLine: string): boolean => {
        const describedPrefix = GENERATED_BARREL_HEADER + ' \u2014 ';
        return (
          firstLine === GENERATED_BARREL_HEADER ||
          (firstLine.startsWith(describedPrefix) && firstLine.slice(describedPrefix.length).trim() !== '')
        );
      };
      const statusLines = async (): Promise<Set<string> | null> => {
        const run = await git(['status', '--porcelain', '-z', '--untracked-files=all', STATUS_NESTED_GIT_ARG]);
        const nested = await nestedRepositoryState(executor, worktreePath, GIT_TIMEOUT_MS);
        return run === null || run.exitCode !== 0 || nested !== 'absent' ? null : new Set(run.stdout.split('\0').filter((line) => line !== ''));
      };
      // Both sides of every conflicted barrel must carry the generated header (exact marker, or the marker
      // followed by a non-empty hexagen descriptive suffix).
      const barrelsAreGenerated = async (barrels: readonly string[]): Promise<boolean> => {
        for (const barrel of barrels) {
          for (const stage of [':2:', ':3:']) {
            const shown = await git(['show', stage + barrel]);
            if (shown === null || shown.exitCode !== 0 || !hasGeneratedHeader(shown.stdout.split('\n')[0] ?? '')) {
              return false;
            }
          }
        }
        return true;
      };
      // Stage only the barrels and continue (or skip an emptied) pick; false when any step refuses.
      const stageAndContinue = async (barrels: readonly string[]): Promise<boolean> => {
        const markers = await git(['grep', '--no-index', '-q', '-e', '^<<<<<<< ', '-e', '^>>>>>>> ', '--', ...barrels]);
        if (markers === null || markers.exitCode !== 1) {
          return false;
        }
        const added = await git(['add', '--', ...barrels]);
        if (added === null || added.exitCode !== 0) {
          return false;
        }
        const remaining = await git(['diff', '--name-only', '--diff-filter=U']);
        if (remaining === null || remaining.exitCode !== 0 || remaining.stdout.trim() !== '') {
          return false;
        }
        const nothing = await git(['diff', '--cached', '--quiet']);
        if (nothing === null) {
          return false;
        }
        const continued = await git(
          nothing.exitCode === 0 ? ['cherry-pick', '--skip'] : ['-c', 'core.editor=true', 'cherry-pick', '--continue'],
        );
        return continued !== null && continued.exitCode === 0;
      };
      // Undo what sync wrote outside the pick: untracked residue is removed, tracked edits restored.
      const undoStray = async (stray: readonly string[]): Promise<void> => {
        for (const line of stray) {
          const file = line.slice(3);
          if (file === '' || file.startsWith('/') || file.split('/').includes('..')) {
            continue;
          }
          await git(line.startsWith('??') ? ['clean', '-f', '-q', '--', file] : ['checkout', '--', file]);
        }
      };
      // Join the conflicted lists when both sides only added lines; no program of the branch runs for it. A list that
      // cannot be written is put back as a conflict, so that the pick can be aborted.
      const joinBarrels = async (barrels: readonly string[]): Promise<boolean> => {
        // A command that cannot run counts as failed, so the caller still aborts the pick and restores the branch.
        const attempt = (args: readonly string[]): ReturnType<typeof git> => git(args).catch(() => null);
        const joined: { barrel: string; text: string }[] = [];
        for (const barrel of barrels) {
          // The joined list is written as a plain file, so a side with another mode stays a conflict.
          const staged = await attempt(['ls-files', '--stage', '-z', '--', barrel]);
          const entries = staged?.exitCode === 0 ? staged.stdout.split('\0').filter((entry) => entry !== '') : [];
          if (entries.length !== 3 || !entries.every((entry) => entry.startsWith('100644 '))) {
            return false;
          }
          const sides: string[] = [];
          for (const stage of [':1:', ':2:', ':3:']) {
            const shown = await attempt(['show', stage + barrel]);
            if (shown === null || shown.exitCode !== 0) {
              return false;
            }
            sides.push(shown.stdout);
          }
          const text = joinExportLists(sides[0]!, sides[1]!, sides[2]!);
          if (text === null) {
            return false;
          }
          joined.push({ barrel, text });
        }
        for (const { barrel, text } of joined) {
          let hashed: { exitCode: number | null; stdout: string; error?: string };
          try {
            hashed = await executor.run(pinnedLocalGitArgv(worktreePath, ['hash-object', '-w', '--stdin']), {
              input: text,
              timeoutMs: GIT_TIMEOUT_MS,
            });
          } catch {
            return false;
          }
          const blob = hashed.stdout.trim();
          if (hashed.exitCode !== 0 || hashed.error !== undefined || !BASE_COMMIT_PATTERN.test(blob)) {
            return false;
          }
          const indexed = await attempt(['update-index', '--cacheinfo', '100644,' + blob + ',' + barrel]);
          if (indexed === null || indexed.exitCode !== 0) {
            await attempt(['checkout', '--merge', '--', ...barrels]);
            return false;
          }
          const checked = await attempt(['checkout-index', '-f', '--', barrel]);
          if (checked === null || checked.exitCode !== 0) {
            await attempt(['checkout', '--merge', '--', ...barrels]);
            return false;
          }
        }
        return stageAndContinue(barrels).catch(() => false);
      };
      const regenerateBarrels = async (barrels: readonly string[]): Promise<boolean> => {
        if (!(await barrelsAreGenerated(barrels))) {
          return false;
        }
        const before = await statusLines();
        if (before === null) {
          return false;
        }
        const argv = [
          'sh',
          '-c',
          'cd -- "$1" && shift && exec "$@"',
          'fleet-barrel-sync',
          worktreePath,
          ...(this.options?.barrelRegenerationArgv ?? DEFAULT_BARREL_REGENERATION_ARGV),
        ];
        const regenerated = await executor.run(argv, { cwd: worktreePath, timeoutMs: BARREL_REGENERATION_TIMEOUT_MS });
        const after = await statusLines();
        const barrelSet = new Set(barrels);
        // Every path whose status line is new or different, other than a conflicted barrel, is residue.
        const stray = after === null ? [] : [...after].filter((line) => !before.has(line) && !barrelSet.has(line.slice(3)));
        const ranClean = regenerated.exitCode === 0 && regenerated.error === undefined && after !== null && stray.length === 0;
        if (ranClean && (await stageAndContinue(barrels))) {
          return true;
        }
        await undoStray(stray);
        return false;
      };
      for (const commit of commits) {
        const picked = await git(['cherry-pick', commit]);
        if (picked === null) {
          await git(['cherry-pick', '--abort']);
          await restore();
          return unknown('git cherry-pick did not answer');
        }
        if (picked.exitCode === 0) {
          continue;
        }
        // A conflict on sync-generated barrels alone may be two concurrent export additions: join
        // their lists, or regenerate them from the folder instead of parking. Anything else stays a conflict.
        const barrelProbe = await git(['diff', '--name-only', '--diff-filter=U']);
        if (barrelProbe !== null && barrelProbe.exitCode === 0 && barrelProbe.stdout.trim() !== '') {
          const conflicted = barrelProbe.stdout.split('\n').filter((line) => line !== '');
          if (conflicted.every((file) => isSyncGeneratedBarrelPath(file)) && ((await joinBarrels(conflicted)) || (await regenerateBarrels(conflicted)))) {
            continue;
          }
        }
        const unmerged = await git(['diff', '--name-only', '--diff-filter=U']);
        const staged = await git(['diff', '--cached', '--quiet']);
        const aborted = await git(['cherry-pick', '--abort']);
        if (unmerged === null || staged === null || aborted === null) {
          await restore();
          return unknown('git cherry-pick did not answer');
        }
        if (unmerged.exitCode !== 0 || aborted.exitCode !== 0) {
          return (await restore()) ? { outcome: 'refused', reason: 'git-refused' } : detachedUnknown();
        }
        if (unmerged.stdout.trim() !== '') {
          return (await restore()) ? { outcome: 'conflict' } : detachedUnknown();
        }
        if (staged.exitCode === 0) {
          // An empty pick (the change is already in main): skip it, never a conflict.
          continue;
        }
        // Anything else (a missing committer identity, a refused hook): refused, not a conflict.
        return (await restore()) ? { outcome: 'refused', reason: 'git-refused' } : detachedUnknown();
      }
      const newHeadRun = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
      const newHead = newHeadRun === null ? '' : newHeadRun.stdout.trim();
      if (newHeadRun === null || newHeadRun.exitCode !== 0 || !BASE_COMMIT_PATTERN.test(newHead)) {
        if (!(await restore())) {
          return detachedUnknown();
        }
        return newHeadRun === null ? unknown('git rev-parse did not answer') : { outcome: 'refused', reason: 'git-refused' };
      }

      // 6. Move the branch by compare-and-swap, then check it out.
      const moved = await git(['update-ref', branchRef, newHead, oldHead]);
      if (moved === null || moved.exitCode !== 0) {
        if (!(await restore())) {
          return detachedUnknown();
        }
        return moved === null ? unknown('git update-ref did not answer') : { outcome: 'refused', reason: 'head-moved' };
      }
      if (!(await restore())) {
        // The branch moved but cannot be checked out: put the ref back (compare-and-swap) so a
        // resume finds the branch at the head it recorded, then try once more to attach HEAD.
        await git(['update-ref', branchRef, oldHead, newHead]);
        await restore();
        return detachedUnknown();
      }
      return { outcome: 'refreshed', newBaseCommit: newBase, newHeadCommit: newHead };
    } catch {
      return unknown('git command could not run');
    }
  }

  /**
   * GB3: preserve the worktree's uncommitted tracked edits as a patch file
   * outside it (`git diff --binary HEAD`). The worktree root and the patch
   * destination's parent are canonicalized on the recorded host, and a
   * destination that resolves inside the worktree (including through a symlink
   * alias), already exists or is a symlink is refused before anything is
   * written. The patch is written atomically via a fresh temp file and a
   * no-clobber rename, never through a link and never over an existing file.
   */
  async preserveWorktreeEdits(request: PreserveWorktreeEditsRequest): Promise<PreserveWorktreeEditsResult> {
    // 1. Validate before any command runs (no executor call on a bad request).
    if (worktreeRootRefusal(request.worktreePath) !== null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const patchPath = request.patchPath;
    const pathRefusal = patchPathRefusal(patchPath, request.worktreePath);
    if (pathRefusal !== null) {
      return { outcome: 'refused', reason: pathRefusal };
    }

    // 2. The write runs on the recorded host's executor; an unresolvable host
    //    is a transport failure, like the other workspace writes.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return { outcome: 'error', reason: 'worktree host could not be resolved' };
    }

    // 3. Canonicalize on the recorded host: a symlink alias of the destination's
    //    parent can place it inside the worktree even when the lexical path is
    //    outside, so the physical root and parent decide.
    const physicalRoot = await resolvePhysicalPath(executor, request.worktreePath, GIT_TIMEOUT_MS);
    const physicalParent = await resolvePhysicalPath(executor, path.dirname(patchPath), GIT_TIMEOUT_MS);
    if (physicalRoot === null || physicalParent === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const physicalPatchPath = path.join(physicalParent, path.basename(patchPath));
    if (physicalPatchPath === physicalRoot || physicalPatchPath.startsWith(`${physicalRoot}/`)) {
      return { outcome: 'refused', reason: 'patch-path-inside-worktree' };
    }

    // 4. Refuse an existing or symlink destination before any write; refused
    //    requests write nothing.
    const existsRun = await executor.run(['test', '-e', patchPath], { timeoutMs: PROBE_TIMEOUT_MS });
    const linkRun = await executor.run(['test', '-L', patchPath], { timeoutMs: PROBE_TIMEOUT_MS });
    if (existsRun.exitCode === 0 || linkRun.exitCode === 0) {
      // The reconcile reads destination-exists as a saved patch, so only a
      // regular, non-empty file may answer it.
      const regularRun = await executor.run(['test', '-f', patchPath], { timeoutMs: PROBE_TIMEOUT_MS });
      const nonEmptyRun = await executor.run(['test', '-s', patchPath], { timeoutMs: PROBE_TIMEOUT_MS });
      const savedPatch = linkRun.exitCode !== 0 && regularRun.exitCode === 0 && nonEmptyRun.exitCode === 0;
      return { outcome: 'refused', reason: savedPatch ? 'destination-exists' : 'git-refused' };
    }

    // 4a. The record says what the folder is; a lane of its own without its git folder in place gets no answer.
    let recordedForm: RecordedLaneForm;
    try {
      recordedForm = await this.recordedFormOf(request);
    } catch {
      return { outcome: 'error', reason: 'the attempt records could not be read' };
    }
    if (recordedForm === 'own' && !(await hasOwnGitFolder(executor, request.worktreePath, GIT_TIMEOUT_MS))) {
      return { outcome: 'refused', reason: 'git-refused' };
    }

    // 4b. Read the worktree's own configuration before any git command or temp file.
    const configCheck = await checkCloneConfigTrusted(executor, request.worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome === 'refused') {
      return { outcome: 'refused', reason: 'git-refused' };
    }
    if (configCheck.outcome === 'unknown') {
      return { outcome: 'error', reason: 'worktree configuration could not be read' };
    }

    // 5-6. Write the binary-safe diff directly via git into a fresh temp file,
    //      move it without clobbering, verify it against the worktree with
    //      `git apply --check -R`, and read the byte count.
    const writeOutcome = await writeAndVerifyPatch(executor, physicalParent, patchPath, request.worktreePath, recordedForm);
    if (writeOutcome !== 'preserved') {
      return { outcome: 'refused', reason: writeOutcome };
    }

    const wcRun = await executor.run(['wc', '-c', patchPath], { timeoutMs: GIT_TIMEOUT_MS });
    if (wcRun.exitCode !== 0 || wcRun.error !== undefined) {
      await executor.run(['rm', '-f', patchPath], { timeoutMs: GIT_TIMEOUT_MS });
      return { outcome: 'refused', reason: 'git-refused' };
    }
    const rawBytes = Number.parseInt(wcRun.stdout.trim().split(/\s+/)[0] ?? '0', 10);
    const patchBytes = Number.isNaN(rawBytes) ? 0 : rawBytes;

    return { outcome: 'preserved', patchPath, patchBytes };
  }

  /** What the attempt records say the lane folder is. A failed read throws. */
  private async recordedFormOf(request: Pick<VerifySavedPatchRequest, 'worktreePath' | 'recordedHost'>): Promise<RecordedLaneForm> {
    const source = this.options?.laneRecords;
    return source === undefined ? null : recordedFormOfFolder(source, request.worktreePath, request.recordedHost);
  }

  /**
   * Whether the folder is recorded as a repository of its own and git would not use the one in it, but one further up.
   * For a linked worktree no command runs. A failed read of the records throws.
   */
  private async lacksOwnGitFolder(
    executor: CommandExecutorPort, request: Pick<VerifySavedPatchRequest, 'worktreePath' | 'recordedHost'>,
  ): Promise<boolean> {
    return (await this.recordedFormOf(request)) === 'own' && !(await hasOwnGitFolder(executor, request.worktreePath, GIT_TIMEOUT_MS));
  }

  /** The shared executor, trusted clone, physical patch parent and recorded form for both saved-patch verifications. */
  private async checkedSavedPatch(request: VerifySavedPatchRequest): Promise<{
    readonly executor: CommandExecutorPort;
    readonly physicalParent: string;
    readonly recordedForm: RecordedLaneForm;
  } | null> {
    if (worktreeRootRefusal(request.worktreePath) !== null) {
      return null;
    }
    if (patchPathRefusal(request.patchPath, request.worktreePath) !== null) {
      return null;
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return null;
    }
    const recordedForm = await this.recordedFormOf(request);
    if (recordedForm === 'own' && !(await hasOwnGitFolder(executor, request.worktreePath, GIT_TIMEOUT_MS))) {
      return null;
    }
    const configCheck = await checkCloneConfigTrusted(executor, request.worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome !== 'trusted') {
      return null;
    }
    const physicalParent = await regularPatchOutsideWorktree(executor, request.patchPath, request.worktreePath);
    if (physicalParent === null) {
      return null;
    }
    return { executor, physicalParent, recordedForm };
  }

  /**
   * GB3: verify that one preserved patch matches the worktree
   * (`git apply --check -R <patchPath>`). Requires the same physical patch path
   * checks as `verifySavedPatchExact` before the apply check runs.
   */
  async verifySavedPatch(request: VerifySavedPatchRequest): Promise<boolean> {
    try {
      const checked = await this.checkedSavedPatch(request);
      if (checked === null) {
        return false;
      }
      const result = await checked.executor.run(
        pinnedLocalGitArgv(request.worktreePath, [
          ...RECOVERY_GIT_CONFIG,
          'apply',
          '--check',
          '-R',
          request.patchPath,
        ]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      return result.exitCode === 0 && result.error === undefined;
    } catch {
      return false;
    }
  }

  /**
   * GCPARK1d: true only when the saved patch is BYTE-IDENTICAL to the diff the
   * worktree would be saved as right now. The diff comes from the same
   * generator `preserveWorktreeEdits` uses (`generateWorktreeDiff`), so an edit
   * made after the save, a new untracked file or a changed byte shows up as a
   * difference. Checks the same path refusals, the clone configuration trust
   * and that the saved patch is a regular, non-symlink file; only `cmp`'s exit 0
   * is true. It never writes, moves or removes the saved patch: its own temp
   * file is the only thing removed.
   */
  async verifySavedPatchExact(request: VerifySavedPatchRequest): Promise<boolean> {
    try {
      const checked = await this.checkedSavedPatch(request);
      if (checked === null) {
        return false;
      }
      const executor = checked.executor;
      const generated = await generateWorktreeDiff(executor, checked.physicalParent, request.worktreePath, checked.recordedForm);
      if (generated.outcome !== 'diff') {
        return false;
      }
      try {
        if (generated.empty) {
          return false;
        }
        const compared = await executor.run(['cmp', '-s', '--', generated.tempPath, request.patchPath], {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        return compared.exitCode === 0 && compared.error === undefined;
      } finally {
        await executor.run(['rm', '-f', '--', generated.tempPath], { timeoutMs: GIT_TIMEOUT_MS });
      }
    } catch {
      return false;
    }
  }

  /**
   * GB3: discard the worktree's tracked modifications back to its recorded head
   * (`git reset --hard`, no ref argument — HEAD and the branch cannot move),
   * leaving untracked files untouched. Refuses before resetting when restoring
   * or clearing a tracked path (HEAD's tree or the index) would overwrite or
   * remove an untracked path, or when a folder stands at a committed file or
   * link and when a committed folder is replaced or is a repository of its own,
   * and verifies after resetting that the untracked paths are unchanged.
   */
  async resetWorktreeToHead(request: ResetWorktreeToHeadRequest): Promise<ResetWorktreeToHeadResult> {
    // 1. Validate before any command runs (no executor call on a bad request).
    if (worktreeRootRefusal(request.worktreePath) !== null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return { outcome: 'error', reason: 'worktree host could not be resolved' };
    }
    const configCheck = await checkCloneConfigTrusted(executor, request.worktreePath, GIT_TIMEOUT_MS);
    if (configCheck.outcome === 'refused') {
      return { outcome: 'refused', reason: 'git-refused' };
    }
    if (configCheck.outcome === 'unknown') {
      return { outcome: 'error', reason: 'worktree configuration could not be read' };
    }
    try {
      if (await this.lacksOwnGitFolder(executor, request)) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      const runGitInWorktree = async (args: readonly string[]): Promise<string> => {
        const result = await executor.run(pinnedLocalGitArgv(request.worktreePath, args), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        if (result.exitCode !== 0 || result.error !== undefined) {
          throw new Error('git ' + String(args[0]) + ' failed');
        }
        return result.stdout;
      };

      // 2. Read the head to report, and list the tracked paths reset would
      //    restore or clear: HEAD's tree AND the index — a staged addition is
      //    not in HEAD, but `reset --hard` still removes it from index and
      //    worktree, so it must take part in the obstruction check — plus the
      //    untracked files present. Run with -z and no .trim() so quoted/special
      //    characters are preserved faithfully.
      const head = (await runGitInWorktree(['rev-parse', 'HEAD'])).trim();
      const trackedRun = await runGitInWorktree(['ls-tree', '-r', '--name-only', '-z', 'HEAD']);
      const indexRun = await runGitInWorktree([...RECOVERY_GIT_CONFIG, 'ls-files', '--cached', '-z']);
      const trackedPaths = [
        ...new Set([...trackedRun.split('\0'), ...indexRun.split('\0')].filter((line) => line !== '')),
      ];
      const pathspecs = topLevelTrackedPathspecs(trackedPaths);
      const untrackedFiles = await queryUntrackedPaths(runGitInWorktree, pathspecs);

      // 3. Refuse BEFORE resetting when restoring a tracked path could overwrite
      //    or remove an untracked path (for example a deleted tracked path masked
      //    by an untracked directory or file at that path).
      if (resetWouldDestroyUntracked(trackedPaths, untrackedFiles)) {
        return { outcome: 'refused', reason: 'untracked-obstructs' };
      }

      // 4. Reset: `git reset --hard` with no ref argument, so HEAD and the
      //    branch ref cannot move. Neutralize filter drivers so no lane-chosen
      //    filter runs.
      const filterOverrides = await collectFilterDriverOverrides(executor, request.worktreePath);
      if (filterOverrides === null) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      // Asked directly before the reset: is a committed path covered by something the reset would replace?
      const cover = await readCommittedPathCover(executor, request.worktreePath);
      if (cover !== 'none') {
        return { outcome: 'refused', reason: cover === 'covered' ? 'untracked-obstructs' : 'git-refused' };
      }
      await runGitInWorktree([...RECOVERY_GIT_CONFIG, ...filterOverrides, 'reset', '--hard', '--no-recurse-submodules']);

      // 5. Verify the untracked paths are unchanged.
      const afterUntracked = await queryUntrackedPaths(runGitInWorktree, pathspecs);
      const unchanged =
        untrackedFiles.length === afterUntracked.length &&
        untrackedFiles.every((entry, index) => entry === afterUntracked[index]);
      if (!unchanged) {
        return { outcome: 'error', reason: 'Untracked paths changed while resetting' };
      }
      return { outcome: 'reset', headCommit: head };
    } catch {
      return { outcome: 'refused', reason: 'git-refused' };
    }
  }

  /**
   * SN1: remove untracked files (`git clean -fd`) from one worktree after its
   * tracked edits were preserved elsewhere. Tracked paths are never touched.
   * The request is snapshotted through its property descriptors, so no getter
   * ever runs; a malformed request is refused before any command. A non-zero
   * git exit is a refusal; a run that ends without an exit code or reports an
   * error (a timeout included) is an error — nothing is known about what was
   * removed.
   */
  async removeUntrackedFiles(request: RemoveUntrackedFilesRequest): Promise<RemoveUntrackedFilesResult> {
    // 1. Snapshot without running getters, then validate before any command.
    const snap = snapshotRemoveUntrackedRequest(request);
    if (snap === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // 2. The clean runs on the recorded host's executor; an unresolvable host
    //    is a transport failure, like the other workspace writes.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap.recordedHost);
    } catch {
      return { outcome: 'error', reason: 'worktree host could not be resolved' };
    }
    // Fix round 1 item 2: a rejected `executor.run` (an abort or an executor
    // fault) is an error outcome, never an escape — during collect cleanup an
    // escape aborts normalization before the untracked files are removed.
    let result: Awaited<ReturnType<CommandExecutorPort['run']>>;
    try {
      const configCheck = await checkCloneConfigTrusted(executor, snap.worktreePath, GIT_TIMEOUT_MS);
      if (configCheck.outcome === 'refused') {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      if (configCheck.outcome === 'unknown') {
        return { outcome: 'error', reason: 'worktree configuration could not be read' };
      }
      if (await this.lacksOwnGitFolder(executor, snap)) {
        return { outcome: 'refused', reason: 'git-refused' };
      }
      result = await executor.run(
        pinnedLocalGitArgv(snap.worktreePath, [...RECOVERY_GIT_CONFIG, 'clean', '-fd']),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
    } catch {
      return { outcome: 'error', reason: 'git clean did not complete' };
    }
    if (result.exitCode === null || result.error !== undefined) {
      return { outcome: 'error', reason: 'git clean did not complete' };
    }
    if (result.exitCode !== 0) {
      return { outcome: 'refused', reason: 'git-refused' };
    }
    return { outcome: 'removed' };
  }

  /**
   * EX-2a (D17): remove one finished lane run's clean worktree, keeping its
   * branch. Never `--force`, never a branch delete, never `prune`: the only
   * write is `git worktree remove <path>` with no flags. Every command runs
   * through the recorded host's executor — never the configured or legacy
   * executor — and when the recorded host is not named or no host executor
   * is configured, nothing runs. Gitdir linkage is proven by the `worktree
   * list` check: git itself lists the path as a worktree of this clone (E6).
   */
  /**
   * Step 2 of `removeLaneWorktree`: the write runs on the recorded host's
   * executor and nowhere else — never the configured or legacy fallback.
   * No host executor configured, a refusal or a throw yields `null` —
   * nothing has run.
   */
  private recordedHostExecutor(
    recordedHost: AttemptRunnerRecord | null | undefined,
  ): CommandExecutorPort | null {
    const selector = this.options?.executorForRecordedHost;
    if (selector === undefined) {
      return null;
    }
    try {
      const resolved = selector(recordedHost);
      if (!resolved.ok) {
        return null;
      }
      return resolved.executor;
    } catch {
      return null;
    }
  }

  async removeLaneWorktree(request: RemoveLaneWorktreeRequest): Promise<RemoveLaneWorktreeResult> {
    // 1. Validate before anything runs (no executor call on a bad request).
    if (removeLaneWorktreeRequestIsValid(request) !== true) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The write runs on the recorded host's executor and nowhere else.
    const executor = this.recordedHostExecutor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'unknown' };
    }
    try {
      return await this.removeListedLaneWorktree(request, executor);
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /**
   * Steps 3–7 of `removeLaneWorktree` on a resolved executor: find the
   * worktree in the clone's list, check its branch, tip and lock, then
   * remove it only when it is clean. The outer try/catch stays in
   * `removeLaneWorktree` and answers `unknown` on any throw.
   */
  private async removeListedLaneWorktree(
    request: RemoveLaneWorktreeRequest,
    executor: CommandExecutorPort,
  ): Promise<RemoveLaneWorktreeResult> {
    const { clonePath, worktreePath, branch } = request;
    const found = await listedLaneWorktree(executor, clonePath, worktreePath);
    if (found.kind === 'unknown') {
      return { outcome: 'unknown' };
    }
    if (found.kind === 'refused') {
      return { outcome: 'refused', reason: 'git-refused' };
    }
    if (found.kind === 'not-listed') {
      // Not listed: gone is `already-removed`; a present path that git
      // does not list as a worktree of this clone is never touched.
      const exists = await this.pathExists(worktreePath, worktreePath, executor);
      return exists
        ? { outcome: 'refused', reason: 'not-a-worktree' }
        : { outcome: 'already-removed' };
    }

    // 4. The branch is the record of the run (D17): a detached entry, or
    //    one on another branch, is refused, never removed.
    const branchRefusal = this.listedWorktreeBranchRefusal(found.entry, branch);
    if (branchRefusal !== null) {
      return branchRefusal;
    }

    // 4b. The listed tip is what the reap journals as the recovery handle, so
    //     it must be a real commit before anything is removed; an unborn or
    //     unreadable HEAD answers unknown with nothing removed.
    const branchTip = this.listedWorktreeBranchTip(found.entry);
    if (branchTip === null) {
      return { outcome: 'unknown' };
    }

    // 5. A locked worktree is never removed.
    const lockRefusal = this.listedWorktreeLockRefusal(found.entry);
    if (lockRefusal !== null) {
      return lockRefusal;
    }
    return removeCleanListedWorktree(executor, clonePath, worktreePath, branchTip);
  }

  /**
   * KW3' (conductor plan §3.10.3): remove one worktree after re-reading HEAD,
   * the branch, the porcelain status, the lock, the in-progress operation
   * files and the bounded file walk in this one executor call, and only then
   * run `git worktree remove <path>`. Never `--force`, never a branch
   * command, never `prune`, never `rm`, never a fetch or a push. The only
   * write is `git worktree remove <path>` with no flags. Every command runs
   * through the recorded host's executor — never the configured or legacy
   * executor — and when the recorded host is not named or no host executor is
   * configured, nothing runs. A refusal removes nothing; `partial` means the
   * command ran but the directory or its administrative entry is still there;
   * `unknown` means the executor did not answer.
   */
  async removeWorktree(request: RemoveWorktreeRequest): Promise<RemoveWorktreeResult> {
    // 1. Validate before anything runs (no executor call on a bad request).
    //    C2': the request is snapshotted without running any getter, so a
    //    null, a primitive or a throwing getter is a typed refusal, and no
    //    hostile input ever throws.
    const snapshotted = snapshotRemoveWorktreeRequest(request);
    if (snapshotted === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (removeWorktreePathRefusal(snapshotted)) {
      return { outcome: 'refused', reason: 'path-refused' };
    }
    if (!removeWorktreeRequestIsValid(snapshotted)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (!removeWorktreeManifestIsValid(snapshotted.manifest)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const laneRepository = requestedLaneRepository(snapshotted.laneRepository, {
      clonePath: snapshotted.repositoryRoot,
      worktreeRoot: snapshotted.worktreeRoot,
      worktreePath: snapshotted.worktreePath,
      branchName: snapshotted.expectedBranch,
    });
    if (laneRepository === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The removal runs on the recorded host's executor and nowhere else.
    const executor = this.recordedHostExecutor(snapshotted.recordedHost);
    if (executor === null) {
      return { outcome: 'unknown', reason: 'no executor for the recorded host' };
    }
    try {
      return laneRepository === undefined
        ? await this.removeCheckedListedWorktree(snapshotted, executor)
        : await this.removeCheckedLaneFolder(snapshotted, laneRepository, executor);
    } catch (error) {
      return error instanceof LaneRepositoryStop ? error.answer : { outcome: 'unknown', reason: 'the removal did not report' };
    }
  }

  /**
   * GCU3: remove one registered worktree no run owns. The request is
   * validated exactly like `removeWorktree`'s (a named recorded host, a real
   * HEAD, a non-`main` branch, a canonical activity instant, paths strictly
   * under the root), then every git and activity guard of
   * `removeCheckedListedWorktree` runs; only the artifact-manifest gate is
   * skipped, because an orphan has no attempt. A request that carries a
   * `manifest` is refused: this call cannot be steered into the gated path.
   */
  async removeOrphanWorktree(request: RemoveOrphanWorktreeRequest): Promise<RemoveOrphanWorktreeResult> {
    const snapshotted = snapshotRemoveWorktreeRequest(request);
    if (snapshotted === null || Object.hasOwn(snapshotted, 'manifest') || Object.hasOwn(snapshotted, 'laneRepository')) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const gated: RemoveWorktreeRequest = { ...snapshotted, manifest: { kind: 'uncollected' } };
    if (removeWorktreePathRefusal(gated)) {
      return { outcome: 'refused', reason: 'path-refused' };
    }
    if (!removeWorktreeRequestIsValid(gated)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const executor = this.recordedHostExecutor(gated.recordedHost);
    if (executor === null) {
      return { outcome: 'unknown', reason: 'no executor for the recorded host' };
    }
    try {
      return await this.removeCheckedListedWorktree(gated, executor, true);
    } catch {
      return { outcome: 'unknown', reason: 'the removal did not report' };
    }
  }

  /**
   * GCU3: list the entries directly under a worktree root with two plain
   * `find` argv calls (directories, then everything else): POSIX-portable, no
   * shell, no `-printf`. A call that does not answer, exits non-zero, or
   * prints a line that is not exactly `<root>/<name>` makes the whole answer
   * `unknown`; nothing partial is ever reported.
   */
  async listWorktreeRootEntries(
    request: ListWorktreeRootEntriesRequest,
  ): Promise<ListWorktreeRootEntriesResult> {
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const worktreeRoot = snap?.['worktreeRoot'];
    if (snap === null || !isBoundedAbsolutePath(worktreeRoot)) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap['recordedHost'] as AttemptRunnerRecord | null | undefined);
    } catch {
      return { outcome: 'unknown', reason: 'no executor for the read' };
    }
    const entries: WorktreeRootEntry[] = [];
    for (const [kind, filter] of [
      ['dir', ['-type', 'd']],
      ['file', ['!', '-type', 'd']],
    ] as const) {
      let run: CommandRunResult;
      try {
        run = await executor.run(
          ['find', '-H', worktreeRoot, '-mindepth', '1', '-maxdepth', '1', ...filter],
          { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES },
        );
      } catch {
        return { outcome: 'unknown', reason: 'find did not report' };
      }
      if (run.exitCode === null || run.error !== undefined || run.exitCode !== 0) {
        return { outcome: 'unknown', reason: 'find did not answer cleanly' };
      }
      const prefix = `${worktreeRoot}/`;
      for (const line of run.stdout.split('\n')) {
        if (line === '') {
          continue;
        }
        const name = line.startsWith(prefix) ? line.slice(prefix.length) : '';
        if (name === '' || name.includes('/') || name.includes('\0') || name === '.' || name === '..') {
          return { outcome: 'unknown', reason: 'find printed an unreadable entry' };
        }
        entries.push({ name, kind });
      }
    }
    return { outcome: 'listed', entries };
  }

  /**
   * `removeWorktree` for a lane repository: the folder is the one the request names and the clone holds its work, then
   * the same guards as for a worktree, then the folder is deleted.
   */
  private async removeCheckedLaneFolder(
    request: RemoveWorktreeRequest,
    laneRepository: LaneRepositoryTarget,
    executor: CommandExecutorPort,
  ): Promise<RemoveWorktreeResult> {
    const folder = await readLaneFolder(executor, laneRepository);
    if (folder === null) {
      return { outcome: 'refused', reason: 'lane-folder-missing' };
    }
    await requireSecured(executor, laneRepository, folder, request.expectedHead);
    const stopped = await this.removalGuards(request, laneFolderEntry(folder), executor, false);
    if (stopped !== null) {
      return stopped;
    }
    return (await deleteLaneFolder(executor, folder))
      ? { outcome: 'removed', branchTip: folder.head }
      : { outcome: 'partial', detail: 'directory-present' };
  }

  /**
   * Steps 3–6 of `removeWorktree` on a resolved executor: find the worktree in
   * the clone's list, re-read HEAD, branch, status, lock, in-progress
   * operations and the bounded file walk through the same executor, then
   * remove it only when every guard still holds. The outer try/catch stays in
   * `removeWorktree` and answers `unknown` on any throw.
   */
  private async removeCheckedListedWorktree(
    request: RemoveWorktreeRequest,
    executor: CommandExecutorPort,
    /** GCU3: an orphan has no attempt and no manifest; every git and activity guard still runs. */
    skipManifest = false,
  ): Promise<RemoveWorktreeResult> {
    const { repositoryRoot, worktreeRoot, worktreePath, expectedHead } = request;

    // 3. Containment and the listed facts. C2': the git reads run hardened.
    const listRun = await runRemovalGitRead(executor, repositoryRoot, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    if (listRun.exitCode === null || listRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'git worktree list did not report an exit code' };
    }
    if (listRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git worktree list failed' };
    }
    const listed = parseWorktreeList(listRun.stdout);
    if (listed === null) {
      return { outcome: 'unknown', reason: 'git worktree list output could not be parsed' };
    }
    const entry = await this.findLinkedWorktreeEntry(executor, repositoryRoot, worktreePath, listed, true);
    if (entry === null) {
      return { outcome: 'refused', reason: 'not-a-linked-worktree' };
    }

    // 3b. Containment against the resolved physical paths. The lexical check
    //     above cannot see a symlink inside the worktree root pointing at a
    //     linked worktree outside it; the listed entry's path is the physical
    //     path git lists, so it is compared against the physical root, and a
    //     target outside the configured root is refused.
    const physicalWorktreeRoot = await resolvePhysicalPath(executor, worktreeRoot, GIT_TIMEOUT_MS);
    if (physicalWorktreeRoot === null) {
      return { outcome: 'unknown', reason: 'the worktree root could not be resolved to a physical path' };
    }
    const containmentRoot = physicalWorktreeRoot;
    if (entry.path === containmentRoot || !entry.path.startsWith(`${containmentRoot}/`)) {
      return { outcome: 'refused', reason: 'path-refused' };
    }
    //     The requested path itself must be the listed physical path: a
    //     registered path since replaced by a symlink resolves elsewhere, and
    //     a path that is itself reached through a symlink is refused too.
    const physicalRequestedPath = await resolvePhysicalPath(executor, worktreePath, GIT_TIMEOUT_MS);
    if (physicalRequestedPath === null) {
      return { outcome: 'unknown', reason: 'the worktree path could not be resolved to a physical path' };
    }
    if (physicalRequestedPath !== entry.path || physicalRequestedPath !== worktreePath) {
      return { outcome: 'refused', reason: 'path-refused' };
    }
    //     A worktree inside the clone itself (reached through an alias of the
    //     repository root) is refused as well.
    const physicalRepositoryRoot = await resolvePhysicalPath(executor, repositoryRoot, GIT_TIMEOUT_MS);
    if (
      physicalRepositoryRoot === null ||
      physicalRequestedPath === physicalRepositoryRoot ||
      physicalRequestedPath.startsWith(`${physicalRepositoryRoot}/`)
    ) {
      return { outcome: 'refused', reason: 'path-refused' };
    }

    const stopped = await this.removalGuards(request, entry, executor, skipManifest);
    if (stopped !== null) {
      return stopped;
    }

    // 5. Remove: the clone pins, and no flags on `worktree remove` itself.
    const removeRun = await executor.run(
      pinnedLocalGitArgv(repositoryRoot, ['worktree', 'remove', worktreePath]),
      { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES },
    );
    if (removeRun.exitCode === null || removeRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'the remove did not report an exit code' };
    }
    if (removeRun.exitCode !== 0) {
      return { outcome: 'refused', reason: 'git-refused' };
    }

    // 6. Post-conditions, only after exit 0.
    const existsRun = await executor.run(['test', '-e', worktreePath], {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES,
    });
    // `test -e` answers 1 when the directory is gone; a missing exit code, a
    // reported error or any other exit is an unanswered probe, never a proof
    // of removal.
    if (existsRun.exitCode === null || existsRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'the existence probe did not report an exit code' };
    }
    if (existsRun.exitCode === 0) {
      return { outcome: 'partial', detail: 'directory-present' };
    }
    if (existsRun.exitCode !== 1) {
      return { outcome: 'unknown', reason: 'the existence probe failed' };
    }
    const relistRun = await runRemovalGitRead(executor, repositoryRoot, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    // A failed or unparseable relist cannot confirm that the administrative
    // entry is gone, so it must not be reported as `removed`.
    if (relistRun.exitCode === null || relistRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'the post-removal worktree list did not report an exit code' };
    }
    if (relistRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'the post-removal worktree list failed' };
    }
    const relisted = parseWorktreeList(relistRun.stdout);
    if (relisted === null) {
      return { outcome: 'unknown', reason: 'the post-removal worktree list output could not be parsed' };
    }
    if (listedWorktreeAt(relisted, entry.path) !== null) {
      return { outcome: 'partial', detail: 'admin-entry-present' };
    }
    return { outcome: 'removed', branchTip: expectedHead };
  }

  /** Step 4 of `removeWorktree`, up to the last read before the removal itself; null when every guard holds. */
  private async removalGuards(
    request: RemoveWorktreeRequest,
    entry: ListedWorktreeEntry,
    executor: CommandExecutorPort,
    skipManifest: boolean,
  ): Promise<RemoveWorktreeResult | null> {
    const { worktreePath, expectedHead, expectedBranch, expectedLastActivityIso } = request;
    // 4. Re-read the facts, in this order, through the same executor.
    //    HEAD first: a moved HEAD refuses before anything else is read.
    const headRun = await runRemovalGitRead(executor, worktreePath, ['rev-parse', 'HEAD']);
    if (headRun.exitCode === null || headRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'git rev-parse HEAD did not report an exit code' };
    }
    if (headRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git rev-parse HEAD failed' };
    }
    const head = headRun.stdout.trim();
    if (head !== expectedHead) {
      return { outcome: 'refused', reason: 'head-moved' };
    }

    //    Branch, from the listed entry.
    if (entry.branch === null) {
      return { outcome: 'refused', reason: 'detached' };
    }
    if (entry.branch !== expectedBranch) {
      return { outcome: 'refused', reason: 'branch-mismatch' };
    }

    //    Status: a read that did not answer is never a refusal.
    const statusResult = await this.readWorktreeStatus(executor, worktreePath, true);
    if (statusResult.outcome === 'unknown') {
      return { outcome: 'unknown', reason: statusResult.reason };
    }
    if (statusResult.status.tracked + statusResult.status.untracked + statusResult.status.unmerged > 0) {
      return { outcome: 'refused', reason: 'dirty' };
    }

    //    Lock.
    if (entry.locked) {
      return { outcome: 'refused', reason: 'locked' };
    }

    //    In-progress operations.
    const inProgressResult = await this.readInProgressOperations(executor, worktreePath, true);
    if (inProgressResult.outcome === 'unknown') {
      return { outcome: 'unknown', reason: inProgressResult.reason };
    }
    if (inProgressResult.operations.length > 0) {
      return { outcome: 'refused', reason: 'busy' };
    }

    //    Nested repositories, asked again here: the inspection called the
    //    probe earlier, so a repository that appeared since is seen only now.
    //    `present` refuses busy (fails closed); `unknown` is the method's own
    //    unknown, and the worktree is kept.
    const nestedCommits = await readNestedCommits(executor, worktreePath);
    if (nestedCommits === 'unknown') {
      return { outcome: 'unknown', reason: 'the nested commit search could not answer' };
    }
    if (nestedCommits === 'present') {
      return { outcome: 'refused', reason: 'busy' };
    }

    //    Bounded activity: the porcelain status cannot see writes to ignored
    //    files, so the removal re-runs the bounded file walk and refuses busy
    //    when the newest mtime moved past the value read under the caller's
    //    hold, or when no baseline was read, or when the walk cannot answer
    //    (conductor plan §3.10.3).
    //    Instants are compared as parsed times, never as strings, and a
    //    newest reading without a sub-second part is too coarse to prove quiet.
    const activity = await this.readLastActivityDetailed(
      removalActivityExecutor(executor),
      worktreePath,
    );
    if (activity.unknown || activity.coarse || expectedLastActivityIso === null) {
      return { outcome: 'refused', reason: 'busy' };
    }
    if (
      activity.iso !== null &&
      Date.parse(activity.iso) > Date.parse(expectedLastActivityIso)
    ) {
      return { outcome: 'refused', reason: 'busy' };
    }

    // 4b. Artifact-manifest gate (C2'): after every git and activity guard has
    //     succeeded, the manifest decides. An uncollected worktree is refused;
    //     a force-unsealed request (an owner approval already consumed by the use
    //     case, or the `archive-ref` token of a conductor gc of a terminal
    //     run whose branch was just archived) proceeds; a sealed request is removed only when the manifest
    //     on disk still verifies, and an unreadable check is unknown — never
    //     missing, never clean.
    if (!skipManifest) {
      const manifest = request.manifest;
      if (manifest.kind === 'uncollected') {
        return { outcome: 'refused', reason: 'artifacts not collected' };
      }
      if (manifest.kind === 'sealed') {
        let check: ArtifactManifestRemovalCheckResult;
        try {
          check = await this.checkArtifactManifest({
            attemptId: manifest.attemptId,
            worktreePath,
            manifestPath: manifest.manifestPath,
            expectedManifestSha256: manifest.expectedManifestSha256,
            recordedHost: request.recordedHost ?? null,
          });
        } catch {
          return { outcome: 'unknown', reason: 'artifact-manifest-unreadable' };
        }
        if (check.outcome === 'missing') {
          return { outcome: 'refused', reason: 'artifacts not collected' };
        }
        if (check.outcome === 'mismatch') {
          return { outcome: 'refused', reason: 'artifacts changed since collection' };
        }
        if (check.outcome !== 'sealed') {
          return { outcome: 'unknown', reason: 'artifact-manifest-unreadable' };
        }
      }
    }

    // 4c. The last read before every removal: a live process whose working directory is inside the worktree.
    //     A probe that cannot tell refuses too. A process that writes nothing is invisible to the activity walk.
    if ((await this.readProcessInside(executor, worktreePath)) !== false) {
      return { outcome: 'refused', reason: 'busy' };
    }

    return null;
  }

  /**
   * Step 4 of `removeListedLaneWorktree`: the branch is the record of the
   * run (D17) — a detached entry, or one on another branch, is refused,
   * never removed.
   */
  private listedWorktreeBranchRefusal(
    entry: ListedWorktreeEntry,
    branch: string,
  ): RemoveLaneWorktreeResult | null {
    if (entry.branch === null || entry.branch !== branch) {
      return { outcome: 'refused', reason: 'branch-mismatch' };
    }
    return null;
  }

  /**
   * Step 4b of `removeListedLaneWorktree`: the listed tip is what the reap
   * journals as the recovery handle, so it must be a real commit before
   * anything is removed; an unborn or unreadable HEAD answers `null`.
   */
  private listedWorktreeBranchTip(entry: ListedWorktreeEntry): string | null {
    const branchTip = entry.head;
    if (branchTip === null || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(branchTip) || /^0+$/.test(branchTip)) {
      return null;
    }
    return branchTip;
  }

  /** Step 5 of `removeListedLaneWorktree`: a locked worktree is never removed. */
  private listedWorktreeLockRefusal(entry: ListedWorktreeEntry): RemoveLaneWorktreeResult | null {
    if (entry.locked) {
      return { outcome: 'refused', reason: 'locked' };
    }
    return null;
  }

  /**
   * Archive a worktree's HEAD ahead of its removal. Reads are hardened
   * (no network, no hooks); the one write is `update-ref refs/archive/<runId>
   * <head>`, which is read back and must equal HEAD before the answer is
   * `archived`. A HEAD reachable from the default branch, or whose commits
   * all have patch-equivalents there (`git cherry` prints no `+`), needs no ref.
   */
  async archiveWorktreeHead(request: ArchiveWorktreeHeadRequest): Promise<ArchiveWorktreeHeadResult> {
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const repositoryRoot = snap?.['repositoryRoot'];
    const runId = snap?.['runId'];
    const head = snap?.['head'];
    const defaultRef = snap?.['defaultRef'];
    const writeRef = snap?.['writeRef'];
    if (
      snap === null ||
      !isBoundedAbsolutePath(repositoryRoot) ||
      typeof runId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) ||
      runId.includes('..') ||
      runId.endsWith('.lock') ||
      !isCommitSha(head) ||
      typeof defaultRef !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(defaultRef) ||
      typeof writeRef !== 'boolean'
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap['recordedHost'] as AttemptRunnerRecord | null | undefined);
    } catch {
      return { outcome: 'unknown', reason: 'no executor for the archive' };
    }
    const exists = await runRemovalGitRead(executor, repositoryRoot, ['cat-file', '-e', `${head}^{commit}`]);
    if (exists.exitCode === null || exists.error !== undefined) {
      return { outcome: 'unknown', reason: 'git cat-file never answered' };
    }
    if (exists.exitCode !== 0) {
      return { outcome: 'refused', reason: 'unknown-commit' };
    }
    const ancestor = await runRemovalGitRead(executor, repositoryRoot, ['merge-base', '--is-ancestor', head, defaultRef]);
    if (ancestor.exitCode === null || ancestor.error !== undefined) {
      return { outcome: 'unknown', reason: 'git merge-base never answered' };
    }
    if (ancestor.exitCode === 0) {
      return { outcome: 'published' };
    }
    if (ancestor.exitCode !== 1) {
      return { outcome: 'unknown', reason: 'git merge-base failed' };
    }
    const cherry = await runRemovalGitRead(executor, repositoryRoot, ['cherry', defaultRef, head]);
    if (cherry.exitCode === null || cherry.error !== undefined || cherry.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git cherry failed' };
    }
    // `git cherry` ignores merge commits (a conflict resolution lives in one),
    // so a HEAD carrying any merge the default branch lacks is never patch-equivalent.
    const merges = await runRemovalGitRead(executor, repositoryRoot, ['rev-list', '--merges', '--max-count=1', head, `^${defaultRef}`]);
    if (merges.exitCode === null || merges.error !== undefined || merges.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git rev-list failed' };
    }
    if (merges.stdout.trim() === '' && !cherry.stdout.split('\n').some((line) => line.startsWith('+'))) {
      return { outcome: 'patch-equivalent' };
    }
    if (!writeRef) {
      return { outcome: 'unpublished' };
    }
    return await this.writeArchiveRef(executor, repositoryRoot, runId, head);
  }

  /**
   * Whether the bundle directory, resolved through every symlink (its deepest existing ancestor
   * plus the rest), equals, lies inside or contains the clone, a protected root or a registered
   * worktree of the clone.
   */
  private async bundleDirUnsafe(
    executor: CommandExecutorPort,
    repositoryRoot: string,
    bundleDir: string,
    protectedRoots: readonly string[],
  ): Promise<'safe' | 'unsafe' | 'unknown'> {
    const physicalOf = async (target: string): Promise<string | null> => {
      let existing = target.replace(/\/+$/, '') || '/';
      let rest = '';
      for (let i = 0; i < 64; i += 1) {
        const resolved = await resolvePhysicalPath(executor, existing, PROBE_TIMEOUT_MS);
        if (resolved !== null) {
          return rest === '' ? resolved : `${resolved === '/' ? '' : resolved}${rest}`;
        }
        if (existing === '/') {
          return null;
        }
        const cut = existing.lastIndexOf('/');
        rest = `${existing.slice(cut)}${rest}`;
        existing = cut <= 0 ? '/' : existing.slice(0, cut);
      }
      return null;
    };
    const dir = await physicalOf(bundleDir);
    if (dir === null) {
      return 'unknown';
    }
    const listed = await runRemovalGitRead(executor, repositoryRoot, ['worktree', 'list', '--porcelain']);
    if (listed.exitCode !== 0 || listed.error !== undefined) {
      return 'unknown';
    }
    const registered = listed.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length).trim())
      .filter((entry) => entry.startsWith('/'));
    const roots = [repositoryRoot, ...protectedRoots, ...registered];
    const physicalRoots = await resolvePhysicalPaths(executor, roots);
    if (physicalRoots === null) {
      return 'unknown';
    }
    for (const [index, root] of roots.entries()) {
      const physical = physicalRoots[index] ?? root.replace(/\/+$/, '');
      const rootPath = physical === '' ? '/' : physical;
      const prefix = rootPath === '/' ? '/' : `${rootPath}/`;
      if (dir === rootPath || dir.startsWith(prefix) || rootPath.startsWith(dir === '/' ? '/' : `${dir}/`)) {
        return 'unsafe';
      }
    }
    return 'safe';
  }

  /**
   * Save `fleet/<runId>` as a git bundle under `bundleDir`: create it under a
   * temporary name, verify it and check it lists exactly `head`, then move it
   * into place without clobbering. An existing file at the final name (a full
   * bundle of an earlier build included) is verified and reused. Never writes
   * a ref and never touches the worktree.
   *
   * The bundle holds only the commits the default branch lacks and names the
   * default-branch commits they build on, so `git fetch <bundle> <branch>` in
   * any up-to-date clone restores the branch. A clone without the
   * remote-tracking default branch gets a bundle of the whole history. A
   * branch with no commit of its own is `nothing-to-save`: git cannot write
   * such a bundle, and the head is on the default branch already.
   *
   * Every `unknown` reason is a fixed code, never command output.
   */
  async bundleWorktreeHead(request: BundleWorktreeHeadRequest): Promise<BundleWorktreeHeadResult> {
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const repositoryRoot = snap?.['repositoryRoot'];
    const runId = snap?.['runId'];
    const head = snap?.['head'];
    const bundleDir = snap?.['bundleDir'];
    const write = snap?.['write'];
    const protectedRoots = snap === null ? null : readBundleProtectedRoots(snap['protectedRoots']);
    if (
      snap === null ||
      protectedRoots === null ||
      !isBoundedAbsolutePath(repositoryRoot) ||
      !isBoundedAbsolutePath(bundleDir) ||
      bundleDir.split('/').includes('..') ||
      bundleDir === repositoryRoot ||
      bundleDir.startsWith(`${repositoryRoot}/`) ||
      typeof runId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) ||
      runId.includes('..') ||
      runId.endsWith('.lock') ||
      !isCommitSha(head) ||
      typeof write !== 'boolean'
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap['recordedHost'] as AttemptRunnerRecord | null | undefined);
    } catch {
      return { outcome: 'unknown', reason: 'no-executor' };
    }
    const branch = `refs/heads/fleet/${runId}`;
    const tip = await runRemovalGitRead(executor, repositoryRoot, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
    if (tip.exitCode === null || tip.error !== undefined || tip.exitCode > 1) {
      return { outcome: 'unknown', reason: 'git-unanswered' };
    }
    if (tip.exitCode !== 0 || tip.stdout.trim() !== head) {
      return { outcome: 'refused', reason: 'head-mismatch' };
    }
    // The directory is judged by its physical path: a symlink alias into the clone or a worktree root is refused.
    const unsafe = await this.bundleDirUnsafe(executor, repositoryRoot, bundleDir, protectedRoots);
    if (unsafe === 'unknown') {
      return { outcome: 'unknown', reason: 'dir-unresolved' };
    }
    if (unsafe === 'unsafe') {
      return { outcome: 'refused', reason: 'bundle-dir-unsafe' };
    }
    const finalPath = `${bundleDir.replace(/\/+$/, '')}/${runId}.${head.slice(0, 12)}.bundle`;
    if (!write) {
      return { outcome: 'bundled', path: finalPath };
    }
    const verifies = async (file: string): Promise<boolean> => {
      const verify = await runRemovalGitRead(executor, repositoryRoot, ['bundle', 'verify', file]);
      if (verify.exitCode !== 0 || verify.error !== undefined) {
        return false;
      }
      const heads = await runRemovalGitRead(executor, repositoryRoot, ['bundle', 'list-heads', file]);
      return (
        heads.exitCode === 0 &&
        heads.error === undefined &&
        heads.stdout.split('\n').some((line) => line.trim() === `${head} ${branch}`)
      );
    };
    const existing = await executor.run(['test', '-s', finalPath], { timeoutMs: PROBE_TIMEOUT_MS });
    if (existing.exitCode === 0) {
      return (await verifies(finalPath))
        ? { outcome: 'bundled', path: finalPath }
        : { outcome: 'unknown', reason: 'existing-not-verified' };
    }
    const made = await executor.run(['mkdir', '-p', bundleDir], { timeoutMs: PROBE_TIMEOUT_MS });
    if (made.exitCode !== 0 || made.error !== undefined) {
      return { outcome: 'unknown', reason: 'dir-not-made' };
    }
    // Judged again now that it exists, so a link made in between cannot slip past.
    const unsafeNow = await this.bundleDirUnsafe(executor, repositoryRoot, bundleDir, protectedRoots);
    if (unsafeNow !== 'safe') {
      return unsafeNow === 'unsafe'
        ? { outcome: 'refused', reason: 'bundle-dir-unsafe' }
        : { outcome: 'unknown', reason: 'dir-unresolved' };
    }
    const defaultTip = await runRemovalGitRead(executor, repositoryRoot, ['rev-parse', '--verify', '--quiet', `${BUNDLE_DEFAULT_REF}^{commit}`]);
    if (defaultTip.exitCode === null || defaultTip.error !== undefined || defaultTip.exitCode > 1) {
      return { outcome: 'unknown', reason: 'git-unanswered' };
    }
    const exclude = defaultTip.exitCode === 0 ? [`^${defaultTip.stdout.trim()}`] : [];
    const own = await runRemovalGitRead(executor, repositoryRoot, ['rev-list', '--max-count=1', head, ...exclude]);
    if (own.exitCode !== 0 || own.error !== undefined) {
      return { outcome: 'unknown', reason: 'git-unanswered' };
    }
    if (own.stdout.trim() === '') {
      return { outcome: 'unknown', reason: 'nothing-to-save' };
    }
    const tmpPath = `${finalPath}.tmp`;
    await executor.run(['rm', '-f', tmpPath], { timeoutMs: PROBE_TIMEOUT_MS });
    const created = await runRemovalGitRead(executor, repositoryRoot, ['bundle', 'create', '--quiet', tmpPath, branch, ...exclude]);
    const createdOk = created.exitCode === 0 && created.error === undefined;
    if (!createdOk || !(await verifies(tmpPath))) {
      await executor.run(['rm', '-f', tmpPath], { timeoutMs: PROBE_TIMEOUT_MS });
      return { outcome: 'unknown', reason: createdOk ? 'not-verified' : 'not-created' };
    }
    const moved = await executor.run(['mv', '-n', tmpPath, finalPath], { timeoutMs: PROBE_TIMEOUT_MS });
    if (moved.exitCode !== 0 || moved.error !== undefined || !(await verifies(finalPath))) {
      await executor.run(['rm', '-f', tmpPath], { timeoutMs: PROBE_TIMEOUT_MS });
      return { outcome: 'unknown', reason: 'not-moved' };
    }
    return { outcome: 'bundled', path: finalPath };
  }

  /**
   * Write `refs/archive/<runId>` at HEAD without ever overwriting or following
   * anything: a symbolic ref or a ref at another HEAD at that name is left
   * as it is and HEAD gets its own sibling ref `.<head12>`; a DIRECT ref already
   * at HEAD is reused. The answer is `archived` only when the chosen ref reads
   * back as a direct ref to HEAD.
   */
  private async writeArchiveRef(
    executor: CommandExecutorPort,
    repositoryRoot: string,
    runId: string,
    head: string,
  ): Promise<ArchiveWorktreeHeadResult> {
    const stateOf = async (ref: string): Promise<'absent' | 'match' | 'other' | 'unknown'> => {
      const symbolic = await runRemovalGitRead(executor, repositoryRoot, ['symbolic-ref', '-q', ref]);
      if (symbolic.exitCode === null || symbolic.error !== undefined || symbolic.exitCode > 1) {
        return 'unknown';
      }
      if (symbolic.exitCode === 0) {
        return 'other';
      }
      const direct = await runRemovalGitRead(executor, repositoryRoot, ['rev-parse', '--verify', '--quiet', ref]);
      if (direct.exitCode === null || direct.error !== undefined || direct.exitCode > 1) {
        return 'unknown';
      }
      if (direct.exitCode === 1) {
        return 'absent';
      }
      return direct.stdout.trim() === head ? 'match' : 'other';
    };
    for (const ref of [`refs/archive/${runId}`, `refs/archive/${runId}.${head.slice(0, 12)}`]) {
      const state = await stateOf(ref);
      if (state === 'unknown') {
        return { outcome: 'unknown', reason: 'git ref read failed' };
      }
      if (state === 'other') {
        continue;
      }
      if (state === 'absent') {
        const write = await runRemovalGitRead(executor, repositoryRoot, [
          'update-ref', '--no-deref', '-m', 'fleet archive before worktree removal', ref, head, '0'.repeat(head.length),
        ]);
        if (write.exitCode === null || write.error !== undefined || write.exitCode !== 0) {
          return { outcome: 'unknown', reason: 'git update-ref failed' };
        }
      }
      return (await stateOf(ref)) === 'match'
        ? { outcome: 'archived', ref }
        : { outcome: 'unknown', reason: 'archive ref did not read back' };
    }
    return { outcome: 'unknown', reason: 'archive ref names are taken by other commits' };
  }

  /**
   * KW2 (D18): list one registered clone's worktrees. Read-only: it never
   * prunes, removes, locks or fetches anything, and it never scans a host.
   */
  async listWorktrees(request: ListWorktreesRequest): Promise<ListWorktreesResult> {
    // C2': a descriptor-safe snapshot; a null, a primitive or a throwing
    // getter is a typed answer with no executor call.
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const repositoryRoot = snap?.['repositoryRoot'];
    if (snap === null || !isBoundedAbsolutePath(repositoryRoot)) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snap['recordedHost'] as AttemptRunnerRecord | null | undefined);
    } catch {
      return { outcome: 'unknown', reason: 'no executor for the read' };
    }
    const run = await runRemovalGitRead(executor, repositoryRoot, ['worktree', 'list', '--porcelain']);
    if (run.errorCode === 'timeout') {
      return { outcome: 'unknown', reason: 'git worktree list never answered' };
    }
    if (run.exitCode === null || run.error !== undefined) {
      return { outcome: 'unknown', reason: 'git worktree list did not report an exit code' };
    }
    if (run.exitCode === 255) {
      return { outcome: 'unknown', reason: 'ssh transport unreachable' };
    }
    if (run.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git worktree list failed' };
    }
    const worktrees = parseWorktreeList(run.stdout);
    if (worktrees === null) {
      return { outcome: 'unknown', reason: 'git worktree list output could not be parsed' };
    }
    return { outcome: 'listed', worktrees };
  }

  /**
   * KW2 (D18): read one worktree's removal facts — HEAD, branch or detached,
   * the ancestor answer against the default branch, the porcelain status
   * counts, the lock, the in-progress operations, the last activity and the
   * budgeted size. Every refusal happens before any command runs; a command
   * that never reports an exit code is unknown, never a guess.
   */
  async inspectWorktreeForRemoval(
    request: InspectWorktreeForRemovalRequest,
  ): Promise<InspectWorktreeForRemovalResult> {
    // 1. Validate before any command runs (no executor call on a bad request).
    const snapshotted = snapshotInspectRequest(request);
    if (snapshotted === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const { repositoryRoot, worktreePath, defaultRef } = snapshotted;
    const laneRepository = requestedLaneRepository(snapshotted.laneRepository, { clonePath: repositoryRoot, worktreePath });
    if (laneRepository === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // 2. The read runs on the recorded host's executor; an unresolvable host
    //    is unknown — nothing is known to have been read.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(snapshotted.recordedHost);
    } catch {
      return { outcome: 'unknown', reason: 'no executor for the read' };
    }

    try {
      if (laneRepository === undefined) {
        return await this.inspectListedWorktree(executor, repositoryRoot, worktreePath, defaultRef);
      }
      const folder = await readLaneFolder(executor, laneRepository);
      return folder === null
        ? { outcome: 'refused', reason: 'lane-folder-missing' }
        : await this.readRemovalFacts(executor, laneFolderEntry(folder), worktreePath, defaultRef, repositoryRoot);
    } catch (error) {
      return error instanceof LaneRepositoryStop ? error.answer : { outcome: 'unknown', reason: 'worktree inspection failed' };
    }
  }

  /**
   * Steps 3–5 of `inspectWorktreeForRemoval` on a resolved executor. Every
   * git read runs hardened (no network, no lazy fetch, no hooks, no
   * fsmonitor, bounded output); the outer try/catch stays in
   * `inspectWorktreeForRemoval` and answers `unknown` on any throw.
   */
  private async inspectListedWorktree(
    executor: CommandExecutorPort,
    repositoryRoot: string,
    worktreePath: string,
    defaultRef: string,
  ): Promise<InspectWorktreeForRemovalResult> {
    // 3. List the clone's worktrees.
    const listRun = await runRemovalGitRead(executor, repositoryRoot, ['worktree', 'list', '--porcelain']);
    if (listRun.errorCode === 'timeout') {
      return { outcome: 'unknown', reason: 'git worktree list never answered' };
    }
    if (listRun.exitCode === null || listRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'git worktree list did not report an exit code' };
    }
    if (listRun.exitCode === 255) {
      return { outcome: 'unknown', reason: 'ssh transport unreachable' };
    }
    if (listRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git worktree list failed' };
    }
    const listed = parseWorktreeList(listRun.stdout);
    if (listed === null) {
      return { outcome: 'unknown', reason: 'git worktree list output could not be parsed' };
    }

    // 4 & 5. Find the entry and ensure it is a linked worktree (not main checkout).
    const entry = await this.findLinkedWorktreeEntry(executor, repositoryRoot, worktreePath, listed);
    if (entry === null) {
      return { outcome: 'refused', reason: 'not-a-linked-worktree' };
    }
    return this.readRemovalFacts(executor, entry, worktreePath, defaultRef);
  }

  /** Steps 6–11 of `inspectWorktreeForRemoval`: the facts of the folder that was found. */
  private async readRemovalFacts(
    executor: CommandExecutorPort,
    entry: ListedWorktreeEntry,
    worktreePath: string,
    defaultRef: string,
    /** Where the default branch is up to date: a lane repository has only the one it was made with. */
    history = worktreePath,
  ): Promise<InspectWorktreeForRemovalResult> {
    // 6. Facts from the entry.
    const { head, branch, locked } = entry;
    const detached = branch === null;

    // 7. Ancestor answer against the default branch.
    const headOnDefault = await this.readHeadOnDefault(executor, history, head, defaultRef);

    // 8. Status counts.
    const statusResult = await this.readWorktreeStatus(executor, worktreePath, true);
    if (statusResult.outcome === 'unknown') {
      return statusResult;
    }

    // 9. In-progress operations.
    const inProgressResult = await this.readInProgressOperations(executor, worktreePath, true);
    if (inProgressResult.outcome === 'unknown') {
      return inProgressResult;
    }

    // 9b. Nested repositories with commits that exist nowhere else. A `present`
    // answer lands in the same list, so every caller keeps the worktree as
    // busy; `unknown` keeps it too, as the method's own unknown above.
    const nestedCommits = await readNestedCommits(executor, worktreePath);
    if (nestedCommits === 'unknown') {
      return { outcome: 'unknown', reason: 'the nested commit search could not answer' };
    }
    if (nestedCommits === 'present') {
      inProgressResult.operations.push('nested-commits');
    }

    // 10. Last activity.
    const lastActivity = await this.readLastActivity(removalActivityExecutor(executor), worktreePath);

    // 10b. A live process whose current directory is inside the worktree.
    const processInside = await this.readProcessInside(executor, worktreePath);

    // 11. Size (budgeted; a failure is null, never a guess).
    const sizeBytes = await this.readWorktreeSize(removalActivityExecutor(executor), worktreePath);

    return {
      outcome: 'inspected',
      facts: {
        path: worktreePath,
        head,
        branch,
        detached,
        headOnDefault,
        status: statusResult.status,
        locked,
        inProgressOperations: inProgressResult.operations,
        processInside,
        lastActivity,
        sizeBytes,
      },
    };
  }

  /**
   * Whether any process on the executor's host has its working directory at or below `worktreePath`
   * (a `find` over `/proc/<pid>/cwd` symlinks, then over the threads of the processes whose entries were gone).
   * Over-matching is the safe direction; no answer is null.
   */
  private async readProcessInside(executor: CommandExecutorPort, worktreePath: string): Promise<boolean | null> {
    const glob = worktreePath.replace(/[\\*?[\]]/g, (ch) => `\\${ch}`);
    const scan = (roots: readonly string[]) =>
      removalActivityExecutor(executor).run(
        ['find', ...roots, '-maxdepth', '2', '-name', 'cwd', '(', '-lname', glob, '-o', '-lname', `${glob}/*`, ')', '-print'],
        { timeoutMs: GIT_TIMEOUT_MS },
      );
    try {
      const run = await scan(['/proc']);
      if (run.exitCode === null || run.error !== undefined) return null;
      if (typeof run.stdout === 'string' && run.stdout.trim() !== '') return true;
      // Fail closed. "No process" is a clean scan (exit 0), or exit 1 with nothing printed where every stderr
      // line is a `Permission denied` on a `/proc/<pid>/cwd` link or names a process whose threads are read below.
      // Any other stderr line, a missing /proc, an ssh error or a timeout is unknown (null), and callers refuse on
      // unknown.
      // LIMIT: processes of other users (including LXD lane containers, whose host-side cwd links this user
      // cannot read) are NOT visible to this probe; those worktrees stay protected by the run/attempt liveness
      // checks and the retention-window mtime guard.
      if (run.exitCode === 0) return false;
      const ended = run.exitCode === 1 && typeof run.stderr === 'string' ? endedProcesses(run.stderr) : null;
      if (ended === null || ended.length > MAX_ENDED_PROCESSES) return null;
      if (ended.length === 0) return false;
      const threads = await scan(ended.map((pid) => `/proc/${pid}/task`));
      if (threads.exitCode === null || threads.error !== undefined) return null;
      if (typeof threads.stdout === 'string' && threads.stdout.trim() !== '') return true;
      if (threads.exitCode === 0) return false;
      return threads.exitCode === 1 && typeof threads.stderr === 'string' && onlyEndedThreads(threads.stderr) ? false : null;
    } catch {
      return null;
    }
  }

  private async findLinkedWorktreeEntry(
    executor: CommandExecutorPort,
    repositoryRoot: string,
    worktreePath: string,
    listed: readonly ListedWorktreeEntry[],
    requirePhysicalRepositoryRoot = false,
  ): Promise<ListedWorktreeEntry | null> {
    let entry = listedWorktreeAt(listed, worktreePath);
    if (entry === null) {
      const physicalWorktreePath = await resolvePhysicalPath(executor, worktreePath, GIT_TIMEOUT_MS);
      if (physicalWorktreePath !== null && physicalWorktreePath !== worktreePath) {
        entry = listedWorktreeAt(listed, physicalWorktreePath);
      }
    }
    if (entry === null || entry.path === repositoryRoot) {
      return null;
    }
    const physicalRepositoryRoot = await resolvePhysicalPath(executor, repositoryRoot, GIT_TIMEOUT_MS);
    if (physicalRepositoryRoot !== null && entry.path === physicalRepositoryRoot) {
      return null;
    }
    // A removal must prove the entry is not the main checkout; when the
    // physical repository root cannot be resolved it cannot, so it refuses.
    if (physicalRepositoryRoot === null && requirePhysicalRepositoryRoot) {
      return null;
    }
    return entry;
  }

  private async readHeadOnDefault(
    executor: CommandExecutorPort,
    worktreePath: string,
    head: string | null,
    defaultRef: string,
  ): Promise<boolean | null> {
    if (head === null || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return null;
    const mergeBaseRun = await runRemovalGitRead(executor, worktreePath, [
      'merge-base',
      '--is-ancestor',
      head,
      defaultRef,
    ]);
    if (mergeBaseRun.error !== undefined || mergeBaseRun.exitCode === null) return null;
    if (mergeBaseRun.exitCode === 0) return true;
    if (mergeBaseRun.exitCode === 1) return false;
    return null;
  }

  private async readWorktreeStatus(
    executor: CommandExecutorPort,
    worktreePath: string,
    hardened: boolean = false,
  ): Promise<{ outcome: 'read'; status: WorktreeStatusCounts } | { outcome: 'unknown'; reason: string }> {
    const statusRun = hardened
      ? await runRemovalGitRead(executor, worktreePath, ['status', '--porcelain', '--untracked-files=all', STATUS_NESTED_GIT_ARG])
      : await executor.run(
          pinnedLocalGitArgv(worktreePath, [
            '--no-optional-locks',
            'status',
            '--porcelain',
            '--untracked-files=all',
            STATUS_NESTED_GIT_ARG,
          ]),
          { timeoutMs: GIT_TIMEOUT_MS },
        );
    if (statusRun.exitCode === null || statusRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'git status did not report an exit code' };
    }
    if (statusRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git status failed' };
    }
    const nested = await nestedRepositoryState(
      executor,
      worktreePath,
      GIT_TIMEOUT_MS,
      hardened ? removalGitReadArgv : pinnedLocalGitArgv,
    );
    if (nested !== 'absent') {
      return {
        outcome: 'unknown',
        reason: nested === 'present' ? 'a nested repository is checked out' : 'nested repositories could not be read',
      };
    }
    return { outcome: 'read', status: parseWorktreeStatusCounts(statusRun.stdout) };
  }

  private async readInProgressOperations(
    executor: CommandExecutorPort,
    worktreePath: string,
    hardened: boolean = false,
  ): Promise<{ outcome: 'read'; operations: string[] } | { outcome: 'unknown'; reason: string }> {
    const gitDirRun = hardened
      ? await runRemovalGitRead(executor, worktreePath, ['rev-parse', '--git-dir'])
      : await executor.run(pinnedLocalGitArgv(worktreePath, ['rev-parse', '--git-dir']), {
          timeoutMs: GIT_TIMEOUT_MS,
        });
    if (gitDirRun.exitCode === null || gitDirRun.error !== undefined) {
      return { outcome: 'unknown', reason: 'git rev-parse --git-dir did not report an exit code' };
    }
    if (gitDirRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'git rev-parse --git-dir failed' };
    }
    const rawGitDir = gitDirRun.stdout.trim();
    const gitDir = rawGitDir.startsWith('/') ? rawGitDir : path.join(worktreePath, rawGitDir);
    const inProgressOperations: string[] = [];
    for (const name of IN_PROGRESS_OPERATION_FILES) {
      const probeRun = await executor.run(['test', '-e', path.join(gitDir, name)], {
        timeoutMs: PROBE_TIMEOUT_MS,
        maxBufferBytes: REMOVAL_READ_MAX_BUFFER_BYTES,
      });
      if (probeRun.exitCode === null || probeRun.error !== undefined) {
        return { outcome: 'unknown', reason: 'operation file probe did not report an exit code' };
      }
      if (probeRun.exitCode === 0) {
        inProgressOperations.push(name);
      } else if (probeRun.exitCode !== 1) {
        // Only `test -e` exit 1 means "file absent". Any other exit is an
        // unanswered probe: it cannot establish that no operation is in
        // progress, so it is never treated as absent.
        return { outcome: 'unknown', reason: 'operation file probe failed with an unexpected exit' };
      }
    }
    return { outcome: 'read', operations: inProgressOperations };
  }

  private async readWorktreeSize(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<number | null> {
    const sizeRun = await executor.run(['du', '-sk', worktreePath], { timeoutMs: GIT_TIMEOUT_MS });
    if (sizeRun.exitCode !== 0 || sizeRun.error !== undefined) {
      return null;
    }
    const kb = parseDuKilobytes(sizeRun.stdout);
    return kb !== null ? kb * 1024 : null;
  }

  /**
   * KW2: read the free and total bytes of the filesystem holding a path.
   */
  async readFilesystemSpace(request: ReadFilesystemSpaceRequest): Promise<ReadFilesystemSpaceResult> {
    if (!isAbsoluteNormalisedPath(request.path)) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch {
      return { outcome: 'unknown', reason: 'no executor for the read' };
    }
    const run = await executor.run(['df', '-P', '-k', request.path], { timeoutMs: GIT_TIMEOUT_MS });
    if (run.exitCode === null || run.error !== undefined) {
      return { outcome: 'unknown', reason: 'df did not report an exit code' };
    }
    if (run.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'df failed' };
    }
    const lines = run.stdout.split('\n').filter((line) => line.trim() !== '');
    const last = lines[lines.length - 1];
    if (last === undefined) {
      return { outcome: 'unknown', reason: 'df printed no line' };
    }
    const fields = last.trim().split(/\s+/);
    const total = parseFilesystemKilobytes(fields[1]);
    const available = parseFilesystemKilobytes(fields[3]);
    if (total === null || available === null) {
      return { outcome: 'unknown', reason: 'df output could not be parsed' };
    }
    return { outcome: 'read', freeBytes: available * 1024, totalBytes: total * 1024 };
  }

  /**
   * KW2: the newest activity of one worktree — the reflog date, the index
   * mtime and the bounded tree walk, whichever is newest. `unknown` is true
   * when the tree walk did not finish (or could not be asked), never when the
   * answer is known.
   */
  private async readLastActivity(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<WorktreeLastActivity> {
    const { iso, unknown } = await this.readLastActivityDetailed(executor, worktreePath);
    return { iso, unknown };
  }

  /**
   * `readLastActivity` plus `coarse`: true when the reflog or index cannot be
   * read, when no index or file reading carries a sub-second part, or when the
   * newest of those readings (including a millisecond tie) has none. The reflog
   * time still counts towards the newest instant but never towards resolution.
   */
  private async readLastActivityDetailed(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<{ iso: string | null; unknown: boolean; coarse: boolean }> {
    // reflog: the newest reflog entry's timestamp; a non-zero exit or empty
    // stdout contributes nothing.
    let newestMs: number | null = null;
    const reflogMs = await readReflogActivityMs(executor, worktreePath);
    if (reflogMs !== null) {
      newestMs = reflogMs;
    }
    // An unreadable reflog is an unreadable activity source: too coarse to prove quiet.
    let coarse = reflogMs === null;

    // Detect the `stat` flavour once: GNU (`-c %Y`) or BSD (`-f %m`).
    const flavour = await detectStatFlavour(executor, worktreePath);

    let unknown = false;
    let readings: StatReadings = EMPTY_STAT_READINGS;
    if (flavour === null) {
      // Neither stat answered: the index mtime and the walk are unknown.
      unknown = true;
    } else {
      // Index mtime: resolve the index path, then stat it with the detected flavour.
      const indexMtime = await readIndexActivityMs(executor, worktreePath, flavour);
      if (indexMtime === null) {
        // An unreadable index is an unreadable activity source: too coarse to prove quiet.
        coarse = true;
      } else {
        readings = foldStatReading(readings, indexMtime);
      }

      // Bounded tree walk: newest file mtime under the worktree, skipping .git.
      const walk = await walkTreeActivity(executor, worktreePath, flavour);
      if (walk.newestMs !== null) {
        readings = foldStatReading(readings, {
          ms: walk.newestMs,
          fractional: !walk.newestCoarse,
        });
      }
      readings = { ...readings, anyFractional: readings.anyFractional || walk.anyFractional };
      if (walk.unknown) {
        unknown = true;
      }
    }

    if (!readings.anyFractional || readings.newestCoarse) {
      coarse = true;
    }
    if (readings.newestMs !== null && (newestMs === null || readings.newestMs > newestMs)) {
      newestMs = readings.newestMs;
    }
    if (newestMs === null) {
      return { iso: null, unknown: true, coarse };
    }
    return { iso: new Date(newestMs).toISOString(), unknown, coarse };
  }

  /**
   * K7-5a, step 3's read side: prove the existing path is exactly the
   * prepared worktree — a listed worktree of this clone, on `branch`, HEAD
   * at `baseCommit`, nothing uncommitted or untracked — or refuse. A
   * command that never reported an exit code is `unknown`, not a refusal.
   */
  private async alreadyPreparedOutcome(
    executor: CommandExecutorPort,
    clonePath: string,
    worktreePath: string,
    branch: string,
    baseCommit: string,
  ): Promise<PrepareLaneWorktreeResult> {
    const [headRun, statusRun, listRun] = await Promise.all([
      executor.run(
        // --abbrev-ref applies to every later argument, so the commit is asked for before it:
        // stdout is the toplevel, the full HEAD commit, then the branch name.
        pinnedLocalGitArgv(worktreePath, ['rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD']),
        { timeoutMs: GIT_TIMEOUT_MS },
      ),
      executor.run(
        pinnedLocalGitArgv(worktreePath, ['status', '--porcelain', '--untracked-files=all', STATUS_NESTED_GIT_ARG]),
        { timeoutMs: GIT_TIMEOUT_MS },
      ),
      executor.run(pinnedLocalGitArgv(clonePath, ['worktree', 'list', '--porcelain']), {
        timeoutMs: GIT_TIMEOUT_MS,
      }),
    ]);
    const commands = [headRun, statusRun, listRun];
    if (commands.some((run) => run.exitCode === null || run.error !== undefined)) {
      return { outcome: 'unknown' };
    }
    if (commands.some((run) => run.exitCode !== 0)) {
      return { outcome: 'refused', reason: 'path-exists-other' };
    }
    const revParseLines = headRun.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const [toplevel, head, checkedBranch] = revParseLines;
    const listedWorktrees = listRun.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => unquotePorcelainPath(line.slice('worktree '.length).trim()));
    // A symlinked worktree (macOS `/var/folders/...` → `/private/var/...`) has
    // `--show-toplevel` and `worktree list` print the physical path while the
    // request holds the path as given; accept either form. Unresolvable falls
    // back to the plain comparison.
    const physicalWorktreePath = await resolvePhysicalPath(
      executor,
      worktreePath,
      GIT_TIMEOUT_MS,
    );
    const toplevelMatches =
      toplevel === worktreePath ||
      (physicalWorktreePath !== null && toplevel === physicalWorktreePath);
    const listedMatches =
      listedWorktrees.includes(worktreePath) ||
      (physicalWorktreePath !== null && listedWorktrees.includes(physicalWorktreePath));
    const exactlyPrepared =
      toplevelMatches &&
      checkedBranch === branch &&
      head === baseCommit &&
      statusRun.stdout.trim() === '' &&
      listedMatches;
    if (!exactlyPrepared) {
      return { outcome: 'refused', reason: 'path-exists-other' };
    }
    const nested = await nestedRepositoryState(executor, worktreePath, GIT_TIMEOUT_MS);
    if (nested === 'unknown') {
      return { outcome: 'unknown' };
    }
    return nested === 'absent'
      ? { outcome: 'already-prepared' }
      : { outcome: 'refused', reason: 'path-exists-other' };
  }
}
