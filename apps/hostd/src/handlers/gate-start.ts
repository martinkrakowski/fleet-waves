import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeGateStartArgs } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { resolveConfinedGateJobDir, resolveConfinedWorktree } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';
import { registerWorktreeJob } from '../worktree-index.js';
import { createGatePollHandler, jobEndState, markSupersededWorktreeJobs } from './gate-read.js';

export interface GateStartOptions {
  readonly config: ConfigLoadResult;
  readonly ptraceScopeFile?: string;
  readonly toolDirs?: readonly string[];
  readonly nowMs?: () => number;
  readonly metaWaitMs?: number;
  readonly supersedeWaitMs?: number;
}

export interface GateStartHandler {
  handle(args: unknown): Promise<VerbHandlerOutcome>;
}

interface Tools {
  readonly setsid: string;
  readonly timeout: string;
}

const DEFAULT_PTRACE_FILE = '/proc/sys/kernel/yama/ptrace_scope';
const DEFAULT_TOOL_DIRS: readonly string[] = ['/usr/bin', '/bin'];
const DEFAULT_META_WAIT_MS = 2000;
const DEFAULT_SUPERSEDE_WAIT_MS = 15_000;
const SUPERSEDE_POLL_MS = 250;
const META_STEP_MS = 200;
const SPAWN_WAIT_MS = 5000;
const MAX_META_BYTES = 64 * 1024;
const MAX_RUN_ID_LENGTH = 128;

function answer(state: 'NOTOOLS' | 'ERROR' | 'EXISTS'): VerbHandlerOutcome {
  return { ok: true, result: { state, start: null, deadline: null, code: null, ended: null, mac: null } };
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code;
}

function validateOptions(options: GateStartOptions): void {
  if (options.ptraceScopeFile !== undefined && typeof options.ptraceScopeFile !== 'string') {
    throw new TypeError('ptraceScopeFile must be a string');
  }
  if (options.toolDirs !== undefined && (!Array.isArray(options.toolDirs) || !options.toolDirs.every((dir) => typeof dir === 'string'))) {
    throw new TypeError('toolDirs must be an array of strings');
  }
  if (options.nowMs !== undefined && typeof options.nowMs !== 'function') throw new TypeError('nowMs must be a function');
  if (
    options.metaWaitMs !== undefined &&
    (typeof options.metaWaitMs !== 'number' || !Number.isSafeInteger(options.metaWaitMs) || options.metaWaitMs < 0)
  ) {
    throw new TypeError('metaWaitMs must be a non-negative safe integer');
  }
}

function resolveTool(name: string, dirs: readonly string[]): string | undefined {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not usable here; the next directory is searched.
    }
  }
  return undefined;
}

function resolveTools(dirs: readonly string[]): Tools | undefined {
  const setsid = resolveTool('setsid', dirs);
  const timeout = resolveTool('timeout', dirs);
  if (setsid === undefined || timeout === undefined) return undefined;
  return { setsid, timeout };
}

/** The compiled job supervisor: `dist/job-supervisor.js` beside the built handler, or one level up under vitest. */
function resolveSupervisorPath(): string | undefined {
  const candidates = [new URL('../job-supervisor.js', import.meta.url), new URL('../../dist/job-supervisor.js', import.meta.url)];
  for (const candidate of candidates) {
    const file = fileURLToPath(candidate);
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // Not at this location; the next candidate is checked.
    }
  }
  return undefined;
}

function prepareStateRoot(root: string): boolean {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return !lstatSync(root).isSymbolicLink();
  } catch {
    return false;
  }
}

