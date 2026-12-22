// The host side of a real lane start: the pinned runner script, the durable record of started jobs, and the one spawn.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LaneLauncherConfig } from './config.js';
import type { LaneLauncherPorts, LaneRunnerExit } from './handlers/lane-launcher.js';
import { childEnv } from './process-group.js';

/**
 * How long the runner script waits for the session to be listed, and how much longer it may take to clean up. Together
 * they stay under the 60 s a caller waits for a start, so its answer arrives in time.
 */
const START_MAX_SECONDS = 40;
const START_GRACE_MS = 10_000;
const MAX_STDOUT_BYTES = 64 * 1024;
const RECORD_DIR = 'fleet-lane-starts';
/** Fixed, so the search path of the agent's service never decides which program names the record's place. */
const GIT_BINARY = '/usr/bin/git';
const GIT_TIMEOUT_MS = 10_000;

export interface LaneStartDeps {
  readonly config: LaneLauncherConfig;
  readonly timeoutMs?: number;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * The git directory of the clone the worktree belongs to: the same for every linked worktree of the clone and every
 * agent on the host, and still there when a worktree is removed.
 */
function cloneGitDirOf(worktree: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(GIT_BINARY, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktree, env: childEnv(process.env), timeout: GIT_TIMEOUT_MS, shell: false }, (error, stdout) => {
      const gitDir = String(stdout).trim();
      if (error !== null || !path.isAbsolute(gitDir)) reject(new Error('no git directory'));
      else resolve(gitDir);
    });
  });
}

/**
 * One file per job in the clone's git directory, created exclusively and flushed with its directory, so the record
 * outlives this process, the host's restart and the worktree, and any agent that would start the job finds it.
 */
async function claimJob(worktree: string, jobId: string): Promise<boolean> {
  const gitDir = await cloneGitDirOf(worktree);
  const directory = path.join(gitDir, RECORD_DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path.join(directory, createHash('sha256').update(jobId).digest('hex')), 'wx', 0o600);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify({ jobId, at: new Date().toISOString() })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
  await syncDirectory(gitDir);
  return true;
}

/** The fixed names of `childEnv`, the home directory, and the runner script's own settings: no other variable reaches it. */
function runnerEnv({ remotePort, authFile }: LaneLauncherConfig): Record<string, string> {
  const home = process.env['HOME'];
  return {
    ...childEnv(process.env),
    ...(home === undefined ? {} : { HOME: home }),
    ...(authFile === undefined ? {} : { OPENCODE_AUTH_FILE: authFile }),
    OCM_REMOTE_PORT: String(remotePort),
    OCM_START_MAX: String(START_MAX_SECONDS),
  };
}

/**
 * Runs the script outside the job's process group: a started session outlives its job on purpose. On a timeout the
 * script alone is asked to stop, and the exit is reported as not known.
 */
function startRunner({ config, timeoutMs }: LaneStartDeps, args: readonly string[], cwd: string): Promise<LaneRunnerExit> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.runnerScript, args, { cwd, env: runnerEnv(config), shell: false, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      child.stdout.destroy();
      child.unref();
      resolve({ exitCode: null, stdout });
    }, timeoutMs ?? START_MAX_SECONDS * 1000 + START_GRACE_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_STDOUT_BYTES);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout });
    });
  });
}

export function createLaneStartPorts(deps: LaneStartDeps): LaneLauncherPorts {
  return {
    scriptVerified: async () =>
      createHash('sha256').update(await readFile(deps.config.runnerScript)).digest('hex') === deps.config.runnerScriptSha256,
    claimJob: (jobId, worktree) => claimJob(worktree, jobId),
    startRunner: (args, cwd) => startRunner(deps, args, cwd),
  };
}
