/**
 * Drives one fixed test order through a build under test: the build's own command line starts the order, the build's
 * own API says what happened, and every fact that cannot be read is a missing fact and never a good one. The child
 * gets only the named variables; no value of them is read, printed or stored. The output of a child is kept within
 * its limit while it streams, and every child is ended with its whole process group. Before the answer, and also when
 * a signal ends the canary, every run in its own state folder is stopped and the API of the build is closed. The run
 * folder and the worktree of the run always stay: a later clean-up of the run needs the state in the folder.
 */

import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { types } from 'node:util';

import { loadInstallation } from '@fleet/installation';
import { createCodec, type InferSchema, type RootCodecSchema, type Validated } from '@fleet/shared';

import type { CanaryApi, OpenCanaryApiResult } from './release-canary-api.js';
import type { CanaryProbeCheck, CanaryRunView } from './release-canary-api-calls.js';
import { hasReservedKey, type CanaryCallResult } from './release-canary-answer.js';
import {
  buildCanaryRequests,
  CANARY_CHECK,
  canaryInstallationProblem,
  canaryVerdict,
  checkCanaryStateDir,
  MAX_CANARY_CONFIG_BYTES,
  readCanaryConfig,
  type CanaryConfig,
  type CanaryFacts,
  type CanaryFailReason,
  type CanaryInstallation,
  type CanaryRequests,
  type CanaryUnableReason,
  type CanaryVerdict,
} from './release-canary-plan.js';

/** The bytes of one child's output that are kept while it streams; more ends the child. */
export const MAX_CANARY_CHILD_BYTES = 1024 * 1024;

/** The limit of one child call that starts or abandons a run. */
const CHILD_LIMIT_MS = 120_000;
/** The limit of one child call that runs a pass. */
const PASS_LIMIT_MS = 300_000;
/** The wait for the end of a child after it was told to end. */
const END_LIMIT_MS = 10_000;
/** The limit of the whole stop at the end. It is longer than the five minutes for which a killed pass holds its lease. */
const STOP_LIMIT_MS = 480_000;
/** The signals that end the canary, with the exit codes for its caller. */
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
/** One pass of the build over the one run of the test. */
const PASS_ARGS = ['conductor', 'run', '--live', '--once', '--max-active-runs', '1'] as const;
/** The wait between two passes, and between two tries of the stop. */
const POLL_MS = 10_000;
/** The variables of the operator that the child gets; every other one stays out of it. */
const CHILD_VARIABLES = [
  'PATH',
  'HOME',
  'OCM_HOST',
  'OCM_REMOTE_PORT',
  'FLEET_WORKTREE_SSH_HOST',
  'OPENCODE_AUTH_FILE',
] as const;
/** The release of the build under test names the run folder; it never names a path of its own. */
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
/** The name of a run folder. */
export const RUN_FOLDER_PATTERN = /^[0-9a-fA-F]{7,64}-\d{8}t\d{6}$/;

// ---------------------------------------------------------------------------------------------------------------
// The parts the caller injects

