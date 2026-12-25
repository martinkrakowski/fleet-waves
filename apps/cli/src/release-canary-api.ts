/**
 * Starts the API of one build as a child process for one test and ends it again, and leaves no credential behind.
 * The child and `fetch` are injected. Every refusal is a typed result; nothing here throws a named error.
 * A reason names a fixed code, never the token or the text of an answer.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { call, discard, type CallContext, type CallSpec, type CanaryFetch } from './release-canary-answer.js';
import { buildCalls, type CanaryCalls } from './release-canary-api-calls.js';

const API_ENTRY = join('apps', 'api', '.output', 'server', 'index.mjs');
const LOGIN_CODE_FILE = 'web-login-code.json';
const TOKEN_FILE = 'api-token';

export interface CanaryTiming {
  readonly readyMs: number;
  readonly pollMs: number;
  readonly callMs: number;
  readonly probeMs: number;
  readonly stopGraceMs: number;
}

const DEFAULT_TIMING: CanaryTiming = {
  readyMs: 60_000,
  pollMs: 250,
  callMs: 10_000,
  probeMs: 180_000,
  stopGraceMs: 10_000,
};

export interface CanaryChildSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** The part of a `ChildProcess` that the helper uses; the object that `spawn` returns fits. */
export interface CanaryHandle {
  /** `undefined` when the spawn failed. */
  readonly pid?: number | undefined;
  /** Both are `null` as long as Node has not seen the child end. */
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  /** Signals this child only, and does nothing once Node has seen it end. */
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
}

/**
 * The started child: its handle and a promise for its end. The handle alone says whether the child is signalled; a
 * promise that rejects counts as settled.
 */
export interface CanaryChild {
  readonly handle: CanaryHandle;
  readonly exited: Promise<void>;
}

export interface CanaryApiDeps {
  /**
   * The caller must supply this: the helper has no default. The function also decides what happens to the output of
   * the child, which must be read or discarded; a pipe that nothing reads fills up and stops the child. It listens
   * for the `error` event of the child, so that a failed spawn does not end the CLI.
   *
   * For whoever writes the caller: if the CLI process itself is killed, the token file, the login code file and the
   * child stay behind. `HOME` and the installation file of the caller are passed on to the child.
   */
  readonly start: (spec: CanaryChildSpec) => CanaryChild;
  readonly fetch: CanaryFetch;
  /** A free loopback port. Default: ask the system for one. */
  readonly freePort?: () => Promise<number>;
  readonly timing?: Partial<CanaryTiming>;
}

export type CanaryCleanup = 'done' | 'incomplete';

export interface CanaryApi extends CanaryCalls {
  /** Ends the child through its handle and removes the two files. A second call returns the first answer. */
  close(): Promise<CanaryCleanup>;
}

export type OpenCanaryApiResult =
  | { readonly ok: true; readonly api: CanaryApi }
  | {
      readonly ok: false;
      readonly reason: 'build-incomplete' | 'not-ready';
      readonly cleanup: CanaryCleanup;
      /** The step that could not be finished when `cleanup` is `incomplete`. */
      readonly step: string | null;
    };

// ---------------------------------------------------------------------------------------------------------------
// Start, ready check and removal

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Removes one file; the name of the step unless it is shown to be gone. */
function removeFile(path: string, step: string): string | null {
  try {
    rmSync(path, { force: true });
  } catch {
    // The check below decides.
  }
  try {
    lstatSync(path);
    return step;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : step;
  }
}

interface Session {
  readonly deps: CanaryApiDeps;
  readonly timing: CanaryTiming;
  readonly tokenPath: string;
  readonly loginCodePath: string;
  /** True while a token file that this run made is still to be removed. */
  ownsToken: boolean;
  /** True when this run made the state folder, so that the login code file in it is this run's. */
  ownsState: boolean;
  child: CanaryChild | null;
  /** True once `exited` has settled. */
  ended: boolean;
  closed: boolean;
  /** `exited` with its settling recorded; it never rejects. */
  settled: Promise<void> | null;
}

