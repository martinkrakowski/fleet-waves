/**
 * `fleet-v2 conductor agy-job run --job <dir> --digest <sha256>`: the body of one
 * detached agy job, the command the job launcher runs inside the job's own
 * scope. The request arrives on stdin; the verb refuses unless the request
 * matches its digest and names the job directory, then runs the blocking start
 * of the agy host the request names and writes the outcome as the job's result.
 * A stop request (the file `stop` in the job directory) is passed to the same
 * runner, so the start ends by itself; the start that throws or stays unknown
 * is recorded as blocked, because the lane may still be alive.
 *
 * The runner is the one the dispatch uses: the agy runner of the composition.
 * The runner of recorded attempts is built with other options, and the
 * recorded-attempt resolver refuses the agy kind, so neither can start this
 * job.
 *
 * The verb takes no claim of its own: the job launcher already holds one, the
 * same as for the other detached jobs. The job directory is made by one atomic
 * `mkdir`, so a job id starts once; the launched process records its pid there;
 * and the lock of the host is a descriptor this process inherits, which the
 * kernel frees when the job is gone. The verb only checks that it is the process
 * of that claim: its parent (the wall-clock guard) is the recorded pid. Any other
 * invocation runs nothing and records nothing. A job that was killed is never run
 * again in its directory: a retry is the next dispatch, with a directory of its
 * own, and it cannot start while a process of this one still holds the host.
 *
 * It takes no conductor lock and writes no run record, no attempt and no
 * journal: the job's own result file is the whole record.
 *
 * Exit codes: 0 a result was written for a request the job accepted, 1 the
 * request or the job directory was refused or no result could be written, 2 a
 * usage error.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { types } from 'node:util';

import {
  AGY_LANE_JOB_TEXT_MAX_BYTES,
  agyLaneJobId,
  decodeAgyLaneJobRequest,
  encodeAgyLaneJobResult,
  parseAgyLaneJobId,
  readAgyGuardChecks,
  type AgyGuardCheckRecord,
  type AgyLaneJobRequest,
  type AgyLaneJobResultInput,
  type AgyLaneStartResultPlain,
  type AttemptRunnerRecord,
  type ExecutionRunnerPort,
  type StartRunnerSessionRequest,
  type StartRunnerSessionResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const USAGE = 'conductor agy-job run takes --job and --digest and the request on stdin';
const FLAGS = ['--job', '--digest'] as const;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
/** The file the job's result is written to; its presence ends the job. */
const RESULT_NAME = 'result';
/** The file that asks the running job to stop. */
const STOP_NAME = 'stop';
/** The pid the launched process wrote about itself before it became the wall-clock guard of this one. */
const PID_NAME = 'pid';
/** More than any pid line holds. */
const PID_MAX_BYTES = 16;
/** How often the running job looks for the stop file. */
const STOP_POLL_MS = 1_000;
/** How many looks pass between two stop requests. */
const STOP_REPEAT_POLLS = 5;
/** The grace the stop asks the runner for. */
const STOP_GRACE_SECONDS = 10;

export interface AgyJobRunSeams {
  /** The request on stdin; the ceiling is the bound the reader must respect. */
  readonly readStdin?: (maxBytes: number) => Promise<string | null>;
  /** The pause between two looks for the stop file. */
  readonly sleep?: (ms: number) => Promise<void>;
}

interface JobArgs {
  readonly job: string;
  readonly digest: string;
}

/** The flags and their values, or null when the argv is not `run --job <dir> --digest <sha256>`. */
function parseArgs(argv: readonly string[]): JobArgs | null {
  if (argv.length !== 5 || argv[0] !== 'run') {
    return null;
  }
  const flags = argv.filter((_token, index) => index % 2 === 1);
  const known = flags.every((flag) => (FLAGS as readonly string[]).includes(flag));
  if (!known || new Set(flags).size !== FLAGS.length) {
    return null;
  }
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    values.set(argv[index] as string, argv[index + 1] as string);
  }
  const job = values.get('--job') ?? '';
  const digest = values.get('--digest') ?? '';
  const named =
    job.startsWith('/') && !job.endsWith('/') && parseAgyLaneJobId(basename(job)) !== null;
  return named && DIGEST_PATTERN.test(digest) ? { job, digest } : null;
}

/** Whether this process is the body the launcher started: its parent is the pid recorded in the job directory. */
function isLaunchedBody(job: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(join(job, PID_NAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(PID_MAX_BYTES);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, size) === `${String(process.ppid)}\n`;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * Why this process may not run the job, or null when it may: the directory is
 * real, private and owned by this user, it holds no result, and it was made for
 * this very process.
 */
function jobDirectoryRefusal(job: string): string | null {
  try {
    const stat = lstatSync(job);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return 'the job directory is not a real directory';
    }
    if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      return 'the job directory is not private to this user';
    }
    if (existsSync(join(job, RESULT_NAME))) {
      return 'the job already holds a result';
    }
    if (!isLaunchedBody(job)) {
      return 'the job was not launched as this process';
    }
    return null;
  } catch {
    return 'the job directory cannot be read';
  }
}

