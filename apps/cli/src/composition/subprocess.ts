import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import type { CommandExecutorPort, GhInvocationResult } from '@fleet/work-execution';
import { AS_RECORDED_GIT_ENV_VARS, isSafeSshHost, noteForgeCall, sshHostOf } from '@fleet/work-execution';
import { GH_BINARY_CANDIDATES, resolveGhBinary } from '../gh-binary.js';
import { SSH_BINARY_CANDIDATES, resolveSshBinary } from '../ssh-binary.js';

/** Single-quote one argument for the remote POSIX shell. */
function posixQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Replace the argument following one flag when the operator supplied an
 * override. A blank or absent override leaves the reviewed argument alone, so
 * the default invocation is unchanged.
 */
function replaceArgumentAfter(
  args: readonly string[],
  flag: string,
  override: string | undefined,
): readonly string[] {
  if (override === undefined || override === '') return args;
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return args;
  const replaced = [...args];
  replaced[index + 1] = override;
  return replaced;
}

/**
 * Operator overrides for the reviewed GitHub CLI argument array. The fleet
 * still chooses which command runs; only the human-readable title, body and
 * merge cleanup come from the operator's own environment, never from a lane.
 */
function applyGhEnvironmentOverrides(args: readonly string[]): readonly string[] {
  if (args[0] === 'pr' && args[1] === 'create') {
    const withTitle = replaceArgumentAfter(args, '--title', process.env.FLEET_PR_TITLE?.trim());
    return replaceArgumentAfter(withTitle, '--body', process.env.FLEET_PR_BODY?.trim());
  }
  if (args[0] === 'pr' && args[1] === 'merge' && process.env.FLEET_PR_DELETE_BRANCH === '1') {
    return [...args, '--delete-branch'];
  }
  return args;
}