/** Tries both files, whatever the first one does; names the first step that failed. A file of others stays. */
function removeSecrets(session: Session): string | null {
  const token = session.ownsToken ? removeFile(session.tokenPath, 'token-file') : null;
  const loginCode = session.ownsState ? removeFile(session.loginCodePath, 'login-code-file') : null;
  if (token === null) session.ownsToken = false;
  return token ?? loginCode;
}

/** Waits for the promise, `ms` at most, and leaves no timer behind. */
async function waitAtMost(promise: Promise<void> | null, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await (promise === null ? limit : Promise.race([promise, limit]));
  clearTimeout(timer);
}

function isProcessId(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Whether the handle still says that the child runs. It can know of the end before `exited` has settled. */
function isRunning(handle: CanaryHandle): boolean {
  return handle.exitCode === null && handle.signalCode === null;
}

/** Whether the child has ended, as far as its handle or `exited` says so: nothing is asked of its port then. */
function hasEnded(session: Session): boolean {
  return session.ended || (session.child !== null && !isRunning(session.child.handle));
}

/** Waits until the handle shows the end, `ms` at most. `exited` only cuts a wait short, it does not end it. */
async function waitForEnd(session: Session, handle: CanaryHandle, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (isRunning(handle) && Date.now() < deadline) {
    const wake = session.ended ? null : session.settled;
    await waitAtMost(wake, Math.min(session.timing.pollMs, deadline - Date.now()));
  }
}

/** SIGTERM, a grace period, SIGKILL, each only to a child that still runs. True when the handle shows the end. */
async function endChild(session: Session): Promise<boolean> {
  const { child } = session;
  if (child === null) return true;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!isRunning(child.handle)) return true;
    try {
      child.handle.kill(signal);
    } catch {
      // The wait below shows whether the child ended.
    }
    await waitForEnd(session, child.handle, session.timing.stopGraceMs);
  }
  return !isRunning(child.handle);
}

async function finish(session: Session): Promise<{ readonly cleanup: CanaryCleanup; readonly step: string | null }> {
  const stopped = await endChild(session);
  const removed = removeSecrets(session);
  const step = removed ?? (stopped ? null : 'child');
  return { cleanup: step === null ? 'done' : 'incomplete', step };
}

