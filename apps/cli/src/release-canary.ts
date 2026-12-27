/**
 * Drives one fixed test order through a build under test: the build's own command line starts the order, the build's
 * own API says what happened, and every fact that cannot be read is a missing fact and never a good one. The child
 * gets only the named variables; no value of them is read, printed or stored. The output of a child is kept within
 * its limit while it streams, and a child that writes more is ended by its process id. The API of the build is always
 * closed again; the run folder and the fix session a pass may have started belong to the next unit.
 */

import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { types } from 'node:util';

import { loadInstallation } from '@fleet/installation';
import { createCodec, type InferSchema, type RootCodecSchema, type Validated } from '@fleet/shared';

import type { CanaryApi, OpenCanaryApiResult } from './release-canary-api.js';
import type { CanaryProbeCheck } from './release-canary-api-calls.js';
import type { CanaryCallResult } from './release-canary-answer.js';
import {
  buildCanaryRequests,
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
/** The wait between two passes. */
const POLL_MS = 10_000;
/** The variables of the operator that the child gets; every other one stays out of it. */
const CHILD_VARIABLES = [
  'PATH',
  'HOME',
  'TMPDIR',
  'OCM_HOST',
  'OCM_REMOTE_PORT',
  'FLEET_WORKTREE_SSH_HOST',
  'OPENCODE_AUTH_FILE',
] as const;
/** The release of the build under test names the run folder; it never names a path of its own. */
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;

// ---------------------------------------------------------------------------------------------------------------
// The parts the caller injects

export interface CanaryClock {
  /** The wall clock of the run, in milliseconds. */
  readonly now: () => number;
  /** Waits `ms` milliseconds; the signal ends the wait early. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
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
  /** Settles when the child ends. */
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
   * copy of it. The starter ends only the child it started, by its process id, and never by a name.
   */
  readonly start: (spec: CanaryChildSpec) => CanaryChildHandle;
  /** Ends one child that this run started, by its process id. */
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
  /** The folder of this run; a guard refuses before it is made. */
  readonly runFolder: string;
}

// ---------------------------------------------------------------------------------------------------------------
// The answer of the child, decoded once at the boundary

const START_OUTPUT_SCHEMA = {
  kind: 'open-object',
  fields: {
    outcome: { kind: 'string', maxLength: 64 },
    runId: { optional: { kind: 'string', maxLength: 128 } },
    attemptId: { optional: { kind: 'string', maxLength: 128 } },
    reason: { optional: { kind: 'string', maxLength: 256 } },
  },
} as const satisfies RootCodecSchema;

const START_OUTPUT_CODEC = createCodec('fleet.release-canary.start-output', START_OUTPUT_SCHEMA, {
  isProxy: types.isProxy,
});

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

/**
 * The answer of the child, decoded once through the schema of the boundary. Everything that is not the expected
 * answer is `null`: a missing fact that the caller reads as a missing fact. Nothing here throws.
 *
 * The output that was cut at the limit is refused before it is parsed: it is not the answer of the child.
 */
function readStartOutput(text: string, overLimit: boolean): StartOutput | null {
  if (overLimit) return null;
  const line = lastLine(text);
  if (line === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const decoded = START_OUTPUT_CODEC.decode(parsed);
  return decoded.ok ? decoded.value : null;
}

interface StartAnswer {
  readonly fact: CanaryFacts['start'];
  readonly runId: string | null;
  readonly attemptId: string | null;
}

const NO_START: StartAnswer = { fact: null, runId: null, attemptId: null };

/** The start of the run, as the facts of the plan know it. A start without its ids is no start at all. */
function startAnswer(output: StartOutput | null): StartAnswer {
  if (output === null) return NO_START;
  const reason = output.reason ?? null;
  if (output.outcome === 'started' || output.outcome === 'incomplete') {
    const runId = output.runId ?? null;
    const attemptId = output.attemptId ?? null;
    if (runId === null || attemptId === null) return NO_START;
    return { fact: { outcome: output.outcome, reason }, runId, attemptId };
  }
  return { fact: { outcome: output.outcome, reason }, runId: null, attemptId: null };
}

// ---------------------------------------------------------------------------------------------------------------
// The paths and the guards

interface RunPaths {
  readonly build: string;
  readonly workDir: string;
  readonly configFile: string;
  readonly installationFile: string;
}

interface Prepared {
  readonly build: string;
  readonly installationFile: string;
  readonly runFolder: string;
  readonly stateDir: string;
  readonly ghDir: string;
  readonly briefPath: string;
  readonly requestPath: string;
  readonly config: CanaryConfig;
  readonly stamp: string;
  readonly env: Readonly<Record<string, string>>;
}

type PrepareResult =
  | { readonly ok: true; readonly prepared: Prepared }
  | { readonly ok: false; readonly guard: 'config-invalid' | 'state-dir-refused' };

function resolvePaths(input: CanaryRunInput): RunPaths {
  return {
    build: resolve(input.build),
    workDir: resolve(input.workDir),
    configFile: resolve(input.configFile),
    installationFile: resolve(input.installationFile),
  };
}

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

/** The variables of the child: the named ones of the operator, plus the two of the test. */
function childEnv(input: CanaryRunInput, installationFile: string, ghDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_VARIABLES) {
    const value = input.env[name];
    if (typeof value === 'string') env[name] = value;
  }
  env['FLEET_INSTALLATION_FILE'] = installationFile;
  env['GH_CONFIG_DIR'] = ghDir;
  return env;
}

/** The run folder is made with the mode of a private folder and must not exist. */
function makeRunFolder(workDir: string, runFolder: string): boolean {
  try {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    mkdirSync(runFolder, { mode: 0o700 });
    chmodSync(runFolder, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** The start time of the run as `YYYYMMDDtHHMMSS`; it makes the ids of the run unique. */
function stampOf(now: number): string {
  const iso = new Date(Number.isFinite(now) ? now : 0).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}t${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/**
 * The real path of `path`, with the longest existing prefix resolved through links and the rest appended:
 * `null` when a part of the path cannot be resolved.
 */
function realPath(path: string): string | null {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** The real paths of the forbidden state directories, or `null` when one cannot be resolved. */
function realForbidden(dirs: readonly string[]): string[] | null {
  const resolved: string[] = [];
  for (const dir of dirs) {
    const real = realPath(dir);
    if (real === null) return null;
    resolved.push(real);
  }
  return resolved;
}

/** The guards of the plan, then the run folder. */
function prepare(input: CanaryRunInput, paths: RunPaths, stamp: string, runFolder: string): PrepareResult {
  if (!SHA_PATTERN.test(input.sha)) return { ok: false, guard: 'config-invalid' };
  const config = readConfigFile(paths.configFile);
  if (config === null) return { ok: false, guard: 'config-invalid' };
  const installation = readInstallationFile(paths.installationFile);
  if (canaryInstallationProblem(installation) !== null) return { ok: false, guard: 'config-invalid' };
  const candidate = realPath(runFolder);
  const forbidden = realForbidden(config.forbiddenStateDirs);
  if (candidate === null || forbidden === null) return { ok: false, guard: 'state-dir-refused' };
  const state = checkCanaryStateDir({ candidate, forbidden });
  if (!state.ok) return { ok: false, guard: 'state-dir-refused' };
  if (!makeRunFolder(paths.workDir, runFolder)) return { ok: false, guard: 'state-dir-refused' };
  const ghDir = join(runFolder, 'gh-config');
  return {
    ok: true,
    prepared: {
      build: paths.build,
      installationFile: paths.installationFile,
      runFolder,
      stateDir: join(runFolder, 'state'),
      ghDir,
      briefPath: join(runFolder, 'brief.md'),
      requestPath: join(runFolder, 'brief-request.json'),
      config,
      stamp,
      env: childEnv(input, paths.installationFile, ghDir),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The children of the build

const TIMED_OUT = Symbol('timed-out');

/** Ends one child that this run started, by its process id. */
function endChild(deps: CanaryRunDeps, pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    deps.kill(pid);
  } catch {
    // The child may have ended on its own.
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

interface ChildOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The output that was kept within the limit. */
  readonly stdout: string;
  /** Whether the child wrote more than the limit. */
  readonly overLimit: boolean;
}

/**
 * Runs one child of the build and waits for it, at most `limitMs`. The output of the child is kept within the limit
 * while it streams: a child that writes more is ended by its process id and leaves no answer behind. A child that
 * does not end in time is ended by its process id and leaves no answer behind.
 */
async function callChild(
  deps: CanaryRunDeps,
  command: CanaryChildCommand,
  limitMs: number,
): Promise<ChildOutcome | null> {
  // The child is ended by its process id once it is known; until then the output is only refused.
  const overLimit: { end: () => void } = { end: () => undefined };
  const output = boundedOutput(MAX_CANARY_CHILD_BYTES, () => overLimit.end());
  const handle = deps.start({ ...command, maxOutputBytes: MAX_CANARY_CHILD_BYTES, onOutput: output.add });
  overLimit.end = () => {
    endChild(deps, handle.pid);
  };
  // A child that wrote over the limit before its process id was known is ended now.
  if (output.overLimit()) endChild(deps, handle.pid);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolveLimit) => {
    timer = setTimeout(() => resolveLimit(TIMED_OUT), limitMs);
    timer.unref();
  });
  try {
    const outcome = await Promise.race([handle.done, limit]);
    if (outcome === TIMED_OUT) {
      endChild(deps, handle.pid);
      return null;
    }
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: output.text(),
      overLimit: output.overLimit(),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The command line of the build under test. */
function cliSpec(prepared: Prepared, args: readonly string[]): CanaryChildCommand {
  return {
    command: process.execPath,
    args: [join(prepared.build, 'apps', 'cli', 'dist', 'bin.js'), '--state-dir', prepared.stateDir, ...args],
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

interface RunParts {
  readonly api: CanaryFacts['api'];
  readonly registered: boolean;
  readonly hostReachable: boolean | null;
  readonly start: CanaryFacts['start'];
  readonly run: CanaryFacts['run'];
  readonly headSha: string | null;
  readonly commits: number | null;
  readonly gate: CanaryFacts['gate'];
  readonly reviews: CanaryFacts['reviews'];
  readonly timedOut: boolean;
  readonly laneSessionActive: boolean | null;
}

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
    laneSessionActive: null,
  };
}

function factsOf(parts: RunParts): CanaryFacts {
  return { guard: 'ok', ...parts };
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

/** The gate at the collected head: one failure is a failure, no receipt is no gate at all. */
function gateOf(receipts: readonly { readonly result: string }[]): CanaryFacts['gate'] {
  if (receipts.length === 0) return null;
  if (receipts.some((receipt) => receipt.result === 'fail')) return 'fail';
  if (receipts.every((receipt) => receipt.result === 'pass')) return 'pass';
  return 'unknown';
}

/** Whether the session of the attempt still runs; `null` when the state says nothing about it. */
function sessionOf(state: string): boolean | null {
  if (state === 'running') return true;
  if (state === 'ended' || state === 'collected' || state === 'cancelled') return false;
  return null;
}

interface DrivenFacts {
  readonly run: CanaryFacts['run'];
  readonly headSha: string | null;
  readonly commits: number | null;
  readonly gate: CanaryFacts['gate'];
  readonly reviews: CanaryFacts['reviews'];
  readonly laneSessionActive: boolean | null;
  readonly costUsd: number | null;
}

const NOTHING_DRIVEN: DrivenFacts = {
  run: null,
  headSha: null,
  commits: null,
  gate: null,
  reviews: [],
  laneSessionActive: null,
  costUsd: null,
};

/** The state of the run, as the facts of the plan know it. */
function runFactOf(run: { readonly state: string; readonly round: number; readonly parked: { readonly reason: string } | null }): CanaryFacts['run'] {
  const parkReason = run.parked === null ? null : run.parked.reason;
  return { state: run.state, round: run.round, parkReason };
}

/**
 * Reads the run, the attempt of the start answer and the evidence of its head. The attempt of the start answer is
 * the one that is read: the fix attempt of a later round has no head yet and would hide the review of the first.
 */
async function readFacts(api: CanaryApi, runId: string, attemptId: string): Promise<DrivenFacts> {
  const runAnswer = await api.readRun(runId);
  const attemptAnswer = await api.readAttempt(attemptId);
  const run = runAnswer.ok ? runAnswer.value : null;
  const attempt = attemptAnswer.ok ? attemptAnswer.value : null;
  const collected = attempt !== null && attempt.state === 'collected';
  const headSha = collected ? attempt.headCommit : null;
  const commits = collected ? attempt.commitsSinceBase.length : null;
  const evidence = headSha === null ? null : await api.readEvidence(headSha);
  const view = evidence !== null && evidence.ok ? evidence.value : null;
  const reviews =
    view === null
      ? []
      : view.reviewReceipts
          .filter((receipt) => receipt.candidateHeadSha === headSha)
          .map((receipt) => ({ kind: receipt.kind, result: receipt.result, headSha: receipt.candidateHeadSha }));
  const receipts =
    view === null
      ? []
      : view.verificationReceipts.filter((receipt) => receipt.candidateHeadSha === headSha);
  return {
    run: run === null ? null : runFactOf(run),
    headSha,
    commits,
    gate: view === null ? null : gateOf(receipts),
    reviews,
    laneSessionActive: attempt === null ? null : sessionOf(attempt.state),
    costUsd: attempt === null ? null : attempt.costUsd,
  };
}

/** Whether the run has said enough: a review of its head, a round that moved on, or an end of its own. */
function shouldStop(facts: DrivenFacts): boolean {
  const run = facts.run;
  if (run !== null) {
    if (run.state === 'parked' || run.state === 'stopped' || run.state === 'merged') return true;
    if (run.state === 'fixing' || run.round !== 0) return true;
  }
  return facts.reviews.some((review) => review.kind === 'code-review' || review.result !== 'pass');
}

/** Waits for the given milliseconds; the wait ends with the run. */
async function sleep(deps: CanaryRunDeps, ms: number): Promise<void> {
  const controller = new AbortController();
  try {
    await deps.clock.wait(ms, controller.signal);
  } finally {
    controller.abort();
  }
}

/** One pass of the conductor: the build runs its own pass and answers when it is done with it. */
async function runPass(deps: CanaryRunDeps, prepared: Prepared): Promise<void> {
  await callChild(
    deps,
    cliSpec(prepared, ['conductor', 'run', '--live', '--once', '--max-active-runs', '1']),
    PASS_LIMIT_MS,
  );
}

/**
 * Drives the run until it says enough or the deadline of the operator's file is near. The deadline counts from the
 * moment the start answered. A pass that ends after the deadline is a pass that ran too long: its facts are read,
 * but the deadline is checked again before they are taken for an answer.
 */
async function drive(
  deps: CanaryRunDeps,
  api: CanaryApi,
  prepared: Prepared,
  runId: string,
  attemptId: string,
  deadlineAt: number,
): Promise<{ readonly facts: DrivenFacts; readonly timedOut: boolean }> {
  let facts = NOTHING_DRIVEN;
  for (;;) {
    if (deps.clock.now() >= deadlineAt) return { facts, timedOut: true };
    await runPass(deps, prepared);
    facts = await readFacts(api, runId, attemptId);
    if (deps.clock.now() >= deadlineAt) return { facts, timedOut: true };
    if (shouldStop(facts)) return { facts, timedOut: false };
    await sleep(deps, POLL_MS);
  }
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

/** The verdict of the facts, with the run's own numbers. */
function finish(
  input: CanaryRunInput,
  facts: CanaryFacts,
  runFolder: string,
  startedAt: number,
  costUsd: number | null,
): CanaryRunResult {
  const verdict = canaryVerdict(facts);
  const seconds = Math.max(0, Math.round((input.deps.clock.now() - startedAt) / 1000));
  return {
    result: verdict.result,
    reason: verdict.reason,
    review: verdict.review,
    sha: input.sha,
    seconds,
    laneCostUsd: costUsd,
    runFolder,
  };
}

/** Registers the project and the work order of the test and probes the dispatcher host. */
async function register(api: CanaryApi, prepared: Prepared, requests: CanaryRequests): Promise<RunParts> {
  const project = await api.registerProject({ projectId: prepared.config.project.projectId });
  const order = await api.registerWorkOrder({ workOrderId: requests.workOrder.workOrderId });
  const probe = await api.probeProject(prepared.config.project.projectId);
  return {
    ...partsWithout(apiFactOf([project, order, probe])),
    registered: project.ok && order.ok,
    hostReachable: hostReachableOf(probe, prepared.config.project.designatedDispatcherHost),
  };
}

/** Starts the order in the build under test and drives it. */
async function carryOut(
  input: CanaryRunInput,
  prepared: Prepared,
  api: CanaryApi,
  startedAt: number,
): Promise<CanaryRunResult> {
  const { deps } = input;
  const requests = buildCanaryRequests({
    config: prepared.config,
    stamp: prepared.stamp,
    briefPath: prepared.briefPath,
  });
  const registered = await register(api, prepared, requests);
  let parts = registered;
  // The run starts only when the setup of the plan is complete: the API is ready, the order is registered and the
  // dispatcher host answered its own checks.
  if (parts.api !== 'ready' || parts.registered !== true || parts.hostReachable !== true) {
    return finish(input, factsOf(parts), prepared.runFolder, startedAt, null);
  }
  if (!writeBrief(prepared, requests)) {
    return finish(input, factsOf(parts), prepared.runFolder, startedAt, null);
  }
  const started = await callChild(
    deps,
    cliSpec(prepared, ['conductor', 'start', '--brief-request', prepared.requestPath, '--tier', '1']),
    CHILD_LIMIT_MS,
  );
  const answer = startAnswer(started === null ? null : readStartOutput(started.stdout, started.overLimit));
  parts = { ...parts, start: answer.fact };
  if (answer.fact === null || answer.fact.outcome !== 'started') {
    if (answer.fact?.outcome === 'incomplete' && answer.runId !== null && answer.attemptId !== null) {
      await callChild(
        deps,
        cliSpec(prepared, ['conductor', 'start', '--abandon', '--run-id', answer.runId, '--attempt-id', answer.attemptId]),
        CHILD_LIMIT_MS,
      );
    }
    return finish(input, factsOf(parts), prepared.runFolder, startedAt, null);
  }
  if (answer.runId === null || answer.attemptId === null) {
    return finish(input, factsOf(parts), prepared.runFolder, startedAt, null);
  }
  const deadlineAt = deps.clock.now() + prepared.config.timeLimitSeconds * 1000;
  const driven = await drive(deps, api, prepared, answer.runId, answer.attemptId, deadlineAt);
  const drivenFacts = driven.facts;
  parts = {
    ...parts,
    run: drivenFacts.run,
    headSha: drivenFacts.headSha,
    commits: drivenFacts.commits,
    gate: drivenFacts.gate,
    reviews: drivenFacts.reviews,
    timedOut: driven.timedOut,
    laneSessionActive: drivenFacts.laneSessionActive,
  };
  return finish(input, factsOf(parts), prepared.runFolder, startedAt, drivenFacts.costUsd);
}

/**
 * Runs the fixed test order through the build under test and says what it saw. A guard that refuses answers `unable`
 * with its reason and starts no child; a build without a command line answers `fail` with `build-incomplete`.
 */
export async function runReleaseCanary(input: CanaryRunInput): Promise<CanaryRunResult> {
  const { deps } = input;
  const startedAt = deps.clock.now();
  const stamp = stampOf(startedAt);
  const paths = resolvePaths(input);
  const runFolder = join(paths.workDir, `${input.sha}-${stamp}`);
  const preparation = prepare(input, paths, stamp, runFolder);
  if (!preparation.ok) {
    return {
      result: 'unable',
      reason: preparation.guard === 'config-invalid' ? 'config-invalid' : 'state-dir-refused',
      review: 'none',
      sha: input.sha,
      seconds: 0,
      laneCostUsd: null,
      runFolder,
    };
  }
  const prepared = preparation.prepared;
  if (!isFile(join(prepared.build, 'apps', 'cli', 'dist', 'bin.js'))) {
    return finish(input, factsOf(partsWithout('build-incomplete')), runFolder, startedAt, null);
  }
  const opened = await deps.openApi({
    build: prepared.build,
    runDir: runFolder,
    installationFile: prepared.installationFile,
    baseEnv: input.env,
  });
  if (!opened.ok) {
    return finish(input, factsOf(partsWithout(opened.reason)), runFolder, startedAt, null);
  }
  const api = opened.api;
  try {
    mkdirSync(prepared.ghDir, { recursive: true, mode: 0o700 });
    return await carryOut(input, prepared, api, startedAt);
  } finally {
    await api.close();
  }
}
