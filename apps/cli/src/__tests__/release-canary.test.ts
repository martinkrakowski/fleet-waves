import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { AttemptRecord } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CanaryApi } from '../release-canary-api.js';
import { buildCalls } from '../release-canary-api-calls.js';
import type { CanaryFetch } from '../release-canary-answer.js';
import {
  MAX_CANARY_CHILD_BYTES,
  runReleaseCanary,
  type CanaryApiOpenInput,
  type CanaryChildResult,
  type CanaryRunDeps,
  type CanaryRunInput,
  type CanaryRunResult,
} from '../release-canary.js';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const HEAD = 'fedcba9876543210fedcba9876543210fedcba98';
const RUN_ID = 'run-01HZZZZZZZZZZZZZZZZZZZZZZZZ';
const ATTEMPT_ID = 'attempt-01HZZZZZZZZZZZZZZZZZZZZZZZ';
const FIX_ATTEMPT_ID = 'attempt-01HZZZZZZZZZZZZZZZZZZZZZZY';
const PROJECT_ID = 'sample-project';
const HOST = 'sample-host';
const STAMP = '20261227t100000';
const START_TIME = Date.parse('2026-12-27T10:00:00.000Z');

const OPERATOR_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/operator',
  TMPDIR: '/tmp/operator',
  OCM_HOST: 'runner-host',
  OCM_REMOTE_PORT: '4711',
  FLEET_WORKTREE_SSH_HOST: 'worktree-host',
  OPENCODE_AUTH_FILE: '/home/operator/auth.json',
  FLEET_API_TOKEN: 'a-secret-that-must-not-travel',
  SECRET_THING: 'another-secret',
};

const CONFIG = {
  version: 1,
  project: {
    projectId: PROJECT_ID,
    displayName: 'Sample Project',
    repository: 'sample-org/sample-project',
    designatedDispatcherHost: HOST,
    policyRevision: 'policy-sample',
    defaultBranch: 'main',
    clone: { path: '/sample/clone', worktreeRoot: '/sample/worktrees' },
  },
  baseCommit: '0123456789abcdef0123456789abcdef01234567',
  seats: {
    firstPass: { id: 'seat-first', tool: 'opencode', model: 'alpha-model', variant: 'fast', agent: 'lane-sample' },
    review: { id: 'seat-review', model: 'beta-model' },
  },
  timeLimitSeconds: 600,
  forbiddenStateDirs: ['/sample/live-state'],
};

/** What the build needs of a project; a registration that lacks a part of it is refused, as the real one does. */
const REGISTERED_PROJECT = {
  projectId: PROJECT_ID,
  displayName: 'Sample Project',
  repository: 'sample-org/sample-project',
  designatedDispatcherHost: HOST,
  policyRevision: 'policy-sample',
  defaultBranch: 'main',
  clones: { [HOST]: CONFIG.project.clone },
  maxConcurrentLanes: 1,
  runnerCapabilities: {},
  allowFreeSeats: false,
  gateProcedures: [],
  defaultAllowedPathPrefixes: ['scripts'],
};
const REGISTERED_ORDER = {
  projectId: PROJECT_ID,
  taskId: 'task-release-canary',
  repository: 'sample-org/sample-project',
  baseCommit: CONFIG.baseCommit,
  policyRevision: 'policy-sample',
  ownedPaths: ['scripts/release-canary/sum.mjs', 'scripts/release-canary/sum.test.mjs'],
  prerequisiteWorkOrderIds: [],
  risk: 'standard',
};

