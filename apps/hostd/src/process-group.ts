import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { LogStream } from '@fleet/hostd-protocol';

const CHILD_ENV_NAMES = ['PATH', 'LANG', 'LC_ALL', 'TZ'] as const;
const MAX_ENV_VALUE_LENGTH = 4096;

/** The only environment a child receives: these four names, copied from `source` when usable. */
export function childEnv(source: Readonly<Record<string, unknown>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV_NAMES) {
    const value = source[name];
    if (typeof value === 'string' && value.length >= 1 && value.length <= MAX_ENV_VALUE_LENGTH && !value.includes('\u0000')) {
      env[name] = value;
    }
  }
  return env;
}

export interface RunOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly onOutput?: (stream: LogStream, bytes: Uint8Array) => void;
}

/** `ok` is true only for a clean exit: not killed, not timed out, not truncated, never a spawn failure. */
export interface RunResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface ProcessGroup {
  run(file: string, args: readonly string[], options: RunOptions): Promise<RunResult>;
  killAll(): void;
}

export interface ProcessGroupPorts {
  readonly spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

const UNRUN: RunResult = { ok: false, exitCode: null, signal: null, timedOut: false, truncated: false };

export function createProcessGroup(ports: ProcessGroupPorts = {}): ProcessGroup {
  if (ports.spawn !== undefined && typeof ports.spawn !== 'function') throw new TypeError('port incomplete');
  if (ports.kill !== undefined && typeof ports.kill !== 'function') throw new TypeError('port incomplete');
  const spawnChild = ports.spawn ?? ((file, args, options) => nodeSpawn(file, args, options));
  const sendSignal = ports.kill ?? ((pid, signal) => process.kill(pid, signal));
  const live = new Set<number>();

  /** True while any process remains in the group led by `pid`; a signal of 0 only probes. */
  const groupAlive = (pid: number): boolean => {
    try {
      sendSignal(-pid, 0);
      return true;
    } catch (error) {
      return !isErrno(error, 'ESRCH');
    }
  };

  /** Forgets groups that have emptied, so a recycled pid is never signalled by a later killAll. */
  const prune = (): void => {
    for (const pid of live) if (!groupAlive(pid)) live.delete(pid);
  };

  /**
   * Signals every group once and forgets them all, returning the errors other than "already gone". A number is never
   * kept after a failure: by a later call it could name a different group.
   */
  const signalGroups = (): unknown[] => {
    const errors: unknown[] = [];
    for (const pid of live) {
      try {
        sendSignal(-pid, 'SIGKILL');
      } catch (error) {
        if (!isErrno(error, 'ESRCH')) errors.push(error);
      }
    }
    live.clear();
    return errors;
  };

  const killAll = (): void => {
    const errors = signalGroups();
    if (errors.length > 0) throw errors[0];
  };

  const run = (file: string, args: readonly string[], options: RunOptions): Promise<RunResult> =>
    new Promise<RunResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnChild(file, args, {
          cwd: options.cwd,
          detached: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv(process.env),
        });
      } catch {
        resolve(UNRUN);
        return;
      }
      prune();
      const pid = child.pid;
      if (pid !== undefined) live.add(pid);
      let forwarded = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const settle = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // The direct child is gone, but its descendants may not be: keep the group until it is empty or killed.
        if (pid !== undefined && !groupAlive(pid)) live.delete(pid);
        resolve({ ok: exitCode === 0 && signal === null && !timedOut && !truncated, exitCode, signal, timedOut, truncated });
      };

      const forward = (stream: LogStream) => (chunk: Buffer): void => {
        if (settled || truncated) return;
        const keep = Math.max(0, Math.min(chunk.length, options.maxOutputBytes - forwarded));
        if (keep > 0) {
          forwarded += keep;
          options.onOutput?.(stream, new Uint8Array(chunk.subarray(0, keep)));
        }
        if (keep < chunk.length) {
          truncated = true;
          // Not `killAll`: an event handler has no caller to catch what it throws.
          signalGroups();
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        signalGroups();
      }, options.timeoutMs);
      child.stdout?.on('data', forward('stdout'));
      child.stderr?.on('data', forward('stderr'));
      child.on('error', () => settle(null, null));
      child.on('close', (code, signal) => settle(code, signal));
    });

  return { run, killAll };
}
