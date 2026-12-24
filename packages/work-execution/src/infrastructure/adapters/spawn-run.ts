/**
 * Internal spawn-based command runner shared by the work-execution context's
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

import type { CommandRunErrorCode } from '../../application/ports/out/CommandExecutorPort.out-port.js';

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

const spawnErrorOutcome = (error: string): SpawnRunOutcome => ({
  exitCode: null,
  signal: null,
  stdout: '',
  stderr: '',
  error,
  errorCode: 'spawn-error',
});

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

export interface SpawnRunOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn failure, a timeout, or a max-buffer overrun; absent on a clean run. */
  readonly error?: string;
  /** Typed classification of the failure above; absent on a clean run. */
  readonly errorCode?: CommandRunErrorCode;
  /** See `CommandRunResult.commandEnded`; absent unless it is `true`. */
  readonly commandEnded?: boolean;
}

export interface SpawnRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly input?: string;
  readonly maxBufferBytes?: number;
  /**
   * Whether the timeout and overrun terminations may signal the child's whole
   * process group (default true). `false` signals only the direct child, so a
   * detached grandchild survives the run's own timeout.
   */
  readonly killProcessTree?: boolean;
}

/** Kill the whole process tree (POSIX group kill), falling back to the child. */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL', tree = true): void {
  if (!tree) {
    try {
      child.kill(signal);
    } catch {
      // The child already exited.
    }
    return;
  }
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The child already exited.
    }
  }
}

function tryKillDirectChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

/** SIGTERM first so a well-behaved tree can flush; SIGKILL follows. */
function sendSigterm(child: ChildProcess, killTree: boolean): void {
  if (!killTree || child.pid === undefined) {
    tryKillDirectChild(child, 'SIGTERM');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    tryKillDirectChild(child, 'SIGTERM');
  }
}

function timeoutErrorMessage(timeoutMs: number, killTree: boolean): string {
  return killTree
    ? `command exceeded its ${String(timeoutMs)}ms timeout and its process tree was killed`
    : `command exceeded its ${String(timeoutMs)}ms timeout and was killed`;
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

/**
 * Whether a timed-out run that settled from 'close' (child exited, stdio
 * closed) is known to have ended: its process group is empty.
 */
function isTimedOutRunEnded(
  child: ChildProcess,
  errorCode: CommandRunErrorCode | undefined,
  killTree: boolean,
): boolean {
  if (errorCode !== 'timeout' || !killTree || process.platform === 'win32') return false;
  return isProcessGroupGone(child.pid);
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
      resolve(spawnErrorOutcome(`refused: the ${nulField} contains a NUL byte`));
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killed: string | null = null;
    let error: string | undefined;
    let errorCode: CommandRunErrorCode | undefined;
    let killGrace: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    const killTree = options.killProcessTree !== false;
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
      resolve(spawnErrorOutcome(failure instanceof Error ? failure.message : String(failure)));
      return;
    }

    const settle = (outcome: SpawnRunOutcome, stdioClosed = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killGrace);
      clearTimeout(drainTimer);
      const ended = stdioClosed && isTimedOutRunEnded(child, outcome.errorCode, killTree);
      resolve(ended ? { ...outcome, commandEnded: true } : outcome);
    };

    // A killed run waits briefly for the stdio to close; past that the pipes
    // are destroyed and the run settles, so a process holding them open
    // cannot keep the promise pending.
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
          ...(errorCode !== undefined ? { errorCode } : {}),
        });
      }, KILL_DRAIN_MS);
      drainTimer.unref();
    };

    const terminate = (signal: string, reason: string): void => {
      if (settled || killed !== null) return;
      killed = signal;
      error = reason;
      killProcessTree(child, 'SIGKILL', killTree);
      // A close event normally follows the SIGKILL; if it never does, the
      // drain deadline settles the run.
      armDrainSettle('SIGKILL');
    };

    const timer = setTimeout(() => {
      if (killed === null) {
        killed = 'SIGTERM';
        errorCode = 'timeout';
        error = timeoutErrorMessage(timeoutMs, killTree);
        sendSigterm(child, killTree);
      }
      if (!isChildStillRunning(child)) {
        // The child already exited but its stdio never closed.
        armDrainSettle(killed);
      }
      killGrace = setTimeout(() => {
        if (isChildStillRunning(child)) {
          killProcessTree(child, 'SIGKILL', killTree);
          armDrainSettle(killed);
        }
      }, KILL_GRACE_MS);
    }, timeoutMs);

    const considerBuffer = (chunk: string): boolean => {
      buffered += Buffer.byteLength(chunk, 'utf8');
      if (buffered > maxBufferBytes && !overran) {
        overran = true;
        errorCode = 'max-buffer';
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
      errorCode = 'spawn-error';
      settle({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        ...(error !== undefined ? { error } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
    });

    // A surviving process outside the killed group may hold the inherited
    // stdio pipes open, so 'close' could never come. Once a killed child has
    // exited, drain briefly, then close the pipes and settle anyway.
    child.on('exit', (_code: number | null, signal: NodeJS.Signals | null) => {
      if (killed === null) return;
      armDrainSettle(signal ?? killed);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const signalName = signal ?? killed;
      // A timed-out or overran run was killed, so the child's exit code (0
      // from a trap, 1 from a late failure) is not an answer: report null.
      const forcedNull = killed !== null || overran;
      settle({
        exitCode: forcedNull ? null : code,
        signal: typeof signalName === 'string' ? signalName : null,
        stdout,
        stderr,
        ...(error !== undefined ? { error } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
      }, true);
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