const INSTALLATION = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [{ id: 'implementer', tool: 'opencode', model: 'example/model', roles: ['implementer'], costClass: 'plan-quota' }],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { conductor: { enabled: true } },
  shelf: { provider: 'local' },
  forge: { mode: 'none' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

/** The answer of a start, as the real command line prints it. */
const STARTED = { outcome: 'started', runId: RUN_ID, attemptId: ATTEMPT_ID, hostName: HOST, worktreePath: '/sample/worktrees/a' };

/**
 * The script that stands in for the command line of the build under test; the test of the built command line, next to
 * the API, shows that the real one takes the same arguments and gives the same answers.
 */
const SCRIPT = `const { spawn } = require('node:child_process');
const { readFileSync, appendFileSync, statSync } = require('node:fs');
const { dirname, join } = require('node:path');
const argv = process.argv.slice(2);
const runFolder = dirname(argv[1]);
const seen = readFileSync(join(__dirname, 'calls.log'), 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line))
  .filter((call) => call.argv[1] === argv[1]).map((call) => call.sub);
const named = argv.includes('--abandon') ? 'abandon' : argv[3];
// The pass after an ordered stop is the one that carries it out.
const sub = named === 'run' && seen.includes('stop') ? 'last-pass' : named;
const modeOf = (name) => statSync(join(runFolder, name)).mode & 0o777;
appendFileSync(join(__dirname, 'calls.log'), JSON.stringify({
  argv,
  sub,
  env: process.env,
  cwd: process.cwd(),
  modes: [modeOf('.'), modeOf('brief.md'), modeOf('brief-request.json')],
}) + '\\n');
const replies = [JSON.parse(readFileSync(join(__dirname, 'reply.json'), 'utf8'))[sub] ?? {}].flat();
const live = seen.includes('last-pass') ? [] : [{ runId: '${RUN_ID}', state: 'fixing' }];
const usual = sub === 'status' ? JSON.stringify({ outcome: 'listed', runs: live }) : '';
const count = seen.filter((name) => name === sub).length;
const { out = usual, code = 0, holdMs = 0, signal, helper = false } = replies[Math.min(count, replies.length - 1)];
if (helper) {
  // It stays in the process group of this script and outlives it.
  const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  appendFileSync(join(__dirname, 'helpers.log'), left.pid + '\\n');
  left.unref();
}
process.stdout.write(out);
if (signal !== undefined) process.kill(process.pid, signal);
else if (holdMs === 0) process.exitCode = code;
else setTimeout(() => process.exit(code), holdMs);
`;

interface CallRecord {
  readonly argv: string[];
  readonly sub: string;
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly modes: number[];
}

const paths = { root: '', build: '', dist: '', config: '', installation: '', work: '' };

/** The calls the script of the build recorded. */
function calls(): CallRecord[] {
  const lines = readFileSync(join(paths.dist, 'calls.log'), 'utf8').split('\n');
  return lines.filter((line) => line !== '').map((line) => JSON.parse(line) as CallRecord);
}

const subs = (): string[] => calls().map((call) => call.sub);
const STOP_SUBS = ['status', 'stop', 'last-pass'];
/** The calls that carry the order out, without the ones that end it. */
const steps = (): CallRecord[] => calls().filter((call) => !STOP_SUBS.includes(call.sub));
const passes = (): CallRecord[] => steps().filter((call) => call.sub === 'run');

/** What the script of the build does for one subcommand; `helper` leaves a process of its own behind. */
interface Reply {
  readonly out?: string;
  readonly code?: number;
  readonly holdMs?: number;
  readonly signal?: NodeJS.Signals;
  readonly helper?: boolean;
}

/** The answers the script of the build gives, by subcommand; of a list, one by one, and then the last one again. */
function writeReply(reply: Record<string, Reply | readonly Reply[]>): void {
  writeFileSync(join(paths.dist, 'reply.json'), JSON.stringify(reply));
}

/** The text of a record with one more own key; it is defined, not assigned, so that `__proto__` becomes a key too. */
function textWith(record: object, key: string, value: unknown): string {
  return JSON.stringify(Object.defineProperty({ ...record }, key, { value, enumerable: true }));
}

function without(record: object, ...keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

/** The deadline of the operator's file is a minute here. */
function writeShortConfig(): void {
  writeFileSync(paths.config, JSON.stringify({ ...CONFIG, timeLimitSeconds: 60 }));
}

type Routes = Map<string, unknown>;

/** The end of the API, as its `close` says it. */
type Cleanup = Awaited<ReturnType<CanaryApi['close']>>;

/** The API of the build, over a fake transport: the readers of the answers are the real ones. */
function makeApi(routes: Routes, asked: string[], onClose: () => Cleanup): CanaryApi {
  const fetchFake: CanaryFetch = async (url, init) => {
    const path = new URL(url).pathname;
    asked.push(path);
    const route = routes.get(path);
    const body = init.body === undefined ? undefined : (JSON.parse(init.body) as unknown);
    const result: unknown = typeof route === 'function' ? (route as (body: unknown) => unknown)(body) : route;
    if ((result as { readonly outcome?: string } | undefined)?.outcome === 'rejected') return new Response('{}', { status: 422 });
    const [status, code] = result === undefined ? [404, 'NOT_FOUND'] : [200, 'OK'];
    return new Response(JSON.stringify({ operationId: 'op-1', code, result: result ?? null }), { status });
  };
  const ctx = { baseUrl: 'http://127.0.0.1:1', token: 'a-token', fetch: fetchFake };
  return { ...buildCalls(ctx, { callMs: 1_000, probeMs: 1_000 }, () => false), close: async () => onClose() };
}

const OWN_RECEIPT = { procedureName: 'release canary test', result: 'pass', candidateHeadSha: HEAD };

/** The run, the attempt and the evidence of a passing first round, with the given changes. */
function setRoutes(changes: { readonly run?: object; readonly attempt?: object; readonly review?: string; readonly severities?: readonly string[]; readonly receipts?: object[] } = {}): void {
  const run = { runId: RUN_ID, state: 'accepting', round: 0, latestAttemptId: ATTEMPT_ID, parked: null, ...changes.run };
  const review = changes.review ?? 'pass';
  const findings = (changes.severities ?? (review === 'fail' ? ['major'] : [])).map((severity) => ({ severity }));
  // The fields the reader takes, by the names the record has.
  const collected = {
    state: 'collected',
    sessionId: 'session-1',
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD] },
    usage: { costUsd: 0.25 },
  } satisfies { [K in 'state' | 'sessionId' | 'artifacts' | 'usage']: K extends 'artifacts' | 'usage' ? Partial<AttemptRecord[K]> : AttemptRecord[K] };
  harness.routes = new Map<string, unknown>([
    ['/v1/projects', (body: unknown) => (isDeepStrictEqual(body, REGISTERED_PROJECT) ? { outcome: 'registered' } : { outcome: 'rejected', reason: 'x' })],
    [
      '/v1/work-orders',
      (body: { readonly workOrderId: string; readonly laneId: string }) => {
        const { workOrderId, laneId, ...order } = body;
        const known = isDeepStrictEqual(order, REGISTERED_ORDER) && laneId.endsWith(workOrderId.slice('wo-'.length));
        return known ? { outcome: 'registered', workOrder: { id: workOrderId } } : { outcome: 'refused', reason: 'invalid-request' };
      },
    ],
    [`/v1/projects/${PROJECT_ID}/probe`, { outcome: 'probed', report: { checks: [{ name: 'clone', host: HOST, result: 'pass' }] } }],
    [`/v1/runs/${RUN_ID}`, { outcome: 'listed', run }],
    [`/v1/attempts/${ATTEMPT_ID}`, { outcome: 'found', attempt: { ...collected, ...changes.attempt } }],
    [`/v1/attempts/${FIX_ATTEMPT_ID}`, { outcome: 'found', attempt: { ...collected, state: 'running', artifacts: null } }],
    [
      `/v1/heads/${HEAD}/evidence`,
      {
        outcome: 'found',
        assessment: {
          candidateHeadSha: HEAD,
          verificationReceipts: changes.receipts ?? [OWN_RECEIPT],
          reviewReceipts: [{ kind: 'code-review', result: review, candidateHeadSha: HEAD, findings }],
        },
      },
    ],
  ]);
}

