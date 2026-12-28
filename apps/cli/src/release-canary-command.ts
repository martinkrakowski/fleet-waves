/**
 * The `release canary` subcommand: it carries one fixed test order through a build and says whether the build did it.
 * A release that has its answer already gets the stored one, and no child starts. The handler gives the document and
 * never ends the process: after a signal too the caller prints it first and exits with its code only then. A usage
 * error names the option and never its value.
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { CliUsageError, type CommandHandler, type Payload } from './commands/payload.js';
import { openCanaryApi, type CanaryApiDeps } from './release-canary-api.js';
import { readStoredResult, recordCanaryProcess, reusedDocument, settleResult } from './release-canary-result.js';
import { runReleaseCanary, type CanaryChildResult, type CanaryRunDeps } from './release-canary.js';

const MAX_PATH_BYTES = 4096;
const SHA = /^[0-9a-f]{40}$/;
/** The options with a value, by payload key, as the operator writes them. */
const VALUE_OPTIONS = {
  build: '--build <dir>',
  sha: '--sha <40 lowercase hex>',
  config: '--config <file>',
  installation: '--installation <file>',
  workDir: '--work-dir <dir>',
} as const;

interface CanaryOptions extends Readonly<Record<keyof typeof VALUE_OPTIONS, string>> {
  /** Whether the canary runs although a stored result could answer. */
  readonly again: boolean;
}

function readPath(payload: Payload, key: keyof typeof VALUE_OPTIONS): string {
  const value = payload[key];
  const isPath =
    typeof value === 'string' && value !== '' && !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES;
  if (!isPath) throw new CliUsageError(`release canary requires ${VALUE_OPTIONS[key]}`);
  return resolve(value);
}

function readAgain(value: unknown): boolean {
  if (value === undefined || value === false || value === 'false') return false;
  if (value === true || value === 'true') return true;
  throw new CliUsageError('--again takes no value');
}

/** The one place where the options are read from the command line. */
function readOptions(payload: Payload): CanaryOptions {
  for (const key of Object.keys(payload)) {
    if (key === 'again' || Object.hasOwn(VALUE_OPTIONS, key)) continue;
    // A name from `--json` can be any text; only one that looks like an option is repeated.
    const name = /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(key) ? `: --${key}` : '';
    throw new CliUsageError(`Unknown release canary option${name}`);
  }
  const { sha } = payload;
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new CliUsageError(`release canary requires ${VALUE_OPTIONS.sha}`);
  return {
    sha,
    build: readPath(payload, 'build'),
    config: readPath(payload, 'config'),
    installation: readPath(payload, 'installation'),
    workDir: readPath(payload, 'workDir'),
    again: readAgain(payload['again']),
  };
}

/** Starts one child of the build in a process group of its own and hands its output over as it comes. */
const startChild: CanaryRunDeps['start'] = ({ command, args, cwd, env, onOutput }) => {
  const child = spawn(command, [...args], { cwd, env: { ...env }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  child.stdout.setEncoding('utf8').on('data', onOutput);
  const done = new Promise<CanaryChildResult>((settle) => {
    child.once('error', () => settle({ exitCode: null, signal: null }));
    child.once('close', (exitCode, signal) => settle({ exitCode, signal }));
  });
  return { pid: child.pid, done };
};

/** The starter of the API of one run folder. The process is noted there before anything is waited for. */
function apiStarter(runDir: string): CanaryApiDeps['start'] {
  return ({ command, args, cwd, env }) => {
    const child = spawn(command, [...args], { cwd, env: { ...env }, stdio: 'ignore', detached: true });
    const exited = new Promise<void>((settle) => {
      child.once('error', () => settle());
      child.once('exit', () => settle());
    });
    if (child.pid !== undefined) recordCanaryProcess(runDir, 'api', child.pid);
    return { handle: child, exited };
  };
}

const RUN_PARTS: CanaryRunDeps = {
  start: startChild,
  kill: (pid) => void process.kill(-pid, 'SIGKILL'),
  openApi: (input) => {
    recordCanaryProcess(input.runDir, 'canary', process.pid);
    const deps: CanaryApiDeps = { fetch: (url, init) => fetch(url, init), start: apiStarter(input.runDir) };
    return openCanaryApi({ ...input, deps });
  },
  clock: {
    now: () => Date.now(),
    // An abort settles the wait like its end does.
    wait: (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
  },
};

export interface ReleaseCanaryDeps {
  readonly run: typeof runReleaseCanary;
}

export function releaseCanaryHandler({ run }: ReleaseCanaryDeps = { run: runReleaseCanary }): CommandHandler {
  return async (payload) => {
    const { build, sha, config, installation, workDir, again } = readOptions(payload);
    const previous = readStoredResult(workDir, sha);
    const reused = again ? null : reusedDocument(previous);
    if (reused !== null) return reused;
    const paths = { build, configFile: config, installationFile: installation, workDir };
    return settleResult(await run({ ...paths, sha, env: process.env, deps: RUN_PARTS }), previous);
  };
}
