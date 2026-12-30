/**
 * Runs the lanes of a guarded agy host as jobs with a process scope of their
 * own, when the operator host asks for it with `FLEET_DETACHED_AGY_LANES=1`
 * and the state directory is durable.
 *
 * Only the switch decides whether a start makes a job. The folder
 * `<state dir>/agy-jobs` decides something else: once it exists, the runners
 * are wrapped also with the switch off, so that a job which is still open is
 * read and stopped as a job, and never taken for a finished run. Inside a job
 * the switch is not set, so its start goes to the inner runner and a job never
 * starts a job.
 *
 * The hostile input of this unit is the environment, read by name: any value
 * of the switch but the text `1` means off, and a name that is not listed
 * never reaches a job. The config root and binary names are also checked for
 * shape before they are copied, so an unusable path never reaches a job. All
 * are plain answers, never a named error.
 */
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FleetInstallationModel } from '@fleet/installation';
import {
  AGY_GUARD_TIMEOUT_MS,
  AGY_RUN_TIMEOUT_MARGIN_SECONDS,
  DetachedAgyRunner,
  LocalExecutor,
  readAgyLaneJob,
  requestAgyLaneJobStop,
  startAgyLaneJob,
  type CommandExecutorPort,
  type DetachedAgyLaneJobsOptions,
  type DetachedAgyRunnerOptions,
  type ExecutionRunnerPort,
} from '@fleet/work-execution';

type Environment = Readonly<Record<string, string | undefined>>;

/** Whether starts run as jobs: only for the exact text `1`. The one place that reads the switch. */
export function detachedAgyLanesOf(env: Environment): boolean {
  return env.FLEET_DETACHED_AGY_LANES === '1';
}

/**
 * What a job inherits from the environment, by name: the host basics, the two
 * variables `systemd-run --user` finds the user's service manager with, the
 * installation file and the runner settings. No credential and not the switch.
 */
export const AGY_JOB_ENV_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'FLEET_INSTALLATION_FILE',
  'FLEET_CONFIG_ROOT',
  'FLEET_AGY_RUN_BIN',
  'AGY_BIN',
  'FLEET_RUNNER_AGENT',
  'FLEET_RUNNER_MODEL',
  'FLEET_RUNNER_VARIANT',
  'FLEET_WORKTREE_SSH_HOST',
  'FLEET_OCM_RUN_BIN',
  'OCM_HOST',
  'OCM_REMOTE_PORT',
];

/** The longest path a job environment value may carry. */
const MAX_JOB_PATH_CHARACTERS = 4096;
/** A bare executable name: no path separator, whitespace, shell syntax or control character. */
const AGY_BIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined || code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isUsableJobPath(value: string): boolean {
  return value.startsWith('/')
    && value.length <= MAX_JOB_PATH_CHARACTERS
    && !hasControlCharacter(value)
    && !value.split('/').includes('..');
}

/** Whether a listed value may reach a job: empty is copied as unset, and paths must have a usable shape. */
function isUsableJobValue(name: string, value: string): boolean {
  if (value === '') return true;
  if (name === 'FLEET_CONFIG_ROOT') return isUsableJobPath(value);
  if (name === 'AGY_BIN') return isUsableJobPath(value) || AGY_BIN_NAME.test(value);
  return true;
}

/** The environment of a job: the listed names that are set with a usable value, and nothing else. */
export function agyJobEnvironmentOf(env: Environment): Record<string, string> {
  return Object.fromEntries(
    AGY_JOB_ENV_NAMES.flatMap((name) => {
      const value = env[name];
      return value === undefined || !isUsableJobValue(name, value) ? [] : [[name, value]];
    }),
  );
}

/** The time limit of one guard check. */
const GUARD_CHECK_SECONDS = AGY_GUARD_TIMEOUT_MS / 1000;
/** Time for copying the worktree out and the edits back. */
const COPY_SECONDS = 60;
/** What a stop waits beyond the settle time, one guard check and the copies. */
const STOP_MARGIN_SECONDS = 10;

