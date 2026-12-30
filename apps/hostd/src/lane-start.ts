// The host side of a real lane start: the pinned runner script, the durable record of started jobs, and the one spawn.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LaneLauncherConfig } from './config.js';
import type { LaneLauncherPorts, LaneRunnerExit } from './handlers/lane-launcher.js';
import { claimName, createJobClaims, nameExists, type JobClaims } from './job-claims.js';
import { childEnv } from './process-group.js';

/**
 * How long the runner script waits for the session to be listed, and how much longer it may take to clean up. Together
 * they stay under the 60 s a caller waits for a start, so its answer arrives in time.
 */
const START_MAX_SECONDS = 40;
const START_GRACE_MS = 10_000;
const MAX_STDOUT_BYTES = 64 * 1024;
const OLD_RECORD_DIR = 'fleet-lane-starts';
/** Fixed, so the search path of the agent's service never decides which program names the old record's place. */
const GIT_BINARY = '/usr/bin/git';
const GIT_TIMEOUT_MS = 10_000;

export interface LaneStartDeps {
  readonly config: LaneLauncherConfig;
  /** The agent's own state directory, where the record of started jobs lies. */
  readonly stateDir: string;
  readonly timeoutMs?: number;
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
 * Whether an agent before this version recorded the job, in the clone's git directory. Read only, never written. This
 * read, `cloneGitDirOf` and the runbook's line about the old place can go once every host has run this version for more
 * than 30 days, the time a record is kept at least: no job from before can be offered then.
 */
async function recordedInOldPlace(worktree: string, jobId: string): Promise<boolean> {
  return nameExists(path.join(await cloneGitDirOf(worktree), OLD_RECORD_DIR, claimName(jobId)));
}

/**
 * The agent's own record is asked first: it still answers when the worktree or its git directory is gone. The old
 * place is asked before the job is recorded, so a start refused because that place cannot be read leaves no record.
 */
async function claimJob(claims: JobClaims, worktree: string, jobId: string): Promise<boolean> {
  if ((await claims.has(jobId)) || (await recordedInOldPlace(worktree, jobId))) return false;
  return claims.claim(jobId);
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
  const claims = createJobClaims({ stateDir: deps.stateDir });
  return {
    scriptVerified: async () =>
      createHash('sha256').update(await readFile(deps.config.runnerScript)).digest('hex') === deps.config.runnerScriptSha256,
    claimJob: (jobId, worktree) => claimJob(claims, worktree, jobId),
    startRunner: (args, cwd) => startRunner(deps, args, cwd),
  };
}
