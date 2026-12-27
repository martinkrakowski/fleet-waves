/**
 * SeatProbeAdapter: one trivial seat probe session on the key's own host.
 *
 * The probe creates one empty directory through the host's executor, writes
 * one fixed one-line brief file there, starts a 1-step, 30-second session
 * over a base commit of 40 zeros with the runner's own
 * `describeCapabilities()` as the required capabilities and the seat's model,
 * variant and agent, and stops the session at once.
 *
 * Every answer is closed:
 * - `started`: the start succeeded AND the stop was confirmed terminated;
 * - `refused`: the start answered `runner-unavailable` whose reason is
 *   exactly a provider code (`PROVIDER_REFUSAL_CODES`);
 * - `unknown`: everything else, a throw and a runner call that does not
 *   answer within its time limit included. `probe` never rejects.
 *
 * The directory: this side chooses its name (128 random bits under the fixed
 * parent) and creates it with a plain `mkdir`, which fails when the name
 * exists. No path is read from an answer, and no command output is parsed:
 * only exit codes and the runner's closed outcomes are read.
 *
 * Its removal is decided in one place, `mayRemove`, from the state the probe
 * keeps while it runs: only a directory this probe created, and only when no
 * session can be live in it. In every other case it stays, and the answer
 * names it in `directoryLeft`; so does an answer whose removal failed.
 */

import { randomBytes } from 'node:crypto';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  ExecutionRunnerPort,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
} from '../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForHostNamePort } from '../../application/ports/out/RunnerForHostNamePort.out-port.js';
import type {
  ProbeSeatKeyRequest,
  ProbeSeatKeyResult,
  SeatProbePort,
} from '../../application/ports/out/SeatProbePort.out-port.js';
import { PROVIDER_REFUSAL_CODES } from '../../domain/park-causes.js';

export interface SeatProbeAdapterOptions {
  /** The current installation's runners, addressed by host name. */
  readonly runners: RunnerForHostNamePort;
  /** The executor of the named host, or `null` when the host has none. */
  readonly executorFor: (host: string) => CommandExecutorPort | null;
  /** One fresh id per probe, used as the attempt id's suffix. */
  readonly newId: () => string;
}

const COMMAND_LIMITS = { timeoutMs: 30_000, maxBufferBytes: 4 * 1024 } as const;
/**
 * The limit of one runner call. It is above the runner adapter's own limits
 * (a start with its status lookup takes at most 150 s), so it only ends a
 * call that would otherwise never answer.
 */
const RUNNER_CALL_LIMIT_MS = 180_000;
const SESSION_STEP_LIMIT = 1;
const SESSION_TIME_LIMIT_SECONDS = 30;
const STOP_GRACE_SECONDS = 5;
const BASE_COMMIT = '0'.repeat(40);
const BRIEF_FILE_NAME = 'brief.md';
const BRIEF_TEXT = 'Seat probe: run one trivial session and stop it at once.\n';
const PROBE_PARENT = '/tmp';
/** The exit code of a `mkdir` that ran and created nothing. */
const MKDIR_REFUSED = 1;

const UNKNOWN: ProbeSeatKeyResult = { outcome: 'unknown' };

/** What one probe has done so far. Each step records what it may do before it does it. */
interface ProbeState {
  directory: 'absent' | 'unconfirmed' | 'created';
  session: 'none' | 'maybe-live' | 'ended';
}

/** The one rule for the removal: our own directory, with certainly no session live in it. */
function mayRemove(state: ProbeState): boolean {
  return state.directory === 'created' && state.session !== 'maybe-live';
}

export class SeatProbeAdapter implements SeatProbePort {
  constructor(private readonly options: SeatProbeAdapterOptions) {}

  async probe(request: ProbeSeatKeyRequest): Promise<ProbeSeatKeyResult> {
    let runner: ExecutionRunnerPort;
    let executor: CommandExecutorPort | null;
    let directory: string;
    try {
      const found = this.options.runners.runnerForHostName(request.host);
      if (!found.ok) {
        return UNKNOWN;
      }
      runner = found.runner;
      executor = this.options.executorFor(request.host);
      directory = `${PROBE_PARENT}/seat-probe.${randomBytes(16).toString('hex')}`;
    } catch {
      return UNKNOWN;
    }
    if (executor === null) {
      return UNKNOWN;
    }

    const state: ProbeState = { directory: 'absent', session: 'none' };
    const answer = await this.runProbe(runner, executor, directory, request, state).catch(() => UNKNOWN);
    const clean = await cleanUp(executor, directory, state);
    return clean ? answer : { ...answer, directoryLeft: directory };
  }