type RequestOutcome =
  | { readonly ok: true; readonly request: AgyLaneJobRequest }
  | { readonly ok: false; readonly reason: string };

/**
 * The request of the job, decoded once through the domain's own codec: the
 * text is bounded, checked against the digest and read as one schema. The
 * attempt id and the dispatch number of the request must give the id of the
 * job directory.
 */
function requestOutcome(raw: string | null, args: JobArgs): RequestOutcome {
  if (raw === null || Buffer.byteLength(raw, 'utf8') > AGY_LANE_JOB_TEXT_MAX_BYTES) {
    // A text that was not read within the bound is refused before it is parsed.
    return { ok: false, reason: 'request-too-large' };
  }
  if (createHash('sha256').update(raw).digest('hex') !== args.digest) {
    return { ok: false, reason: 'digest-mismatch' };
  }
  const request = decodeAgyLaneJobRequest(raw, types.isProxy);
  if (request === null) {
    return { ok: false, reason: 'invalid-request' };
  }
  const named = agyLaneJobId(request.start.attemptId, request.start.dispatchRevision);
  if (named !== basename(args.job)) {
    return { ok: false, reason: 'job-mismatch' };
  }
  return { ok: true, request };
}

/** The runner's start request, built from the decoded request alone. */
function startRequestOf(request: AgyLaneJobRequest): StartRunnerSessionRequest {
  const start = request.start;
  return {
    attemptId: start.attemptId,
    ...(start.runId !== undefined ? { runId: start.runId } : {}),
    ...(start.dispatchRevision !== undefined ? { dispatchRevision: start.dispatchRevision } : {}),
    worktreePath: start.worktreePath,
    briefPackagePath: start.briefPackagePath,
    baseCommit: start.baseCommit,
    stepLimit: start.stepLimit,
    timeLimitSeconds: start.timeLimitSeconds,
    requiredCapabilities: start.requiredCapabilities,
    ...(start.agent !== undefined ? { agent: start.agent } : {}),
    ...(start.model !== undefined ? { model: start.model } : {}),
    ...(start.variant !== undefined ? { variant: start.variant } : {}),
    ...(start.seatOverride !== undefined ? { seatOverride: start.seatOverride } : {}),
    ...(start.modelAssignment !== undefined ? { modelAssignment: start.modelAssignment } : {}),
  };
}

/** The start's outcome as the job's result records it; an unknown start is blocked. */
function startResultOf(result: StartRunnerSessionResult): AgyLaneStartResultPlain {
  switch (result.outcome) {
    case 'started':
      return {
        outcome: 'started',
        sessionId: result.sessionId,
        ...(result.usage !== undefined ? { usage: { ...result.usage } } : {}),
        ...(result.runner !== undefined ? { runner: { ...result.runner } } : {}),
      };
    case 'refused':
      return {
        outcome: 'refused',
        reason: result.reason,
        ...(result.reasonClass !== undefined ? { reasonClass: result.reasonClass } : {}),
      };
    case 'runner-unavailable':
      return { outcome: 'runner-unavailable', reason: result.reason };
    case 'blocked':
      return {
        outcome: 'blocked',
        reason: result.reason,
        ...(result.runner !== undefined ? { runner: { ...result.runner } } : {}),
      };
    case 'unknown':
      return { outcome: 'blocked', reason: result.reason };
  }
}

/** What the start answered, or that it threw. */
type StartOutcome =
  | { readonly kind: 'answered'; readonly result: StartRunnerSessionResult }
  | { readonly kind: 'threw' };

/** Asks the runner to end the start; a stop that cannot be asked decides nothing. */
function requestStop(
  runner: ExecutionRunnerPort,
  attemptId: string,
  worktreePath: string,
  record: AttemptRunnerRecord,
): void {
  try {
    const stopped = runner.stopSession({
      attemptId,
      sessionId: `agy-${attemptId}`,
      worktreePath,
      runner: record,
      gracePeriodSeconds: STOP_GRACE_SECONDS,
    });
    void Promise.resolve(stopped).catch(() => undefined);
  } catch {
    // The stop is a request; the start still ends by itself.
  }
}

/**
 * The start of the named host, watched for a stop request: the file `stop` in
 * the job directory asks the same runner to end the start, and the request is
 * repeated while the start has not returned.
 */
async function startWithStopWatch(
  runner: ExecutionRunnerPort,
  request: StartRunnerSessionRequest,
  job: string,
  record: AttemptRunnerRecord,
  sleep: (ms: number) => Promise<void>,
): Promise<StartOutcome> {
  let settled = false;
  let started: Promise<StartOutcome>;
  try {
    started = runner.startSession(request).then(
      (result) => {
        settled = true;
        return { kind: 'answered', result };
      },
      () => {
        settled = true;
        return { kind: 'threw' };
      },
    );
  } catch {
    return { kind: 'threw' };
  }
  let polls = 0;
  let stopping = false;
  while (!settled) {
    await sleep(STOP_POLL_MS);
    polls += 1;
    if (settled) {
      break;
    }
    if (!stopping) {
      if (!existsSync(join(job, STOP_NAME))) {
        continue;
      }
      stopping = true;
      polls = 0;
    } else if (polls % STOP_REPEAT_POLLS !== 0) {
      continue;
    }
    requestStop(runner, request.attemptId, request.worktreePath, record);
  }
  return started;
}

