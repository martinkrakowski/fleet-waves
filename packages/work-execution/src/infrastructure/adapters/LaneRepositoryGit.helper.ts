/** What making a lane repository and receiving from one share: commands, answers and the clone's own facts. */

import { createHash } from 'node:crypto';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  LaneRepositoryClone,
  LaneRepositoryFailure,
  LaneRepositoryRefusal,
  LaneRepositoryTarget,
} from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import { checkCloneConfigTrusted, pinnedLocalGitArgv } from './GitClonePinning.helper.js';
import { resolvePhysicalPath } from './ResolvePhysicalPath.helper.js';
import { isCleanAbsolutePath } from './WorktreeRecreateAdapter.adapter.js';

export const LANE_GIT_TIMEOUT_MS = 60_000;
/** A leftover of a stopped call is removed by a later call for the same lane once it is this old. */
export const LANE_LEFTOVER_MINUTES = 120;
/** What ssh exits with when the connection fails; the command may or may not have run. */
const SSH_FAILURE_EXIT = 255;
/** The refs in the clone that keep the base commits of its lane repositories. */
export const LANE_BASE_REFS = 'refs/fleet/lane-base';

/** Ends an operation with its answer. Caught by the adapter, never seen outside it. */
export class LaneRepositoryStop extends Error {
  constructor(readonly answer: LaneRepositoryFailure) {
    super(answer.reason);
  }
}
export const refuse = (reason: LaneRepositoryRefusal): LaneRepositoryStop => new LaneRepositoryStop({ outcome: 'refused', reason });
export const notKnown = (reason: string): LaneRepositoryStop => new LaneRepositoryStop({ outcome: 'unknown', reason });

/** Run one command that must give an exit code of its own. */
export async function answered(
  executor: CommandExecutorPort,
  argv: readonly string[],
  what: string,
  options: CommandRunOptions = {},
): Promise<CommandRunResult> {
  const run = await executor.run(argv, { timeoutMs: LANE_GIT_TIMEOUT_MS, ...options });
  if (run.exitCode === null || run.error !== undefined || run.exitCode === SSH_FAILURE_EXIT) {
    throw notKnown(`${what}-unanswered`);
  }
  return run;
}

/** Run one command that must succeed. */
export async function succeed(
  executor: CommandExecutorPort,
  argv: readonly string[],
  what: string,
  options: CommandRunOptions = {},
): Promise<string> {
  const run = await answered(executor, argv, what, options);
  if (run.exitCode !== 0) {
    throw notKnown(`${what}-failed`);
  }
  return run.stdout;
}

/** `test`-like question: exit 0 is yes, 1 is no, anything else is no answer. */
export async function ask(executor: CommandExecutorPort, argv: readonly string[], what: string): Promise<boolean> {
  const run = await answered(executor, argv, what);
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    throw notKnown(`${what}-failed`);
  }
  return run.exitCode === 0;
}

/** Whether nothing is at the path, not even a link that points at nothing. */
export function pathIsFree(executor: CommandExecutorPort, path: string): Promise<boolean> {
  return ask(executor, ['sh', '-c', '[ ! -e "$1" ] && [ ! -L "$1" ]', 'fleet-free', path], 'path-read');
}

export async function requireTrustedClone(
  executor: CommandExecutorPort,
  target: LaneRepositoryClone,
  extraKeyPatterns: readonly RegExp[] = [],
): Promise<void> {
  const config = await checkCloneConfigTrusted(
    executor, target.clonePath, LANE_GIT_TIMEOUT_MS, target.repositoryAddress, extraKeyPatterns,
  );
  if (config.outcome === 'refused') {
    throw refuse('clone-config-untrusted');
  }
  if (config.outcome !== 'trusted') {
    throw notKnown('clone-config-unread');
  }
}

export interface LanePath {
  readonly parent: string;
  readonly name: string;
  readonly path: string;
}

/** The lane folder with every link above it resolved. It must lie below the physical root and outside the clone. */
export async function physicalLanePath(executor: CommandExecutorPort, target: LaneRepositoryTarget): Promise<LanePath> {
  const cut = target.worktreePath.lastIndexOf('/');
  const name = target.worktreePath.slice(cut + 1);
  const root = await resolvePhysicalPath(executor, target.worktreeRoot, LANE_GIT_TIMEOUT_MS);
  const parent = await resolvePhysicalPath(executor, target.worktreePath.slice(0, cut), LANE_GIT_TIMEOUT_MS);
  const clone = await resolvePhysicalPath(executor, target.clonePath, LANE_GIT_TIMEOUT_MS);
  if (root === null || parent === null || clone === null) {
    throw notKnown('physical-path-unread');
  }
  const path = `${parent}/${name}`;
  if (!`${parent}/`.startsWith(`${root}/`) || `${path}/`.startsWith(`${clone}/`)) {
    throw refuse('outside-worktree-root');
  }
  return { parent, name, path };
}

export interface CloneFolders {
  readonly gitDir: string;
  readonly objects: string;
  /** The list of commits whose parents the clone does not have. The file exists only in a shallow clone. */
  readonly shallow: string;
}

export async function readCloneFolders(executor: CommandExecutorPort, clonePath: string): Promise<CloneFolders> {
  const stdout = await succeed(
    executor,
    pinnedLocalGitArgv(clonePath, [
      'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-path', 'objects', '--git-path', 'shallow',
    ]),
    'clone-folders',
  );
  const [gitDir, objects, shallow, ...rest] = stdout.replace(/\n$/, '').split('\n');
  if (!isCleanAbsolutePath(gitDir) || !isCleanAbsolutePath(objects) || !isCleanAbsolutePath(shallow) || rest.length > 0) {
    throw notKnown('clone-folders-failed');
  }
  return { gitDir, objects, shallow };
}

