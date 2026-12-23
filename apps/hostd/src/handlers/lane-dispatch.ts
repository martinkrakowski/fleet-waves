import { decodeLaneDispatchArgs, decodeLaneDispatchResult, type LaneDispatchResult } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { probeWorktreePath, resolveConfinedWorktree } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';

/** What the launcher receives: only decoded, confined values, never the raw request and never an argument vector. */
export interface LaneDispatchLaunchRequest {
  readonly repository: string;
  /** The real path of the confined worktree. */
  readonly worktree: string;
  /** The worktree as the request spelled it; it differs from `worktree` when a component of it is a link. */
  readonly requestedWorktree: string;
  readonly briefRef: string;
  readonly attemptId: string;
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly seat: { readonly model: string; readonly agent?: string; readonly variant?: string };
  readonly timeoutSeconds: number;
  readonly baseCommit: string;
}

export type LaneDispatchLaunchOutcome = LaneDispatchResult;

/** The port a host adapter implements to start one lane session. */
export interface LaneRunnerLauncher {
  launch(request: LaneDispatchLaunchRequest): Promise<LaneDispatchLaunchOutcome>;
}

/** Most jobs whose highest epoch is remembered; the oldest idle job is forgotten first, a job with a launch in flight never. */
export const MAX_TRACKED_JOBS = 4096;

export interface LaneDispatchOptions {
  readonly config: ConfigLoadResult;
  readonly registeredRepositories: ReadonlySet<string>;
  /** Defaults to a private map, so an omitted option can never allow a replayed epoch. */
  readonly highestEpochByJob?: Map<string, number>;
  readonly launcher?: LaneRunnerLauncher;
}

export interface LaneDispatchHandler {
  handle(args: unknown): Promise<VerbHandlerOutcome>;
}

/** In-flight launches per job, kept with the epoch map they belong to so handlers sharing one map see each other's launches. */
const LAUNCHING_BY_MAP = new WeakMap<Map<string, number>, Map<string, number>>();

const UNKNOWN_RESULT = {
  outcome: 'unknown',
  sessionId: null,
  reason: 'launcher failed or returned an invalid result',
} as const;

function validateOptions(options: LaneDispatchOptions): void {
  if (!(options.registeredRepositories instanceof Set)) throw new TypeError('registeredRepositories must be a Set');
  if (options.launcher !== undefined && typeof options.launcher.launch !== 'function') {
    throw new TypeError('launcher.launch must be a function');
  }
  if (options.highestEpochByJob !== undefined && !(options.highestEpochByJob instanceof Map)) {
    throw new TypeError('highestEpochByJob must be a Map');
  }
}

export function createLaneDispatchHandler(options: LaneDispatchOptions): LaneDispatchHandler {
  validateOptions(options);
  const highestEpochByJob = options.highestEpochByJob ?? new Map<string, number>();
  let launching = LAUNCHING_BY_MAP.get(highestEpochByJob);
  if (launching === undefined) {
    launching = new Map<string, number>();
    LAUNCHING_BY_MAP.set(highestEpochByJob, launching);
  }
  const inFlight = launching;
  const settle = (jobId: string): void => {
    const left = (inFlight.get(jobId) ?? 1) - 1;
    if (left > 0) inFlight.set(jobId, left);
    else inFlight.delete(jobId);
  };
  const makeRoom = (): boolean => {
    for (const jobId of highestEpochByJob.keys()) {
      if (highestEpochByJob.size < MAX_TRACKED_JOBS) return true;
      if (!inFlight.has(jobId)) highestEpochByJob.delete(jobId);
    }
    return highestEpochByJob.size < MAX_TRACKED_JOBS;
  };
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      const loaded = options.config;
      if (!loaded.ok) return { ok: false, code: 'not-registered' };
      const decoded = decodeLaneDispatchArgs(args);
      if (!decoded.ok) return { ok: false, code: 'invalid-args' };
      const request = decoded.value;
      if (!options.registeredRepositories.has(request.repository)) return { ok: false, code: 'not-registered' };
      const worktree = resolveConfinedWorktree(request.worktree, loaded.config.worktreeRoots);
      if (!worktree.ok) return { ok: false, code: 'path-refused' };
      const brief = probeWorktreePath(worktree.realPath, request.briefRef);
      if (!brief.ok) return { ok: false, code: brief.code };
      if (!brief.exists) return { ok: false, code: 'path-refused' };
      const current = highestEpochByJob.get(request.jobId);
      if (current !== undefined && request.epoch <= current) return { ok: false, code: 'stale-epoch' };
      const launcher = options.launcher;
      if (launcher === undefined) return { ok: false, code: 'not-registered' };
      if (current === undefined && !makeRoom()) return { ok: false, code: 'busy' };
      // Advanced before the launch is awaited, so a concurrent duplicate at this epoch is stale.
      highestEpochByJob.delete(request.jobId);
      highestEpochByJob.set(request.jobId, request.epoch);
      inFlight.set(request.jobId, (inFlight.get(request.jobId) ?? 0) + 1);
      let outcome: unknown;
      try {
        outcome = await launcher.launch({
          repository: request.repository,
          worktree: worktree.realPath,
          requestedWorktree: request.worktree,
          briefRef: request.briefRef,
          attemptId: request.attemptId,
          jobId: request.jobId,
          leaseId: request.leaseId,
          epoch: request.epoch,
          seat: request.seat,
          timeoutSeconds: request.timeoutSeconds,
          baseCommit: request.baseCommit,
        });
      } catch {
        settle(request.jobId);
        return { ok: true, result: { ...UNKNOWN_RESULT } };
      }
      settle(request.jobId);
      const result = decodeLaneDispatchResult(outcome);
      if (!result.ok) return { ok: true, result: { ...UNKNOWN_RESULT } };
      return { ok: true, result: { ...result.value } };
    },
  };
}
