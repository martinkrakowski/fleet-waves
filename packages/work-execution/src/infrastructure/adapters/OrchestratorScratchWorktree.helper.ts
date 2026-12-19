/**
 * Remote-safe scratch worktree for one orchestrator tick.
 *
 * Every filesystem and Git action runs through the lane host's command
 * executor. This helper never reads or writes the local filesystem, never
 * puts model output on an argv, and refreshes only a worktree that carries
 * its own ownership marker.
 */

import { posix } from 'node:path';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  checkCloneConfigTrusted,
  type CloneConfigCheck,
  pinnedLocalGitArgv,
  pinnedRemoteGitArgv,
} from './GitClonePinning.helper.js';

const GIT_TIMEOUT_MS = 30_000;
const GIT_FETCH_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 30_000;
const MAX_LANE_TEXT_BYTES = 1_000_000;
const SCRATCH_FOLDER = 'orchestrator-scratch';
const SEAT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Fixed reason codes returned by `prepare`; no command output is returned. */
export type PrepareFailureReason =
  | 'invalid-path'
  | 'clone-untrusted'
  | 'clone-unreadable'
  | 'fetch-failed'
  | 'create-failed'
  | 'refresh-failed'
  | 'not-a-worktree'
  | 'marker-missing';

/** Result of one scratch preparation attempt. */
export type PrepareResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: PrepareFailureReason };

/** Inputs of the scratch-worktree helper. All paths belong to the executor's host. */
export interface CreateOrchestratorScratchWorktreeOptions {
  readonly cloneDir: string;
  readonly worktreeRoot: string;
  readonly seatId: string;
  readonly expectedRepository?: string;
  readonly executor: CommandExecutorPort;
}

/** The scratch helper returned to the orchestrator-tick wiring. */
export interface OrchestratorScratchWorktree {
  readonly scratchDir: string;
  readonly prepare: () => Promise<PrepareResult>;
  readonly writeSnapshot: (dir: string, text: string) => Promise<void>;
  readonly writeBrief: (dir: string, text: string) => Promise<void>;
}

interface ScratchPaths {
  readonly cloneDir: string;
  readonly worktreeRoot: string;
  /** `<worktreeRoot>/orchestrator-scratch`: the one folder this helper owns under the root. */
  readonly parentDir: string;
  readonly scratchDir: string;
  readonly seatId: string;
}

/** One command run, with an executor failure represented as no result. */
async function runCommand(
  executor: CommandExecutorPort,
  argv: readonly string[],
  options?: CommandRunOptions,
): Promise<CommandRunResult | null> {
  try {
    return await executor.run(argv, options);
  } catch {
    return null;
  }
}

function succeeded(result: CommandRunResult | null): result is CommandRunResult {
  return result !== null && result.exitCode === 0 && result.error === undefined;
}

/** An absolute, canonical POSIX path with no empty, `.` or `..` segment. */
function isAbsoluteNormalisedHostPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/' || value.includes('\0')) {
    return false;
  }
  return value
    .split('/')
    .slice(1)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function validatePaths(options: CreateOrchestratorScratchWorktreeOptions): ScratchPaths | null {
  if (
    !isAbsoluteNormalisedHostPath(options.cloneDir) ||
    !isAbsoluteNormalisedHostPath(options.worktreeRoot) ||
    typeof options.seatId !== 'string' ||
    !SEAT_ID_PATTERN.test(options.seatId) ||
    pathsOverlap(options.cloneDir, options.worktreeRoot)
  ) {
    return null;
  }
  return {
    cloneDir: options.cloneDir,
    worktreeRoot: options.worktreeRoot,
    parentDir: `${options.worktreeRoot}/${SCRATCH_FOLDER}`,
    scratchDir: `${options.worktreeRoot}/${SCRATCH_FOLDER}/${options.seatId}`,
    seatId: options.seatId,
  };
}

