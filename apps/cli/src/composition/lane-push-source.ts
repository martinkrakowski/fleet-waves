/**
 * Where a lane's recorded commit is read for a push: the project's clone on
 * the host that holds the worktree. A lane worktree shares the clone's object
 * store, so the clone has every commit the lane made. Of a lane with a
 * repository of its own the clone has the commits it received from it.
 *
 * `git upload-pack` serves a repository with that repository's own settings,
 * and the caller's `GIT_*` settings reach it neither over ssh nor on a local
 * path. The serving command therefore carries the pins itself.
 */
import {
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  RECORDED_OBJECTS_GIT_ENV_VARS,
  checkCloneConfigTrusted,
  isCleanAbsolutePath,
  pinnedLocalGitArgv,
  type AttemptRecord,
  type CommandExecutorPort,
  type ProjectProfileReadPort,
} from '@fleet/work-execution';

const GIT_READ_TIMEOUT_MS = 60_000;
/** What ssh exits with when the connection fails; the command may or may not have run. */
const SSH_FAILURE_EXIT = 255;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The serving side as one command line of constants: git gives it to a shell with the clone's path added. A server
 * that speaks only the first protocol version serves a commit by its id only when it is told to.
 */
export const PINNED_UPLOAD_PACK = [
  'env', ...CLONE_LOCAL_GIT_ENV_VARS, ...RECORDED_OBJECTS_GIT_ENV_VARS,
  'git', ...CLONE_GIT_CONFIG_PINS, '-c', 'uploadpack.allowAnySHA1InWant=true', 'upload-pack',
].join(' ');

/** Finds the clone a lane's worktree belongs to; `hostNames` are the names of the worktree's host, best first. */
export type LaneCloneResolver = (
  attempt: AttemptRecord,
  hostNames: readonly string[],
) => Promise<string | null>;

/**
 * The clone recorded in the project's profile. A record that names no host
 * belongs to the only clone of its project; with several clones there is no answer.
 */
export function laneCloneFromProfile(deps: {
  readonly findWorkOrderById: (id: string) => Promise<{ readonly projectId: string } | null>;
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
}): LaneCloneResolver {
  return async (attempt, hostNames) => {
    const workOrder = await deps.findWorkOrderById(attempt.workOrderId);
    if (workOrder === null) {
      return null;
    }
    const clones = (await deps.profileRead.readProjectProfile(workOrder.projectId))?.clones ?? {};
    const recorded = Object.keys(clones);
    const name = hostNames.length === 0 && recorded.length === 1
      ? recorded[0]
      : hostNames.find((candidate) => Object.hasOwn(clones, candidate));
    return name === undefined ? null : (clones[name]?.path ?? null);
  };
}

/** The physical shared git folder of a repository, asked at `path`, which must be the top of its working tree. */
async function commonDirAt(executor: CommandExecutorPort, path: string, what: string): Promise<string> {
  const run = await executor.run(
    pinnedLocalGitArgv(path, ['rev-parse', '--path-format=absolute', '--show-prefix', '--git-common-dir']),
    { timeoutMs: GIT_READ_TIMEOUT_MS },
  );
  if (run.exitCode === null || run.error !== undefined || run.exitCode === SSH_FAILURE_EXIT) {
    throw new Error(`Could not read ${what}`);
  }
  // Below the top the first line names the folder: git then answered for a repository further up.
  const [prefix, commonDir, ...rest] = run.stdout.replace(/\n$/, '').split('\n');
  if (run.exitCode !== 0 || prefix !== '' || !isCleanAbsolutePath(commonDir) || rest.length > 0) {
    throw new Error(`Refusing to push: ${what} is not a usable git working tree`);
  }
  return commonDir;
}

/**
 * The clone is safe to read and holds what the lane made: the lane folder is
 * one of its worktrees, or, for a lane recorded as a repository of its own,
 * `head` is the commit the record names as received into the clone. Only
 * reads; throws with the reason otherwise, before anything is fetched.
 */
export async function assertCloneHoldsLaneHead(
  executor: CommandExecutorPort,
  clonePath: string,
  attempt: Pick<AttemptRecord, 'worktreePath' | 'laneFolder'>,
  head: string,
): Promise<void> {
  if (!isCleanAbsolutePath(clonePath)) {
    throw new Error('Refusing to push: the recorded clone path is unusable');
  }
  const config = await checkCloneConfigTrusted(executor, clonePath, GIT_READ_TIMEOUT_MS);
  if (config.outcome === 'refused') {
    throw new Error('Refusing to push: clone-config-untrusted');
  }
  if (config.outcome !== 'trusted') {
    throw new Error('Could not read the configuration of the recorded clone');
  }
  const cloneDir = await commonDirAt(executor, clonePath, 'the recorded clone');
  const laneDir = await commonDirAt(executor, attempt.worktreePath, 'the lane folder');
  if (attempt.laneFolder?.form === 'own') {
    if (laneDir === cloneDir) {
      throw new Error('Refusing to push: the lane folder is not a repository of its own');
    }
    if (attempt.laneFolder.receivedHead !== head) {
      throw new Error('Refusing to push: the recorded clone has not received this commit of the lane');
    }
    return;
  }
  if (laneDir !== cloneDir) {
    throw new Error('Refusing to push: the lane folder is not a worktree of the recorded clone');
  }
}

/** Fetch one commit by its id from the clone (`source`) into the local branch, and nothing else. */
export function fetchCommitArgs(source: string, commit: string, branchName: string): string[] {
  if (!COMMIT_ID.test(commit)) {
    throw new Error('Refusing to push a head that is not a full commit id');
  }
  return [
    'fetch', '--force', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
    `--upload-pack=${PINNED_UPLOAD_PACK}`, '--', source, `${commit}:refs/heads/${branchName}`,
  ];
}
