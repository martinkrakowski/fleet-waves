/**
 * `fleet-v2 setup --ui`: the local setup runner (onboarding settings UI plan,
 * U2). It checks the production builds, creates a private temporary directory
 * and one setup token, starts the socket-only API and the loopback web server
 * as two children, prints the one URL and stops both children and removes the
 * directory on every way out.
 *
 * Boundary text is decoded in `setup-input.ts`; the process and file helpers
 * are in `setup-lifecycle.ts`. The token appears only in the printed URL.
 */

import { existsSync } from 'node:fs';
import type { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import type { CliIo } from './index.js';
import {
  decodeSetupArguments,
  decodeSetupEnvironment,
  decodeSetupLine,
  DEFAULT_WEB_PORT,
  defineOwn,
  readOwnData,
  SETUP_MESSAGES,
  type RawRecord,
  type SetupArgumentsResult,
  type SetupEnvironmentResult,
} from './setup-input.js';
import {
  createLineReader,
  createStopSignal,
  createTokenDirectory,
  defaultSpawn,
  delay,
  raceStop,
  removeDirectory,
  stopChildren,
  watchChild,
  type ChildRecord,
  type LineEvent,
  type LineReader,
  type PreparedDirectory,
  type SetupChild,
  type SetupChildSpec,
  type SetupSpawn,
  type StopReason,
  type StopSignal,
} from './setup-lifecycle.js';

export interface SetupTiming {
  readonly readyMs: number;
  readonly idleMs: number;
  readonly stopGraceMs: number;
  readonly socketPollMs: number;
}

export const DEFAULT_SETUP_TIMING: SetupTiming = {
  readyMs: 30_000,
  idleMs: 30 * 60_000,
  stopGraceMs: 2_000,
  socketPollMs: 25,
};

export interface SetupOptions {
  /** The resolved state directory (`--state-dir` or `FLEET_STATE_DIR`), API child only. */
  readonly stateDir?: string;
  /** The environment read at the boundary; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Repository root holding `apps/api/.output` and `apps/web/.next`; defaults to cwd. */
  readonly repositoryRoot?: string;
  /** Existence check for the two build outputs and the API socket. */
  readonly exists?: (path: string) => boolean;
  /** Resolves `next/dist/bin/next` from the web workspace; injectable for tests. */
  readonly resolveNext?: (repositoryRoot: string) => string | undefined;
  /** Spawns one child; defaults to the Node adapter. */
  readonly spawn?: SetupSpawn;
  /** Creates the private temporary directory; defaults to `mkdtemp` under `/tmp`. */
  readonly makeTempDirectory?: () => string;
  /** Where SIGINT, SIGTERM and SIGHUP arrive; defaults to `process`. */
  readonly signals?: Pick<EventEmitter, 'on' | 'removeListener'>;
  /** Clock limits; tests shorten them. */
  readonly timing?: Partial<SetupTiming>;
}

export type SetupCliOptions = SetupOptions;

export const SETUP_HELP = `Usage: fleet-v2 setup --ui [--web-port <n>]

Starts the local setup mode: a socket-only API and a loopback web server on a
one-run token, until Ctrl-C or 30 minutes without a request.

  --ui               start the settings UI in local setup mode (required)
  --web-port <n>     loopback web port, 1-65535 (default ${DEFAULT_WEB_PORT})
  --help             print this help

Exit codes: 0 stopped by signal or idle limit, 1 refused or a child ended,
2 usage error or a missing production build.`;

// ---------------------------------------------------------------------------
// Child environments
// ---------------------------------------------------------------------------

const CHILD_ENV_DELETE = [
  'FLEET_API_TOKEN_FILE',
  'FLEET_API_SERVICE_TOKEN_FILE',
  'FLEET_API_URL',
  'NEXT_PUBLIC_FLEET_API_URL',
  'HOST',
  'PORT',
  'HOSTNAME',
  'NITRO_HOST',
  'NITRO_PORT',
  'FLEET_STATE_DIR',
  'FLEET_SETUP_API_SOCKET',
  'FLEET_SETUP_PORT_FD',
] as const;

function snapshotEnvironment(env: NodeJS.ProcessEnv): RawRecord {
  const copy: RawRecord = {};
  for (const key of Object.keys(env)) {
    const value = readOwnData(env, key);
    if (typeof value === 'string') {
      defineOwn(copy, key, value);
    }
  }
  return copy;
}

function childBaseEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const snapshot = snapshotEnvironment(env);
  const base: Record<string, string> = {};
  for (const key of Object.keys(snapshot)) {
    const value = snapshot[key];
    if (typeof value === 'string') {
      defineOwn(base, key, value);
    }
  }
  for (const name of CHILD_ENV_DELETE) {
    delete base[name];
  }
  return base;
}

