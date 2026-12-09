/**
 * The node command runner of the deploy probes: `runCommand`. One factory
 * holds one whole-deploy time budget counted from the factory call; each
 * command gets only the time that is left. Every command runs in its own
 * process group with a minimal allow-listed environment and a fixed `HOME`
 * the caller prepared; on the budget limit the whole group is killed and the
 * result is `timed-out`. Once the child has exited, the whole group is killed
 * before the result settles, whether the pipes close at once (a descendant
 * redirected its output) or only after the grace timer (a descendant holds the
 * pipes open), and the result keeps the child's real exit code, so no
 * background process outlives the probe.
 * Output is kept only as a bounded tail per stream.
 * `runChild` never rejects: every failure is a resolved outcome, and nothing
 * is ever retried. No error this module creates carries a path, an argument
 * or command output.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';

export type DeployCommandOutcome =
  | 'exited'
  | 'signalled'
  | 'timed-out'
  | 'spawn-failed'
  | 'budget-exhausted';

export interface DeployCommandResult {
  /** A number only when `outcome` is 'exited'; otherwise null. */
  readonly exitCode: number | null;
  readonly outcome: DeployCommandOutcome;
  /** The last bytes of each stream, at most `outputTailBytes` each. */
  readonly stdoutTail: string;
  readonly stderrTail: string;
  /** True when either stream produced more than was kept. */
  readonly truncated: boolean;
}

export type DeployCommandProbe = (
  argv: readonly string[],
  cwd: string,
) => Promise<DeployCommandResult>;

export const DEPLOY_CHILD_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TZ',
  'YARN_NM_MODE',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
];

export interface NodeDeployCommandDeps {
  /** The whole deploy's command time in milliseconds, counted from the factory call. */
  readonly budgetMs: number;
  /** The HOME every command gets. The caller prepares it; never read from the process environment. */
  readonly homeDir: string;
  /** Source of the allow-listed variables; defaults to `() => process.env`. */
  readonly env?: () => Readonly<Record<string, string | undefined>>;
  /** Monotonic clock in milliseconds; defaults to `() => performance.now()`. Injected only for tests. */
  readonly now?: () => number;
  /** Bytes kept from the end of each output stream; default 65536. */
  readonly outputTailBytes?: number;
}

const DEFAULT_TAIL_BYTES = 65_536;
const MAX_TAIL_BYTES = 1_048_576;
const MAX_BUDGET_MS = 86_400_000;
const GRACE_MS = 500;

const NOT_RUN = { stdoutTail: '', stderrTail: '', truncated: false } as const;

function fixedError(message: string): Error {
  return new Error('deploy probe: ' + message);
}

function assertCommandArguments(argv: unknown, cwd: unknown): asserts argv is readonly string[] {
  const argvOk =
    Array.isArray(argv) &&
    argv.length > 0 &&
    argv.every((el) => typeof el === 'string' && el.length > 0 && !el.includes('\0'));
  const cwdOk =
    typeof cwd === 'string' &&
    !cwd.includes('\0') &&
    isAbsolute(cwd) &&
    resolve(cwd) === cwd;
  if (!argvOk || !cwdOk) {
    throw fixedError('invalid command arguments');
  }
}

/** Builds the child environment: only the allow-listed variables, then the fixed HOME. */
export function deployChildEnv(
  base: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of DEPLOY_CHILD_ENV_ALLOWLIST) {
    const value = base[name];
    if (typeof value === 'string') {
      env[name] = value;
    }
  }
  env.HOME = homeDir;
  return env;
}

function keepTail(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maxBytes: number,
): { tail: Buffer<ArrayBufferLike>; truncated: boolean } {
  const joined = Buffer.concat([current, chunk]);
  if (joined.length > maxBytes) {
    return { tail: joined.subarray(joined.length - maxBytes), truncated: true };
  }
  return { tail: joined, truncated: false };
}