/**
 * Writes the result of the job as a new 0600 file and links it into place:
 * the link fails when a result is already there, so a late completion never
 * replaces the outcome recorded first.
 */
function writeResult(job: string, result: AgyLaneJobResultInput): boolean {
  const text = encodeAgyLaneJobResult(result);
  if (text === null) {
    return false;
  }
  const tmp = join(job, `${RESULT_NAME}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, text);
    closeSync(fd);
    fd = undefined;
    linkSync(tmp, join(job, RESULT_NAME));
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is closed or was never usable; the temporary file is removed below.
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file is already gone.
    }
  }
}

/** Records the outcome of the job as its result and prints the outcome alone. */
function recordOutcome(
  io: CliIo,
  job: string,
  start: AgyLaneStartResultPlain,
  checks: readonly AgyGuardCheckRecord[],
): number {
  const written = writeResult(job, { endedAtIso: new Date().toISOString(), start, guardChecks: checks });
  if (!written) {
    io.stderr('conductor agy-job run: the result could not be recorded\n');
    return 1;
  }
  io.stdout(`${start.outcome}\n`);
  return 0;
}

/** Records the refusal of the request as the job's result; the request was refused, so the job ends. */
function recordRefusal(io: CliIo, job: string, reason: string): number {
  const written = writeResult(job, { endedAtIso: new Date().toISOString(), start: { outcome: 'refused', reason }, guardChecks: [] });
  if (!written) {
    io.stderr('conductor agy-job run: the result could not be recorded\n');
    return 1;
  }
  io.stdout('refused\n');
  return 1;
}

/** Runs the start of the host the request names and records how it ended. */
async function runJob(
  io: CliIo,
  runtime: FleetCliRuntime,
  job: string,
  request: AgyLaneJobRequest,
  sleep: (ms: number) => Promise<void>,
): Promise<number> {
  const runner = runtime.execution.agyRunner;
  if (runner === undefined) {
    return recordOutcome(io, job, { outcome: 'runner-unavailable', reason: 'no agy runner is composed' }, []);
  }
  const record = runner.describeRunner?.();
  if (record === undefined || record.hostName !== request.hostName) {
    return recordOutcome(io, job, { outcome: 'runner-unavailable', reason: 'the agy runner is not the host of the request' }, []);
  }
  if (existsSync(join(job, STOP_NAME))) {
    return recordOutcome(io, job, { outcome: 'refused', reason: 'agy start was stopped before the run' }, []);
  }
  const start = startRequestOf(request);
  const outcome = await startWithStopWatch(runner, start, job, record, sleep);
  let checks: readonly AgyGuardCheckRecord[] = [];
  try {
    checks = readAgyGuardChecks(runner.takeAgyGuardChecks?.(request.start.attemptId)) ?? [];
  } catch {
    // Unreadable guard evidence is recorded as an unavailable check, so a missing
    // check is never mistaken for a host that reported none.
    checks = [{
      callPoint: 'after-run',
      outcome: 'unavailable',
      hostName: request.hostName,
      checkedAtIso: new Date().toISOString(),
      durationMs: 0,
      exitCode: null,
      checks: ['not-run'],
    }];
  }
  let ended: AgyLaneStartResultPlain;
  if (outcome.kind !== 'answered') {
    ended = { outcome: 'blocked', reason: 'the agy start threw' };
  } else {
    try {
      const encoded = startResultOf(outcome.result) as AgyLaneStartResultPlain | undefined;
      ended = encoded ?? { outcome: 'blocked', reason: 'the agy start result could not be encoded' };
    } catch {
      ended = { outcome: 'blocked', reason: 'the agy start result could not be encoded' };
    }
  }
  return recordOutcome(io, job, ended, checks);
}

/** The text on stdin, or null when it is longer than the ceiling or unreadable. */
async function readBoundedStdin(maxBytes: number): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const piece of process.stdin) {
      const part = piece as Buffer;
      size += part.length;
      if (size > maxBytes) {
        return null;
      }
      parts.push(part);
    }
  } catch {
    return null;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The pause between two looks for the stop file. */
function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function agyJobRunCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  _options: ConductorCliOptions,
  seams: AgyJobRunSeams = {},
): Promise<number> {
  const args = parseArgs(argv);
  if (args === null) {
    io.stderr(`${USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const refusal = jobDirectoryRefusal(args.job);
  if (refusal !== null) {
    io.stderr(`conductor agy-job run: ${refusal}\n`);
    return 1;
  }
  try {
    const raw = await (seams.readStdin ?? readBoundedStdin)(AGY_LANE_JOB_TEXT_MAX_BYTES);
    const outcome = requestOutcome(raw, args);
    if (!outcome.ok) {
      return recordRefusal(io, args.job, outcome.reason);
    }
    return await runJob(io, runtime, args.job, outcome.request, seams.sleep ?? sleepFor);
  } catch {
    io.stderr('conductor agy-job run: the job could not be run\n');
    return 1;
  }
}