/** What one test sees of its runs; the clock moves only when the driver waits or a pass is said to take time. */
interface Harness {
  routes: Routes;
  now: number;
  passMs: number;
  /** The time that each call takes once the canary ends what it started. */
  stopMs: number;
  isStopping: boolean;
  /** The children that carry the order out; one that is ended at once may not have recorded its call. */
  steps: number;
  closed: number;
  cleanup: Cleanup;
  /** What happens while the API is closed. */
  onClose: () => void;
  /** The limits of a child of the order, in milliseconds, that pass at once; every other one never passes. */
  expired: readonly number[];
  /** What a limit that passes waits for. */
  untilExpired: () => Promise<void>;
  /** The end of a child is never seen, and every limit passes. */
  endless: boolean;
  /** The ends of the children and the closing of the API, in order. */
  readonly order: string[];
  readonly asked: string[];
  readonly opened: CanaryApiOpenInput[];
  readonly spawned: (number | undefined)[];
  readonly killed: number[];
}

let harness: Harness;

/** Runs the canary with the script of the build; every run gets a folder of its own. */
async function run(overrides: Partial<CanaryRunInput> = {}): Promise<CanaryRunResult> {
  const deps: CanaryRunDeps = {
    start: (spec) => {
      harness.isStopping ||= spec.args.includes('status');
      if (harness.isStopping) harness.now += harness.stopMs;
      else harness.steps += 1;
      if (!harness.isStopping && spec.args.includes('run')) harness.now += harness.passMs;
      const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
      harness.spawned.push(child.pid);
      child.stdout.setEncoding('utf8').on('data', spec.onOutput);
      const done = new Promise<CanaryChildResult>((resolve) => {
        child.once('error', () => resolve({ exitCode: null, signal: null }));
        child.once('close', (exitCode, signal) => {
          harness.order.push('ended');
          if (!harness.endless) resolve({ exitCode, signal });
        });
      });
      return { pid: child.pid, done };
    },
    kill: (pid) => {
      harness.killed.push(pid);
      process.kill(-pid, 'SIGKILL');
    },
    openApi: async (input) => {
      harness.opened.push(input);
      return { ok: true, api: makeApi(harness.routes, harness.asked, onClose) };
    },
    clock: {
      now: () => harness.now,
      wait: async (ms, signal) => {
        if (signal === undefined) harness.now += ms;
        else if (harness.endless || (!harness.isStopping && harness.expired.includes(ms))) await harness.untilExpired();
        else await new Promise((resolve) => signal.addEventListener('abort', resolve));
      },
    },
  };
  const onClose = (): Cleanup => {
    harness.closed += 1;
    harness.order.push('closed');
    harness.onClose();
    return harness.cleanup;
  };
  harness.isStopping = false;
  const files = { build: paths.build, configFile: paths.config, installationFile: paths.installation, workDir: paths.work };
  const result = await runReleaseCanary({ ...files, sha: SHA, env: OPERATOR_ENV, deps, ...overrides });
  harness.now += 1_000;
  return result;
}

// Every call is a real child process, and a test with many cases starts some dozens of them.
vi.setConfig({ testTimeout: 90_000 });