export interface CanaryClock {
  /** The wall clock of the run, in milliseconds. */
  readonly now: () => number;
  /** Settles after `ms`, or at once when `signal` aborts; it leaves no timer behind then. */
  readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface CanaryChildCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

export interface CanaryChildSpec extends CanaryChildCommand {
  /** The bytes of the child's output that are kept; more of them end the child. */
  readonly maxOutputBytes: number;
  /**
   * The output of the child, in pieces, as it comes. The starter keeps no copy of it: the run holds the pieces
   * within the limit and ends the child that writes more.
   */
  readonly onOutput: (chunk: string) => void;
}

export interface CanaryChildResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface CanaryChildHandle {
  /** `undefined` when the child was never started. */
  readonly pid: number | undefined;
  /** Settles when the child has ended and its output is closed. */
  readonly done: Promise<CanaryChildResult>;
}

export interface CanaryApiOpenInput {
  readonly build: string;
  readonly runDir: string;
  readonly installationFile: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
}

export interface CanaryRunDeps {
  /**
   * Starts one child of the build under test and hands its output over in pieces, as it comes; the starter keeps no
   * copy of it. The child leads a process group of its own.
   */
  readonly start: (spec: CanaryChildSpec) => CanaryChildHandle;
  /** Ends the process group of one child that this run started, by the child's process id; the child may be gone. */
  readonly kill: (pid: number) => void;
  /** Opens the API of the build under test for one run folder. */
  readonly openApi: (input: CanaryApiOpenInput) => Promise<OpenCanaryApiResult>;
  /** The clock of the run. */
  readonly clock: CanaryClock;
}

export interface CanaryRunInput {
  /** The build under test. */
  readonly build: string;
  /** The release of the build under test; it names the run folder. */
  readonly sha: string;
  /** The operator's file of the test order. */
  readonly configFile: string;
  /** The installation of the build under test. */
  readonly installationFile: string;
  /** The folder the run folder is made in. */
  readonly workDir: string;
  /** The environment of the operator; only the named variables reach the child. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly deps: CanaryRunDeps;
}

export interface CanaryRunResult {
  readonly result: 'pass' | 'fail' | 'unable';
  readonly reason: CanaryUnableReason | CanaryFailReason | null;
  readonly review: CanaryVerdict['review'];
  readonly sha: string;
  /** The seconds the run took. */
  readonly seconds: number;
  /** The cost of the lane; `null` when it is not known, never 0. */
  readonly laneCostUsd: number | null;
  /** The folder of this run, which always stays; `null` when none was made. */
  readonly runFolder: string | null;
  /** What the canary started and did not see end: `run:<id>`, `runs-unknown` when the runs cannot be read, `api`. */
  readonly leftBehind: readonly string[];
  /**
   * The code to exit with after the result is written, when a signal ended the run: 129, 130 or 143; else `null`. Such
   * a result is never `pass`.
   */
  readonly signalExitCode: number | null;
  /** The folders of earlier runs in the work folder. They are reported and never removed. */
  readonly leftovers: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// The answer of the child, decoded once at the boundary

const START_OUTPUT_SCHEMA = {
  kind: 'open-object',
  fields: {
    outcome: { kind: 'string', maxLength: 64 },
    runId: { optional: { kind: 'string', maxLength: 128 } },
    attemptId: { optional: { kind: 'string', maxLength: 128 } },
    reason: { optional: { kind: 'string', maxLength: 16_384 } },
  },
} as const satisfies RootCodecSchema;

const START_OUTPUT_CODEC = createCodec('fleet.release-canary.start-output', START_OUTPUT_SCHEMA, {
  isProxy: types.isProxy,
});

const RUNS_OUTPUT_SCHEMA = {
  kind: 'open-object',
  fields: {
    outcome: { kind: 'string', maxLength: 64 },
    runs: {
      optional: {
        kind: 'array',
        maxItems: 100,
        items: { kind: 'open-object', fields: { runId: { kind: 'string', maxLength: 128, pattern: 'run-[0-9A-Z]+' } } },
      },
    },
  },
} as const satisfies RootCodecSchema;

const RUNS_OUTPUT_CODEC = createCodec('fleet.release-canary.runs-output', RUNS_OUTPUT_SCHEMA, { isProxy: types.isProxy });

/** The answer of a start, as the schema of the boundary knows it. */
type StartOutput = Validated<InferSchema<typeof START_OUTPUT_SCHEMA>>;

/** The last line of the child's output, if it has one. */
function lastLine(text: string): string | null {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? '').trim();
    if (line !== '') return line;
  }
  return null;
}

interface OutputCodec<T> {
  readonly decode: (value: unknown) => { readonly ok: true; readonly value: T } | { readonly ok: false };
}

/**
 * The answer of the child, decoded once through the schema of the boundary. Everything that is not the expected
 * answer is `null`: a missing fact that the caller reads as a missing fact. Nothing here throws.
 */