/**
 * What a lane leaves of the attempt's time limit for the end of its job: the
 * margin a run may take past its own limit, the settle time, the last guard
 * check and the copies. The caller's deadline stays the attempt's own limit.
 */
function reserveSecondsOf(settleSeconds: number): number {
  return AGY_RUN_TIMEOUT_MARGIN_SECONDS + settleSeconds + GUARD_CHECK_SECONDS + COPY_SECONDS;
}

/** Whether the folder is there; one that cannot be checked counts as present. */
function mayExist(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export interface AgyLaneJobsInput {
  readonly hosts: FleetInstallationModel['hosts'] | undefined;
  readonly stateDir: string | undefined;
  readonly env: Environment;
  readonly resolveAttempt: NonNullable<DetachedAgyRunnerOptions['resolveAttempt']>;
  /** Runs the job scripts on this host; a local executor by default. */
  readonly executor?: CommandExecutorPort;
  /** The CLI a job runs; this build's own by default. */
  readonly cliArgv?: readonly string[];
  /** What gives a job its own process scope; the job helper's default when absent. */
  readonly launcherArgv?: readonly string[];
}

type WrapRunner<Inner> = (hostName: string, inner: Inner) => ExecutionRunnerPort | null;

/**
 * Puts the job runner around whatever `wrap` answers for a host that declares
 * a guard. Without a durable state directory, and with the switch off while no
 * job folder exists, `wrap` itself is handed back. That one check for the
 * folder is all this reads from the disk while composing.
 */
export function withAgyLaneJobs<Inner>(wrap: WrapRunner<Inner>, input: AgyLaneJobsInput): WrapRunner<Inner> {
  if (input.stateDir === undefined || input.stateDir.trim() === '') {
    return wrap;
  }
  const stateDir = resolve(input.stateDir);
  const root = join(stateDir, 'agy-jobs');
  const startsJobs = detachedAgyLanesOf(input.env);
  if (!startsJobs && !mayExist(root)) {
    return wrap;
  }
  const executor = input.executor ?? new LocalExecutor();
  const options: DetachedAgyLaneJobsOptions = {
    root,
    cliArgv: [
      ...(input.cliArgv ?? [process.execPath, fileURLToPath(new URL('../bin.js', import.meta.url))]),
      '--state-dir',
      stateDir,
    ],
    env: agyJobEnvironmentOf(input.env),
    ...(input.launcherArgv === undefined ? {} : { launcherArgv: input.launcherArgv }),
    sshBin: '/usr/bin/ssh',
    sshUserConfig: join(input.env.HOME || homedir(), '.ssh', 'config'),
    sshSystemConfig: '/etc/ssh/ssh_config',
  };
  const jobs: DetachedAgyRunnerOptions['jobs'] = {
    startAgyLaneJob: (start) => startAgyLaneJob(executor, options, start),
    readAgyLaneJob: (job) => readAgyLaneJob(executor, options, job),
    requestAgyLaneJobStop: (job) => requestAgyLaneJobStop(executor, options, job),
  };
  return (hostName, inner) => {
    const wrapped = wrap(hostName, inner);
    const runner = input.hosts?.[hostName]?.runner;
    if (wrapped === null || runner?.kind !== 'agy' || runner.guard === undefined) {
      return wrapped;
    }
    const settleSeconds = runner.guard.settleSeconds ?? 0;
    return new DetachedAgyRunner({
      inner: wrapped,
      hostName,
      jobs,
      startsJobs,
      reserveSeconds: reserveSecondsOf(settleSeconds),
      stopWaitSeconds: settleSeconds + GUARD_CHECK_SECONDS + COPY_SECONDS + STOP_MARGIN_SECONDS,
      resolveAttempt: input.resolveAttempt,
    });
  };
}
