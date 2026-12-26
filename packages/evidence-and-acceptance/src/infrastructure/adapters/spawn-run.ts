/**
 * Internal spawn-based command runner shared by the evidence context's
 * executors (local and ssh transports). No shell is ever involved: the argv
 * array travels as separate words. `input` is written to the child's stdin
 * and stdin is then closed, so a command that reads stdin always receives
 * the bytes. A `timeoutMs` budget kills the whole process tree; when the
 * caller gives none, the default budget (60 s) applies. A `maxBufferBytes`
 * cap kills the process tree instead of truncating output silently.
 *
 * When the caller passes no `env`, the child inherits only the allow-listed
 * host variables (PATH, HOME, USER, LOGNAME, LANG, LC_ALL, TMPDIR, plus
 * SSH_AUTH_SOCK for the ssh transport) — never the full `process.env`, so a
 * credential planted in the host environment (GH_TOKEN, AWS_*, a proxy
 * password) cannot leak into a child.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** Default captured-output cap, matching the runner's reviewed 64 MiB. */
export const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Default wall-clock budget for one run when the caller gives no timeout. */
export const DEFAULT_RUN_TIMEOUT_MS = 60 * 1000;

/**
 * Host variables a child may inherit when the caller passes no `env`, plus
 * the ssh-only addition. Everything else — credentials, tokens, host
 * configuration — is stripped, fail closed.
 */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
];

const SSH_CHILD_ENV_ALLOWLIST: readonly string[] = [...CHILD_ENV_ALLOWLIST, 'SSH_AUTH_SOCK'];

/**
 * Build the allow-listed child environment from the host environment. The
 * ssh transport keeps `SSH_AUTH_SOCK` (the host's agent); a local child
 * never sees it.
 */
export function allowListedChildEnv(transport: 'local' | 'ssh'): Record<string, string> {
  const allowlist = transport === 'ssh' ? SSH_CHILD_ENV_ALLOWLIST : CHILD_ENV_ALLOWLIST;
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

/** Grace between the timeout's SIGTERM to the process tree and the SIGKILL. */
const KILL_GRACE_MS = 500;

/**
 * How long a killed run waits for its stdio to close after the child exited
 * (or after SIGKILL) before the pipes are destroyed and the run settles. A
 * process outside the killed group may hold the inherited pipes open.
 */
const KILL_DRAIN_MS = 500;

export interface SpawnRunOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn failure, a timeout, or a max-buffer overrun; absent on a clean run. */
  readonly error?: string;
  /**
   * The OS errno of an asynchronous spawn failure (for example `ENOENT`), or
   * `'spawn-error'` for a refused or synchronously failing spawn (a synchronous
   * failure keeps its own code when it has one); absent otherwise.
   */
  readonly errorCode?: string;
}

export interface SpawnRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly input?: string;
  readonly maxBufferBytes?: number;
  /**
   * Grace in milliseconds between the timeout's SIGTERM to the process tree
   * and the SIGKILL that follows a still-alive tree. Defaults to
   * `KILL_GRACE_MS`. A caller that needs the tree to flush a server-side
   * session before it is hard-killed passes a larger grace.
   */
  readonly killGraceMs?: number;
}

/** Name of the first spawn input that carries a NUL byte, if any. */
function nulInSpawnInput(
  file: string,
  args: readonly string[],
  options: SpawnRunOptions,
): string | undefined {
  if (file.includes('\0')) return 'command';
  if (args.some((arg) => arg.includes('\0'))) return 'argument';
  if (options.cwd !== undefined && options.cwd.includes('\0')) return 'working directory';
  if (options.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) {
      if (key.includes('\0')) return 'environment variable name';
      if (value.includes('\0')) return 'environment variable value';
    }
  }
  return undefined;
}

function isChildStillRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** True only when a probe of the process group led by `pid` finds no member. */
function isProcessGroupGone(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Kill the whole process tree (POSIX group kill), falling back to the child. */
function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // The child already exited.
    }
  }
}

/** The runs of this process that have not settled yet, each with the call that ends it early. */
const openRuns = new Set<() => void>();