function readOutput<T>(text: string | null, codec: OutputCodec<T>): T | null {
  const line = text === null ? null : lastLine(text);
  if (line === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  // The codec bounds the depth and refuses a reserved key of its own fields; the walk also covers the ignored ones.
  const decoded = codec.decode(parsed);
  return decoded.ok && !hasReservedKey(parsed) ? decoded.value : null;
}

interface StartAnswer {
  readonly fact: CanaryFacts['start'];
  /** The ids of a run that was started or left incomplete. */
  readonly ids: { readonly runId: string; readonly attemptId: string } | null;
}

/** The start of the run, as the facts of the plan know it. A start without its ids is no start at all. */
function startAnswer(output: StartOutput | null): StartAnswer {
  if (output === null) return { fact: null, ids: null };
  const { outcome, reason = null, runId, attemptId } = output;
  const fact = { outcome, reason };
  if (outcome !== 'started' && outcome !== 'incomplete') return { fact, ids: null };
  return runId === undefined || attemptId === undefined ? { fact: null, ids: null } : { fact, ids: { runId, attemptId } };
}

// ---------------------------------------------------------------------------------------------------------------
// The paths and the guards

interface Prepared {
  readonly build: string;
  readonly installationFile: string;
  readonly runFolder: string;
  readonly stateDir: string;
  readonly ghDir: string;
  readonly tmpDir: string;
  readonly briefPath: string;
  readonly requestPath: string;
  readonly config: CanaryConfig;
  readonly stamp: string;
  readonly env: Readonly<Record<string, string>>;
}

type PrepareResult = { readonly leftovers: readonly string[] } & (
  | { readonly ok: true; readonly prepared: Prepared }
  | { readonly ok: false; readonly guard: 'config-invalid' | 'state-dir-refused' }
);

/** The operator's file of the test order, read within its own limit; `null` when it cannot be used. */
function readConfigFile(path: string): CanaryConfig | null {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_CANARY_CONFIG_BYTES) return null;
    const result = readCanaryConfig(readFileSync(path, 'utf8'));
    return result.ok ? result.value : null;
  } catch {
    return null;
  }
}

/** The installation of the build under test; `null` when the file cannot be read. */
function readInstallationFile(path: string): CanaryInstallation | null {
  const load = loadInstallation({ file: path, env: {} });
  if (load.status === 'invalid') return null;
  return load.installation;
}

/** The variables of the child: the named ones of the operator, plus those of the test, whose folders are its own. */
function childEnv(input: CanaryRunInput, installationFile: string, runFolder: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_VARIABLES) {
    const value = input.env[name];
    if (typeof value === 'string') env[name] = value;
  }
  env['FLEET_INSTALLATION_FILE'] = installationFile;
  env['GH_CONFIG_DIR'] = join(runFolder, 'gh-config');
  // Without these two the build writes its gate jobs under HOME and its scratch files into the shared folder.
  env['FLEET_GATE_JOBS_DIR'] = join(runFolder, 'gate-jobs');
  env['TMPDIR'] = join(runFolder, 'tmp');
  return env;
}

/** Makes the private run folder, which must not exist, and says whether it is where the guard looked. */
function makeRunFolder(runFolder: string): boolean {
  try {
    mkdirSync(dirname(runFolder), { recursive: true, mode: 0o700 });
    mkdirSync(runFolder, { mode: 0o700 });
    chmodSync(runFolder, 0o700);
    return realpathSync(runFolder) === runFolder;
  } catch {
    return false;
  }
}

