// @generated adapter scaffold — implemented for migration step 2 (verified ignored paths, bounded artifact collection).
/**
 * AttemptArtifactAdapter implements AttemptArtifactPort. Frozen briefs are
 * placed only under paths proven gitignored by the worktree's index, and
 * artifacts are collected only for a completion receipt bound to the attempt.
 * The collected record reports facts (missing notes included), never prose.
 *
 * Every command runs through the configured `CommandExecutorPort` (local or
 * ssh) with an explicit wall-clock budget: git commands, existence probes
 * and reads each get 60 s, and each brief write gets 120 s; a run that exceeds
 * its budget is killed and reported as a failure, never a success. The former
 * direct `sshHost` seam is gone: transport selection is the executor's job.
 * Each brief file is written by a fixed `sh` script whose arguments are paths
 * and names only: the brief bytes travel on the executor's stdin, so no shell
 * ever parses operator-authored prose. The script writes a new temporary file
 * in `.lane` and renames it into place.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as path from 'node:path';

import type {
  ArtifactManifestRemovalCheckResult,
  AttemptArtifactPort,
  CollectCompletedAttemptArtifactsRequest,
  CollectCompletedAttemptArtifactsResult,
  PlaceFrozenBriefRequest,
  PlaceFrozenBriefResult,
  SealArtifactManifestRequest,
  SealArtifactManifestResult,
  VerifyArtifactManifestRequest,
  VerifyArtifactManifestResult,
  VerifyIgnoredPathsRequest,
  VerifyIgnoredPathsResult,
} from '../../application/ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  MAX_ARTIFACT_MANIFEST_CHARS,
  artifactManifestRelativePath,
  artifactManifestTempRelativePath,
  buildArtifactManifest,
  compareArtifactManifest,
  parseArtifactManifest,
  serializeArtifactManifest,
  type ArtifactManifestEntry,
  type ObservedArtifact,
} from '../../domain/artifact-manifest.js';
import type { ChangedFileLines } from '../../domain/converging-review.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { validateWorktreeRelativePath } from '../../domain/worktree-path.js';
import { inGatePollSource } from './PassPhaseRecorder.adapter.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { artifactMemoHostKey, type PassScopedArtifactMemo } from './PassScopedArtifactMemo.helper.js';
import { LaneCommitNotReceivedError, cloneForLaneFolder, runGitInClone, type ReceivedCommitSource } from './ReceivedCommitReads.helper.js';
import { resolveWorktreeTarget, worktreeRootRefusal } from './WorkspaceAdapter.adapter.js';
import {
  WORKTREE_ROUND_TAGS,
  WORKTREE_ROUND_TIMEOUT_MS,
  runProbeRound,
  singleRecord,
  worktreeRoundArgv,
} from './WorktreeProbeBatch.helper.js';

export interface AttemptArtifactAdapterOptions {
  /**
   * Executor owning the worktree's host commands. Frozen brief bytes travel
   * on the executor's stdin, so no remote shell ever parses
   * operator-authored prose.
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
   * Optional pass-scoped memo of the two frozen-brief reads (`readBriefFile`,
   * `readBriefManifest`). A hit replaces one read command with the stdout of
   * an earlier successful read in the same pass; the caller still compares the
   * bytes. Omitted, every read runs the command.
   */
  readonly passScopedMemo?: PassScopedArtifactMemo;
  /**
   * The attempt records and their clones. The reads at a commit of a lane that works in a repository of its own go to
   * the clone, by its record. Omitted, every read goes to the folder the caller names.
   */
  readonly receivedCommits?: ReceivedCommitSource;
}

/**
 * The recorded host is not resolvable in the installation (unknown, renamed or
 * unsupported): a permanent refusal, never a transient read failure. The
 * conductor's dispatch retry recognises it by `name` and parks at once.
 */
class UnresolvableRecordedHostError extends Error {
  override readonly name = 'UnresolvableRecordedHostError';
}

/** Wall-clock budget for one manifest-sealing command (`mkdir`, `mv`, `rm`). */
const BRIEF_WRITE_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for one stdin write of brief or manifest bytes. */
const TEE_TIMEOUT_MS = 120 * 1000;

/** Wall-clock budget for one read-only git command in the worktree. */
const GIT_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for one existence probe (`test -e`). */
const PROBE_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for one file read. */
const CAT_TIMEOUT_MS = 60 * 1000;

/** Wall-clock budget for one hash/size command (`wc`, `sha256sum`). */
const HASH_TIMEOUT_MS = 120 * 1000;

/** Most distinct brief reads in flight at once that share a promise. */
const BRIEF_READ_IN_FLIGHT_MAX = 64;

/** Script exit: the lane folder, or a path to be read, is not the plain entry it must be. */
const NOT_PLAIN_EXIT = 45;

/** Script exit: a folder holds the name a brief file is to be placed at. */
const FOLDER_AT_NAME_EXIT = 46;

const LANE_FOLDER_REFUSAL = 'the lane folder is not a plain folder';

const BRIEF_LINK_REFUSAL = 'the brief path is a link';

/** The shell test that the lane folder, named by `folder`, is absent or a real folder and not a link. */
function laneFolderCheck(folder: string): string {
  return `if [ -L ${folder} ] || { [ -e ${folder} ] && [ ! -d ${folder} ]; }; then exit ${NOT_PLAIN_EXIT}; fi`;
}

/** `$1` is the lane folder. */
const CHECK_LANE_FOLDER = laneFolderCheck('"$1"');

/**
 * Place stdin at `.lane/$2` of the worktree `$1` by way of the new file `.lane/$3`. The shell stands in the lane folder
 * and checks where it really stands before writing. The rename replaces what holds the name instead of writing through it.
 */
const PLACE_BRIEF_FILE = [
  'root=$(cd -- "$1" && pwd -P) || exit 1',
  laneFolderCheck('"$1/.lane"'),
  '[ -d "$1/.lane" ] || mkdir "$1/.lane" || exit 1',
  'cd -- "$1/.lane" || exit 1',
  `[ "$(pwd -P)" = "\${root%/}/.lane" ] || exit ${NOT_PLAIN_EXIT}`,
  'set -C',
  'tmp=$3',
  ': > "./$tmp" || exit 1',
  'trap \'rm -f -- "./$tmp"\' EXIT',
  'trap \'exit 1\' HUP INT TERM',
  'cat >> "./$tmp" || exit 1',
  'if [ -L "./$2" ]; then rm -f -- "./$2" || exit 1; fi',
  `if [ -d "./$2" ]; then exit ${FOLDER_AT_NAME_EXIT}; fi`,
  'mv -f -- "./$tmp" "./$2" || exit 1',
].join('\n');

/**
 * Print the file `$2`. A link at `$2`, or at the lane folder `$1` on the way to it, is refused; anything else that is not
 * a regular file reads as absent.
 */
const PRINT_BRIEF_FILE = [
  `case $2 in "$1"/*) if [ -L "$1" ]; then exit ${NOT_PLAIN_EXIT}; fi ;; esac`,
  `if [ -L "$2" ]; then exit ${NOT_PLAIN_EXIT}; fi`,
  '[ -f "$2" ] || exit 1',
  'exec cat -- "$2"',
].join('\n');

/** How much of the end of a session's output is read, in bytes; one error record is far shorter. */
const SESSION_TAIL_BYTES = 65_536;

const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]{1,124}$/;

/** Print the end of the file `$2`; a link there or at the lane folder `$1`, or no regular file, prints nothing. */
const PRINT_SESSION_TAIL = [
  'if [ -L "$1" ] || [ -L "$2" ] || [ ! -f "$2" ]; then exit 1; fi',
  'exec tail -c "$3" -- "$2"',
].join('\n');

/**
 * Whether the end of a session's output is the runner's own record of a provider rate limit. Only the last line counts,
 * and only as a record of exactly this session: a limit that was followed by work is not how the session ended, and the
 * same words inside a model's answer or a tool result sit in a record of another type.
 */
