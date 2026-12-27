/**
 * Drives one fixed test order through a build under test: the build's own command line starts the order, the build's
 * own API says what happened, and every fact that cannot be read is a missing fact and never a good one. The child
 * gets only the named variables; no value of them is read, printed or stored. The output of a child is kept within
 * its limit while it streams, and a child that writes more is ended by its process id. The API of the build is always
 * closed again; the run folder and the fix session a pass may have started belong to the next unit.
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { types } from 'node:util';

import { loadInstallation } from '@fleet/installation';
import { createCodec, type InferSchema, type RootCodecSchema, type Validated } from '@fleet/shared';

import type { CanaryApi, OpenCanaryApiResult } from './release-canary-api.js';
import type { CanaryProbeCheck, CanaryRunView } from './release-canary-api-calls.js';
import { hasReservedKey, type CanaryCallResult } from './release-canary-answer.js';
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
  readonly wait: (ms: number) => Promise<void>;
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
    reason: { optional: { kind: 'string', maxLength: 16_384 } },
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
 */
function readStartOutput(text: string | null): StartOutput | null {
  const line = text === null ? null : lastLine(text);
  if (line === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  // The codec bounds the depth and refuses a reserved key of its own fields; the walk also covers the ignored ones.
  const decoded = START_OUTPUT_CODEC.decode(parsed);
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
  readonly briefPath: string;
  readonly requestPath: string;
  readonly config: CanaryConfig;
  readonly stamp: string;
  readonly env: Readonly<Record<string, string>>;
}

type PrepareResult =
  | { readonly ok: true; readonly prepared: Prepared }
  | { readonly ok: false; readonly guard: 'config-invalid' | 'state-dir-refused' };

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
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || hasEntry(current)) return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** The guards of the plan, then the run folder. */
function prepare(input: CanaryRunInput, stamp: string, namedFolder: string): PrepareResult {
  const installationFile = resolve(input.installationFile);
  const config = SHA_PATTERN.test(input.sha) ? readConfigFile(resolve(input.configFile)) : null;
  if (config === null || canaryInstallationProblem(readInstallationFile(installationFile)) !== null) {
    return { ok: false, guard: 'config-invalid' };
  }
  // From here on only the real path is used, so that a link that is changed later leads nowhere else.
  const runFolder = realPath(namedFolder);
  const forbidden = config.forbiddenStateDirs.map(realPath).filter((dir) => dir !== null);
  const known = runFolder !== null && forbidden.length === config.forbiddenStateDirs.length;
  if (!known || !checkCanaryStateDir({ candidate: runFolder, forbidden }).ok || !makeRunFolder(runFolder)) {
    return { ok: false, guard: 'state-dir-refused' };
  }
  const ghDir = join(runFolder, 'gh-config');
  return {
    ok: true,
    prepared: {
      build: resolve(input.build),
      installationFile,
      runFolder,
      stateDir: join(runFolder, 'state'),
      ghDir,
      briefPath: join(runFolder, 'brief.md'),
      requestPath: join(runFolder, 'brief-request.json'),
      config,
      stamp,
      env: childEnv(input, installationFile, ghDir),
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

/**
 * Runs one child of the build and gives its output, or `null` when there is no answer to read: a child that writes
 * more than the limit or does not end within `limitMs` is ended by its process id.
 */
async function callChild(deps: CanaryRunDeps, command: CanaryChildCommand, limitMs: number): Promise<string | null> {
  const started: { pid: number | undefined } = { pid: undefined };
  const output = boundedOutput(MAX_CANARY_CHILD_BYTES, () => endChild(deps, started.pid));
  const handle = deps.start({ ...command, maxOutputBytes: MAX_CANARY_CHILD_BYTES, onOutput: output.add });
  started.pid = handle.pid;
  // A child that wrote over the limit before its process id was known is ended now.
  if (output.overLimit()) endChild(deps, handle.pid);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolveLimit) => {
    timer = setTimeout(() => resolveLimit(TIMED_OUT), limitMs);
  });
  try {
    if ((await Promise.race([handle.done, limit])) !== TIMED_OUT) return output.overLimit() ? null : output.text();
    endChild(deps, handle.pid);
    return null;
  } finally {
    clearTimeout(timer);
  }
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
 * that ends too late is read, but it is no answer in time.
 */
async function drive(
  deps: CanaryRunDeps,
  api: CanaryApi,
  prepared: Prepared,
  ids: { readonly runId: string; readonly attemptId: string },
): Promise<DrivenFacts & { readonly timedOut: boolean }> {
  const pass = cliSpec(prepared, ['conductor', 'run', '--live', '--once', '--max-active-runs', '1']);
  const deadlineAt = deps.clock.now() + prepared.config.timeLimitSeconds * 1000;
  for (;;) {
    await callChild(deps, pass, PASS_LIMIT_MS);
    const facts = await readFacts(api, ids.runId, ids.attemptId);
    if (deps.clock.now() >= deadlineAt) return { ...facts, timedOut: true };
    if (shouldStop(facts.parts)) return { ...facts, timedOut: false };
    await deps.clock.wait(POLL_MS);
    // The session can have ended during the wait, so it is read again before the deadline is put down to it.
    if (deps.clock.now() >= deadlineAt) return { ...(await readFacts(api, ids.runId, ids.attemptId)), timedOut: true };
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
  parts: RunParts,
  runFolder: string,
  startedAt: number,
  laneCostUsd: number | null = null,
): CanaryRunResult {
  const { result, reason, review } = canaryVerdict({ guard: 'ok', ...parts });
  const seconds = Math.max(0, Math.round((input.deps.clock.now() - startedAt) / 1000));
  return { result, reason, review, sha: input.sha, seconds, laneCostUsd, runFolder };
}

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

/** Starts the order in the build under test and drives it. */
async function carryOut(
  input: CanaryRunInput,
  prepared: Prepared,
  api: CanaryApi,
  startedAt: number,
): Promise<CanaryRunResult> {
  const { deps } = input;
  const { config, stamp, briefPath, requestPath, runFolder } = prepared;
  const requests = buildCanaryRequests({ config, stamp, briefPath });
  const registered = await register(api, prepared, requests);
  // The run starts only when the API is ready, the order is registered and the dispatcher host answered its checks.
  const isReady = registered.api === 'ready' && registered.registered && registered.hostReachable === true;
  if (!isReady || !writeBrief(prepared, requests)) return finish(input, registered, runFolder, startedAt);
  const startArgs = ['conductor', 'start', '--brief-request', requestPath, '--tier', '1'];
  const { fact, ids } = startAnswer(readStartOutput(await callChild(deps, cliSpec(prepared, startArgs), CHILD_LIMIT_MS)));
  const parts = { ...registered, start: fact };
  if (ids === null) return finish(input, parts, runFolder, startedAt);
  if (fact?.outcome !== 'started') {
    const abandonArgs = ['conductor', 'start', '--abandon', '--run-id', ids.runId, '--attempt-id', ids.attemptId];
    await callChild(deps, cliSpec(prepared, abandonArgs), CHILD_LIMIT_MS);
    return finish(input, parts, runFolder, startedAt);
  }
  const driven = await drive(deps, api, prepared, ids);
  return finish(input, { ...parts, ...driven.parts, timedOut: driven.timedOut }, runFolder, startedAt, driven.costUsd);
}

/**
 * Runs the fixed test order through the build under test and says what it saw. A guard that refuses answers `unable`
 * with its reason and starts no child; a build without a command line answers `fail` with `build-incomplete`.
 */
export async function runReleaseCanary(input: CanaryRunInput): Promise<CanaryRunResult> {
  const { deps, sha } = input;
  const startedAt = deps.clock.now();
  const stamp = stampOf(startedAt);
  const namedFolder = join(resolve(input.workDir), `${sha}-${stamp}`);
  const preparation = prepare(input, stamp, namedFolder);
  if (!preparation.ok) {
    const reason = preparation.guard;
    return { result: 'unable', reason, review: 'none', sha, seconds: 0, laneCostUsd: null, runFolder: namedFolder };
  }
  const { prepared } = preparation;
  const { build, runFolder, installationFile } = prepared;
  if (!isFile(cliEntry(build))) return finish(input, partsWithout('build-incomplete'), runFolder, startedAt);
  const opened = await deps.openApi({ build, runDir: runFolder, installationFile, baseEnv: input.env });
  if (!opened.ok) return finish(input, partsWithout(opened.reason), runFolder, startedAt);
  try {
    mkdirSync(prepared.ghDir, { recursive: true, mode: 0o700 });
    return await carryOut(input, prepared, opened.api, startedAt);
  } finally {
    await opened.api.close();
  }
}