/** The start time of the run as `YYYYMMDDtHHMMSS`; it makes the ids of the run unique. */
function stampOf(now: number): string {
  const iso = new Date(Number.isFinite(now) ? now : 0).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}t${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** Whether something has this name, a link that leads nowhere included. */
function hasEntry(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * The real path of `path`, with the longest existing prefix resolved through links and the rest appended:
 * `null` when a part of the path cannot be resolved, a link to a place that does not exist yet included.
 */
function realPath(path: string): string | null {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      const real = realpathSync(current);
      return join(real, ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || hasEntry(current)) return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** The run folders in the work folder. */
function runFoldersIn(workDir: string): readonly string[] {
  try {
    return readdirSync(workDir)
      .filter((name) => RUN_FOLDER_PATTERN.test(name))
      .sort((left, right) => (left < right ? -1 : 1))
      .map((name) => join(workDir, name));
  } catch {
    return [];
  }
}

/** The guards of the plan, then the run folder. */
function prepare(input: CanaryRunInput, stamp: string, namedFolder: string): PrepareResult {
  const installationFile = resolve(input.installationFile);
  const config = SHA_PATTERN.test(input.sha) ? readConfigFile(resolve(input.configFile)) : null;
  if (config === null || canaryInstallationProblem(readInstallationFile(installationFile)) !== null) {
    return { ok: false, guard: 'config-invalid', leftovers: [] };
  }
  // From here on only the real path is used, so that a link that is changed later leads nowhere else.
  const runFolder = realPath(namedFolder);
  const forbidden = config.forbiddenStateDirs.map(realPath).filter((dir) => dir !== null);
  const known = runFolder !== null && forbidden.length === config.forbiddenStateDirs.length;
  if (!known || !checkCanaryStateDir({ candidate: runFolder, forbidden }).ok) {
    return { ok: false, guard: 'state-dir-refused', leftovers: [] };
  }
  // Only a folder that is not forbidden is read, and before the folder of this run is in it.
  const leftovers = runFoldersIn(dirname(runFolder));
  if (!makeRunFolder(runFolder)) return { ok: false, guard: 'state-dir-refused', leftovers };
  return {
    ok: true,
    leftovers,
    prepared: {
      build: resolve(input.build),
      installationFile,
      runFolder,
      stateDir: join(runFolder, 'state'),
      ghDir: join(runFolder, 'gh-config'),
      tmpDir: join(runFolder, 'tmp'),
      briefPath: join(runFolder, 'brief.md'),
      requestPath: join(runFolder, 'brief-request.json'),
      config,
      stamp,
      env: childEnv(input, installationFile, runFolder),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The children of the build

/** Ends the process group of one child, by the child's process id. */
function endGroup(deps: CanaryRunDeps, pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    deps.kill(pid);
  } catch {
    // Everything in the group may have ended on its own.
  }
}

/** How the child ended, or `null` when it did not end within `ms` on the clock of the run. */
async function endWithin(deps: CanaryRunDeps, handle: CanaryChildHandle, ms: number): Promise<CanaryChildResult | null> {
  const ended = new AbortController();
  try {
    return await Promise.race([handle.done, deps.clock.wait(ms, ended.signal).then(() => null)]);
  } finally {
    ended.abort();
  }
}

/** The output of one child: at most the limit, and the child is ended as soon as it writes more. */
interface BoundedOutput {
  /** Takes one piece of the child's output. */
  readonly add: (chunk: string) => void;
  /** The output that was kept. */
  readonly text: () => string;
  /** Whether the child wrote more than the limit. */
  readonly overLimit: () => boolean;
}

/**
 * The output of one child, kept within `limitBytes` while it streams. A child that writes more is ended at once, so
 * that a build that streams without an end cannot fill the host of the canary before anything is read.
 */
function boundedOutput(limitBytes: number, onOverLimit: () => void): BoundedOutput {
  const chunks: string[] = [];
  let total = 0;
  let over = false;
  const add = (chunk: string): void => {
    if (over) return;
    const size = Buffer.byteLength(chunk, 'utf8');
    if (total + size > limitBytes) {
      over = true;
      onOverLimit();
      return;
    }
    total += size;
    chunks.push(chunk);
  };
  return { add, text: () => chunks.join(''), overLimit: () => over };
}

/** What one child left: `exitCode` is `null` unless it ended by itself, within its limits. */
interface ChildAnswer {
  readonly exitCode: number | null;
  /** The output, or `null` when there is no answer to read. */
  readonly text: string | null;
}

/**
 * Runs one child of the build. A child that writes more than the limit or does not end within `limitMs` is ended, and
 * so is whatever a child leaves in its process group when it ends. The next step does not begin before the end of the
 * child is seen, or its own limit has passed.
 */
async function callChild(deps: CanaryRunDeps, command: CanaryChildCommand, limitMs: number): Promise<ChildAnswer> {
  const started: { pid: number | undefined } = { pid: undefined };
  const output = boundedOutput(MAX_CANARY_CHILD_BYTES, () => endGroup(deps, started.pid));
  const handle = deps.start({ ...command, maxOutputBytes: MAX_CANARY_CHILD_BYTES, onOutput: output.add });
  started.pid = handle.pid;
  // A child that wrote over the limit before its process id was known is ended now.
  if (output.overLimit()) endGroup(deps, handle.pid);
  const end = await endWithin(deps, handle, limitMs);
  endGroup(deps, handle.pid);
  if (end === null) await endWithin(deps, handle, END_LIMIT_MS);
  if (end?.signal !== null || output.overLimit()) return { exitCode: null, text: null };
  return { exitCode: end.exitCode, text: output.text() };
}

/**
 * The starter of the steps of the run: once `signal` aborts, their children are ended and no other one starts.
 * `aborted` settles when the end of those children is seen, or its limit has passed.
 */
function untilAborted(deps: CanaryRunDeps, signal: AbortSignal): { readonly deps: CanaryRunDeps; readonly aborted: Promise<void> } {
  const live = new Set<CanaryChildHandle>();
  const endLive = async (): Promise<void> => {
    const handles = [...live];
    for (const handle of handles) endGroup(deps, handle.pid);
    await Promise.all(handles.map((handle) => endWithin(deps, handle, END_LIMIT_MS)));
  };
  const aborted = new Promise<void>((resolveAborted, reject) => {
    signal.addEventListener('abort', () => void endLive().then(resolveAborted, reject), { once: true });
  });
  const start = (spec: CanaryChildSpec): CanaryChildHandle => {
    if (signal.aborted) return { pid: undefined, done: Promise.resolve({ exitCode: null, signal: null }) };
    const handle = deps.start(spec);
    const forget = (): void => void live.delete(handle);
    live.add(handle);
    handle.done.then(forget, forget);
    return handle;
  };
  return { deps: { ...deps, start }, aborted };
}

function cliEntry(build: string): string {
  return join(build, 'apps', 'cli', 'dist', 'bin.js');
}

/** The command line of the build under test. */
function cliSpec(prepared: Prepared, args: readonly string[]): CanaryChildCommand {
  return {
    command: process.execPath,
    args: [cliEntry(prepared.build), '--state-dir', prepared.stateDir, ...args],
    env: prepared.env,
    cwd: prepared.build,
  };
}

/** The brief of the test and the request that carries it; both are for this run only. */
function writeBrief(prepared: Prepared, requests: CanaryRequests): boolean {
  try {
    writeFileSync(prepared.briefPath, requests.briefText, { mode: 0o600 });
    chmodSync(prepared.briefPath, 0o600);
    writeFileSync(prepared.requestPath, `${JSON.stringify(requests.briefRequest, null, 2)}\n`, { mode: 0o600 });
    chmodSync(prepared.requestPath, 0o600);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The facts of the run

/** The facts after the guards; `guard` is `ok` from here on. */
type RunParts = Omit<CanaryFacts, 'guard'>;

/** The facts of a run that never came to one. */
function partsWithout(api: CanaryFacts['api']): RunParts {
  return {
    api,
    registered: false,
    hostReachable: null,
    start: null,
    run: null,
    headSha: null,
    commits: null,
    gate: null,
    reviews: [],
    timedOut: false,
    passBroken: false,
    leftRunning: false,
    interrupted: 'no',
    laneSessionActive: null,
  };
}

/** The API is ready unless one of the calls of the registration failed in a way that is not a refusal. */
function apiFactOf(calls: readonly CanaryCallResult<unknown>[]): CanaryFacts['api'] {
  const broken = calls.some(
    (call) => !call.ok && (call.reason === 'error' || call.reason === 'timeout' || call.reason === 'unreadable'),
  );
  return broken ? 'error' : 'ready';
}

/** Whether the dispatcher host answered its own checks: `null` when no check of it is known. */
function hostReachableOf(
  probe: CanaryCallResult<{ readonly checks: readonly CanaryProbeCheck[] }>,
  host: string,
): boolean | null {
  if (!probe.ok || probe.value === null) return null;
  const checks = probe.value.checks.filter((check) => check.host === host);
  if (checks.length === 0) return null;
  if (checks.some((check) => check.result === 'fail')) return false;
  if (checks.every((check) => check.result === 'pass')) return true;
  return null;
}

/** The gate at the collected head: every receipt of it has passed, and the check of the test order is among them. */
function gateOf(receipts: readonly { readonly procedureName: string; readonly result: string }[]): CanaryFacts['gate'] {
  if (receipts.some((receipt) => receipt.result === 'fail')) return 'fail';
  if (!receipts.some((receipt) => receipt.procedureName === CANARY_CHECK)) return null;
  return receipts.every((receipt) => receipt.result === 'pass') ? 'pass' : 'unknown';
}

/** Whether the session of the attempt still runs; `null` when the state says nothing about it. */
function sessionOf(state: string): boolean | null {
  if (state === 'running') return true;
  if (state === 'ended' || state === 'collected' || state === 'cancelled') return false;
  return null;
}

interface DrivenFacts {
  readonly parts: Pick<RunParts, 'run' | 'headSha' | 'commits' | 'gate' | 'reviews' | 'laneSessionActive'>;
  readonly costUsd: number | null;
}

/** The state of the run, as the facts of the plan know it. */
function runFactOf(run: CanaryRunView | null): CanaryFacts['run'] {
  return run === null ? null : { state: run.state, round: run.round, parkReason: run.parked?.reason ?? null };
}

/** The value of an answer, or `null` for one that is missing. */
function valueOf<T>(answer: CanaryCallResult<T>): T | null {
  return answer.ok ? answer.value : null;
}

/**
 * Reads the run, the attempt of the start answer and the evidence of its head. The attempt of the start answer is
 * the one that is read: the fix attempt of a later round has no head yet and would hide the review of the first.
 */
async function readFacts(api: CanaryApi, runId: string, attemptId: string): Promise<DrivenFacts> {
  const run = valueOf(await api.readRun(runId));
  const attempt = valueOf(await api.readAttempt(attemptId));
  const collected = attempt?.state === 'collected' ? attempt : null;
  const headSha = collected?.headCommit ?? null;
  const view = headSha === null ? null : valueOf(await api.readEvidence(headSha));
  const ofHead = (receipt: { readonly candidateHeadSha: string }): boolean => receipt.candidateHeadSha === headSha;
  const reviews = view?.reviewReceipts.filter(ofHead) ?? [];
  return {
    parts: {
      run: runFactOf(run),
      headSha,
      commits: collected?.commitsSinceBase.length ?? null,
      gate: gateOf(view?.verificationReceipts.filter(ofHead) ?? []),
      reviews: reviews.map(({ kind, result, candidateHeadSha }) => ({ kind, result, headSha: candidateHeadSha })),
      laneSessionActive: attempt === null ? null : sessionOf(attempt.state),
    },
    costUsd: attempt?.costUsd ?? null,
  };
}

/** Whether the run has said enough: a review of its head, a round that moved on, or an end of its own. */
function shouldStop({ run, reviews }: DrivenFacts['parts']): boolean {
  if (run !== null) {
    if (run.state === 'parked' || run.state === 'stopped' || run.state === 'merged') return true;
    if (run.state === 'fixing' || run.round !== 0) return true;
  }
  return reviews.some((review) => review.kind === 'code-review' || review.result !== 'pass');
}

/**
 * Drives the run until it says enough or the deadline has passed. The deadline is checked again after a pass: one
 * that ends too late is read, but it is no answer in time. After a pass that broke there is no other one.
 */
async function drive(
  deps: CanaryRunDeps,
  api: CanaryApi,
  prepared: Prepared,
  ids: { readonly runId: string; readonly attemptId: string },
): Promise<DrivenFacts & Pick<RunParts, 'timedOut' | 'passBroken'>> {
  const pass = cliSpec(prepared, PASS_ARGS);
  const deadlineAt = deps.clock.now() + prepared.config.timeLimitSeconds * 1000;
  for (;;) {
    const passBroken = (await callChild(deps, pass, PASS_LIMIT_MS)).exitCode !== 0;
    const facts = await readFacts(api, ids.runId, ids.attemptId);
    const timedOut = deps.clock.now() >= deadlineAt;
    if (passBroken || timedOut || shouldStop(facts.parts)) return { ...facts, timedOut, passBroken };
    await deps.clock.wait(POLL_MS);
    // The session can have ended during the wait, so it is read again before the deadline is put down to it.
    if (deps.clock.now() >= deadlineAt) {
      return { ...(await readFacts(api, ids.runId, ids.attemptId)), timedOut: true, passBroken };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The end of what the run started

/** One call of the command line, within its own limit and the one of the whole stop. */
type StopCall = (args: readonly string[], limitMs: number) => Promise<ChildAnswer>;

/** The runs in the state folder of the canary that have not ended; `null` when that cannot be read. */
async function readLiveRuns(call: StopCall): Promise<readonly string[] | null> {
  const { exitCode, text } = await call(['conductor', 'status', '--live'], CHILD_LIMIT_MS);
  const output = exitCode === 0 ? readOutput(text, RUNS_OUTPUT_CODEC) : null;
  return output?.outcome === 'listed' ? (output.runs?.map((run) => run.runId) ?? null) : null;
}

/** Orders the stop of every run and lets one pass carry it out. Without all the orders a pass would drive a run on. */
async function stopRuns(call: StopCall, runs: readonly string[]): Promise<void> {
  for (const runId of runs) {
    if ((await call(['conductor', 'stop', runId, '--force'], CHILD_LIMIT_MS)).exitCode !== 0) return;
  }
  await call(PASS_ARGS, PASS_LIMIT_MS);
}

/**
 * Stops every run in the state folder of the canary and gives those that are not seen to have ended. A run whose fix
 * session was started by the last pass is one of them, and so is one whose start broke before it said its id.
 */
async function endRuns(deps: CanaryRunDeps, prepared: Prepared): Promise<readonly string[]> {
  // Without a written request no start was tried.
  if (!isFile(prepared.requestPath)) return [];
  const { clock } = deps;
  const endsAt = clock.now() + STOP_LIMIT_MS;
  const call: StopCall = (args, limitMs) =>
    callChild(deps, cliSpec(prepared, args), Math.max(1, Math.min(limitMs, endsAt - clock.now())));
  let known: readonly string[] | null = null;
  for (let tries = 0; clock.now() < endsAt; tries += 1) {
    // The first look after a stop needs no wait; a stop that is refused or not confirmed does.
    if (tries > 1) await clock.wait(POLL_MS);
    const runs = await readLiveRuns(call);
    if (runs?.length === 0) return [];
    known = runs ?? known;
    if (runs !== null) await stopRuns(call, runs);
  }
  return known?.map((runId) => `run:${runId}`) ?? ['runs-unknown'];
}

// ---------------------------------------------------------------------------------------------------------------
// The run

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** What the steps of one run came to; the folder and the time are added at the end. */
interface Outcome {
  readonly parts: RunParts;
  readonly laneCostUsd: number | null;
}

const withoutCost = (parts: RunParts): Outcome => ({ parts, laneCostUsd: null });

/** Registers the project and the work order of the test and probes the dispatcher host. */
async function register(api: CanaryApi, prepared: Prepared, requests: CanaryRequests): Promise<RunParts> {
  const project = await api.registerProject(requests.project);
  const order = await api.registerWorkOrder(requests.workOrder);
  const probe = await api.probeProject(prepared.config.project.projectId);
  return {
    ...partsWithout(apiFactOf([project, order, probe])),
    registered: project.ok && order.ok,
    hostReachable: hostReachableOf(probe, prepared.config.project.designatedDispatcherHost),
  };
}

/** The start of the order: a start says that it is one with exit code 0, and one that broke is no answer. */
async function startOrder(deps: CanaryRunDeps, prepared: Prepared): Promise<StartAnswer> {
  const args = ['conductor', 'start', '--brief-request', prepared.requestPath, '--tier', '1'];
  const { exitCode, text } = await callChild(deps, cliSpec(prepared, args), CHILD_LIMIT_MS);
  const answer = startAnswer(readOutput(text, START_OUTPUT_CODEC));
  const isBroken = answer.fact?.outcome === 'started' && exitCode !== 0;
  return isBroken ? { fact: null, ids: null } : answer;
}

/** Starts the order in the build under test and drives it. */
async function carryOut({ deps }: CanaryRunInput, prepared: Prepared, api: CanaryApi): Promise<Outcome> {
  const { config, stamp, briefPath } = prepared;
  const requests = buildCanaryRequests({ config, stamp, briefPath });
  const registered = await register(api, prepared, requests);
  // The run starts only when the API is ready, the order is registered and the dispatcher host answered its checks.
  const isReady = registered.api === 'ready' && registered.registered && registered.hostReachable === true;
  if (!isReady || !writeBrief(prepared, requests)) return withoutCost(registered);
  const { fact, ids } = await startOrder(deps, prepared);
  const parts = { ...registered, start: fact };
  if (ids === null) return withoutCost(parts);
  if (fact?.outcome !== 'started') {
    const abandonArgs = ['conductor', 'start', '--abandon', '--run-id', ids.runId, '--attempt-id', ids.attemptId];
    await callChild(deps, cliSpec(prepared, abandonArgs), CHILD_LIMIT_MS);
    return withoutCost(parts);
  }
  const { parts: driven, costUsd, timedOut, passBroken } = await drive(deps, api, prepared, ids);
  return { parts: { ...parts, ...driven, timedOut, passBroken }, laneCostUsd: costUsd };
}

/** Opens the API of the build, carries the order out, closes the API and stops the runs, in this order. */
async function runInFolder(
  input: CanaryRunInput,
  prepared: Prepared,
  signal: AbortSignal,
): Promise<Outcome & { readonly leftBehind: readonly string[] }> {
  const { deps } = input;
  const { build, runFolder, installationFile, env, ghDir, tmpDir } = prepared;
  if (!isFile(cliEntry(build))) return { ...withoutCost(partsWithout('build-incomplete')), leftBehind: [] };
  mkdirSync(tmpDir, { mode: 0o700 });
  const cut = withoutCost({ ...partsWithout('ready'), interrupted: 'steps' });
  const opened = await deps.openApi({ build, runDir: runFolder, installationFile, baseEnv: env });
  if (!opened.ok) {
    const outcome = signal.aborted ? cut : withoutCost(partsWithout(opened.reason));
    return { ...outcome, leftBehind: opened.cleanup === 'done' ? [] : ['api'] };
  }
  const leftBehind: string[] = [];
  let outcome = cut;
  try {
    mkdirSync(ghDir, { recursive: true, mode: 0o700 });
    const steps = untilAborted(deps, signal);
    if (!signal.aborted) {
      const carried = carryOut({ ...input, deps: steps.deps }, prepared, opened.api);
      const answer = await Promise.race([carried, steps.aborted.then(() => cut)]);
      // A step whose child was ended by the signal can answer first, and its answer says nothing about the build.
      outcome = signal.aborted ? cut : answer;
    }
  } finally {
    // The stop needs no API. Should the canary be killed while it stops the runs, the API has ended already.
    if ((await opened.api.close()) !== 'done') leftBehind.push('api');
    leftBehind.push(...(await endRuns(deps, prepared)));
  }
  return { ...outcome, leftBehind };
}

async function runUntil(input: CanaryRunInput, signal: AbortSignal): Promise<Omit<CanaryRunResult, 'signalExitCode'>> {
  const { deps, sha } = input;
  const startedAt = deps.clock.now();
  const stamp = stampOf(startedAt);
  const preparation = prepare(input, stamp, join(resolve(input.workDir), `${sha}-${stamp}`));
  const { leftovers } = preparation;
  if (!preparation.ok) {
    const none = { seconds: 0, laneCostUsd: null, runFolder: null, leftBehind: [] };
    return { result: 'unable', reason: preparation.guard, review: 'none', sha, ...none, leftovers };
  }
  const { prepared } = preparation;
  const { parts, laneCostUsd, leftBehind } = await runInFolder(input, prepared, signal);
  const interrupted = parts.interrupted === 'no' && signal.aborted ? 'end' : parts.interrupted;
  const facts = { ...parts, leftRunning: leftBehind.length > 0, interrupted };
  const { result, reason, review } = canaryVerdict({ guard: 'ok', ...facts });
  const seconds = Math.max(0, Math.round((deps.clock.now() - startedAt) / 1000));
  return { result, reason, review, sha, seconds, laneCostUsd, runFolder: prepared.runFolder, leftBehind, leftovers };
}

/**
 * Runs the fixed test order through the build under test and says what it saw. A guard that refuses answers `unable`
 * with its reason and starts no child; a build without a command line answers `fail` with `build-incomplete`. SIGHUP,
 * SIGINT and SIGTERM end the children, the API and the run. The result comes after that all the same and says what may
 * still run: the caller writes it and then exits with `signalExitCode`. Further signals do not cut the clean-up short.
 */
export async function runReleaseCanary(input: CanaryRunInput): Promise<CanaryRunResult> {
  const interrupt = new AbortController();
  const received: { code: number | null } = { code: null };
  const handlers = Object.entries(SIGNAL_EXIT_CODES).map(([name, code]) => {
    const handler = (): void => {
      received.code ??= code;
      interrupt.abort();
    };
    process.on(name, handler);
    return { name, handler };
  });
  try {
    const answer = await runUntil(input, interrupt.signal);
    return { ...answer, signalExitCode: received.code };
  } finally {
    for (const { name, handler } of handlers) process.off(name, handler);
  }
}