function apiChildEnvironment(
  base: Readonly<Record<string, string>>,
  tokenPath: string,
  socketPath: string,
  stateDir: string | undefined,
): Record<string, string> {
  const env: Record<string, string> = { ...base };
  defineOwn(env, 'FLEET_SETUP_MODE', '1');
  defineOwn(env, 'FLEET_SETUP_TOKEN_FILE', tokenPath);
  defineOwn(env, 'NITRO_UNIX_SOCKET', socketPath);
  if (stateDir !== undefined) {
    defineOwn(env, 'FLEET_STATE_DIR', stateDir);
  }
  return env;
}

function webChildEnvironment(
  base: Readonly<Record<string, string>>,
  tokenPath: string,
  socketPath: string,
  webPort: number,
): Record<string, string> {
  const env: Record<string, string> = { ...base };
  defineOwn(env, 'FLEET_SETUP_MODE', '1');
  defineOwn(env, 'FLEET_SETUP_TOKEN_FILE', tokenPath);
  defineOwn(env, 'HOSTNAME', '127.0.0.1');
  defineOwn(env, 'PORT', String(webPort));
  defineOwn(env, 'FLEET_SETUP_API_SOCKET', socketPath);
  defineOwn(env, 'FLEET_SETUP_PORT_FD', '3');
  return env;
}