beforeEach(() => {
  paths.root = realpathSync(mkdtempSync(join(tmpdir(), 'canary-run-')));
  paths.build = join(paths.root, 'build');
  paths.dist = join(paths.build, 'apps', 'cli', 'dist');
  mkdirSync(paths.dist, { recursive: true });
  writeFileSync(join(paths.dist, 'bin.js'), SCRIPT);
  writeFileSync(join(paths.dist, 'calls.log'), '');
  paths.config = join(paths.root, 'config.json');
  paths.installation = join(paths.root, 'installation.json');
  paths.work = join(paths.root, 'work');
  mkdirSync(paths.work, { mode: 0o700 });
  writeFileSync(paths.config, JSON.stringify(CONFIG));
  writeFileSync(paths.installation, JSON.stringify(INSTALLATION));
  writeReply({ start: { out: `${JSON.stringify(STARTED)}\n` } });
  harness = {
    routes: new Map(),
    now: START_TIME,
    passMs: 0,
    stopMs: 0,
    isStopping: false,
    steps: 0,
    closed: 0,
    cleanup: 'done',
    onClose: () => {},
    expired: [],
    untilExpired: async () => {},
    endless: false,
    order: [],
    asked: [],
    opened: [],
    spawned: [],
    killed: [],
  };
  setRoutes();
});