function collectTail(
  stream: Readable | null,
  maxBytes: number,
): { text(): string; truncated(): boolean } {
  let tail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let cut = false;
  stream?.on('data', (chunk: Buffer) => {
    const kept = keepTail(tail, chunk, maxBytes);
    tail = kept.tail;
    if (kept.truncated) {
      cut = true;
    }
  });
  return {
    text: () => tail.toString('utf8'),
    truncated: () => cut,
  };
}

// Descendants that call `setsid` (starting their own session or process group)
// are not tracked and escape this process-group kill; a later unit may use a cgroup.
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

function outcomeOfExit(code: number | null): {
  exitCode: number | null;
  outcome: DeployCommandOutcome;
} {
  if (typeof code === 'number') {
    return { exitCode: code, outcome: 'exited' };
  }
  return { exitCode: null, outcome: 'signalled' };
}

function runChild(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  tailBytes: number,
): Promise<DeployCommandResult> {
  return new Promise((resolveResult) => {
    let child: ChildProcess;
    try {
      child = spawn(argv[0] as string, argv.slice(1), {
        cwd,
        env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolveResult({ exitCode: null, outcome: 'spawn-failed', ...NOT_RUN });
      return;
    }
    const out = collectTail(child.stdout, tailBytes);
    const err = collectTail(child.stderr, tailBytes);
    let settled = false;
    let exited: { code: number | null } | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (exitCode: number | null, outcome: DeployCommandOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(limitTimer);
      clearTimeout(graceTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveResult({
        exitCode,
        outcome,
        stdoutTail: out.text(),
        stderrTail: err.text(),
        truncated: out.truncated() || err.truncated(),
      });
    };
    const finish = (): void => {
      if (exited === undefined) {
        return;
      }
      killGroup(child);
      const res = outcomeOfExit(exited.code);
      settle(res.exitCode, res.outcome);
    };
    const limitTimer = setTimeout(() => {
      killGroup(child);
      settle(null, 'timed-out');
    }, timeoutMs);
    child.once('error', () => settle(null, 'spawn-failed'));
    child.once('exit', (code) => {
      exited = { code };
      graceTimer = setTimeout(finish, GRACE_MS);
    });
    child.once('close', finish);
  });
}

/** Builds the command probe of a checked deploy, holding one whole-deploy budget. */
export function createNodeDeployCommandProbe(deps: NodeDeployCommandDeps): DeployCommandProbe {
  if (!(Number.isFinite(deps.budgetMs) && deps.budgetMs > 0 && deps.budgetMs <= MAX_BUDGET_MS)) {
    throw fixedError('invalid command budget');
  }
  if (
    !(
      typeof deps.homeDir === 'string' &&
      !deps.homeDir.includes('\0') &&
      isAbsolute(deps.homeDir) &&
      resolve(deps.homeDir) === deps.homeDir
    )
  ) {
    throw fixedError('invalid home directory');
  }
  const tailBytes = deps.outputTailBytes ?? DEFAULT_TAIL_BYTES;
  if (!(Number.isInteger(tailBytes) && tailBytes >= 1 && tailBytes <= MAX_TAIL_BYTES)) {
    throw fixedError('invalid output tail size');
  }
  const now = deps.now ?? (() => performance.now());
  const deadline = now() + deps.budgetMs;
  return async (argv, cwd) => {
    assertCommandArguments(argv, cwd);
    const remaining = deadline - now();
    if (!(remaining > 0)) {
      return { exitCode: null, outcome: 'budget-exhausted', ...NOT_RUN };
    }
    const rawEnv: unknown = (deps.env ?? (() => process.env))();
    if (rawEnv === null || typeof rawEnv !== 'object') {
      throw fixedError('invalid command environment');
    }
    const childEnv = deployChildEnv(
      rawEnv as Readonly<Record<string, string | undefined>>,
      deps.homeDir,
    );
    return runChild(argv, cwd, childEnv, remaining, tailBytes);
  };
}