function defaultResolveNext(repositoryRoot: string): string | undefined {
  try {
    const requireFromWeb = createRequire(join(repositoryRoot, 'apps', 'web', 'package.json'));
    return requireFromWeb.resolve('next/dist/bin/next');
  } catch {
    return undefined;
  }
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Listen with `on`, not `once`: while a listener is installed a repeated signal
 * cannot end this process before the children are stopped and the directory is
 * removed.
 */
function registerStopSignals(
  signals: NonNullable<SetupOptions['signals']>,
  handler: () => void,
): () => void {
  for (const name of STOP_SIGNALS) {
    signals.on(name, handler);
  }
  return () => {
    for (const name of STOP_SIGNALS) {
      signals.removeListener(name, handler);
    }
  };
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function pathExists(exists: (path: string) => boolean, path: string): boolean {
  try {
    return exists(path);
  } catch {
    return false;
  }
}

function effectiveStateDir(
  optionStateDir: string | undefined,
  envStateDir: string | undefined,
): string | undefined {
  if (optionStateDir !== undefined && optionStateDir.trim() !== '') {
    return resolve(optionStateDir);
  }
  if (envStateDir !== undefined && envStateDir.trim() !== '') {
    return resolve(envStateDir);
  }
  return undefined;
}

async function waitForReady(
  stop: StopSignal,
  reader: LineReader,
  exists: (path: string) => boolean,
  socketPath: string,
  pollMs: number,
): Promise<{ readonly kind: 'ready'; readonly port: number } | { readonly kind: 'stop'; readonly reason: StopReason }> {
  const first = await raceStop(reader.next(), stop);
  if (first.kind === 'stop') {
    return first;
  }
  const event = first.value;
  if (event.kind === 'too-long') {
    return { kind: 'stop', reason: { kind: 'bad-line', message: SETUP_MESSAGES.lineTooLong } };
  }
  if (event.kind === 'closed') {
    return { kind: 'stop', reason: await stop.promise };
  }
  const line = decodeSetupLine(event.text);
  if (!line.ok) {
    return { kind: 'stop', reason: { kind: 'bad-line', message: line.message } };
  }
  if (line.kind !== 'port') {
    return { kind: 'stop', reason: { kind: 'bad-line', message: SETUP_MESSAGES.invalidLine } };
  }
  for (;;) {
    if (pathExists(exists, socketPath)) {
      return { kind: 'ready', port: line.port };
    }
    if (stop.reason !== null) {
      return { kind: 'stop', reason: stop.reason };
    }
    const tick = await raceStop(delay(pollMs), stop);
    if (tick.kind === 'stop') {
      return tick;
    }
  }
}

function printStopOutcome(reason: StopReason | null, io: CliIo): number {
  if (reason === null) {
    io.stderr(`${SETUP_MESSAGES.childEnded}\n`);
    return 1;
  }
  switch (reason.kind) {
    case 'signal':
    case 'idle-timeout':
      return 0;
    case 'ready-timeout':
      io.stderr(`${SETUP_MESSAGES.readyTimeout}\n`);
      return 1;
    case 'child-exit':
      io.stderr(`${SETUP_MESSAGES.childEnded}\n`);
      return 1;
    case 'bad-line':
      io.stderr(`${reason.message}\n`);
      return 1;
  }
}

interface RunInput {
  readonly args: Exclude<SetupArgumentsResult, { readonly ok: false }>;
  readonly environment: Exclude<SetupEnvironmentResult, { readonly ok: false }>;
  readonly prepared: PreparedDirectory;
  readonly repositoryRoot: string;
  /** The web workspace: `next start` runs here and reads its `.next` from here. */
  readonly webDirectory: string;
  readonly apiEntry: string;
  readonly nextBin: string;
  readonly options: SetupOptions;
  readonly io: CliIo;
}

interface SetupRunState {
  readonly stop: StopSignal;
  readonly timing: SetupTiming;
  readonly records: ChildRecord[];
  readonly dir: string;
  reader: LineReader | null;
  disposeSignals: (() => void) | null;
  readyTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  cleanupPromise: Promise<void> | null;
  reportedEnded: boolean;
}

function createRunState(timing: SetupTiming, dir: string): SetupRunState {
  return {
    stop: createStopSignal(),
    timing,
    records: [],
    dir,
    reader: null,
    disposeSignals: null,
    readyTimer: null,
    idleTimer: null,
    cleanupPromise: null,
    reportedEnded: false,
  };
}

function clearRunTimers(state: SetupRunState): void {
  if (state.readyTimer !== null) {
    clearTimeout(state.readyTimer);
    state.readyTimer = null;
  }
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function armIdleTimer(state: SetupRunState): void {
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer);
  }
  state.idleTimer = setTimeout(() => {
    state.stop.trigger({ kind: 'idle-timeout' });
  }, state.timing.idleMs);
}

function installBoundaryHooks(state: SetupRunState, options: SetupOptions): void {
  state.disposeSignals = registerStopSignals(options.signals ?? process, () => {
    state.stop.trigger({ kind: 'signal' });
  });
  state.readyTimer = setTimeout(() => {
    state.stop.trigger({ kind: 'ready-timeout' });
  }, state.timing.readyMs);
}

async function performCleanup(state: SetupRunState): Promise<void> {
  await stopChildren(state.records, state.timing.stopGraceMs);
  for (const record of state.records) {
    record.child.release?.();
  }
  removeDirectory(state.dir);
}

function cleanupRun(state: SetupRunState): Promise<void> {
  const existing = state.cleanupPromise;
  if (existing !== null) {
    return existing;
  }
  const created = performCleanup(state);
  state.cleanupPromise = created;
  return created;
}

function childEnvironments(input: RunInput): {
  readonly api: Record<string, string>;
  readonly web: Record<string, string>;
} {
  const envSource = input.options.env ?? process.env;
  const base = childBaseEnvironment(envSource);
  const stateDir = effectiveStateDir(input.options.stateDir, input.environment.stateDir);
  return {
    api: apiChildEnvironment(base, input.prepared.tokenPath, input.prepared.socketPath, stateDir),
    web: webChildEnvironment(base, input.prepared.tokenPath, input.prepared.socketPath, input.args.webPort),
  };
}

function spawnWatched(spawnChild: SetupSpawn, state: SetupRunState, spec: SetupChildSpec): SetupChild {
  const child = spawnChild(spec);
  state.records.push(watchChild(child, state.stop));
  return child;
}

function startSetupChildren(input: RunInput, state: SetupRunState): LineReader | null {
  const envs = childEnvironments(input);
  // Both children's stdout is dropped: this command's stdout is the address alone.
  const spawnChild = input.options.spawn ?? defaultSpawn;
  try {
    spawnWatched(spawnChild, state, {
      name: 'api',
      command: process.execPath,
      args: [input.apiEntry],
      cwd: input.repositoryRoot,
      env: envs.api,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const webChild = spawnWatched(spawnChild, state, {
      name: 'web',
      command: process.execPath,
      args: [input.nextBin, 'start', '-H', '127.0.0.1', '-p', String(input.args.webPort)],
      cwd: input.webDirectory,
      env: envs.web,
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    });
    state.reader = createLineReader(webChild.report);
    return state.reader;
  } catch {
    return null;
  }
}

async function nextReportedEvent(reader: LineReader, stop: StopSignal): Promise<LineEvent | null> {
  const next = await raceStop(reader.next(), stop);
  if (next.kind === 'stop') {
    return null;
  }
  return next.value;
}

function applyReportedEvent(event: LineEvent, state: SetupRunState): void {
  if (event.kind === 'too-long') {
    state.stop.trigger({ kind: 'bad-line', message: SETUP_MESSAGES.lineTooLong });
    return;
  }
  if (event.kind === 'closed') {
    state.reportedEnded = true;
    return;
  }
  const line = decodeSetupLine(event.text);
  if (!line.ok) {
    state.stop.trigger({ kind: 'bad-line', message: line.message });
    return;
  }
  if (line.kind !== 'activity') {
    state.stop.trigger({ kind: 'bad-line', message: SETUP_MESSAGES.invalidLine });
    return;
  }
  armIdleTimer(state);
}

async function monitorReportedLines(state: SetupRunState, reader: LineReader): Promise<void> {
  while (state.stop.reason === null && !state.reportedEnded) {
    const event = await nextReportedEvent(reader, state.stop);
    if (event === null) {
      break;
    }
    applyReportedEvent(event, state);
  }
  if (state.reportedEnded && state.stop.reason === null) {
    await state.stop.promise;
  }
}

async function runPreparedSetup(input: RunInput): Promise<number> {
  const { prepared, options, io } = input;
  const timing: SetupTiming = { ...DEFAULT_SETUP_TIMING, ...(options.timing ?? {}) };
  const state = createRunState(timing, prepared.dir);
  try {
    installBoundaryHooks(state, options);
    const reader = startSetupChildren(input, state);
    if (reader === null) {
      io.stderr(`${SETUP_MESSAGES.spawnFailed}\n`);
      return 1;
    }
    const exists = options.exists ?? existsSync;
    const ready = await waitForReady(
      state.stop,
      reader,
      exists,
      prepared.socketPath,
      timing.socketPollMs,
    );
    if (ready.kind === 'stop') {
      return printStopOutcome(ready.reason, io);
    }
    clearRunTimers(state);
    io.stdout(`http://127.0.0.1:${ready.port}/settings#token=${prepared.token}\n`);
    armIdleTimer(state);
    await monitorReportedLines(state, reader);
    return printStopOutcome(state.stop.reason, io);
  } finally {
    clearRunTimers(state);
    state.reader?.dispose();
    await cleanupRun(state);
    state.disposeSignals?.();
  }
}

/**
 * Run `fleet-v2 setup --ui`. Exit codes: 0 stopped by a signal or the idle
 * limit, 1 refused (deployment, directory/token/socket, child end or start
 * limit), 2 bad arguments or missing build.
 */
export async function setupCommand(
  argv: readonly string[],
  io: CliIo,
  options: SetupOptions = {},
): Promise<number> {
  const args = decodeSetupArguments(argv);
  if (!args.ok) {
    io.stderr(`${args.message}\n`);
    return 2;
  }
  if (args.help) {
    io.stdout(`${SETUP_HELP}\n`);
    return 0;
  }
  const envSource = options.env ?? process.env;
  const environment = decodeSetupEnvironment(envSource);
  if (!environment.ok) {
    io.stderr(`${environment.message}\n`);
    return 1;
  }
  if (environment.deployment !== undefined && environment.deployment.trim() !== '') {
    io.stderr(`${SETUP_MESSAGES.deploymentSet}\n`);
    return 1;
  }
  const repositoryRoot = resolve(options.repositoryRoot ?? process.cwd());
  const exists = options.exists ?? existsSync;
  const apiEntry = join(repositoryRoot, 'apps', 'api', '.output', 'server', 'index.mjs');
  const webDirectory = join(repositoryRoot, 'apps', 'web');
  const webBuild = join(webDirectory, '.next', 'BUILD_ID');
  const resolveNext = options.resolveNext ?? defaultResolveNext;
  let nextBin: string | undefined;
  if (pathExists(exists, apiEntry) && pathExists(exists, webBuild)) {
    nextBin = resolveNext(repositoryRoot);
  }
  if (nextBin === undefined) {
    io.stderr(`${SETUP_MESSAGES.buildMissing}\n`);
    return 2;
  }
  const prepared = createTokenDirectory(options.makeTempDirectory);
  if (!prepared.ok) {
    io.stderr(`${prepared.message}\n`);
    return 1;
  }
  return await runPreparedSetup({
    args,
    environment,
    prepared: prepared.prepared,
    repositoryRoot,
    webDirectory,
    apiEntry,
    nextBin,
    options,
    io,
  });
}