/**
 * What `git cat-file` calls the object, or null when the repository says that it does not have it.
 * `gitArgv` builds the command; a caller whose repository is bare and named by the call passes its own.
 */
export async function objectType(
  executor: CommandExecutorPort,
  repositoryPath: string,
  id: string,
  what: string,
  gitArgv: (path: string, gitArgs: readonly string[]) => string[] = pinnedLocalGitArgv,
): Promise<string | null> {
  const run = await answered(executor, gitArgv(repositoryPath, ['cat-file', '--batch-check']), what, { input: `${id}\n` });
  // Anything on stderr means that git could not read something it should have.
  if (run.exitCode !== 0 || run.stderr !== '') {
    throw notKnown(`${what}-failed`);
  }
  if (run.stdout === `${id} missing\n`) {
    return null;
  }
  const [name, type] = run.stdout.split(' ');
  if (name !== id || type === undefined) {
    throw notKnown(`${what}-failed`);
  }
  return type;
}

/** The refs below the patterns, by name; with `extra`, by name, a space and that field. */
export async function readRefs(
  executor: CommandExecutorPort,
  repositoryPath: string,
  patterns: readonly string[],
  what: string,
  extra?: string,
): Promise<Map<string, string>> {
  const run = await answered(
    executor,
    pinnedLocalGitArgv(repositoryPath, ['for-each-ref', `--format=%(objectname) %(refname)${extra === undefined ? '' : ` ${extra}`}`, ...patterns]),
    what,
  );
  // A ref that cannot be read is left out of the list and named on stderr.
  if (run.exitCode !== 0 || run.stderr !== '') {
    throw notKnown(`${what}-failed`);
  }
  return new Map(
    run.stdout.split('\n').filter((line) => line !== '').map((line): [string, string] => {
      const cut = line.indexOf(' ');
      return [line.slice(cut + 1), line.slice(0, cut)];
    }),
  );
}

/** Names a lane folder in the clone and in the names of its temporary folders. */
export function laneKey(lanePath: string): string {
  return createHash('sha256').update(lanePath).digest('hex').slice(0, 32);
}

export interface LaneRefs {
  readonly branchRef: string;
  /** The ref that keeps the lane's base commit, and the commit it names now. */
  readonly keepRef: string;
  readonly kept: string | undefined;
  /** Whether another lane folder keeps a base commit for the same branch. */
  readonly usedElsewhere: boolean;
  /** The commit the branch names in the clone, once a result was received or the lane was made at a head. */
  readonly tip: string | undefined;
}

export async function readLaneRefs(executor: CommandExecutorPort, target: LaneRepositoryTarget, lanePath: string): Promise<LaneRefs> {
  const branchRef = `refs/heads/${target.branchName}`;
  const folder = `${LANE_BASE_REFS}/${target.branchName}/`;
  const keepRef = folder + laneKey(lanePath);
  const refs = await readRefs(executor, target.clonePath, [branchRef, folder], 'clone-refs');
  const others = [...refs.keys()].filter((ref) => ref.startsWith(folder) && !ref.slice(folder.length).includes('/') && ref !== keepRef);
  return { branchRef, keepRef, kept: refs.get(keepRef), usedElsewhere: others.length > 0, tip: refs.get(branchRef) };
}

/** The limits of one receive, and of every walk over a history. */
export interface LaneReceiveLimits {
  /** Most bytes read from the lane's object files. */
  readonly maxBytes: number;
  /** Most seconds one step runs on the lane host. */
  readonly stepSeconds: number;
}
export const DEFAULT_LANE_RECEIVE_LIMITS: LaneReceiveLimits = { maxBytes: 256 * 1024 * 1024, stepSeconds: 300 };

/** `timeout` runs on the lane host: ending the connection alone would leave the command running there. */
function limited(limits: LaneReceiveLimits, argv: readonly string[]): string[] {
  return ['timeout', '-k', '5', String(limits.stepSeconds), ...argv];
}
/** What `timeout` exits with when it ended the command, or had to kill it. */
const TIMEOUT_EXITS: readonly (number | null)[] = [124, 137];

export async function runLimited(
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

/**
 * The commit must be on top of the base and of the lane's last result, with every object it needs.
 * `gitArgv` builds every command; a caller whose repository is bare and named by the call passes its own.
 */
export async function checkHistory(
  executor: CommandExecutorPort,
  limits: LaneReceiveLimits,
  repositoryPath: string,
  { baseCommit, commit }: { readonly baseCommit: string; readonly commit: string },
  tip?: string,
  gitArgv: (path: string, gitArgs: readonly string[]) => string[] = pinnedLocalGitArgv,
): Promise<void> {
  const contains = (ancestor: string) =>
    ask(executor, limited(limits, gitArgv(repositoryPath, ['merge-base', '--is-ancestor', ancestor, commit])), 'history');
  if (!(await contains(baseCommit))) {
    throw refuse('not-on-base');
  }
  if (tip !== undefined && !(await contains(tip))) {
    throw refuse('not-a-fast-forward');
  }
  const listed = await runLimited(
    executor, limits, gitArgv(repositoryPath, ['rev-list', '--objects', '--quiet', '--missing=print', commit, `^${baseCommit}`]), 'objects',
  );
  if (listed.exitCode !== 0) {
    throw notKnown('objects-failed');
  }
  if (listed.stdout !== '') {
    throw refuse('incomplete');
  }
}