function endsOnRateLimitRecord(tail: string, sessionId: string): boolean {
  // A last line without its line feed may be cut off.
  if (!tail.endsWith('\n')) {
    return false;
  }
  const lines = tail.trimEnd().split('\n');
  const last = jsonObjectOf(lines[lines.length - 1] ?? '');
  const error = last?.['error'] as Readonly<Record<string, unknown>> | null | undefined;
  return (
    last?.['type'] === 'error' &&
    last['sessionID'] === sessionId &&
    error?.['type'] === 'provider.rate-limit' &&
    error['status'] === 429
  );
}

function jsonObjectOf(line: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Readonly<Record<string, unknown>>) : null;
  } catch {
    return null;
  }
}

/** The refusal reason of one brief write, or null when the file was placed. */
function briefWriteRefusal(label: 'prose' | 'manifest', write: CommandRunResult): string | null {
  if (write.exitCode === 0) return null;
  if (write.exitCode === NOT_PLAIN_EXIT || write.exitCode === FOLDER_AT_NAME_EXIT) return LANE_FOLDER_REFUSAL;
  return `Unable to place brief ${label}: ${write.error ?? write.stderr.trim()}`;
}

/** The output of a git command that succeeded; any other result throws. */
function gitStdoutOf(result: CommandRunResult, args: readonly string[], place: string): string {
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed in ${place}: exit ${String(result.exitCode)}` +
        (result.stderr.trim() !== '' ? `: ${result.stderr.trim()}` : ''),
    );
  }
  return result.stdout;
}

/** A valid SHA-256 hex digest: 64 lowercase hexadecimal characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A valid content-addressed artifact manifest worktree-relative path. */
const MANIFEST_PATH_PATTERN = /^\.lane\/artifacts-manifest-[0-9a-f]{16}\.json$/;

/** KF-33a: a commit id this diff accepts — 40 or 64 lowercase hexadecimal characters. */
const COMMIT_HEX = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** The longest diff text `readChangedLineRanges` parses, in characters. */
const MAX_LINE_RANGE_DIFF_CHARS = 2_000_000;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const INDEX_LINE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: \d{6})?$/;
/** An added or a deleted empty file (the empty blob in either object format): the only change of content without a hunk. */
const EMPTY_FILE_INDEX = /^index (?:0+\.\.(?:e69de29|473a0f4)[0-9a-f]*|(?:e69de29|473a0f4)[0-9a-f]*\.\.0+)$/;
const NO_FINAL_NEWLINE = '\\ No newline at end of file';

/** What one step of the diff parser read, and the line after it; null as a whole for text it does not know. */
type DiffStep<V> = { readonly value: V; readonly next: number } | null;
type ChangedLineRange = ChangedFileLines['ranges'][number];

/** The path of a `diff --git` line; both sides name it, as renames are off. A quoted path never fits. */
function diffHeaderPathOf(line: string): string | null {
  const names = line.startsWith('diff --git a/') ? line.slice('diff --git '.length) : '';
  const path = names.slice('a/'.length, (names.length - 1) / 2);
  return path !== '' && names === `a/${path} b/${path}` ? path : null;
}

/** The line after `count` content lines of one side and their "no newline" mark; null when one is missing. */
function afterContentLines(lines: readonly string[], start: number, sign: '-' | '+', count: number): number | null {
  if (count === 0) {
    return start;
  }
  for (let read = 0; read < count; read += 1) {
    if (lines[start + read]?.startsWith(sign) !== true) {
      return null;
    }
  }
  const next = start + count;
  return lines[next] === NO_FINAL_NEWLINE ? next + 1 : next;
}

/** One hunk with exactly the content lines its header names, so content that looks like a header is never read as one. */
function diffHunkAt(lines: readonly string[], start: number): DiffStep<ChangedLineRange> {
  const header = HUNK_HEADER.exec(lines[start] ?? '');
  if (header === null) {
    return null;
  }
  const [oldStart, oldCount, newStart, newCount] = [header[1], header[2] ?? '1', header[3], header[4] ?? '1'].map(Number) as [number, number, number, number];
  const safe = [oldStart, oldCount, newStart, newCount, oldStart + oldCount, newStart + Math.max(1, newCount)].every(Number.isSafeInteger);
  if (!safe || oldCount + newCount === 0 || (newCount > 0 && newStart === 0)) {
    return null;
  }
  const afterOld = afterContentLines(lines, start + 1, '-', oldCount);
  const next = afterOld === null ? null : afterContentLines(lines, afterOld, '+', newCount);
  if (next === null) {
    return null;
  }
  // A pure deletion has no line of its own on the new side: the two lines around the gap stand for it.
  const value =
    newCount > 0
      ? { first: newStart, last: newStart + newCount - 1 }
      : { first: Math.max(1, newStart), last: newStart + 1 };
  return { value, next };
}

/** The hunks from `start` on, at least one. */
function diffHunksAt(lines: readonly string[], start: number): DiffStep<readonly ChangedLineRange[]> {
  const value: ChangedLineRange[] = [];
  let next = start;
  do {
    const hunk = diffHunkAt(lines, next);
    if (hunk === null) {
      return null;
    }
    value.push(hunk.value);
    next = hunk.next;
  } while (lines[next]?.startsWith('@@') === true);
  return { value, next };
}

type DiffFileStatus = 'changed' | 'mode' | 'added' | 'deleted';

/** The mode lines after a `diff --git` line, if there are any. */
function diffFileStatusAt(lines: readonly string[], start: number): { readonly value: DiffFileStatus; readonly next: number } {
  const line = lines[start] ?? '';
  if (/^old mode \d{6}$/.test(line) && /^new mode \d{6}$/.test(lines[start + 1] ?? '')) {
    return { value: 'mode', next: start + 2 };
  }
  if (/^new file mode \d{6}$/.test(line)) {
    return { value: 'added', next: start + 1 };
  }
  return /^deleted file mode \d{6}$/.test(line) ? { value: 'deleted', next: start + 1 } : { value: 'changed', next: start };
}

/** Whether two lines are the `---` and `+++` lines of a path; git ends a path that holds a space with a tab. */
function namesPath(lines: readonly string[], start: number, path: string, status: DiffFileStatus): boolean {
  const names = (line: string | undefined, name: string): boolean => line === name || line === `${name}\t`;
  return (
    names(lines[start], status === 'added' ? '--- /dev/null' : `--- a/${path}`) &&
    names(lines[start + 1], status === 'deleted' ? '+++ /dev/null' : `+++ b/${path}`)
  );
}

/** One file of the diff. */
function diffFileAt(lines: readonly string[], start: number): DiffStep<ChangedFileLines> {
  const path = diffHeaderPathOf(lines[start] ?? '');
  if (path === null) {
    return null;
  }
  const status = diffFileStatusAt(lines, start + 1);
  const index = lines[status.next] ?? '';
  if (!INDEX_LINE.test(index)) {
    // Without an index line the content is the same, so only a change of the mode is a change at all.
    return status.value === 'mode' ? { value: { path, ranges: [] }, next: status.next } : null;
  }
  const next = status.next + 1;
  if ((status.value === 'added' || status.value === 'deleted') && EMPTY_FILE_INDEX.test(index)) {
    return { value: { path, ranges: [] }, next };
  }
  const hunks = namesPath(lines, next, path, status.value) ? diffHunksAt(lines, next + 2) : null;
  if (hunks === null) {
    return null;
  }
  return { value: { path, ranges: status.value === 'deleted' ? [] : hunks.value }, next: hunks.next };
}

/**
 * The new-side line ranges of a `git diff --unified=0` between two commits, one entry per file. Null, never a part of
 * the list, for text over the limit and for any line that is neither a known header nor content a hunk counted: a
 * quoted path, a binary file, a broken header, text that ends too early.
 */
function changedLineRangesOf(diff: string): readonly ChangedFileLines[] | null {
  if (diff.length > MAX_LINE_RANGE_DIFF_CHARS) {
    return null;
  }
  if (diff === '') {
    return [];
  }
  const lines = diff.split('\n');
  // Every line of a whole diff ends with a newline, so the last piece is empty.
  if (lines.pop() !== '') {
    return null;
  }
  const files: ChangedFileLines[] = [];
  let next = 0;
  while (next < lines.length) {
    const file = diffFileAt(lines, next);
    if (file === null) {
      return null;
    }
    // A file that became a link, or the reverse, is reported as deleted and then as added.
    const before = files.at(-1)?.path === file.value.path ? files.pop() : undefined;
    files.push({ path: file.value.path, ranges: [...(before?.ranges ?? []), ...file.value.ranges] });
    next = file.next;
  }
  return files;
}

/**
 * Every git command this adapter runs in a lane folder: the shared settings hold whatever the folder's own
 * `.git/config` says, and nothing is fetched for an object that is missing.
 */
function folderGitArgv(worktreePath: string, args: readonly string[]): string[] {
  return ['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', worktreePath, ...CLONE_GIT_CONFIG_PINS, ...args];
}

/** Cryptographic SHA-256 hex digest injected by production composition roots. */
export function sha256HexDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** The in-flight map key: the memo generation first, so a read never joins a read begun in an earlier pass. */
function briefFlightKey(
  key: { readonly host: string; readonly worktreePath: string; readonly relativePath: string },
  generation: number | undefined,
): string {
  return `${generation ?? 'none'}\0${key.host}\0${key.worktreePath}\0${key.relativePath}`;
}

/** The memo's change counter; a memo without one never reports a change. */
function memoGeneration(memo: PassScopedArtifactMemo): number | undefined {
  try {
    return memo.generation;
  } catch {
    return undefined;
  }
}

export class AttemptArtifactAdapter implements AttemptArtifactPort {
  private readonly briefReadsInFlight = new Map<string, Promise<string | null>>();

  constructor(private readonly options?: AttemptArtifactAdapterOptions) {}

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
        throw new UnresolvableRecordedHostError(resolved.reason);
      }
      return resolved.executor;
    }
    const executor = this.options?.executor;
    if (executor === undefined) {
      throw new Error('AttemptArtifactAdapter requires a configured CommandExecutorPort executor');
    }
    return executor;
  }

  async verifyIgnoredPaths(request: VerifyIgnoredPathsRequest): Promise<VerifyIgnoredPathsResult> {
    // The check runs through the same executor as the writes: with a
    // recorded host the worktree lives on that host, so the git check-ignore
    // must run there too; without one (manual prepare) it keeps the
    // configured executor.
    const executor = this.executorFor(request.recordedHost);
    const offendingPaths: string[] = [];
    for (const candidatePath of request.candidatePaths) {
      const ignored = await this.checkIgnored(request.worktreePath, candidatePath, executor);
      if (!ignored) offendingPaths.push(candidatePath);
    }
    if (offendingPaths.length > 0) {
      return { outcome: 'not-ignored', offendingPaths };
    }
    return { outcome: 'ignored', checkedPaths: [...request.candidatePaths] };
  }

  async placeFrozenBrief(request: PlaceFrozenBriefRequest): Promise<PlaceFrozenBriefResult> {
    // Brief placement joins only fixed `.lane` names, but the worktree itself
    // must still be a sound containment prefix before any command runs.
    const rootRefusal = worktreeRootRefusal(request.worktreePath);
    if (rootRefusal !== null) {
      return { outcome: 'refused', reason: rootRefusal };
    }
    const executor = this.executorFor(request.recordedHost);
    const briefTargets = ['.lane/brief.md', '.lane/brief-manifest.json'];
    // The lane folder is checked before git is asked about paths inside it.
    const laneDirectory = path.join(request.worktreePath, '.lane');
    const laneCheck = await executor.run(['sh', '-c', CHECK_LANE_FOLDER, 'sh', laneDirectory], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (laneCheck.exitCode === NOT_PLAIN_EXIT) {
      return { outcome: 'refused', reason: LANE_FOLDER_REFUSAL };
    }
    if (laneCheck.exitCode !== 0) {
      return {
        outcome: 'refused',
        reason: `Unable to check the lane folder: ${laneCheck.error ?? laneCheck.stderr.trim()}`,
      };
    }
    // The ignored-path check runs through the same executor as the writes:
    // with a recorded host the placement resolves, the worktree lives on
    // that host, so the git check-ignore must run there too.
    const offendingPaths: string[] = [];
    for (const briefTarget of briefTargets) {
      if (!(await this.checkIgnored(request.worktreePath, briefTarget, executor))) {
        offendingPaths.push(briefTarget);
      }
    }
    if (offendingPaths.length > 0) {
      return { outcome: 'refused', reason: 'Brief target paths are not gitignored' };
    }
    const prosePath = path.join(laneDirectory, 'brief.md');
    const manifestPath = path.join(laneDirectory, 'brief-manifest.json');
    const writes = [
      { label: 'prose', name: 'brief.md', input: request.proseMarkdown },
      { label: 'manifest', name: 'brief-manifest.json', input: request.manifestJson },
    ] as const;
    // Any brief bytes a pass memo holds are about to be replaced; drop them
    // before the first write and again once the writes are over, so a read
    // that raced a write cannot leave the old bytes behind.
    this.dropMemoizedBrief(briefTargets, request.worktreePath, request.recordedHost);
    try {
      for (const { label, name, input } of writes) {
        const temporaryName = `.brief-${randomBytes(16).toString('hex')}.tmp`;
        const write = await executor.run(
          ['sh', '-c', PLACE_BRIEF_FILE, 'sh', request.worktreePath, name, temporaryName],
          { input, timeoutMs: TEE_TIMEOUT_MS },
        );
        const reason = briefWriteRefusal(label, write);
        if (reason !== null) {
          return { outcome: 'refused', reason };
        }
      }
      return { outcome: 'placed', prosePath, manifestPath };
    } finally {
      this.dropMemoizedBrief(briefTargets, request.worktreePath, request.recordedHost);
    }
  }

  /** The pass-memo key of one worktree-relative file, or null when the memo is off or the host is not plain data. */
  private briefMemoKey(
    worktreePath: string,
    relativePath: string,
    recordedHost: AttemptRunnerRecord | null | undefined,
  ): { readonly host: string; readonly worktreePath: string; readonly relativePath: string } | null {
    if (this.options?.passScopedMemo === undefined) return null;
    const host = artifactMemoHostKey(recordedHost);
    if (host.outcome !== 'ok') return null;
    return {
      host: host.host,
      worktreePath: path.posix.normalize(worktreePath).replace(/\/+$/, ''),
      relativePath: path.posix.normalize(relativePath),
    };
  }

  /** Drop the shared in-flight reads of one key, whichever pass generation started them. */
  private dropBriefFlights(memoKey: {
    readonly host: string;
    readonly worktreePath: string;
    readonly relativePath: string;
  }): void {
    const tail = briefFlightKey(memoKey, undefined).slice('none'.length);
    for (const flightKey of [...this.briefReadsInFlight.keys()]) {
      if (flightKey.endsWith(tail)) this.briefReadsInFlight.delete(flightKey);
    }
  }

  /** Forget the memoized bytes (and any shared in-flight read) of the given worktree-relative files. */
  private dropMemoizedBrief(
    relativePaths: readonly string[],
    worktreePath: string,
    recordedHost: AttemptRunnerRecord | null | undefined,
  ): void {
    const memo = this.options?.passScopedMemo;
    if (memo === undefined) return;
    for (const relativePath of relativePaths) {
      const memoKey = this.briefMemoKey(worktreePath, relativePath, recordedHost);
      if (memoKey === null) continue;
      this.dropBriefFlights(memoKey);
      try {
        memo.invalidate(memoKey);
      } catch {
        // A memo that throws never changes what placement reports.
      }
    }
  }

  async collectCompletedAttemptArtifacts(
    request: CollectCompletedAttemptArtifactsRequest,
  ): Promise<CollectCompletedAttemptArtifactsResult> {
    if (request.completionReceipt.attemptId !== request.attemptId) {
      return { outcome: 'refused', reason: 'Completion receipt attemptId mismatch' };
    }

    const { worktreePath } = request;
    // A recorded host the helper refuses is a deterministic refusal, not a
    // transport failure: answer a typed refusal so the conductor journals
    // `collect-refused` instead of re-running the same throw on every pass.
    let executor: CommandExecutorPort;
    try {
      executor = this.executorFor(request.recordedHost);
    } catch (error) {
      return { outcome: 'refused', reason: error instanceof Error ? error.message : String(error) };
    }
    const headCommit = await this.readHead(worktreePath, executor);
    // `<base>..` with nothing after it means `<base>..HEAD` to git.
    if (headCommit === '') {
      return { outcome: 'refused', reason: 'The worktree has no head commit' };
    }

    let commitsSinceBase: string[];
    try {
      const stdout = await this.runGit(worktreePath, [
        'rev-list',
        `${request.baseCommit}..${headCommit}`,
      ], executor);
      commitsSinceBase = stdout.split('\n').filter((line) => line.trim() !== '');
    } catch (error) {
      throw new Error(
        `Unable to list commits since base ${request.baseCommit} in ${worktreePath}: ${String(error)}`,
        { cause: error },
      );
    }

    const notesPath = path.join(worktreePath, '.lane', 'notes.md');
    const notesExists = await this.pathExists(worktreePath, notesPath, executor);
    const notes: 'present' | 'missing' = notesExists ? 'present' : 'missing';

    const candidateArtifactPaths = [
      ...request.expectedArtifactPaths,
      ...(notes === 'present' ? ['.lane/notes.md'] : []),
    ];
    const collectedArtifactPaths: string[] = [];
    const seenPaths = new Set<string>();
    for (const artifactPath of candidateArtifactPaths) {
      if (seenPaths.has(artifactPath)) continue;
      seenPaths.add(artifactPath);
      // Every caller-supplied expected-artifact path is contained here: an
      // absolute or escaping entry is refused before any probe runs.
      const exists = await this.pathExists(
        worktreePath,
        resolveWorktreeTarget(worktreePath, artifactPath),
        executor,
      );
      if (exists) collectedArtifactPaths.push(artifactPath);
    }

    // The commit list and the probes belong to the head read first only if it did not move.
    if ((await this.readHead(worktreePath, executor)) !== headCommit) {
      return { outcome: 'refused', reason: 'The worktree head changed during the collection' };
    }

    return {
      outcome: 'collected',
      artifacts: { headCommit, commitsSinceBase, collectedArtifactPaths, notes },
    };
  }

  /** The worktree's current head commit, trimmed; a failed read throws. */
  private async readHead(worktreePath: string, executor: CommandExecutorPort): Promise<string> {
    try {
      return (await this.runGit(worktreePath, ['rev-parse', 'HEAD'], executor)).trim();
    } catch (error) {
      throw new Error(`Unable to read HEAD commit in ${worktreePath}: ${String(error)}`, {
        cause: error,
      });
    }
  }

  /** Read-only git in the worktree, through the executor, within its budget. */
  private async runGit(
    worktreePath: string,
    args: readonly string[],
    executor: CommandExecutorPort,
  ): Promise<string> {
    const result = await executor.run(
      folderGitArgv(worktreePath, args),
      {
        timeoutMs: GIT_TIMEOUT_MS,
      },
    );
    return gitStdoutOf(result, args, worktreePath);
  }

  /**
   * One read at `commit`: in the clone for a lane that works in a repository of its own, else in the folder. Null when
   * it failed; a commit the clone has not received throws `LaneCommitNotReceivedError`.
   */
  private async readAtCommit(
    worktreePath: string,
    commit: string,
    args: readonly string[],
    recordedHost: AttemptRunnerRecord | null | undefined,
  ): Promise<string | null> {
    try {
      const executor = this.executorFor(recordedHost);
      const source = this.options?.receivedCommits;
      const clonePath = source === undefined ? null : await cloneForLaneFolder(source, worktreePath, recordedHost, commit);
      return clonePath === null
        ? await this.runGit(worktreePath, args, executor)
        : gitStdoutOf(await runGitInClone(executor, clonePath, commit, args, { timeoutMs: GIT_TIMEOUT_MS }), args, clonePath);
    } catch (error) {
      if (error instanceof LaneCommitNotReceivedError) {
        throw error;
      }
      return null;
    }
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

  /** Exit 0 means ignored; exit 1 means not ignored; anything else is an error. */
  private async checkIgnored(
    worktreePath: string,
    candidatePath: string,
    executor: CommandExecutorPort = this.executorFor(),
  ): Promise<boolean> {
    const result = await executor.run(
      folderGitArgv(worktreePath, ['check-ignore', '-q', '--', candidatePath]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new Error(
      `git check-ignore failed for ${candidatePath} in ${worktreePath}: exit ${String(result.exitCode)}` +
        (result.error !== undefined ? ` (${result.error})` : ''),
    );
  }

  /**
   * Resolve the worktree's canonical path once on the target host via
   * `realpath -- <worktreePath>`.
   */
  private async resolveCanonicalWorktreePath(
    worktreePath: string,
    executor: CommandExecutorPort,
  ): Promise<string | null> {
    const result = await executor.run(['realpath', '--', worktreePath], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      return null;
    }
    const canonical = result.stdout.replace(/\r?\n$/, '');
    return canonical.startsWith('/') ? canonical : null;
  }

  /**
   * Probe whether a path is either absent (`test -e` false and `test -L`
   * false) or an existing regular file (`test -L` false and `test -f` true).
   */
  private async isAbsentOrRegularFile(
    targetPath: string,
    executor: CommandExecutorPort,
  ): Promise<boolean> {
    const [existsProbe, symlinkProbe] = await Promise.all([
      executor.run(['test', '-e', targetPath], { timeoutMs: PROBE_TIMEOUT_MS }),
      executor.run(['test', '-L', targetPath], { timeoutMs: PROBE_TIMEOUT_MS }),
    ]);
    if (
      (existsProbe.exitCode !== 0 && existsProbe.exitCode !== 1) ||
      (symlinkProbe.exitCode !== 0 && symlinkProbe.exitCode !== 1)
    ) {
      throw new Error(`Unable to probe ${targetPath}`);
    }
    if (symlinkProbe.exitCode === 0) {
      return false;
    }
    if (existsProbe.exitCode === 1) {
      return true;
    }
    const regularProbe = await executor.run(['test', '-f', targetPath], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (regularProbe.exitCode !== 0 && regularProbe.exitCode !== 1) {
      throw new Error(`Unable to probe ${targetPath}`);
    }
    return regularProbe.exitCode === 0;
  }

  /**
   * Measure one contained worktree-relative artifact path: an existence probe,
   * a regular-file probe, a canonical-path check (`realpath -- <path>` must
   * equal the worktree's canonical path plus the relative path, so symbolic
   * links in any path component are refused), a byte count and a SHA-256
   * digest, all through the same executor. Absent and non-regular results are
   * facts; a command failure is an error.
   */
  private async measureArtifact(
    worktreePath: string,
    canonicalWorktreePath: string,
    relativePath: string,
    executor: CommandExecutorPort,
  ): Promise<ObservedArtifact> {
    const target = resolveWorktreeTarget(worktreePath, relativePath);
    const exists = await this.pathExists(worktreePath, target, executor);
    if (!exists) {
      return { path: relativePath, state: 'absent' };
    }
    const symlinkProbe = await executor.run(['test', '-L', target], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (symlinkProbe.exitCode === 0) {
      return { path: relativePath, state: 'not-a-file' };
    }
    if (symlinkProbe.exitCode !== 1) {
      throw new Error(
        `Unable to probe ${target}: exit ${String(symlinkProbe.exitCode)}` +
          (symlinkProbe.error !== undefined ? `: ${symlinkProbe.error}` : ''),
      );
    }
    const regularProbe = await executor.run(['test', '-f', target], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (regularProbe.exitCode === 1) {
      return { path: relativePath, state: 'not-a-file' };
    }
    if (regularProbe.exitCode !== 0) {
      throw new Error(
        `Unable to probe ${target}: exit ${String(regularProbe.exitCode)}` +
          (regularProbe.error !== undefined ? `: ${regularProbe.error}` : ''),
      );
    }
    const canonicalProbe = await executor.run(['realpath', '--', target], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (canonicalProbe.exitCode !== 0) {
      return { path: relativePath, state: 'not-a-file' };
    }
    const canonicalTarget = canonicalProbe.stdout.replace(/\r?\n$/, '');
    const expectedCanonical = resolveWorktreeTarget(canonicalWorktreePath, relativePath);
    if (canonicalTarget !== expectedCanonical) {
      return { path: relativePath, state: 'not-a-file' };
    }
    const sizeRun = await executor.run(['wc', '-c', target], {
      timeoutMs: HASH_TIMEOUT_MS,
    });
    if (sizeRun.exitCode !== 0) {
      throw new Error(
        'Unable to measure ' + target + ': exit ' + String(sizeRun.exitCode) +
          (sizeRun.error !== undefined ? ': ' + sizeRun.error : ''),
      );
    }
    const size = Number(sizeRun.stdout.trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('Unable to read size of ' + target);
    }
    const digestRun = await executor.run(['sha256sum', target], {
      timeoutMs: HASH_TIMEOUT_MS,
    });
    if (digestRun.exitCode !== 0) {
      throw new Error(
        'Unable to measure ' + target + ': exit ' + String(digestRun.exitCode) +
          (digestRun.error !== undefined ? ': ' + digestRun.error : ''),
      );
    }
    let digestText = digestRun.stdout.trim();
    if (digestText.startsWith('\\')) {
      digestText = digestText.slice(1);
    }
    const sha256 = digestText.slice(0, 64);
    if (!SHA256_HEX.test(sha256)) {
      throw new Error('Unable to read digest of ' + target);
    }
    return { path: relativePath, state: 'file', size, sha256 };
  }

  /**
   * One contained worktree-relative file read. The caller resolves the
   * target path with `resolveWorktreeTarget` first, so an absolute or
   * escaping path is refused before any `cat` runs. A null exit code
   * (spawn failure, timeout) is a failed read, not an absent file; only
   * exit 1 and friends mean "no such file".
   */
  private async readContainedFile(
    worktreePath: string,
    targetPath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    const executor = this.executorFor(recordedHost);
    const result = await executor.run(['cat', targetPath], { timeoutMs: CAT_TIMEOUT_MS });
    if (result.exitCode === null) {
      throw new Error(
        `Unable to read ${targetPath}` + (result.error !== undefined ? `: ${result.error}` : ''),
      );
    }
    return result.exitCode === 0 ? result.stdout : null;
  }

  /**
   * One contained brief read: null for an absent file, a throw for a link, a
   * spawn failure or a timeout.
   */
  private async readBriefContained(
    worktreePath: string,
    targetPath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    const executor = this.executorFor(recordedHost);
    const laneDirectory = path.join(worktreePath, '.lane');
    const result = await executor.run(['sh', '-c', PRINT_BRIEF_FILE, 'sh', laneDirectory, targetPath], {
      timeoutMs: CAT_TIMEOUT_MS,
    });
    if (result.exitCode === null) {
      throw new Error(
        `Unable to read ${targetPath}` + (result.error !== undefined ? `: ${result.error}` : ''),
      );
    }
    if (result.exitCode === NOT_PLAIN_EXIT) {
      throw new Error(BRIEF_LINK_REFUSAL);
    }
    return result.exitCode === 0 ? result.stdout : null;
  }

  async sessionEndedOnRateLimit(
    worktreePath: string,
    sessionId: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return false;
    }
    const laneDirectory = path.join(worktreePath, '.lane');
    const target = path.join(laneDirectory, `ocm-run.${sessionId}.log`);
    const result = await this.executorFor(recordedHost).run(
      ['sh', '-c', PRINT_SESSION_TAIL, 'sh', laneDirectory, target, String(SESSION_TAIL_BYTES)],
      { timeoutMs: CAT_TIMEOUT_MS },
    );
    return result.exitCode === 0 && endsOnRateLimitRecord(result.stdout, sessionId);
  }

  /**
   * Write the attempt's content-addressed artifact manifest atomically
   * (unique temp file, then `mv`) and read it back, and only then report
   * `sealed`. The manifest paths must be gitignored; every listed artifact
   * must be a regular file inside the canonical worktree at sealing.
   */
  async sealArtifactManifest(request: SealArtifactManifestRequest): Promise<SealArtifactManifestResult> {
    const rootRefusal = worktreeRootRefusal(request.worktreePath);
    if (rootRefusal !== null) {
      return { outcome: 'refused', reason: rootRefusal };
    }
    for (const artifactPath of request.artifactPaths) {
      const refusedReason = validateWorktreeRelativePath(artifactPath);
      if (refusedReason !== null) {
        return {
          outcome: 'refused',
          reason: `artifact path '${artifactPath}' is refused: ${refusedReason}`,
        };
      }
    }
    const executor = this.executorFor(request.recordedHost);
    const canonicalWorktreePath = await this.resolveCanonicalWorktreePath(
      request.worktreePath,
      executor,
    );
    if (canonicalWorktreePath === null) {
      return {
        outcome: 'refused',
        reason: `Unable to resolve canonical worktree path for ${request.worktreePath}`,
      };
    }
    const uniquePaths = [...new Set(request.artifactPaths)];
    const observed = await Promise.all(
      uniquePaths.map((p) =>
        this.measureArtifact(request.worktreePath, canonicalWorktreePath, p, executor),
      ),
    );
    for (const observation of observed) {
      if (observation.state === 'absent') {
        return { outcome: 'refused', reason: `artifact '${observation.path}' is absent at sealing` };
      }
      if (observation.state === 'not-a-file') {
        return {
          outcome: 'refused',
          reason: `artifact '${observation.path}' is not a regular file and cannot be sealed`,
        };
      }
    }
    const entries: ArtifactManifestEntry[] = observed
      .filter((o): o is Extract<ObservedArtifact, { state: 'file' }> => o.state === 'file')
      .map((o) => ({ path: o.path, size: o.size, sha256: o.sha256 }));
    const manifest = buildArtifactManifest(request.attemptId, entries);
    const text = serializeArtifactManifest(manifest);
    const manifestSha256 = sha256HexDigest(text);
    const manifestRelativePath = artifactManifestRelativePath(manifestSha256);
    const tempRelativePath = artifactManifestTempRelativePath(
      manifestRelativePath,
      randomBytes(4).toString('hex'),
    );
    const finalPath = resolveWorktreeTarget(request.worktreePath, manifestRelativePath);
    const tempPath = resolveWorktreeTarget(request.worktreePath, tempRelativePath);
    const laneDir = path.dirname(finalPath);
    const mkdir = await executor.run(['mkdir', '-p', laneDir], {
      timeoutMs: BRIEF_WRITE_TIMEOUT_MS,
    });
    if (mkdir.exitCode !== 0) {
      return {
        outcome: 'refused',
        reason: `Unable to create lane directory: ${mkdir.error ?? mkdir.stderr.trim()}`,
      };
    }
    const [laneDirProbe, laneLinkProbe] = await Promise.all([
      executor.run(['test', '-d', laneDir], { timeoutMs: PROBE_TIMEOUT_MS }),
      executor.run(['test', '-L', laneDir], { timeoutMs: PROBE_TIMEOUT_MS }),
    ]);
    if (laneDirProbe.exitCode !== 0 || laneLinkProbe.exitCode !== 1) {
      return {
        outcome: 'refused',
        reason: 'Lane directory .lane must be a real directory and not a symbolic link',
      };
    }
    // After the .lane check: git check-ignore exits 128 for a path beyond a symlink,
    // which must be a refusal, not an error.
    const ignored = await Promise.all(
      [manifestRelativePath, tempRelativePath].map((p) =>
        this.checkIgnored(request.worktreePath, p, executor),
      ),
    );
    if (ignored.some((value) => !value)) {
      return { outcome: 'refused', reason: 'Artifact manifest paths are not gitignored' };
    }
    const [tempAllowed, finalAllowed] = await Promise.all([
      this.isAbsentOrRegularFile(tempPath, executor),
      this.isAbsentOrRegularFile(finalPath, executor),
    ]);
    if (!tempAllowed || !finalAllowed) {
      return {
        outcome: 'refused',
        reason: 'Artifact manifest target or temp path is not a regular file',
      };
    }
    const write = await executor.run(['tee', tempPath], {
      input: text,
      timeoutMs: TEE_TIMEOUT_MS,
    });
    if (write.exitCode !== 0) {
      const detail = write.error !== undefined ? write.error : write.stderr.trim();
      await executor.run(['rm', '-f', tempPath], { timeoutMs: BRIEF_WRITE_TIMEOUT_MS });
      return { outcome: 'refused', reason: 'Unable to write artifact manifest: ' + detail };
    }
    const move = await executor.run(['mv', '-f', tempPath, finalPath], {
      timeoutMs: BRIEF_WRITE_TIMEOUT_MS,
    });
    if (move.exitCode !== 0) {
      const detail = move.error !== undefined ? move.error : move.stderr.trim();
      await executor.run(['rm', '-f', tempPath], { timeoutMs: BRIEF_WRITE_TIMEOUT_MS });
      return { outcome: 'refused', reason: 'Unable to move artifact manifest into place: ' + detail };
    }
    const readBack = await this.readContainedFile(request.worktreePath, finalPath, request.recordedHost);
    if (readBack !== text) {
      return { outcome: 'refused', reason: 'Artifact manifest read-back differs from what was written' };
    }
    return {
      outcome: 'sealed',
      manifestPath: manifestRelativePath,
      manifestSha256,
      manifest,
    };
  }

  /**
   * Re-hash every file the manifest lists and compare against the sealed
   * manifest. Answers `sealed`, `missing` (no manifest at all: `test -e`
   * false and `test -L` false) or `mismatch`; a non-regular file, symlink,
   * read failure or unparseable manifest is `manifest-invalid`, and a rewrite
   * of the manifest itself (digest differs from the recorded one) is
   * `manifest-changed`.
   */
  async verifyArtifactManifest(
    request: VerifyArtifactManifestRequest,
  ): Promise<VerifyArtifactManifestResult> {
    const rootRefusal = worktreeRootRefusal(request.worktreePath);
    if (rootRefusal !== null) {
      throw new Error(rootRefusal);
    }
    if (
      request.manifestPath !== undefined &&
      !MANIFEST_PATH_PATTERN.test(request.manifestPath)
    ) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: request.manifestPath, kind: 'manifest-invalid' }],
      };
    }
    const executor = this.executorFor(request.recordedHost);
    const manifestRelativePath =
      request.manifestPath ?? artifactManifestRelativePath(request.expectedManifestSha256);
    const targetPath = resolveWorktreeTarget(request.worktreePath, manifestRelativePath);
    // One batched round (PF1) answers every probe the per-call form ran one by one: a symlinked
    // .lane would let cat read a manifest from outside the worktree, so it is never a valid
    // manifest location; then exists, symlink, regular file, the text and the canonical worktree.
    const invalid: VerifyArtifactManifestResult = {
      outcome: 'mismatch',
      mismatches: [{ path: manifestRelativePath, kind: 'manifest-invalid' }],
    };
    const records = await runProbeRound(
      executor,
      worktreeRoundArgv({
        worktreePath: request.worktreePath,
        manifest: { directory: path.dirname(targetPath), target: targetPath },
      }),
      WORKTREE_ROUND_TAGS,
      WORKTREE_ROUND_TIMEOUT_MS,
    );
    if (records === null) {
      return invalid;
    }
    const laneLink = singleRecord(records, 'ML');
    const exists = singleRecord(records, 'ME');
    const symlink = singleRecord(records, 'MS');
    const regular = singleRecord(records, 'MF');
    if (laneLink === undefined || exists === undefined || symlink === undefined || regular === undefined) {
      return invalid;
    }
    if (laneLink.rc !== 1) {
      return invalid;
    }
    if ((exists.rc !== 0 && exists.rc !== 1) || (symlink.rc !== 0 && symlink.rc !== 1)) {
      return invalid;
    }
    if (exists.rc === 1 && symlink.rc === 1) {
      return { outcome: 'missing' };
    }
    if (symlink.rc === 0) {
      return invalid;
    }
    if (regular.rc !== 0) {
      return invalid;
    }
    const content = singleRecord(records, 'MC');
    if (content === undefined) {
      return invalid;
    }
    if (content.rc === 2) {
      // Larger than any valid manifest: it cannot be the sealed one, and it cannot parse.
      return request.expectedManifestSha256 !== undefined
        ? {
            outcome: 'mismatch',
            mismatches: [{ path: manifestRelativePath, kind: 'manifest-changed' }],
          }
        : invalid;
    }
    if (content.rc !== 0) {
      return invalid;
    }
    const text = content.text;
    if (
      request.expectedManifestSha256 !== undefined &&
      sha256HexDigest(text) !== request.expectedManifestSha256
    ) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'manifest-changed' }],
      };
    }
    const parsed = parseArtifactManifest(text);
    if (parsed === null) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'manifest-invalid' }],
      };
    }
    if (parsed.attemptId !== request.attemptId) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'attempt-id' }],
      };
    }
    const canonicalRecord = singleRecord(records, 'RP');
    const canonicalText =
      canonicalRecord !== undefined && canonicalRecord.rc === 0
        ? canonicalRecord.text.replace(/\r?\n$/, '')
        : undefined;
    const canonicalWorktreePath =
      canonicalText !== undefined && canonicalText.startsWith('/') ? canonicalText : null;
    if (canonicalWorktreePath === null) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'manifest-invalid' }],
      };
    }
    const observed = await Promise.all(
      parsed.files.map((f) =>
        this.measureArtifact(request.worktreePath, canonicalWorktreePath, f.path, executor),
      ),
    );
    return compareArtifactManifest(parsed, observed);
  }

  /**
   * C2': the executor for one removal check. Unlike `executorFor` this never
   * throws and never falls back from a refused recorded host to the local
   * executor: a recorded host that cannot resolve leaves the check unknown,
   * because a missing remote answer is not a missing manifest.
   */
  private removalExecutorFor(
    recordedHost?: AttemptRunnerRecord | null,
  ): CommandExecutorPort | null {
    try {
      if (
        this.options?.executorForRecordedHost !== undefined &&
        recordedHost !== null &&
        recordedHost !== undefined
      ) {
        const resolved = this.options.executorForRecordedHost(recordedHost);
        if (!resolved.ok) {
          return null;
        }
        return resolved.executor;
      }
      return this.options?.executor ?? null;
    } catch {
      return null;
    }
  }

  /**
   * C2': the fail-closed removal check of one sealed artifact manifest. Every
   * executor call runs inside `try/catch` with an explicit budget and a
   * bounded output buffer; nothing throws, no reason ever embeds a path or
   * stderr, and an unanswered probe is `unknown` — never missing, never
   * sealed.
   */
  async checkArtifactManifestForRemoval(
    request: VerifyArtifactManifestRequest,
  ): Promise<ArtifactManifestRemovalCheckResult> {
    // 1. Snapshot the request without running any getter; a non-object, a
    //    malformed field or an unreadable shape is a mismatch, not a throw.
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(request);
    } catch {
      snap = null;
    }
    const invalid: ArtifactManifestRemovalCheckResult = {
      outcome: 'mismatch',
      mismatches: [{ path: '', kind: 'manifest-invalid' }],
    };
    if (snap === null) {
      return invalid;
    }
    const attemptId = snap['attemptId'];
    const worktreePath = snap['worktreePath'];
    const manifestPath = snap['manifestPath'];
    const expectedManifestSha256 = snap['expectedManifestSha256'];
    if (
      typeof attemptId !== 'string' ||
      attemptId.length === 0 ||
      attemptId.length > 128 ||
      attemptId.includes('/') ||
      attemptId.includes('\0')
    ) {
      return invalid;
    }
    if (
      typeof worktreePath !== 'string' ||
      worktreePath.length > 4096 ||
      worktreeRootRefusal(worktreePath) !== null
    ) {
      return invalid;
    }
    if (
      (manifestPath !== undefined && manifestPath !== null && typeof manifestPath !== 'string') ||
      (expectedManifestSha256 !== undefined &&
        expectedManifestSha256 !== null &&
        typeof expectedManifestSha256 !== 'string')
    ) {
      return invalid;
    }
    const manifestRelativePath =
      typeof manifestPath === 'string' && manifestPath !== ''
        ? manifestPath
        : artifactManifestRelativePath(
            typeof expectedManifestSha256 === 'string' ? expectedManifestSha256 : undefined,
          );
    if (!MANIFEST_PATH_PATTERN.test(manifestRelativePath)) {
      return invalid;
    }
    if (
      expectedManifestSha256 !== undefined &&
      expectedManifestSha256 !== null &&
      !(typeof expectedManifestSha256 === 'string' && SHA256_HEX.test(expectedManifestSha256))
    ) {
      return invalid;
    }
    // 2. The recorded host is the truth; an unresolvable one stays unknown.
    const executor = this.removalExecutorFor(
      snap['recordedHost'] as AttemptRunnerRecord | null | undefined,
    );
    if (executor === null) {
      return { outcome: 'unknown', reason: 'no-executor-for-recorded-host' };
    }
    // 3. Probe the manifest with bounded, answered-or-unknown subprocesses.
    const targetPath = resolveWorktreeTarget(worktreePath, manifestRelativePath);
    const laneLinkProbe = await this.boundedRun(
      executor,
      ['test', '-L', path.dirname(targetPath)],
      PROBE_TIMEOUT_MS,
      65_536,
    );
    if (laneLinkProbe === null) {
      return { outcome: 'unknown', reason: 'lane-dir-probe-unreadable' };
    }
    if (laneLinkProbe.exitCode === null || laneLinkProbe.error !== undefined) {
      return { outcome: 'unknown', reason: 'lane-dir-probe-unreadable' };
    }
    if (laneLinkProbe.exitCode !== 0 && laneLinkProbe.exitCode !== 1) {
      return { outcome: 'unknown', reason: 'lane-dir-probe-unreadable' };
    }
    if (laneLinkProbe.exitCode === 0) {
      return invalid;
    }
    let existsProbe: CommandRunResult;
    let symlinkProbe: CommandRunResult;
    try {
      [existsProbe, symlinkProbe] = await Promise.all([
        executor.run(['test', '-e', targetPath], { timeoutMs: PROBE_TIMEOUT_MS, maxBufferBytes: 65_536 }),
        executor.run(['test', '-L', targetPath], { timeoutMs: PROBE_TIMEOUT_MS, maxBufferBytes: 65_536 }),
      ]);
    } catch {
      return { outcome: 'unknown', reason: 'manifest-probe-unreadable' };
    }
    if (
      (existsProbe.exitCode === null || existsProbe.error !== undefined || (existsProbe.exitCode !== 0 && existsProbe.exitCode !== 1)) ||
      (symlinkProbe.exitCode === null || symlinkProbe.error !== undefined || (symlinkProbe.exitCode !== 0 && symlinkProbe.exitCode !== 1))
    ) {
      return { outcome: 'unknown', reason: 'manifest-probe-unreadable' };
    }
    if (existsProbe.exitCode === 1 && symlinkProbe.exitCode === 1) {
      return { outcome: 'missing' };
    }
    if (symlinkProbe.exitCode === 0) {
      return invalid;
    }
    const regularProbe = await this.boundedRun(
      executor,
      ['test', '-f', targetPath],
      PROBE_TIMEOUT_MS,
      65_536,
    );
    if (regularProbe === null) {
      return { outcome: 'unknown', reason: 'manifest-regular-probe-unreadable' };
    }
    if (regularProbe.exitCode === null || regularProbe.error !== undefined) {
      return { outcome: 'unknown', reason: 'manifest-regular-probe-unreadable' };
    }
    if (regularProbe.exitCode !== 0 && regularProbe.exitCode !== 1) {
      return { outcome: 'unknown', reason: 'manifest-regular-probe-unreadable' };
    }
    if (regularProbe.exitCode === 1) {
      return invalid;
    }
    // 4. Size first, so an oversized manifest is refused without reading it.
    const sizeRun = await this.boundedRun(executor, ['wc', '-c', targetPath], HASH_TIMEOUT_MS, 65_536);
    if (sizeRun === null) {
      return { outcome: 'unknown', reason: 'manifest-size-unreadable' };
    }
    if (sizeRun.exitCode === null || sizeRun.error !== undefined || sizeRun.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'manifest-size-unreadable' };
    }
    const byteCount = Number(sizeRun.stdout.trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(byteCount) || byteCount < 0) {
      return { outcome: 'unknown', reason: 'manifest-size-unreadable' };
    }
    if (byteCount > MAX_ARTIFACT_MANIFEST_CHARS) {
      return invalid;
    }
    const readResult = await this.boundedRun(
      executor,
      ['cat', targetPath],
      CAT_TIMEOUT_MS,
      MAX_ARTIFACT_MANIFEST_CHARS + 1024,
    );
    if (readResult === null) {
      return { outcome: 'unknown', reason: 'manifest-read-failed' };
    }
    if (readResult.exitCode !== 0 || readResult.error !== undefined) {
      return { outcome: 'unknown', reason: 'manifest-read-failed' };
    }
    const text = readResult.stdout;
    if (
      typeof expectedManifestSha256 === 'string' &&
      expectedManifestSha256 !== '' &&
      sha256HexDigest(text) !== expectedManifestSha256
    ) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'manifest-changed' }],
      };
    }
    const parsed = parseArtifactManifest(text);
    if (parsed === null) {
      return invalid;
    }
    if (parsed.attemptId !== attemptId) {
      return {
        outcome: 'mismatch',
        mismatches: [{ path: manifestRelativePath, kind: 'attempt-id' }],
      };
    }
    // 5. The canonical worktree path, then every listed file, bounded.
    let canonicalWorktreePath: string | null;
    try {
      canonicalWorktreePath = await this.resolveCanonicalWorktreePath(worktreePath, executor);
    } catch {
      canonicalWorktreePath = null;
    }
    if (canonicalWorktreePath === null) {
      return { outcome: 'unknown', reason: 'worktree-realpath-unreadable' };
    }
    const observed: ObservedArtifact[] = [];
    for (const entry of parsed.files) {
      const measured = await this.measureArtifactForRemoval(
        worktreePath,
        canonicalWorktreePath,
        entry.path,
        executor,
      );
      if (measured === 'unknown') {
        return { outcome: 'unknown', reason: 'artifact-probe-unreadable' };
      }
      observed.push(measured);
    }
    return compareArtifactManifest(parsed, observed);
  }

  /**
   * C2': one `executor.run` inside `try/catch`; a thrown rejection (transport
   * failure) is a null answer the caller reports as unknown, never a throw.
   */
  private async boundedRun(
    executor: CommandExecutorPort,
    argv: readonly string[],
    timeoutMs: number,
    maxBufferBytes: number,
  ): Promise<CommandRunResult | null> {
    try {
      return await executor.run(argv, { timeoutMs, maxBufferBytes });
    } catch {
      return null;
    }
  }

  /**
   * C2': measure one listed artifact with bounded probes. Answers
   * `'unknown'` when a probe fails to answer or errors, and a plain
   * `ObservedArtifact` for the genuine facts (absent, not-a-file, measured).
   */
  private async measureArtifactForRemoval(
    worktreePath: string,
    canonicalWorktreePath: string,
    relativePath: string,
    executor: CommandExecutorPort,
  ): Promise<ObservedArtifact | 'unknown'> {
    const target = resolveWorktreeTarget(worktreePath, relativePath);
    const existsProbe = await this.boundedRun(executor, ['test', '-e', target], PROBE_TIMEOUT_MS, 65_536);
    if (existsProbe === null) {
      return 'unknown';
    }
    if (existsProbe.exitCode === null || existsProbe.error !== undefined) {
      return 'unknown';
    }
    if (existsProbe.exitCode !== 0 && existsProbe.exitCode !== 1) {
      return 'unknown';
    }
    if (existsProbe.exitCode === 1) {
      return { path: relativePath, state: 'absent' };
    }
    const symlinkProbe = await this.boundedRun(executor, ['test', '-L', target], PROBE_TIMEOUT_MS, 65_536);
    if (symlinkProbe === null) {
      return 'unknown';
    }
    if (symlinkProbe.exitCode === null || symlinkProbe.error !== undefined) {
      return 'unknown';
    }
    if (symlinkProbe.exitCode === 0) {
      return { path: relativePath, state: 'not-a-file' };
    }
    if (symlinkProbe.exitCode !== 1) {
      return 'unknown';
    }
    const regularProbe = await this.boundedRun(executor, ['test', '-f', target], PROBE_TIMEOUT_MS, 65_536);
    if (regularProbe === null) {
      return 'unknown';
    }
    if (regularProbe.exitCode === null || regularProbe.error !== undefined) {
      return 'unknown';
    }
    if (regularProbe.exitCode === 1) {
      return { path: relativePath, state: 'not-a-file' };
    }
    if (regularProbe.exitCode !== 0) {
      return 'unknown';
    }
    const canonicalProbe = await this.boundedRun(executor, ['realpath', '--', target], PROBE_TIMEOUT_MS, 65_536);
    if (canonicalProbe === null) {
      return 'unknown';
    }
    if (canonicalProbe.exitCode === null || canonicalProbe.error !== undefined) {
      return 'unknown';
    }
    if (canonicalProbe.exitCode !== 0) {
      return { path: relativePath, state: 'not-a-file' };
    }
    const canonicalTarget = canonicalProbe.stdout.replace(/\r?\n$/, '');
    const expectedCanonical = resolveWorktreeTarget(canonicalWorktreePath, relativePath);
    if (canonicalTarget !== expectedCanonical) {
      return { path: relativePath, state: 'not-a-file' };
    }
    const sizeRun = await this.boundedRun(executor, ['wc', '-c', target], HASH_TIMEOUT_MS, 65_536);
    if (
      sizeRun === null ||
      sizeRun.exitCode === null ||
      sizeRun.error !== undefined ||
      sizeRun.exitCode !== 0
    ) {
      return 'unknown';
    }
    const size = Number(sizeRun.stdout.trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(size) || size < 0) {
      return 'unknown';
    }
    const digestRun = await this.boundedRun(executor, ['sha256sum', target], HASH_TIMEOUT_MS, 65_536);
    if (
      digestRun === null ||
      digestRun.exitCode === null ||
      digestRun.error !== undefined ||
      digestRun.exitCode !== 0
    ) {
      return 'unknown';
    }
    let digestText = digestRun.stdout.trim();
    if (digestText.startsWith('\\')) {
      digestText = digestText.slice(1);
    }
    const sha256 = digestText.slice(0, 64);
    if (!SHA256_HEX.test(sha256)) {
      return 'unknown';
    }
    return { path: relativePath, state: 'file', size, sha256 };
  }

  async readBriefManifest(
    worktreePath: string,
    manifestPath?: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    // The manifest path — the caller-supplied one or the `.lane` default —
    // is contained here, so an absolute or escaping path is refused before
    // any `cat` runs.
    const targetPath = resolveWorktreeTarget(
      worktreePath,
      manifestPath ?? '.lane/brief-manifest.json',
    );
    return inGatePollSource('brief-manifest-reread', () =>
      this.readBriefThroughMemo(worktreePath, manifestPath ?? '.lane/brief-manifest.json', targetPath, recordedHost),
    );
  }

  async readBriefFile(
    worktreePath: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    // The prose path — the caller-supplied brief package path — is contained
    // here with the same rule as the manifest, so an absolute or escaping
    // path is refused before any `cat` runs. Both brief re-reads belong to
    // the `brief-manifest-reread` source.
    const targetPath = resolveWorktreeTarget(worktreePath, relativePath);
    return inGatePollSource('brief-manifest-reread', () =>
      this.readBriefThroughMemo(worktreePath, relativePath, targetPath, recordedHost),
    );
  }

  /**
   * One brief read, through the pass memo when one is configured. The caller
   * has already resolved `targetPath`, so a refused path never reaches here.
   * Only a successful string read is stored; a null, a throw, a non-string or
   * an oversized read is returned or rethrown as it is and never stored.
   */
  private async readBriefThroughMemo(
    worktreePath: string,
    callerPath: string,
    targetPath: string,
    recordedHost: AttemptRunnerRecord | null | undefined,
  ): Promise<string | null> {
    const memo = this.options?.passScopedMemo;
    const trimmedRoot = worktreePath.replace(/\/+$/, '');
    const relativePath =
      callerPath.startsWith('/') && callerPath.startsWith(`${trimmedRoot}/`)
        ? callerPath.slice(trimmedRoot.length + 1)
        : callerPath;
    const memoKey = memo === undefined ? null : this.briefMemoKey(worktreePath, relativePath, recordedHost);
    if (memo === undefined || memoKey === null) {
      return this.readBriefContained(worktreePath, targetPath, recordedHost);
    }
    let looked: ReturnType<PassScopedArtifactMemo['lookup']>;
    try {
      looked = memo.lookup(memoKey);
    } catch {
      return this.readBriefContained(worktreePath, targetPath, recordedHost);
    }
    if (looked.outcome === 'hit' && typeof looked.text === 'string') return looked.text;
    if (looked.outcome !== 'miss') {
      return this.readBriefContained(worktreePath, targetPath, recordedHost);
    }
    const generation = memoGeneration(memo);
    const readAndStore = async (): Promise<string | null> => {
      const text = await this.readBriefContained(worktreePath, targetPath, recordedHost);
      if (typeof text === 'string' && memoGeneration(memo) === generation) {
        try {
          memo.store(memoKey, text);
        } catch {
          // A memo that throws never changes what the read returns.
        }
      }
      return text;
    };
    const flightKey = briefFlightKey(memoKey, generation);
    const running = this.briefReadsInFlight.get(flightKey);
    if (running !== undefined) return running;
    if (this.briefReadsInFlight.size >= BRIEF_READ_IN_FLIGHT_MAX) return readAndStore();
    const started = readAndStore().finally(() => {
      if (this.briefReadsInFlight.get(flightKey) === started) this.briefReadsInFlight.delete(flightKey);
    });
    this.briefReadsInFlight.set(flightKey, started);
    return started;
  }

  /**
   * KF-33a: the worktree-relative paths changed between the two commits.
   * A non-hex base or head is refused before any command runs; a failed read —
   * including a non-zero git exit — is null so callers fail closed (every
   * finding stays in scope). Only a commit the clone has not received throws.
   */
  async readChangedPaths(
    worktreePath: string,
    baseCommit: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly string[] | null> {
    if (!COMMIT_HEX.test(baseCommit) || !COMMIT_HEX.test(headCommit)) {
      return null;
    }
    const stdout = await this.readAtCommit(
      worktreePath,
      headCommit,
      ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', baseCommit, headCommit, '--'],
      recordedHost,
    );
    return stdout === null ? null : stdout.split('\0').slice(0, -1);
  }

  /**
   * The lines that differ between the two commits, on the new side. A non-hex commit is refused before any command
   * runs; a failed command, output over the limit and output that cannot be read whole are null. Only a commit the clone has not
   * received throws.
   */
  async readChangedLineRanges(
    worktreePath: string,
    baseCommit: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly ChangedFileLines[] | null> {
    if (!COMMIT_HEX.test(baseCommit) || !COMMIT_HEX.test(headCommit)) {
      return null;
    }
    const stdout = await this.readAtCommit(
      worktreePath,
      headCommit,
      [
        'diff', '--unified=0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', baseCommit, headCommit, '--',
      ],
      recordedHost,
    );
    return stdout === null ? null : changedLineRangesOf(stdout);
  }

  /** The exact tracked paths at a commit (`git ls-tree`); a failed read or a non-hex commit is null (fail closed). */
  async readTrackedPaths(
    worktreePath: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly string[] | null> {
    if (!COMMIT_HEX.test(headCommit)) {
      return null;
    }
    const stdout = await this.readAtCommit(
      worktreePath,
      headCommit,
      ['ls-tree', '-r', '-z', '--name-only', '--full-tree', headCommit, '--'],
      recordedHost,
    );
    return stdout === null ? null : stdout.split('\0').slice(0, -1);
  }

  /** CRI C7: the line count of a tracked file at a commit (`git cat-file blob`); a failed read, a non-hex commit or a path with a control character is null. */
  async readFileLineCount(
    worktreePath: string,
    headCommit: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<number | null> {
    if (!COMMIT_HEX.test(headCommit) || relativePath === '' || relativePath.includes('\0') || relativePath.includes('\n')) {
      return null;
    }
    const stdout = await this.readAtCommit(
      worktreePath,
      headCommit,
      ['cat-file', 'blob', `${headCommit}:${relativePath}`],
      recordedHost,
    );
    if (stdout === null || stdout === '') {
      return stdout === null ? null : 0;
    }
    const newlines = stdout.split('\n').length - 1;
    return stdout.endsWith('\n') ? newlines : newlines + 1;
  }
}