afterEach(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

describe('the release canary', () => {
  it('starts no child process when a guard refuses', async () => {
    const withoutLimit = without(CONFIG, 'timeLimitSeconds');
    const refused: readonly (readonly [string, string])[] = [
      ['an unknown key', textWith(CONFIG, 'more', 'x')],
      ...['__proto__', 'constructor', 'prototype'].map((key) => [`the key ${key}`, textWith(CONFIG, key, 'x')] as const),
      ['a missing field', JSON.stringify(withoutLimit)],
      ['a null', textWith(withoutLimit, 'timeLimitSeconds', null)],
      ['a wrong type', textWith(withoutLimit, 'timeLimitSeconds', '600')],
      ['text that does not parse', '{not json'],
      ['a list that is not one', JSON.stringify({ ...CONFIG, forbiddenStateDirs: { 0: '/sample/live-state', length: 1 } })],
      ...[{ path: 'sample/clone' }, { path: '/sample/../clone' }, { worktreeRoot: 'worktrees' }, { worktreeRoot: '/sample/./worktrees' }].map(
        (part) =>
          [
            `a folder of the repository that is not a resolved path: ${JSON.stringify(part)}`,
            JSON.stringify({ ...CONFIG, project: { ...CONFIG.project, clone: { ...CONFIG.project.clone, ...part } } }),
          ] as const,
      ),
      ['a file that is too large', JSON.stringify(CONFIG).padEnd(16 * 1024 + 1)],
    ];
    for (const [name, text] of refused) {
      writeFileSync(paths.config, text);
      expect(await run(), name).toMatchObject({ result: 'unable', reason: 'config-invalid' });
    }
    writeFileSync(paths.config, JSON.stringify(CONFIG));
    expect(await run({ sha: '../elsewhere' })).toMatchObject({ result: 'unable', reason: 'config-invalid' });
    // An installation that could open a pull request is refused too.
    const forge = { mode: 'github', owner: 'sample-org', repo: 'sample-project' };
    writeFileSync(paths.installation, JSON.stringify({ ...INSTALLATION, forge }));
    expect(await run()).toMatchObject({ result: 'unable', reason: 'config-invalid' });

    expect(readdirSync(paths.work)).toEqual([]);
    expect(harness.spawned).toEqual([]);
    expect(harness.opened).toEqual([]);
  });

  it('refuses a work directory that is, holds, lies in or links into a forbidden state directory', async () => {
    const live = join(paths.root, 'live');
    mkdirSync(join(live, 'inside'), { recursive: true });
    const link = (name: string, target: string): string => {
      symlinkSync(target, join(paths.root, name));
      return join(paths.root, name);
    };
    const linked = link('link', live);
    const cases: readonly (readonly [string, string, string])[] = [
      // The first run has the first stamp. Neither folder exists, so only the guard can refuse.
      ['a run folder that would hold it', paths.work, join(paths.work, `${SHA}-${STAMP}`, 'live')],
      ['the state directory', live, live],
      ['a folder in it', join(live, 'inside'), live],
      ['a link to it', linked, live],
      ['a new folder behind a link to it', join(linked, 'new', 'work'), live],
      ['a link to a link to it', link('second-link', linked), live],
      ['the state directory named by its link', live, linked],
      ['a link to a place in it that does not exist yet', link('dangling', join(live, 'later')), live],
      ['a state directory behind a link that leads nowhere', paths.work, link('lost', join(paths.root, 'gone'))],
    ];
    for (const [name, workDir, forbidden] of cases) {
      writeFileSync(paths.config, JSON.stringify({ ...CONFIG, forbiddenStateDirs: [forbidden] }));
      expect(await run({ workDir }), name).toMatchObject({ result: 'unable', reason: 'state-dir-refused' });
    }
    expect(readdirSync(paths.work)).toEqual([]);
    expect(readdirSync(live)).toEqual(['inside']);
    expect(readdirSync(join(live, 'inside'))).toEqual([]);
    expect(existsSync(join(paths.root, 'gone'))).toBe(false);
    expect(harness.opened).toEqual([]);
  });

  it('refuses a run folder that exists already', async () => {
    const existing = join(paths.work, `${SHA}-${STAMP}`);
    mkdirSync(existing);
    expect(await run()).toMatchObject({ result: 'unable', reason: 'state-dir-refused', runFolder: null, leftovers: [existing] });
    expect(readdirSync(paths.work)).toHaveLength(1);
    expect(harness.opened).toEqual([]);
  });

  it('fails a build that has no command line', async () => {
    rmSync(join(paths.dist, 'bin.js'));
    expect(await run()).toMatchObject({ result: 'fail', reason: 'build-incomplete', review: 'none', sha: SHA });
    expect(harness.opened).toEqual([]);
    expect(harness.spawned).toEqual([]);
  });

  it('passes when the new build carries the order to a passing review', async () => {
    const runFolder = join(paths.work, `${SHA}-${STAMP}`);
    expect(await run()).toEqual({ result: 'pass', reason: null, review: 'pass', sha: SHA, seconds: 0, laneCostUsd: 0.25, runFolder, leftBehind: [], signalExitCode: null, leftovers: [] });
    const recorded = calls();
    const conductor = ['--state-dir', join(runFolder, 'state'), 'conductor'];
    expect(recorded.map((call) => call.argv)).toEqual([
      [...conductor, 'start', '--brief-request', join(runFolder, 'brief-request.json'), '--tier', '1'],
      [...conductor, 'run', '--live', '--once', '--max-active-runs', '1'],
      [...conductor, 'status', '--live'],
      [...conductor, 'stop', RUN_ID, '--force'],
      [...conductor, 'run', '--live', '--once', '--max-active-runs', '1'],
      [...conductor, 'status', '--live'],
    ]);
    expect(recorded[0]).toMatchObject({ cwd: paths.build, modes: [0o700, 0o600, 0o600] });
    expect(harness.opened).toEqual([
      { build: paths.build, runDir: runFolder, installationFile: paths.installation, baseEnv: recorded[0]?.env },
    ]);
    expect(harness.closed).toBe(1);
    expect(readdirSync(paths.work)).toEqual([basename(runFolder)]);
  });

  it('starts no further pass after a failed review and reports the review of the first attempt', async () => {
    writeShortConfig();
    // The run stays in its first round: only the failed review can stop the driver.
    setRoutes({ review: 'fail' });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'review-failed', review: 'fail' });
    expect(passes()).toHaveLength(1);

    // The pass prepared the fix round and started its session; the fix attempt has no head yet.
    setRoutes({ review: 'fail', run: { state: 'fixing', round: 1, latestAttemptId: FIX_ATTEMPT_ID } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'review-failed', review: 'fail' });
    expect(passes()).toHaveLength(2);
    expect(harness.asked).toContain(`/v1/attempts/${ATTEMPT_ID}`);
    expect(harness.asked).not.toContain(`/v1/attempts/${FIX_ATTEMPT_ID}`);
  });

  it('passes a review that failed with minors only', async () => {
    setRoutes({ review: 'fail', severities: ['minor', 'nit'] });
    expect(await run()).toMatchObject({ result: 'pass', reason: null, review: 'pass' });
  });

  it('fails on a review with a major, whatever its word', async () => {
    writeShortConfig();
    for (const review of ['pass', 'fail']) {
      setRoutes({ review, severities: ['minor', 'major'] });
      expect(await run(), review).toMatchObject({ result: 'fail', reason: 'review-failed', review: 'fail' });
    }
  });

  it('reports the deadline as unable only while the session is still running', async () => {
    writeShortConfig();
    const open = { artifacts: null, usage: null };
    setRoutes({ attempt: { ...open, state: 'running' } });
    expect(await run()).toMatchObject({ result: 'unable', reason: 'time-limit-in-lane', seconds: 60, laneCostUsd: null });
    expect(passes()).toHaveLength(6);
    for (const state of ['ended', 'prepared']) {
      setRoutes({ attempt: { ...open, state } });
      expect(await run(), state).toMatchObject({ result: 'fail', reason: 'time-limit' });
    }
    // The session ends during the last wait before the deadline.
    const deadline = harness.now + 60_000;
    const attempt = { ...open, sessionId: 'session-1' };
    harness.routes.set(`/v1/attempts/${ATTEMPT_ID}`, () => ({
      outcome: 'found',
      attempt: { ...attempt, state: harness.now < deadline ? 'running' : 'ended' },
    }));
    expect(await run()).toMatchObject({ result: 'fail', reason: 'time-limit' });
  });

  it('refuses a pass that ends after the deadline', async () => {
    writeShortConfig();
    harness.passMs = 61_000;
    // The review of the head passed; the deadline is what ended the run.
    expect(await run()).toMatchObject({ result: 'fail', reason: 'time-limit', review: 'pass', seconds: 61 });
    setRoutes({ attempt: { state: 'running', artifacts: null, usage: null } });
    expect(await run()).toMatchObject({ result: 'unable', reason: 'time-limit-in-lane' });
  });

  it('never passes on output it cannot read', async () => {
    const unreadable: readonly (readonly [string, string])[] = [
      ['nothing', ''],
      ['text that does not parse', 'not json at all'],
      ['a null', 'null'],
      ['a list', JSON.stringify([STARTED])],
      ['an answer without an outcome', JSON.stringify(without(STARTED, 'outcome'))],
      ['a null outcome', JSON.stringify({ ...STARTED, outcome: null })],
      ['an outcome of the wrong type', JSON.stringify({ ...STARTED, outcome: 7 })],
      ['an array-like id', JSON.stringify({ ...STARTED, runId: { 0: RUN_ID, length: 1 } })],
      ['a start without its ids', JSON.stringify({ outcome: 'started' })],
      ...['__proto__', 'constructor', 'prototype'].flatMap((key) => [
        [`the key ${key}`, textWith(STARTED, key, { x: 1 })] as const,
        [`the key ${key} in an unknown field`, JSON.stringify(STARTED).replace('{', `{"more":{"${key}":1},`)] as const,
      ]),
    ];
    for (const [name, out] of unreadable) {
      writeReply({ start: { out } });
      expect(await run(), name).toMatchObject({ result: 'fail', reason: 'facts-missing' });
    }
    expect(passes()).toEqual([]);
  });

  it('ends a child that writes more than the limit and reads no answer of it', async () => {
    // What fits within the limit reads as a good answer. The child holds on, so that only the driver ends it early.
    writeReply({ start: { out: `${JSON.stringify(STARTED)}${'\n'.repeat(MAX_CANARY_CHILD_BYTES)}`, holdMs: 60_000 } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'facts-missing' });
    expect(steps()).toHaveLength(1);
    expect([...new Set(harness.killed)]).toEqual(harness.spawned);
  });

  it('gives the child only the named variables, and folders of the run for what it writes', async () => {
    // A failed review keeps the run folder.
    setRoutes({ review: 'fail' });
    const runFolder = (await run()).runFolder ?? '';
    const env = {
      ...without(OPERATOR_ENV, 'FLEET_API_TOKEN', 'SECRET_THING'),
      TMPDIR: join(runFolder, 'tmp'),
      FLEET_INSTALLATION_FILE: paths.installation,
      GH_CONFIG_DIR: join(runFolder, 'gh-config'),
      FLEET_GATE_JOBS_DIR: join(runFolder, 'gate-jobs'),
    };
    expect(new Set(subs())).toEqual(new Set(['start', 'run', 'status', 'stop', 'last-pass']));
    for (const call of calls()) expect(call.env, call.sub).toEqual(env);
    expect(readdirSync(env.GH_CONFIG_DIR)).toEqual([]);
    expect(statSync(env.TMPDIR).mode & 0o777).toBe(0o700);
  });

  it('fails a pass that breaks, whatever the API says and however late it is', async () => {
    writeShortConfig();
    const start = { out: JSON.stringify(STARTED) };
    const broken: readonly (readonly [string, Reply, readonly number[], number])[] = [
      ['a nonzero exit', { code: 1 }, [], 0],
      ['a signal', { signal: 'SIGTERM' }, [], 0],
      ['no end within its limit', { holdMs: 60_000 }, [300_000], 0],
      ['a nonzero exit after the deadline', { code: 1 }, [], 61_000],
    ];
    for (const [name, pass, expired, passMs] of broken) {
      writeReply({ start, run: pass });
      Object.assign(harness, { expired, passMs });
      expect(await run(), name).toMatchObject({ result: 'fail', reason: 'pass-failed', review: 'pass' });
    }
    expect(harness.steps).toBe(2 * broken.length);
  });

  it('takes a start that broke for no start, and goes on only when the child has ended', async () => {
    const out = JSON.stringify(STARTED);
    const broken: readonly (readonly [string, Reply, readonly number[]])[] = [
      ['a nonzero exit', { out, code: 1 }, []],
      ['a signal', { out, signal: 'SIGTERM' }, []],
      ['no end within its limit', { out, holdMs: 60_000 }, [120_000]],
    ];
    for (const [name, start, expired] of broken) {
      writeReply({ start });
      harness.expired = expired;
      harness.order.length = 0;
      expect(await run(), name).toMatchObject({ result: 'fail', reason: 'facts-missing' });
      expect(harness.order.slice(0, 2), name).toEqual(['ended', 'closed']);
    }
    expect(harness.steps).toBe(broken.length);
    // Such a start may have made a run all the same, so the state folder is asked and its run is stopped.
    expect(calls().filter((call) => call.sub === 'stop').map((call) => call.argv[4])).toEqual(broken.map(() => RUN_ID));
  });

  it('does not wait without a limit for a child whose end is never seen', async () => {
    harness.endless = true;
    writeReply({ start: { holdMs: 60_000 } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'facts-missing', leftBehind: ['runs-unknown'] });
    expect(harness.killed).toEqual(harness.spawned);
    expect(harness.closed).toBe(1);
  });

  it('ends what a child leaves in its process group, after a normal end and after its limit', async () => {
    const isGone = (pid: string): boolean => /^(Z.*)?$/.test(spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout.trim());
    const helpers = (): string[] => readFileSync(join(paths.dist, 'helpers.log'), 'utf8').trim().split('\n');
    const start = { out: JSON.stringify(STARTED), helper: true };
    writeReply({ start, run: { helper: true } });
    expect(await run()).toMatchObject({ result: 'pass' });
    expect(helpers()).toHaveLength(2);
    // The limit of the pass comes once its helper runs.
    writeReply({ start, run: { helper: true, holdMs: 60_000 } });
    harness.expired = [300_000];
    harness.untilExpired = () => vi.waitFor(() => expect(helpers()).toHaveLength(4), { timeout: 30_000 });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'pass-failed' });
    await vi.waitFor(() => expect(helpers().filter((pid) => !isGone(pid))).toEqual([]), { timeout: 30_000 });
  }, 90_000);

  it('keeps the folder of every run, after a pass too, and reports the ones that earlier runs left', async () => {
    writeFileSync(join(paths.work, 'notes.txt'), '');
    setRoutes({ review: 'fail' });
    const failed = await run();
    expect(failed).toMatchObject({ result: 'fail', runFolder: join(paths.work, `${SHA}-${STAMP}`), leftovers: [] });
    setRoutes();
    const passed = await run();
    expect(passed).toMatchObject({ result: 'pass', leftovers: [failed.runFolder] });
    // Earlier folders are information only: the next run passes all the same.
    const next = await run();
    expect(next).toMatchObject({ result: 'pass', leftovers: [failed.runFolder, passed.runFolder] });
    const folders = [failed, passed, next].map(({ runFolder }) => runFolder ?? '');
    expect(readdirSync(paths.work).map((name) => join(paths.work, name)).sort()).toEqual([...folders, join(paths.work, 'notes.txt')].sort());
    for (const folder of folders) expect(existsSync(join(folder, 'brief-request.json')), folder).toBe(true);
    // An API that is not seen to end is no pass.
    harness.cleanup = 'incomplete';
    expect(await run()).toMatchObject({ result: 'fail', reason: 'stop-unconfirmed', leftBehind: ['api'] });
  });

  it('counts only a receipt of the check of the order at the collected head as its gate', async () => {
    const parked = { state: 'parked', parked: { reason: 'step-refused' } };
    const cases: readonly (readonly [string, object[], string])[] = [
      ['another check', [{ ...OWN_RECEIPT, procedureName: 'another check' }], 'facts-missing'],
      ['another head', [{ ...OWN_RECEIPT, candidateHeadSha: CONFIG.baseCommit }], 'facts-missing'],
      ['no receipt', [], 'facts-missing'],
      ['an unknown result of its own beside a pass', [{ ...OWN_RECEIPT, result: 'unknown' }, { ...OWN_RECEIPT, procedureName: 'x' }], 'facts-missing'],
      ...['skipped', 'unknown', 'a word of a newer build'].map(
        (result): [string, object[], string] => [result, [OWN_RECEIPT, { ...OWN_RECEIPT, procedureName: 'x', result }], 'facts-missing'],
      ),
      ['a failure of another check', [OWN_RECEIPT, { ...OWN_RECEIPT, procedureName: 'x', result: 'fail' }], 'gate-failed'],
    ];
    for (const [name, receipts, reason] of cases) {
      setRoutes({ run: parked, receipts });
      expect(await run(), name).toMatchObject({ result: 'fail', reason, review: 'pass' });
    }
  });

  it('does not pass an attempt with more than one commit', async () => {
    setRoutes({ attempt: { artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD, CONFIG.baseCommit] } } });
    expect(await run()).toMatchObject({ result: 'unable', reason: 'lane-output-wrong', review: 'pass' });
  });

  it('stops the run whose fix round the last pass started, before it answers', async () => {
    setRoutes({ review: 'fail', run: { state: 'fixing', round: 1, latestAttemptId: FIX_ATTEMPT_ID } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'review-failed', leftBehind: [] });
    expect(subs()).toEqual(['start', 'run', 'status', 'stop', 'last-pass', 'status']);
    // The API has ended before the stop begins, which does not need it.
    expect(harness.order.indexOf('closed')).toBe(2);
  });

  it('does not pass when a signal comes during the clean-up of a good run, and takes its handlers off again', async () => {
    const names = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
    const before = names.map((name) => process.listenerCount(name));
    harness.onClose = () => void process.emit('SIGHUP');
    expect(await run()).toMatchObject({ result: 'unable', reason: 'interrupted', review: 'pass', leftBehind: [], signalExitCode: 129 });
    expect(names.map((name) => process.listenerCount(name))).toEqual(before);
  });

  it('orders a refused stop again and lets no pass run before the order is taken', async () => {
    writeReply({ start: { out: JSON.stringify(STARTED) }, stop: [{ code: 1 }, { code: 1 }, {}] });
    expect(await run()).toMatchObject({ result: 'pass', leftBehind: [] });
    const refused = ['status', 'stop'];
    expect(subs()).toEqual(['start', 'run', ...refused, ...refused, 'status', 'stop', 'last-pass', 'status']);
  });

  it('is never healthy and names what may still run when the stop is not confirmed in time', async () => {
    const start = { out: JSON.stringify(STARTED) };
    const listed = (runs: unknown): Reply => ({ out: JSON.stringify({ outcome: 'listed', runs }) });
    const live = listed([{ runId: RUN_ID, state: 'parked' }]);
    const named = [`run:${RUN_ID}`];
    const cases: readonly (readonly [string, Record<string, Reply | readonly Reply[]>, readonly string[]])[] = [
      ['a run that goes on', { status: live }, named],
      ['a stop that is always refused', { stop: { code: 1 } }, named],
      ['a state that can no longer be read', { status: [live, { code: 1 }] }, named],
      ['a state that cannot be read', { status: { ...listed([]), code: 1 } }, ['runs-unknown']],
      ['no list', { status: { out: JSON.stringify({ outcome: 'listed' }) } }, ['runs-unknown']],
      ['another outcome', { status: { out: JSON.stringify({ outcome: 'refused', runs: [] }) } }, ['runs-unknown']],
      ['a list that is not one', { status: listed({ length: 0 }) }, ['runs-unknown']],
      ['an id that is an option', { status: listed([{ runId: '--all' }]) }, ['runs-unknown']],
    ];
    harness.stopMs = 60_000;
    for (const [name, replies, leftBehind] of cases) {
      writeReply({ start, ...replies });
      const answer = await run();
      expect(answer, name).toMatchObject({ result: 'fail', reason: 'stop-unconfirmed', review: 'pass', leftBehind });
      expect(answer.runFolder, name).not.toBeNull();
      // Eight minutes, and the calls of the try that began before they were over.
      expect(answer.seconds, name).toBeLessThanOrEqual(480 + 3 * 60);
    }
  }, 90_000);

  it('ignores an unknown key in the answer of the child', async () => {
    writeReply({ start: { out: textWith(STARTED, 'aNewField', 'from a newer build') } });
    expect(await run()).toMatchObject({ result: 'pass', review: 'pass' });
  });

  it('reads an attempt whose commits are not an array as a missing fact', async () => {
    const artifacts = { headCommit: HEAD, commitsSinceBase: { 0: HEAD, length: 1 } };
    // The run is parked, so the driver stops after the first pass.
    setRoutes({ run: { state: 'parked', parked: { reason: 'gate-red' } }, attempt: { artifacts } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'facts-missing', laneCostUsd: null });
  });

  it('abandons a start that did not finish and refuses it', async () => {
    // The reason of a real start can be a long text.
    const answer = { outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'brief', reason: 'r'.repeat(2_000) };
    writeReply({ start: { out: JSON.stringify(answer), code: 1 } });
    expect(await run()).toMatchObject({ result: 'fail', reason: 'start-refused' });
    expect(steps().map((call) => call.sub)).toEqual(['start', 'abandon']);
    expect(calls()[1]?.argv.slice(2)).toEqual(['conductor', 'start', '--abandon', '--run-id', RUN_ID, '--attempt-id', ATTEMPT_ID]);
  });

  it('starts nothing when the registration is refused, cannot be read or the host does not answer', async () => {
    const probe = (result: string, host: string | null): object => ({ outcome: 'probed', report: { checks: [{ name: 'clone', host, result }] } });
    const cases: readonly (readonly [string, unknown, string, string])[] = [
      ['/v1/projects', { outcome: 'rejected', reason: 'x' }, 'fail', 'registration-refused'],
      ['/v1/work-orders', { outcome: 'refused', reason: 'invalid-request' }, 'fail', 'registration-refused'],
      ['/v1/work-orders', { outcome: 'registered' }, 'fail', 'api-error'],
      [`/v1/projects/${PROJECT_ID}/probe`, probe('fail', HOST), 'unable', 'host-unreachable'],
      [`/v1/projects/${PROJECT_ID}/probe`, probe('unknown', HOST), 'fail', 'facts-missing'],
      [`/v1/projects/${PROJECT_ID}/probe`, probe('pass', null), 'fail', 'facts-missing'],
    ];
    for (const [path, answer, result, reason] of cases) {
      setRoutes();
      harness.routes.set(path, answer);
      expect(await run(), `${path} ${reason}`).toMatchObject({ result, reason });
    }
    expect(harness.spawned).toEqual([]);
    expect(harness.closed).toBe(cases.length);
  });
});