/** Whether `path` is an executable regular file (S4036: absolute gh and ssh only). */
function isExecutableRegularFile(path: string): boolean {
  try {
    const stats = statSync(path);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Normal one-call timeout for a `gh` subprocess; the subprocess is killed on expiry. */
const GH_SUBPROCESS_TIMEOUT_MS = 30_000;

/** A full page of open pull requests is far larger than the default process buffer of 1 MiB. */
const GH_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/**
 * Build the child environment for a GitHub CLI subprocess. When `env` sets
 * `GH_CONFIG_DIR`, ambient token credentials (which gh prefers over hosts.yml)
 * are stripped so the configured identity authenticates the child.
 */
export function buildGhChildEnvironment(
  ambient: NodeJS.ProcessEnv = process.env,
  env?: Record<string, string>,
): NodeJS.ProcessEnv | undefined {
  if (env === undefined) {
    return undefined;
  }
  const child: NodeJS.ProcessEnv = { ...ambient, ...env };
  if ('GH_CONFIG_DIR' in env) {
    delete child.GH_TOKEN;
    delete child.GITHUB_TOKEN;
    delete child.GH_ENTERPRISE_TOKEN;
    delete child.GITHUB_ENTERPRISE_TOKEN;
  }
  return child;
}

/**
 * Run the reviewed GitHub CLI subprocess for the forge adapter. The binary is
 * resolved from fixed absolute locations (S4036), never through PATH; when
 * none is found the invocation rejects so the adapter reports the forge as
 * unreadable (fail closed, as a missing binary does today). A completed
 * invocation resolves with its exit code and captured output; a spawn failure
 * rejects so the adapter reports the outcome as ambiguous for reconciliation
 * instead of guessing. `env` (when provided) is merged over the inherited
 * environment, with ambient tokens stripped when `GH_CONFIG_DIR` is set; the
 * value is never logged. A timeout that kills the subprocess also rejects: an
 * expired write may have reached the forge, so the adapters report it ambiguous,
 * never as proof of success. The started command is counted for the conductor
 * pass (a no-op outside one); the count changes no command, no result and no
 * decision.
 */
export function runGhSubprocess(
  args: readonly string[],
  candidates: readonly string[] = GH_BINARY_CANDIDATES,
  env?: Record<string, string>,
  timeoutMs?: number,
): Promise<GhInvocationResult> {
  const ghBinary = resolveGhBinary(candidates, isExecutableRegularFile);
  if (ghBinary === undefined) {
    return Promise.reject(new Error('gh not found in fixed locations'));
  }
  const executionOptions: {
    encoding: 'utf8';
    env?: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeout?: number;
  } = { encoding: 'utf8', maxBuffer: GH_MAX_OUTPUT_BYTES, timeout: timeoutMs ?? GH_SUBPROCESS_TIMEOUT_MS };
  const childEnv = buildGhChildEnvironment(process.env, env);
  if (childEnv !== undefined) {
    executionOptions.env = childEnv;
  }
  return new Promise((resolve, reject) => {
    // Counted here, where the program is known and the command is about to
    // start: a missing program counts nothing, and a command that fails or
    // runs out of time counts once.
    noteForgeCall();
    execFile(ghBinary, [...applyGhEnvironmentOverrides(args)], executionOptions, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      const code = (error as { code?: number | string }).code;
      if (typeof code === 'number') {
        resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      reject(error);
    });
  });
}

/**
 * Read the live HEAD commit of a directory with `git rev-parse`. A spawn
 * failure (missing binary, unreadable worktree) rejects so the forge adapter
 * reports the outcome as ambiguous for reconciliation instead of guessing.
 * When the worktree lives on another host, the same read-only rev-parse runs
 * over the reviewed ssh alias instead.
 *
 * H9b2: this signature is the legacy path only. An attempt recorded on a
 * named host decides local-versus-ssh from the recorded transport (see the
 * forge wiring below); the `existsSync(worktreePath)` heuristic here is kept
 * exactly for legacy records and is no longer part of the recorded-host
 * decision.
 */
export function readGitHead(worktreePath: string, sshHost?: string): Promise<string> {
  if (sshHost !== undefined && !existsSync(worktreePath)) {
    return readGitHeadOverSsh(worktreePath, sshHost);
  }
  return readGitHeadLocally(worktreePath);
}

/**
 * Read HEAD through the reviewed ssh alias (a worktree on another host). The
 * login shell parses only `sh -c` plus one single-quoted string; the remote
 * argv is `['sh', '-c', <twice-quoted command line>], the twin of
 * `posixQuote` and `sshArgvFor` in
 * packages/work-execution/src/infrastructure/adapters/SshExecutor.adapter.ts.
 * The remote programs must stay PATH executables, not login-shell functions
 * or builtins specific to the login shell: the login shell starts first and
 * `sh` inherits only its exported environment. fish and csh are not
 * supported, before or after this change.
 */
export function readGitHeadOverSsh(
  worktreePath: string,
  sshHost: string,
  sshCandidates: readonly string[] = SSH_BINARY_CANDIDATES,
): Promise<string> {
  if (!isSafeSshHost(sshHost)) {
    return Promise.reject(new Error(`Refusing to read HEAD over SSH: unsafe host '${sshHost}'`));
  }
  if (worktreePath === '' || worktreePath.includes('\0')) {
    return Promise.reject(new Error('Refusing to read HEAD over SSH: unusable worktree path'));
  }
  const sshBinary = resolveSshBinary(sshCandidates, isExecutableRegularFile);
  if (sshBinary === undefined) {
    return Promise.reject(new Error('Refusing to read HEAD over SSH: ssh not found in fixed locations'));
  }
  const words = ['git', '-C', worktreePath, 'rev-parse', 'HEAD'];
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    sshHost,
    '--',
    'sh',
    '-c',
    posixQuote(words.map(posixQuote).join(' ')),
  ];
  return new Promise((resolve, reject) => {
    execFile(sshBinary, args, { encoding: 'utf8', timeout: 60_000 }, (error, stdout) => {
      if (error === null) {
        resolve(String(stdout).trim());
        return;
      }
      reject(error);
    });
  });
}

/** Read HEAD locally (the worktree lives on this host). */
export function readGitHeadLocally(worktreePath: string): Promise<string> {
  return runGitCommand(['-C', worktreePath, 'rev-parse', 'HEAD']);
}

/** How a HEAD read reaches the worktree: over an ssh alias, or locally. */
export type RecordedHeadRoute =
  | { readonly route: 'ssh'; readonly alias: string }
  | { readonly route: 'local' };

/**
 * H9b2: the recorded transport decides local-versus-remote git reads. The
 * executor resolved for the recorded host carries the decision — an
 * `SshExecutor` reads through its alias, a local executor reads locally.
 * The legacy `existsSync(worktreePath)` heuristic is no longer part of this
 * decision.
 */
export function headRouteForExecutor(executor: CommandExecutorPort): RecordedHeadRoute {
  const alias = sshHostOf(executor);
  return alias !== undefined ? { route: 'ssh', alias } : { route: 'local' };
}

/** Bound for one git command, which may fetch or push over the network. */
const GIT_COMMAND_TIMEOUT_MS = 120_000;

/** The ssh command git uses when the environment names none. */
const GIT_NON_INTERACTIVE_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=15';

/** Every commit is read as it was recorded. The command may fetch or push, so its protocols stay as they are. */
const RECORDED_OBJECTS_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  AS_RECORDED_GIT_ENV_VARS.map((setting) => {
    const cut = setting.indexOf('=');
    return [setting.slice(0, cut), setting.slice(cut + 1)];
  }),
);

/**
 * Run one local git command, resolving with stdout or rejecting on failure.
 * The command is bounded by a timeout and never prompts: terminal prompts are
 * off, and ssh runs in batch mode unless `GIT_SSH_COMMAND` is already set.
 */
export function runGitCommand(
  args: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly sshCommand?: string;
  } = {},
): Promise<string> {
  const base = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base, ...RECORDED_OBJECTS_ENV, GIT_TERMINAL_PROMPT: '0' };
  if (base.GIT_SSH_COMMAND === undefined) {
    env.GIT_SSH_COMMAND = options.sshCommand ?? GIT_NON_INTERACTIVE_SSH_COMMAND;
  }
  const timeout = options.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile('git', [...args], { encoding: 'utf8', timeout, env }, (error, stdout) => {
      if (error === null) {
        resolve(String(stdout).trim());
        return;
      }
      reject(error);
    });
  });
}