  private async runProbe(
    runner: ExecutionRunnerPort,
    executor: CommandExecutorPort,
    directory: string,
    request: ProbeSeatKeyRequest,
    state: ProbeState,
  ): Promise<ProbeSeatKeyResult> {
    if (!(await createDirectory(executor, directory, state))) {
      return UNKNOWN;
    }
    const briefPath = `${directory}/${BRIEF_FILE_NAME}`;
    if (!(await succeeds(executor, ['tee', '--', briefPath], { input: BRIEF_TEXT }))) {
      return UNKNOWN;
    }

    const attemptId = `seat-probe-${this.options.newId()}`;
    const startRequest = startRequestOf(attemptId, directory, briefPath, request, runner);
    // From here a session may be live, until an answer says that it is not.
    state.session = 'maybe-live';
    const start = await withinLimit(runner.startSession(startRequest));
    if (start.outcome === 'started') {
      return stopAndAnswer(runner, attemptId, directory, start, state);
    }
    if (start.outcome === 'runner-unavailable') {
      // The only start that, by the runner's contract, failed before a session existed. A `refused`
      // one gives no such promise: a runner may refuse after its run, when a check of it fails.
      state.session = 'none';
    }
    return answerOfFailedStart(start);
  }
}

/** Create the directory; a run that did not report its end may have created it. */
async function createDirectory(
  executor: CommandExecutorPort,
  directory: string,
  state: ProbeState,
): Promise<boolean> {
  state.directory = 'unconfirmed';
  const run = await executor.run(['mkdir', '-m', '700', '--', directory], COMMAND_LIMITS);
  if (isSuccess(run)) {
    state.directory = 'created';
    return true;
  }
  if (run.exitCode === MKDIR_REFUSED && run.error === undefined) {
    state.directory = 'absent';
  }
  return false;
}

async function stopAndAnswer(
  runner: ExecutionRunnerPort,
  attemptId: string,
  directory: string,
  start: Extract<StartRunnerSessionResult, { outcome: 'started' }>,
  state: ProbeState,
): Promise<ProbeSeatKeyResult> {
  const stop = await withinLimit(
    runner.stopSession({
      attemptId,
      sessionId: start.sessionId,
      gracePeriodSeconds: STOP_GRACE_SECONDS,
      worktreePath: directory,
      runner: start.runner ?? runner.describeRunner?.() ?? null,
    }),
  );
  if (stop.outcome !== 'terminated') {
    return UNKNOWN;
  }
  state.session = 'ended';
  return { outcome: 'started' };
}

function answerOfFailedStart(start: StartRunnerSessionResult): ProbeSeatKeyResult {
  if (start.outcome !== 'runner-unavailable') {
    return UNKNOWN;
  }
  const code = PROVIDER_REFUSAL_CODES.find((candidate) => candidate === start.reason);
  return code === undefined ? UNKNOWN : { outcome: 'refused', code };
}

/** Remove the directory when the state allows it; true only when nothing of the probe is left. */
async function cleanUp(
  executor: CommandExecutorPort,
  directory: string,
  state: ProbeState,
): Promise<boolean> {
  if (state.directory === 'absent') {
    return true;
  }
  if (!mayRemove(state)) {
    return false;
  }
  return succeeds(executor, ['rm', '-r', '--', directory]).catch(() => false);
}

function isSuccess(run: CommandRunResult): boolean {
  return run.exitCode === 0 && run.error === undefined;
}

async function succeeds(
  executor: CommandExecutorPort,
  argv: readonly string[],
  options: CommandRunOptions = {},
): Promise<boolean> {
  return isSuccess(await executor.run(argv, { ...COMMAND_LIMITS, ...options }));
}

/** The call's own answer, or a rejection once the limit has passed. */
async function withinLimit<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The runner did not answer in time')), RUNNER_CALL_LIMIT_MS);
  });
  try {
    return await Promise.race([call, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function startRequestOf(
  attemptId: string,
  directory: string,
  briefPackagePath: string,
  request: ProbeSeatKeyRequest,
  runner: ExecutionRunnerPort,
): StartRunnerSessionRequest {
  return {
    attemptId,
    worktreePath: directory,
    briefPackagePath,
    baseCommit: BASE_COMMIT,
    stepLimit: SESSION_STEP_LIMIT,
    timeLimitSeconds: SESSION_TIME_LIMIT_SECONDS,
    requiredCapabilities: runner.describeCapabilities(),
    model: request.model,
    // Optional fields are added only when present, so no key is ever `undefined`.
    ...(request.variant !== undefined ? { variant: request.variant } : {}),
    ...(request.agent !== undefined ? { agent: request.agent } : {}),
  };
}