function displayScratchDir(worktreeRoot: string, seatId: string): string {
  const root = worktreeRoot.replace(/\/+$/, '');
  return `${root}/${SCRATCH_FOLDER}/${seatId}`;
}

function markerContent(seatId: string): string {
  return `${SCRATCH_FOLDER} v1 ${seatId}\n`;
}

/**
 * Verify the worktree root is a real directory on the host, prove that the clone and root paths are their own real
 * paths, and only then create the owned folder under the root.
 */
async function verifyWorktreeRoot(executor: CommandExecutorPort, paths: ScratchPaths): Promise<boolean> {
  const directory = await runCommand(executor, ['test', '-d', paths.worktreeRoot], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!succeeded(directory)) {
    return false;
  }
  const notLink = await runCommand(executor, ['test', '!', '-L', paths.worktreeRoot], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!succeeded(notLink)) {
    return false;
  }
  // The configured paths are checked lexically only; the real path of each must be the path itself, so a link in
  // any component (which `test -L` on the last component cannot see) is refused before anything is created.
  if (!(await realPathIs(executor, paths.cloneDir)) || !(await realPathIs(executor, paths.worktreeRoot))) {
    return false;
  }
  // The one folder this helper owns under the root: created through the executor, and never a link.
  const parent = await runCommand(executor, ['mkdir', '-p', paths.parentDir], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!succeeded(parent)) {
    return false;
  }
  const parentNotLink = await runCommand(executor, ['test', '!', '-L', paths.parentDir], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return succeeded(parentNotLink);
}

/** Whether the host resolves `path` (symbolic links followed) to exactly `path`. One argv element, never a shell string. */
async function realPathIs(executor: CommandExecutorPort, path: string): Promise<boolean> {
  const resolved = await runCommand(executor, ['realpath', '-e', '--', path], { timeoutMs: PROBE_TIMEOUT_MS });
  return succeeded(resolved) && resolved.stdout.trim() === path;
}

/** Resolve a Git-reported path against the scratch directory. */
function resolveReportedPath(base: string, reported: string): string | null {
  if (reported === '' || reported.includes('\0') || reported.includes('\n')) {
    return null;
  }
  const combined = reported.startsWith('/') ? reported : `${base}/${reported}`;
  return posix.normalize(combined);
}

function isInsideDirectory(directory: string, candidate: string): boolean {
  if (directory === '/') {
    return candidate !== '/';
  }
  return candidate.startsWith(`${directory}/`);
}

/**
 * Locate the ownership marker and prove that it is inside this worktree's own
 * Git directory, never in the common directory or another worktree.
 */
async function markerPathFor(
  executor: CommandExecutorPort,
  scratchDir: string,
): Promise<string | null> {
  const markerRun = await runCommand(
    executor,
    pinnedLocalGitArgv(scratchDir, ['rev-parse', '--git-path', SCRATCH_FOLDER]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(markerRun)) {
    return null;
  }
  const gitDirRun = await runCommand(
    executor,
    pinnedLocalGitArgv(scratchDir, ['rev-parse', '--git-dir']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(gitDirRun)) {
    return null;
  }
  const marker = resolveReportedPath(scratchDir, markerRun.stdout.trim());
  const gitDir = resolveReportedPath(scratchDir, gitDirRun.stdout.trim());
  if (marker === null || gitDir === null || !isInsideDirectory(gitDir, marker)) {
    return null;
  }
  return marker;
}

/** Remove only the worktree this call just created, and never with force. */
async function removeCreatedWorktree(executor: CommandExecutorPort, paths: ScratchPaths): Promise<void> {
  await runCommand(
    executor,
    pinnedLocalGitArgv(paths.cloneDir, ['worktree', 'remove', paths.scratchDir]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
}

async function checkLanePathIgnored(executor: CommandExecutorPort, scratchDir: string): Promise<boolean> {
  const ignored = await runCommand(
    executor,
    pinnedLocalGitArgv(scratchDir, ['check-ignore', '-q', '.lane/brief.md']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  return succeeded(ignored);
}

/** Create a detached worktree at the fetched public head and mark its ownership. */
async function prepareFreshScratch(
  executor: CommandExecutorPort,
  paths: ScratchPaths,
  commit: string,
): Promise<PrepareResult> {
  const add = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.cloneDir, ['worktree', 'add', '--detach', paths.scratchDir, commit]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(add)) {
    return { ok: false, reason: 'create-failed' };
  }
  const markerPath = await markerPathFor(executor, paths.scratchDir);
  if (markerPath === null) {
    await removeCreatedWorktree(executor, paths);
    return { ok: false, reason: 'create-failed' };
  }
  const write = await runCommand(executor, ['tee', markerPath], {
    input: markerContent(paths.seatId),
    timeoutMs: WRITE_TIMEOUT_MS,
  });
  if (!succeeded(write)) {
    await removeCreatedWorktree(executor, paths);
    return { ok: false, reason: 'create-failed' };
  }
  if (!(await checkLanePathIgnored(executor, paths.scratchDir))) {
    return { ok: false, reason: 'refresh-failed' };
  }
  return { ok: true, path: paths.scratchDir };
}

/** Prove that an existing directory is the detached scratch worktree this helper made. */
async function proveScratchOwnership(
  executor: CommandExecutorPort,
  paths: ScratchPaths,
): Promise<'owned' | 'refused' | { readonly unmarked: string }> {
  const notLink = await runCommand(executor, ['test', '!', '-L', paths.scratchDir], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!succeeded(notLink)) {
    return 'refused';
  }
  const topLevel = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['rev-parse', '--show-toplevel']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(topLevel) || topLevel.stdout.trim() !== paths.scratchDir) {
    return 'refused';
  }
  const scratchCommonDir = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  const cloneCommonDir = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.cloneDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (
    !succeeded(scratchCommonDir) ||
    !succeeded(cloneCommonDir) ||
    scratchCommonDir.stdout.trim() !== cloneCommonDir.stdout.trim()
  ) {
    return 'refused';
  }
  const symbolicHead = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['symbolic-ref', '-q', 'HEAD']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (symbolicHead === null || symbolicHead.exitCode !== 1 || symbolicHead.error !== undefined) {
    return 'refused';
  }
  const markerPath = await markerPathFor(executor, paths.scratchDir);
  if (markerPath === null) {
    return 'refused';
  }
  const markerPresent = await runCommand(executor, ['test', '-f', markerPath], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!succeeded(markerPresent)) {
    return { unmarked: markerPath };
  }
  const marker = await runCommand(executor, ['cat', markerPath], { timeoutMs: PROBE_TIMEOUT_MS });
  return succeeded(marker) && marker.stdout === markerContent(paths.seatId) ? 'owned' : 'refused';
}

/** Reset a proven scratch worktree to the public head and remove earlier strays. */
async function refreshScratch(
  executor: CommandExecutorPort,
  paths: ScratchPaths,
  commit: string,
): Promise<PrepareResult> {
  const checkout = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['checkout', '--detach', '--force', commit]),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(checkout)) {
    return { ok: false, reason: 'refresh-failed' };
  }
  const clean = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['clean', '-fdx', '-e', '.lane']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(clean)) {
    return { ok: false, reason: 'refresh-failed' };
  }
  if (!(await checkLanePathIgnored(executor, paths.scratchDir))) {
    return { ok: false, reason: 'refresh-failed' };
  }
  return { ok: true, path: paths.scratchDir };
}

/**
 * A crash between `worktree add` and the marker write leaves a worktree that is this clone's, at this exact path,
 * detached, with no marker. When all of that is proven and the tree is clean and its HEAD is already on the public
 * line, the marker is written (nothing is removed or reset); anything short of that is `marker-missing`.
 */
async function healMissingMarker(
  executor: CommandExecutorPort,
  paths: ScratchPaths,
  markerPath: string,
): Promise<boolean> {
  const listed = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.cloneDir, ['worktree', 'list', '--porcelain']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(listed) || !listed.stdout.split('\n').includes(`worktree ${paths.scratchDir}`)) {
    return false;
  }
  const status = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['status', '--porcelain', '--untracked-files=all']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(status) || status.stdout.trim() !== '') {
    return false;
  }
  const onPublicLine = await runCommand(
    executor,
    pinnedLocalGitArgv(paths.scratchDir, ['merge-base', '--is-ancestor', 'HEAD', 'origin/main']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(onPublicLine)) {
    return false;
  }
  const write = await runCommand(executor, ['tee', markerPath], {
    input: markerContent(paths.seatId),
    timeoutMs: WRITE_TIMEOUT_MS,
  });
  return succeeded(write);
}

async function prepareExistingScratch(
  executor: CommandExecutorPort,
  paths: ScratchPaths,
  commit: string,
): Promise<PrepareResult> {
  const proof = await proveScratchOwnership(executor, paths);
  if (proof === 'refused') {
    return { ok: false, reason: 'not-a-worktree' };
  }
  if (proof !== 'owned' && !(await healMissingMarker(executor, paths, proof.unmarked))) {
    return { ok: false, reason: 'marker-missing' };
  }
  return refreshScratch(executor, paths, commit);
}

/** Prepare the scratch worktree without ever throwing or returning command output. */
async function prepareScratch(
  options: CreateOrchestratorScratchWorktreeOptions,
  paths: ScratchPaths | null,
): Promise<PrepareResult> {
  if (paths === null) {
    return { ok: false, reason: 'invalid-path' };
  }
  if (!(await verifyWorktreeRoot(options.executor, paths))) {
    return { ok: false, reason: 'invalid-path' };
  }
  if (
    typeof options.expectedRepository !== 'string' ||
    options.expectedRepository.trim() === ''
  ) {
    return { ok: false, reason: 'clone-untrusted' };
  }
  let trust: CloneConfigCheck;
  try {
    trust = await checkCloneConfigTrusted(
      options.executor,
      paths.cloneDir,
      GIT_TIMEOUT_MS,
      options.expectedRepository,
    );
  } catch {
    return { ok: false, reason: 'clone-unreadable' };
  }
  if (trust.outcome === 'refused') {
    return { ok: false, reason: 'clone-untrusted' };
  }
  if (trust.outcome === 'unknown') {
    return { ok: false, reason: 'clone-unreadable' };
  }
  const fetch = await runCommand(
    options.executor,
    pinnedRemoteGitArgv(paths.cloneDir, 'fetch', ['origin', 'main']),
    { timeoutMs: GIT_FETCH_TIMEOUT_MS },
  );
  if (!succeeded(fetch)) {
    return { ok: false, reason: 'fetch-failed' };
  }
  const revision = await runCommand(
    options.executor,
    pinnedLocalGitArgv(paths.cloneDir, ['rev-parse', '--verify', 'origin/main^{commit}']),
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!succeeded(revision) || !COMMIT_PATTERN.test(revision.stdout.trim())) {
    return { ok: false, reason: 'clone-unreadable' };
  }
  const commit = revision.stdout.trim();
  const exists = await runCommand(options.executor, ['test', '-e', paths.scratchDir], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (exists === null || (exists.exitCode !== 0 && exists.exitCode !== 1) || exists.error !== undefined) {
    return { ok: false, reason: 'create-failed' };
  }
  if (exists.exitCode === 0) {
    return prepareExistingScratch(options.executor, paths, commit);
  }
  return prepareFreshScratch(options.executor, paths, commit);
}

/** Write one fixed lane file, confined to the prepared scratch directory. */
async function writeLaneFile(
  executor: CommandExecutorPort,
  paths: ScratchPaths | null,
  scratchDir: string,
  requestedDir: string,
  text: string,
  fileName: string,
  prepared: boolean,
): Promise<void> {
  if (requestedDir !== scratchDir) {
    throw new Error('scratch-path');
  }
  if (!prepared) {
    throw new Error('scratch-write');
  }
  if (paths === null || Buffer.byteLength(text, 'utf8') > MAX_LANE_TEXT_BYTES) {
    throw new Error('scratch-write');
  }
  if ((await proveScratchOwnership(executor, paths)) !== 'owned') {
    throw new Error('scratch-write');
  }
  const laneDir = `${paths.scratchDir}/.lane`;
  const target = `${laneDir}/${fileName}`;
  const temporary = `${target}.tmp`;
  const mkdir = await runCommand(executor, ['mkdir', '-p', '-m', '700', laneDir], {
    timeoutMs: WRITE_TIMEOUT_MS,
  });
  if (!succeeded(mkdir)) {
    throw new Error('scratch-write');
  }
  const laneLink = await runCommand(executor, ['test', '-L', laneDir], { timeoutMs: PROBE_TIMEOUT_MS });
  if (laneLink === null || laneLink.exitCode !== 1 || laneLink.error !== undefined) {
    throw new Error('scratch-write');
  }
  const laneDirectory = await runCommand(executor, ['test', '-d', laneDir], { timeoutMs: PROBE_TIMEOUT_MS });
  if (!succeeded(laneDirectory)) {
    throw new Error('scratch-write');
  }
  const targetLink = await runCommand(executor, ['test', '-L', target], { timeoutMs: PROBE_TIMEOUT_MS });
  if (targetLink === null || targetLink.exitCode !== 1 || targetLink.error !== undefined) {
    throw new Error('scratch-write');
  }
  const remove = await runCommand(executor, ['rm', '-f', temporary], { timeoutMs: WRITE_TIMEOUT_MS });
  if (!succeeded(remove)) {
    throw new Error('scratch-write');
  }
  const install = await runCommand(executor, ['install', '-m', '600', '/dev/null', temporary], {
    timeoutMs: WRITE_TIMEOUT_MS,
  });
  if (!succeeded(install)) {
    throw new Error('scratch-write');
  }
  const write = await runCommand(executor, ['tee', temporary], {
    input: text,
    timeoutMs: WRITE_TIMEOUT_MS,
  });
  if (!succeeded(write)) {
    throw new Error('scratch-write');
  }
  const move = await runCommand(executor, ['mv', '-f', temporary, target], { timeoutMs: WRITE_TIMEOUT_MS });
  if (!succeeded(move)) {
    throw new Error('scratch-write');
  }
}

/** Create the remote-safe scratch helper for one orchestrator tick seat. */
export function createOrchestratorScratchWorktree(
  options: CreateOrchestratorScratchWorktreeOptions,
): OrchestratorScratchWorktree {
  const paths = validatePaths(options);
  const scratchDir = displayScratchDir(options.worktreeRoot, options.seatId);
  let prepared = false;
  // One operation at a time per helper: a write never runs while a prepare is refreshing the worktree, and the
  // flag is read when the write runs, not when it was asked for.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T,>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    scratchDir,
    prepare: () =>
      serial(async () => {
        // Cleared before every attempt and set only by a success: a failed second prepare leaves no write allowed.
        prepared = false;
        const result = await prepareScratch(options, paths);
        prepared = result.ok;
        return result;
      }),
    writeSnapshot: (dir, text) =>
      serial(() => writeLaneFile(options.executor, paths, scratchDir, dir, text, 'snapshot.md', prepared)),
    writeBrief: (dir, text) =>
      serial(() => writeLaneFile(options.executor, paths, scratchDir, dir, text, 'brief.md', prepared)),
  };
}