async function isHealthy(ctx: CallContext, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const health = await ctx.fetch(`${ctx.baseUrl}/health`, {
      method: 'GET',
      headers: {},
      redirect: 'manual',
      signal: controller.signal,
    });
    await discard(health);
    return health.status === 200;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `/health`, then the project list with the token, read like any other answer, so that a server that merely answers
 * 200 on the chosen port is not taken for the API. This checks the shape of the answer, not who gives it: another
 * server on that port that answers in the same shape passes. The ready check does not prove which process answers.
 */
async function probeOnce(session: Session, ctx: CallContext, timeLeft: () => number): Promise<boolean> {
  if (!(await isHealthy(ctx, timeLeft())) || hasEnded(session)) return false;
  const spec: CallSpec<true> = {
    method: 'GET',
    path: '/v1/projects',
    timeoutMs: timeLeft(),
    outcome: 'listed',
    allowNotFound: false,
    pick: () => true,
  };
  return (await call(ctx, spec)).ok;
}

async function waitReady(session: Session, ctx: CallContext): Promise<boolean> {
  const deadline = Date.now() + session.timing.readyMs;
  const timeLeft = (): number => Math.min(session.timing.callMs, Math.max(1, deadline - Date.now()));
  while (!hasEnded(session) && Date.now() < deadline) {
    try {
      if (await probeOnce(session, ctx, timeLeft)) return !hasEnded(session);
    } catch {
      // Not up yet.
    }
    await sleep(session.timing.pollMs);
  }
  return false;
}

export interface OpenCanaryApiInput {
  readonly build: string;
  readonly runDir: string;
  readonly installationFile: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly deps: CanaryApiDeps;
}

function isPrivateDir(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && (stats.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function childEnv(input: OpenCanaryApiInput, paths: { state: string; token: string; gh: string }, port: number) {
  const pick = (name: string): Record<string, string> => {
    const value = input.baseEnv[name];
    return typeof value === 'string' ? { [name]: value } : {};
  };
  return {
    ...pick('PATH'),
    ...pick('HOME'),
    ...pick('TMPDIR'),
    HOST: '127.0.0.1',
    NITRO_HOST: '127.0.0.1',
    PORT: String(port),
    FLEET_STATE_DIR: paths.state,
    FLEET_INSTALLATION_FILE: input.installationFile,
    FLEET_API_TOKEN_FILE: paths.token,
    GH_CONFIG_DIR: paths.gh,
  };
}

function failed(
  reason: 'build-incomplete' | 'not-ready',
  outcome: { readonly cleanup: CanaryCleanup; readonly step: string | null },
): OpenCanaryApiResult {
  return { ok: false, reason, ...outcome };
}

/** Creates the token file, which must not exist, and only then counts it as this run's. */
function writeToken(session: Session, token: string): void {
  const fd = openSync(session.tokenPath, 'wx', 0o600);
  session.ownsToken = true;
  try {
    writeFileSync(fd, token);
  } finally {
    closeSync(fd);
  }
}

/** Starts the API of `build` for one test. The token and the login code are on disk only until the API is ready. */
export async function openCanaryApi(input: OpenCanaryApiInput): Promise<OpenCanaryApiResult> {
  const { deps, runDir } = input;
  const timing: CanaryTiming = { ...DEFAULT_TIMING, ...deps.timing };
  const entry = join(input.build, API_ENTRY);
  const none = { cleanup: 'done', step: null } as const;
  if (!isFile(entry)) return failed('build-incomplete', none);
  if (!isPrivateDir(runDir)) return failed('not-ready', none);
  const paths = { state: join(runDir, 'state'), token: join(runDir, TOKEN_FILE), gh: join(runDir, 'gh-config') };
  const session: Session = {
    deps,
    timing,
    tokenPath: paths.token,
    loginCodePath: join(paths.state, LOGIN_CODE_FILE),
    ownsToken: false,
    ownsState: false,
    child: null,
    ended: false,
    closed: false,
    settled: null,
  };
  const token = randomBytes(32).toString('base64url');
  try {
    mkdirSync(paths.state, { mode: 0o700 });
    session.ownsState = true;
    mkdirSync(paths.gh, { mode: 0o700 });
    writeToken(session, token);
    const port = await (deps.freePort ?? defaultFreePort)();
    const child = deps.start({
      command: process.execPath,
      args: [entry],
      env: childEnv(input, paths, port),
      cwd: input.build,
    });
    // Before anything else, so that a rejection is never left without a handler.
    const onSettled = (): void => {
      session.ended = true;
    };
    session.settled = child.exited.then(onSettled, onSettled);
    // Without a process id nothing was started that could be signalled.
    if (!isProcessId(child.handle.pid)) return failed('not-ready', await finish(session));
    session.child = child;
    const ctx: CallContext = { baseUrl: `http://127.0.0.1:${String(port)}`, token, fetch: deps.fetch };
    const ready = await waitReady(session, ctx);
    if (!ready) return failed('not-ready', await finish(session));
    const left = removeSecrets(session);
    if (left !== null) return failed('not-ready', await finish(session));
    // From the start of `close()`, or from the end of the child, no call sends the token any more.
    const isOver = (): boolean => session.closed || hasEnded(session);
    const calls = buildCalls(ctx, timing, isOver);
    return { ok: true, api: { ...calls, close: closeOnce(session) } };
  } catch {
    return failed('not-ready', await finish(session));
  }
}

function closeOnce(session: Session): () => Promise<CanaryCleanup> {
  let first: Promise<CanaryCleanup> | null = null;
  return () => {
    session.closed = true;
    first ??= finish(session).then((outcome) => outcome.cleanup);
    return first;
  };
}
