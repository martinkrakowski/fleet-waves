import { laneStartPrompt } from '@fleet/hostd-protocol';
import type { LaneDispatchLaunchOutcome, LaneDispatchLaunchRequest, LaneRunnerLauncher } from './lane-dispatch.js';
import { createShadowLaneLauncher } from './shadow-launcher.js';

/** How the runner script ended. `exitCode` is null when it did not end by itself in time. */
export interface LaneRunnerExit {
  readonly exitCode: number | null;
  readonly stdout: string;
}

export interface LaneLauncherPorts {
  /** Whether the runner script is, byte for byte, the one the operator configured. */
  scriptVerified(): Promise<boolean>;
  /**
   * Records, durably and out of the lane's reach, that this job is about to be started: once per agent state directory,
   * whichever process asks. False when it was recorded before; throws when it cannot be recorded or that cannot be told.
   */
  claimJob(jobId: string, worktree: string): Promise<boolean>;
  /** Runs the runner script once with these arguments, without a shell. */
  startRunner(args: readonly string[], cwd: string): Promise<LaneRunnerExit>;
}

export interface LaneLauncherOptions {
  /** The exact model names this host may start. */
  readonly allowedModels: ReadonlySet<string>;
  readonly ports: LaneLauncherPorts;
}

/** `ocm-run`: a session already runs in the worktree. */
const EXIT_BUSY = 75;
/** `ocm-run`: unusable arguments or settings; nothing was created. */
const EXIT_USAGE = 2;
/** `ocm-run`: the provider refused the start, and two status reads showed that no session runs. */
const EXIT_START_REFUSED = 76;
/** The whole output of a start the provider refused: one line with one of the script's codes. */
const START_REFUSED_OUTPUT = /^start-refused: (provider-billing|provider-auth|rate-limit)$/;
/** The same for a model the session server has no route to: the client ended by itself before any work. */
const MODEL_MISSING_OUTPUT = 'start-refused: model-missing';
const STARTED_LINE = /^session started: (ses_[A-Za-z0-9_-]{1,120}) \(detached\)$/m;
/** A seat name that can never be read as an option of the runner script. */
const SEAT_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;

const answer = (outcome: 'refused' | 'blocked' | 'runner-unavailable' | 'unknown', reason: string): LaneDispatchLaunchOutcome => ({ outcome, sessionId: null, reason });

/**
 * The job id of a real start is `<attemptId>.p<n>`, with `n` the dispatch of that attempt. Any other id, a shadow
 * job's `<attemptId>.s<n>` included, is never launched here.
 */
function isStartJob(request: LaneDispatchLaunchRequest): boolean {
  const prefix = `${request.attemptId}.p`;
  return request.jobId.startsWith(prefix) && /^(?:0|[1-9][0-9]{0,15})$/.test(request.jobId.slice(prefix.length));
}

function runnerArgs(request: LaneDispatchLaunchRequest): readonly string[] {
  const { agent, model, variant } = request.seat;
  return [
    '--detach', '--dir', request.worktree,
    ...(agent === undefined ? [] : ['--agent', agent]),
    '-m', model,
    ...(variant === undefined ? [] : ['--variant', variant]),
    '--format', 'json', laneStartPrompt(request.briefRef),
  ];
}

function outcomeOf(exit: LaneRunnerExit): LaneDispatchLaunchOutcome {
  if (exit.exitCode === EXIT_BUSY) return answer('blocked', 'lane-worktree-busy');
  if (exit.exitCode === EXIT_USAGE) return answer('refused', 'lane-runner-usage');
  const refusal = exit.exitCode === EXIT_START_REFUSED ? START_REFUSED_OUTPUT.exec(exit.stdout.trim())?.[1] : undefined;
  if (refusal !== undefined) return answer('runner-unavailable', refusal);
  if (exit.exitCode === EXIT_START_REFUSED && exit.stdout.trim() === MODEL_MISSING_OUTPUT) return answer('refused', 'model-missing');
  const sessionId = exit.exitCode === 0 ? STARTED_LINE.exec(exit.stdout)?.[1] : undefined;
  return sessionId === undefined ? answer('unknown', 'lane-start-unconfirmed') : { outcome: 'started', sessionId, reason: null };
}

/**
 * Starts one lane session per start job, at most once: the job is recorded durably before the runner script runs, and
 * a job that was recorded before is answered `unknown`, because an earlier process may have started it. A job that
 * is not a start job gets the shadow launcher's answer. Every reason is a fixed code.
 */
export function createLaneLauncher({ allowedModels, ports }: LaneLauncherOptions): LaneRunnerLauncher {
  const shadow = createShadowLaneLauncher();
  return {
    launch: async (request) => {
      if (!isStartJob(request)) return shadow.launch(request);
      // The session server compares directories as text, so a session under another spelling would not be found by the
      // caller's later status and stop calls, nor by the script's own busy check.
      if (request.requestedWorktree !== request.worktree) return answer('refused', 'lane-worktree-not-canonical');
      const { agent, model, variant } = request.seat;
      if (!allowedModels.has(model)) return answer('refused', 'lane-model-not-allowed');
      if ([model, agent, variant].some((name) => name !== undefined && !SEAT_NAME.test(name))) return answer('refused', 'lane-seat-invalid');
      if (!(await ports.scriptVerified().catch(() => false))) return answer('refused', 'lane-runner-script-unverified');
      let claimed: boolean;
      try {
        claimed = await ports.claimJob(request.jobId, request.worktree);
      } catch {
        return answer('refused', 'lane-start-not-recorded');
      }
      if (!claimed) return answer('unknown', 'lane-start-already-recorded');
      try {
        return outcomeOf(await ports.startRunner(runnerArgs(request), request.worktree));
      } catch {
        return answer('unknown', 'lane-start-unconfirmed');
      }
    },
  };
}