/**
 * End every run this process still waits for, as if its timeout had come: SIGTERM to its process tree, its
 * own grace, then SIGKILL. A child leads its own process group, so it would outlive a kill of this process:
 * a process with a deadline of its own calls this shortly before it. A run started later is not ended.
 */
export function expireOpenSpawnRuns(): void {
  for (const expire of [...openRuns]) expire();
}

const startObservers = new Set<(pid: number) => void>();

/**
 * Be told the pid of every child started from now on, synchronously and as it starts; the child leads the
 * process group of that id. A process that may die before its children records them this way. Returns the
 * call that stops it; a throwing observer is ignored.
 */
export function observeSpawnRunStarts(observer: (pid: number) => void): () => void {
  startObservers.add(observer);
  return () => void startObservers.delete(observer);
}

function announceStart(pid: number | undefined): void {
  if (pid === undefined) return;
  for (const observer of startObservers) {
    try {
      observer(pid);
    } catch {
      // The run goes on: an observer is no part of it.
    }
  }
}

/**
 * Spawn `file` with `args` (no shell), forward `input` on stdin, enforce the
 * wall-clock timeout and the captured-output cap, and resolve with the
 * completed outcome including spawn failures and terminations.
 */
export function runSpawnOutcome(
  file: string,
  args: readonly string[],
  options: SpawnRunOptions = {},
): Promise<SpawnRunOutcome> {
  return new Promise((resolve) => {
    const nulField = nulInSpawnInput(file, args, options);
    if (nulField !== undefined) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: `refused: the ${nulField} contains a NUL byte`,
        errorCode: 'spawn-error',
      });
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killed: string | null = null;
    let error: string | undefined;
    let killGrace: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let stdioClosed = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    let buffered = 0;
    let overran = false;

    let child: ChildProcess;
    try {
      child = spawn(file, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        // An explicit `env` is the complete child environment. Without one the
        // child gets the allow-listed host variables, never `process.env`.
        env:
          options.env !== undefined
            ? { ...options.env }
            : allowListedChildEnv(file === 'ssh' ? 'ssh' : 'local'),
        // A detached child becomes its own POSIX process-group leader, so the
        // timeout can kill the tree and not only the direct child.
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (failure) {
      const code = (failure as { code?: unknown } | null | undefined)?.code;
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: failure instanceof Error ? failure.message : String(failure),
        errorCode: typeof code === 'string' ? code : 'spawn-error',
      });
      return;
    }
    announceStart(child.pid);

    // Once seen empty the group stays gone: its number may be reused.
    let groupGone = false;
    const hasLiveProcessGroup = (): boolean => {
      if (process.platform === 'win32' || child.pid === undefined) return false;
      groupGone ||= isProcessGroupGone(child.pid);
      return !groupGone;
    };
    const hasLiveTarget = (): boolean => isChildStillRunning(child) || hasLiveProcessGroup();

    const settle = (outcome: SpawnRunOutcome): void => {
      if (settled) return;
      settled = true;
      openRuns.delete(expireEarly);
      clearTimeout(timer);
      clearTimeout(killGrace);
      clearTimeout(drainTimer);
      resolve(outcome);
    };

    // A killed run waits briefly for the stdio to close; past that the pipes
    // are destroyed and the run settles, so a process holding them open
    // cannot keep the promise pending.
    // The timer stays ref'd: once the stdio has closed it can be the only handle
    // left, and a standalone process would otherwise exit with the run unsettled.
    const armDrainSettle = (signalName: string | null): void => {
      if (drainTimer !== undefined || settled) return;
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        const message =
          error !== undefined && isChildStillRunning(child)
            ? `${error}; the child had not exited`
            : error;
        settle({
          exitCode: null,
          signal: signalName,
          stdout,
          stderr,
          ...(message !== undefined ? { error: message } : {}),
        });
      }, KILL_DRAIN_MS);
    };

    const terminate = (signal: string, reason: string): void => {
      if (settled || killed !== null) return;
      killed = signal;
      error = reason;
      killProcessTree(child);
      // A close event normally follows the SIGKILL; if it never does, the
      // drain deadline settles the run.
      armDrainSettle('SIGKILL');
    };

    const settleClosed = (code: number | null, signal: NodeJS.Signals | null): void => {
      const signalName = killed === 'SIGKILL' ? 'SIGKILL' : (signal ?? killed);
      // A timed-out or overran run was killed, so the child's exit code (0
      // from a trap, 1 from a late failure) is not an answer: report null.
      const forcedNull = killed !== null || overran;
      settle({
        exitCode: forcedNull ? null : code,
        signal: typeof signalName === 'string' ? signalName : null,
        stdout,
        stderr,
        ...(error !== undefined ? { error } : {}),
      });
    };

    /** Nothing is left to signal: settle now, or once the stdio has drained. */
    const settleEndedTarget = (signalName: string | null): void => {
      if (stdioClosed) settleClosed(closeCode, closeSignal);
      else armDrainSettle(signalName);
    };

    const escalate = (): void => {
      if (!hasLiveTarget()) {
        settleEndedTarget(exitSignal ?? killed);
        return;
      }
      killed = 'SIGKILL';
      killProcessTree(child);
      armDrainSettle(killed);
    };

    const expire = (reason: string): void => {
      if (settled || killed !== null) return;
      killed = 'SIGTERM';
      error = reason;
      // SIGTERM first so a well-behaved tree can flush; SIGKILL follows.
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // already exited
          }
        }
      }
      if (!hasLiveTarget()) {
        settleEndedTarget(killed);
        return;
      }
      killGrace = setTimeout(escalate, options.killGraceMs ?? KILL_GRACE_MS);
    };
    const timer = setTimeout(
      () => expire(`command exceeded its ${String(timeoutMs)}ms timeout and its process tree was killed`),
      timeoutMs,
    );
    const expireEarly = (): void => {
      openRuns.delete(expireEarly);
      clearTimeout(timer);
      expire(`command was ended before its ${String(timeoutMs)}ms timeout and its process tree was killed`);
    };
    openRuns.add(expireEarly);

    const considerBuffer = (chunk: string): boolean => {
      buffered += Buffer.byteLength(chunk, 'utf8');
      if (buffered > maxBufferBytes && !overran) {
        overran = true;
        terminate(
          'SIGKILL',
          `output exceeded maxBufferBytes (${String(maxBufferBytes)}); the process tree was killed`,
        );
        return false;
      }
      return true;
    };

    if (child.stdout !== null) {
      if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string | Buffer) => {
        const text = String(chunk);
        if (overran) return; // Drain but discard; the outcome is already an error.
        if (considerBuffer(text)) stdout += text;
      });
    }
    if (child.stderr !== null) {
      if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string | Buffer) => {
        const text = String(chunk);
        if (overran) return;
        if (considerBuffer(text)) stderr += text;
      });
    }

    child.on('error', (failure: NodeJS.ErrnoException) => {
      // Spawn failure (for example ENOENT): reported, never guessed.
      error = failure.message ?? String(failure);
      const errorCode = typeof failure.code === 'string' ? failure.code : undefined;
      settle({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        error,
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
    });

    // A surviving process outside the killed group may hold the inherited
    // stdio pipes open, so 'close' could never come. Once a killed child has
    // exited, drain briefly, then close the pipes and settle anyway. While a
    // member of its group outlives the SIGTERM, the grace timer decides.
    child.on('exit', (_code: number | null, signal: NodeJS.Signals | null) => {
      exitSignal = signal;
      if (killed === null) return;
      if (killed === 'SIGTERM' && hasLiveProcessGroup()) return;
      armDrainSettle(signal ?? killed);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      stdioClosed = true;
      closeCode = code;
      closeSignal = signal;
      // Settling would cancel the SIGKILL a group member without pipes still needs.
      if (killed === 'SIGTERM' && hasLiveProcessGroup()) return;
      settleClosed(code, signal);
    });

    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => {
        // The child may exit before consuming all stdin (EPIPE); the close
        // event reports the completed outcome either way.
      });
      child.stdin.write(options.input, 'utf8');
      child.stdin.end();
    } else if (child.stdin !== null) {
      child.stdin.end();
    }
  });
}