function writeMeta(jobDir: string, start: number, deadline: number, runId: string): boolean {
  const tmp = path.join(jobDir, 'meta.tmp');
  try {
    writeFileSync(tmp, `${start} ${deadline} ${runId}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path.join(jobDir, 'meta'));
    return true;
  } catch {
    return false;
  }
}

function removeJobDir(jobDir: string): void {
  rmSync(jobDir, { recursive: true, force: true });
}

// The gate child gets only these names from hostd's own environment. setsid, timeout and
// the Node job supervisor are spawned with no shell and need PATH to resolve; HOME and
// TMPDIR are the usual working locations of a build command; LANG fixes the locale. The
// registered command is a fixed argv and documents no further variable, so nothing else is copied.
const GATE_ENV_NAMES = ['PATH', 'HOME', 'TMPDIR', 'LANG'] as const;
const MAX_ENV_VALUE_LENGTH = 4096;

export function gateChildEnv(source: Readonly<Record<string, unknown>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of GATE_ENV_NAMES) {
    const value = source[name];
    if (typeof value === 'string' && value.length >= 1 && value.length <= MAX_ENV_VALUE_LENGTH && !value.includes('\u0000')) {
      env[name] = value;
    }
  }
  return env;
}

/** Waits (bounded) until every job has a clean exit record; false on timeout, a dirty end or an unreadable state. */
async function waitForSupersededJobs(jobDirs: readonly string[], waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const states = jobDirs.map((jobDir) => jobEndState(jobDir));
    if (states.some((state) => state === 'dirty' || state === 'unknown')) return false;
    if (states.every((state) => state === 'clean')) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, SUPERSEDE_POLL_MS));
  }
}

const LOCK_WAIT_SECONDS = 10;
const LOCK_READY_MS = (LOCK_WAIT_SECONDS + 2) * 1000;

/** The lock file of one worktree in the gate state root (never matches a job ref). */
export function worktreeLockFile(stateRoot: string, worktree: string): string {
  return path.join(stateRoot, `.lock-${createHash('sha256').update(worktree).digest('hex').slice(0, 32)}`);
}

interface WorktreeLock {
  release(): void;
}

/**
 * GAR1: a kernel lock (the flock binary gate-slot already needs) held by a small child
 * process for as long as its stdin stays open. More than one hostd process can serve
 * gate.start (stdio mode runs one per session), so an in-process mutex would not serialise
 * them; the kernel releases this lock when the holder or hostd dies, so there is no
 * staleness logic and no takeover. Null when not taken in time.
 */
function acquireWorktreeLock(flock: string, stateRoot: string, worktree: string): Promise<WorktreeLock | null> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(
        flock,
        ['-x', '-w', String(LOCK_WAIT_SECONDS), worktreeLockFile(stateRoot, worktree), '/bin/sh', '-c', 'echo locked; cat >/dev/null'],
        { shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: gateChildEnv(process.env) },
      );
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const settle = (lock: WorktreeLock | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(lock);
    };
    const release = (): void => {
      try {
        child.stdin?.end();
      } catch {
        // The holder is already gone; the kernel has released the lock.
      }
    };
    const timer = setTimeout(() => {
      settle(null);
      release();
    }, LOCK_READY_MS);
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('locked')) settle({ release });
    });
    child.once('error', () => settle(null));
    child.once('exit', () => settle(null));
  });
}

function launch(setsid: string, argv: readonly string[], cwd: string, key: string, tmpDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // Not detached: setsid forks when it is already a group leader, which would leave the
      // spawned pid outside the supervisor's group. As a non-leader it starts the new session in
      // place, so the spawned pid is the supervisor's own group and session id.
      child = spawn(setsid, argv, { cwd, shell: false, stdio: ['pipe', 'ignore', 'ignore'], env: { ...gateChildEnv(process.env), TMPDIR: tmpDir } });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let abandoned = false;
    const settle = (started: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(started);
    };
    const terminate = (): void => {
      // The registered command must not keep running untracked, so the whole
      // process group is terminated. A pid not yet known is handled on 'spawn'.
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone; nothing to terminate.
        }
      }
    };
    const timer = setTimeout(() => {
      abandoned = true;
      settle(false);
      terminate();
    }, SPAWN_WAIT_MS);
    child.once('spawn', () => {
      settle(true);
      if (abandoned) terminate();
    });
    child.once('error', () => settle(false));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(`${key}\n`);
    child.unref();
  });
}

function metaPresent(metaPath: string): boolean {
  try {
    lstatSync(metaPath);
    return true;
  } catch {
    return false;
  }
}

/** The run id of a bounded, regular, non-followed `meta`, or undefined when it is not usable. */
function readMetaRunId(metaPath: string): string | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(metaPath).isFile()) return undefined;
    fd = openSync(metaPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_META_BYTES + 1);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_META_BYTES) return undefined;
    }
    const tokens = buffer.subarray(0, total).toString('utf8').trim().split(/\s+/);
    if (tokens.length < 2 || tokens.length > 3) return undefined;
    const runId = tokens[2];
    if (runId === undefined || runId.length > MAX_RUN_ID_LENGTH) return undefined;
    return runId;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function reattach(
  jobDir: string,
  jobRef: string,
  runId: string,
  waitMs: number,
  poll: GateStartHandler,
): Promise<VerbHandlerOutcome> {
  const metaPath = path.join(jobDir, 'meta');
  for (let waited = 0; !metaPresent(metaPath) && waited < waitMs; waited += META_STEP_MS) {
    await new Promise((resolve) => setTimeout(resolve, META_STEP_MS));
  }
  if (readMetaRunId(metaPath) !== runId) return answer('EXISTS');
  return poll.handle({ jobRef });
}

/**
 * `gate.start`: starts one detached gate job from a registered command name.
 * The argv comes only from the host config, the key arrives on stdin only, and
 * the detached job supervisor writes the exit record with an HMAC the conductor verifies.
 */
export function createGateStartHandler(options: GateStartOptions): GateStartHandler {
  validateOptions(options);
  const ptraceFile = options.ptraceScopeFile ?? DEFAULT_PTRACE_FILE;
  const toolDirs = options.toolDirs ?? DEFAULT_TOOL_DIRS;
  const nowMs = options.nowMs ?? Date.now;
  const metaWaitMs = options.metaWaitMs ?? DEFAULT_META_WAIT_MS;
  const supersedeWaitMs = options.supersedeWaitMs ?? DEFAULT_SUPERSEDE_WAIT_MS;
  const poll = createGatePollHandler({ config: options.config });
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      const loaded = options.config;
      if (!loaded.ok) return { ok: false, code: 'not-registered' };
      const decoded = decodeGateStartArgs(args);
      if (!decoded.ok) return { ok: false, code: 'invalid-args' };
      const request = decoded.value;
      const { config } = loaded;
      const argv = config.gateCommands?.get(request.repository)?.get(request.command);
      if (argv === undefined) return { ok: false, code: 'not-registered' };
      const worktree = resolveConfinedWorktree(request.worktree, config.worktreeRoots);
      if (!worktree.ok) return { ok: false, code: 'path-refused' };
      const confined = resolveConfinedGateJobDir(config.gateStateDir, request.jobRef);
      if (!confined.ok) return { ok: false, code: confined.code };
      const jobDir = confined.jobDir ?? path.join(config.gateStateDir, request.jobRef);
      const tools = resolveTools(toolDirs);
      const supervisor = resolveSupervisorPath();
      if (tools === undefined || supervisor === undefined) return answer('NOTOOLS');
      if (!prepareStateRoot(config.gateStateDir)) return answer('ERROR');
      const toolsChecked = tools;
      const argvChecked = argv;
      const supervisorChecked = supervisor;
      const worktreePath = worktree.realPath;
      // GAR1: starts for one worktree serialise around the scan for earlier jobs and the launch.
      const flock = resolveTool('flock', toolDirs);
      if (flock === undefined) return answer('NOTOOLS');
      const lock = await acquireWorktreeLock(flock, config.gateStateDir, worktreePath);
      if (lock === null) return answer('ERROR');
      try {
        return await startLocked();
      } finally {
        lock.release();
      }
      async function startLocked(): Promise<VerbHandlerOutcome> {
      const tools = toolsChecked;
      const argv = argvChecked;
      const supervisor = supervisorChecked;
      const worktree = { realPath: worktreePath };
      try {
        mkdirSync(jobDir, { mode: 0o700 });
      } catch (error) {
        if (isErrorCode(error, 'EEXIST')) return reattach(jobDir, request.jobRef, request.runId, metaWaitMs, poll);
        return answer('ERROR');
      }
      const start = Math.floor(nowMs() / 1000);
      const deadline = start + request.timeoutSeconds;
      if (!writeMeta(jobDir, start, deadline, request.runId)) {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      // GAR1: record the worktree so a later gate on it can supersede this job, and supersede
      // any earlier still-running job of the same worktree (an abandoned gate) first.
      try {
        writeFileSync(path.join(jobDir, 'worktree'), `${worktree.realPath}\n`, { flag: 'wx', mode: 0o600 });
      } catch {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      const marked = markSupersededWorktreeJobs(config.gateStateDir, worktreePath, jobDir);
      if (marked === 'unreadable' || marked === 'blocked') {
        // Never start a gate without being able to supersede, or beside a job that may still run.
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      // The old gate keeps running until its supervisor has stopped it: launch only once every
      // superseded job has a clean exit record. Otherwise refuse and keep the markers for a retry.
      if (!(await waitForSupersededJobs(marked.waitFor, supersedeWaitMs))) {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      if (!registerWorktreeJob(config.gateStateDir, worktreePath, request.jobRef)) {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      const spawnArgs = [
        process.execPath,
        supervisor,
        jobDir,
        String(request.timeoutSeconds),
        String(deadline),
        request.jobRef,
        ptraceFile,
        tools.timeout,
        '--',
        ...argv,
      ];
      // GAR1: each gate attempt works in its own TMPDIR under its job dir, so two jobs never share one.
      const tmpDir = path.join(jobDir, 'tmp');
      try {
        mkdirSync(tmpDir, { mode: 0o700 });
      } catch {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      const started = await launch(tools.setsid, spawnArgs, worktree.realPath, request.key, tmpDir);
      if (!started) {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      return { ok: true, result: { state: 'RUNNING', start, deadline, code: null, ended: null, mac: null } };
      }
    },
  };
}
