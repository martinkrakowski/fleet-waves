import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decodeGateStartArgs } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { resolveConfinedGateJobDir, resolveConfinedWorktree } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';
import { createGatePollHandler } from './gate-read.js';

export interface GateStartOptions {
  readonly config: ConfigLoadResult;
  readonly ptraceScopeFile?: string;
  readonly toolDirs?: readonly string[];
  readonly nowMs?: () => number;
  readonly metaWaitMs?: number;
}

export interface GateStartHandler {
  handle(args: unknown): Promise<VerbHandlerOutcome>;
}

interface Tools {
  readonly sh: string;
  readonly setsid: string;
  readonly timeout: string;
  readonly python3: string;
  readonly date: string;
  readonly mv: string;
}

const DEFAULT_PTRACE_FILE = '/proc/sys/kernel/yama/ptrace_scope';
const DEFAULT_TOOL_DIRS: readonly string[] = ['/usr/bin', '/bin'];
const DEFAULT_META_WAIT_MS = 2000;
const META_STEP_MS = 200;
const SPAWN_WAIT_MS = 5000;
const MAX_META_BYTES = 64 * 1024;
const MAX_RUN_ID_LENGTH = 128;

const PY = String.raw`import sys,hmac,hashlib;k,m=sys.stdin.read().split("\n",1);print(hmac.new(k.encode(),m.encode(),hashlib.sha256).hexdigest())`;
const WRAPPER = String.raw`d=$1; secs=$2; dl=$3; id=$4; pf=$5; py=$6; py3=$7; tmo=$8; shift 8; dte=$1; mvc=$2; shift 2
read key
exec </dev/null
fin() { echo "$1 $("$dte" +%s) $2" >"$d/exit.tmp" && "$mvc" -f "$d/exit.tmp" "$d/exit"; }
if ! { echo $$ >"$d/pid.tmp" && "$mvc" -f "$d/pid.tmp" "$d/pid"; }; then fin 126 ""; exit 0; fi
ps=0; if [ -r "$pf" ]; then read ps < "$pf"; fi
case $ps in 1|2|3) ;; *) fin 126 ""; exit 0;; esac
"$tmo" -s KILL "$secs" "$@" >"$d/stdout" 2>"$d/stderr" </dev/null; rc=$?
ended=$("$dte" +%s)
if [ "$rc" -eq 137 ] && [ "$ended" -ge "$dl" ]; then : > "$d/timed-out"; fi
mac=$(printf "%s\n%s" "$key" "$id|$rc|$ended" | "$py3" -I -c "$py")
echo "$rc $ended $mac" >"$d/exit.tmp" && "$mvc" -f "$d/exit.tmp" "$d/exit"`;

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
  const sh = resolveTool('sh', dirs);
  const setsid = resolveTool('setsid', dirs);
  const timeout = resolveTool('timeout', dirs);
  const python3 = resolveTool('python3', dirs);
  const date = resolveTool('date', dirs);
  const mv = resolveTool('mv', dirs);
  if (sh === undefined || setsid === undefined || timeout === undefined || python3 === undefined) return undefined;
  if (date === undefined || mv === undefined) return undefined;
  return { sh, setsid, timeout, python3, date, mv };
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

// The gate child gets only these names from hostd's own environment. The wrapper and its
// tools (sh, setsid, timeout, date, mv, python3 -I) need PATH to run; HOME and TMPDIR are
// the usual working locations of a build command; LANG fixes the locale. The registered
// command is a fixed argv and documents no further variable, so nothing else is copied.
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

function launch(setsid: string, argv: readonly string[], cwd: string, key: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // Not detached: setsid forks when it is already a group leader, which would leave the
      // spawned pid outside the wrapper's group. As a non-leader it starts the new session in
      // place, so the spawned pid is the wrapper's own group id.
      child = spawn(setsid, argv, { cwd, stdio: ['pipe', 'ignore', 'ignore'], env: gateChildEnv(process.env) });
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
 * the job wrapper writes the exit record with an HMAC the conductor verifies.
 */
export function createGateStartHandler(options: GateStartOptions): GateStartHandler {
  validateOptions(options);
  const ptraceFile = options.ptraceScopeFile ?? DEFAULT_PTRACE_FILE;
  const toolDirs = options.toolDirs ?? DEFAULT_TOOL_DIRS;
  const nowMs = options.nowMs ?? Date.now;
  const metaWaitMs = options.metaWaitMs ?? DEFAULT_META_WAIT_MS;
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
      if (tools === undefined) return answer('NOTOOLS');
      if (!prepareStateRoot(config.gateStateDir)) return answer('ERROR');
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
      const spawnArgs = [
        tools.sh,
        '-c',
        WRAPPER,
        'fleet-gate-job',
        jobDir,
        String(request.timeoutSeconds),
        String(deadline),
        request.jobRef,
        ptraceFile,
        PY,
        tools.python3,
        tools.timeout,
        tools.date,
        tools.mv,
        ...argv,
      ];
      const started = await launch(tools.setsid, spawnArgs, worktree.realPath, request.key);
      if (!started) {
        removeJobDir(jobDir);
        return answer('ERROR');
      }
      return { ok: true, result: { state: 'RUNNING', start, deadline, code: null, ended: null, mac: null } };
    },
  };
}
