import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { AttemptRecord } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
const SCRIPT = `const { readFileSync, appendFileSync, statSync } = require('node:fs');
const { dirname, join } = require('node:path');
const argv = process.argv.slice(2);
const runFolder = dirname(argv[1]);
const sub = argv.includes('--abandon') ? 'abandon' : argv[3];
const modeOf = (name) => statSync(join(runFolder, name)).mode & 0o777;
appendFileSync(join(__dirname, 'calls.log'), JSON.stringify({
  argv,
  sub,
  env: process.env,
  cwd: process.cwd(),
  modes: [modeOf('brief.md'), modeOf('brief-request.json')],
}) + '\\n');
const { out = '', code = 0, holdMs = 0 } = JSON.parse(readFileSync(join(__dirname, 'reply.json'), 'utf8'))[sub] ?? {};
process.stdout.write(out);
if (holdMs === 0) process.exitCode = code;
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

const passes = (): CallRecord[] => calls().filter((call) => call.sub === 'run');

/** The answers the script of the build gives, by subcommand. */
function writeReply(reply: Record<string, { readonly out?: string; readonly code?: number; readonly holdMs?: number }>): void {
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

/** The API of the build, over a fake transport: the readers of the answers are the real ones. */
function makeApi(routes: Routes, asked: string[], onClose: () => void): CanaryApi {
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
  const close = async (): Promise<'done'> => {
    onClose();
    return 'done';
  };
  return { ...buildCalls(ctx, { callMs: 1_000, probeMs: 1_000 }, () => false), close };
}

/** The run, the attempt and the evidence of a passing first round, with the given changes. */
function setRoutes(changes: { readonly run?: object; readonly attempt?: object; readonly review?: string } = {}): void {
  const run = { runId: RUN_ID, state: 'accepting', round: 0, latestAttemptId: ATTEMPT_ID, parked: null, ...changes.run };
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
          verificationReceipts: [{ procedureName: 'node --test', result: 'pass', candidateHeadSha: HEAD }],
          reviewReceipts: [{ kind: 'code-review', result: changes.review ?? 'pass', candidateHeadSha: HEAD }],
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
  closed: number;
  readonly asked: string[];
  readonly opened: CanaryApiOpenInput[];
  readonly spawned: (number | undefined)[];
  readonly killed: number[];
}

let harness: Harness;

/** Runs the canary with the script of the build; every run gets a folder of its own. */
async function run(overrides: Partial<CanaryRunInput> = {}): Promise<CanaryRunResult> {
  const children = new Map<number | undefined, ChildProcess>();
  const deps: CanaryRunDeps = {
    start: (spec) => {
      if (spec.args.includes('run')) harness.now += harness.passMs;
      const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ['ignore', 'pipe', 'ignore'] });
      harness.spawned.push(child.pid);
      children.set(child.pid, child);
      child.stdout.setEncoding('utf8').on('data', spec.onOutput);
      const done = new Promise<CanaryChildResult>((resolve) => {
        child.once('error', () => resolve({ exitCode: null, signal: null }));
        child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
      });
      return { pid: child.pid, done };
    },
    kill: (pid) => {
      harness.killed.push(pid);
      children.get(pid)?.kill('SIGKILL');
    },
    openApi: async (input) => {
      harness.opened.push(input);
      return { ok: true, api: makeApi(harness.routes, harness.asked, () => (harness.closed += 1)) };
    },
    clock: {
      now: () => harness.now,
      wait: async (ms) => {
        harness.now += ms;
      },
    },
  };
  const files = { build: paths.build, configFile: paths.config, installationFile: paths.installation, workDir: paths.work };
  const result = await runReleaseCanary({ ...files, sha: SHA, env: OPERATOR_ENV, deps, ...overrides });
  harness.now += 1_000;
  return result;
}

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
  harness = { routes: new Map(), now: START_TIME, passMs: 0, closed: 0, asked: [], opened: [], spawned: [], killed: [] };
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
    expect(readdirSync(live)).toEqual(['inside']);
    expect(readdirSync(join(live, 'inside'))).toEqual([]);
    expect(existsSync(join(paths.root, 'gone'))).toBe(false);
    expect(harness.opened).toEqual([]);
  });

  it('refuses a run folder that exists already', async () => {
    mkdirSync(join(paths.work, `${SHA}-${STAMP}`));
    expect(await run()).toMatchObject({ result: 'unable', reason: 'state-dir-refused' });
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
    expect(await run()).toEqual({ result: 'pass', reason: null, review: 'pass', sha: SHA, seconds: 0, laneCostUsd: 0.25, runFolder });
    expect(statSync(runFolder).mode & 0o777).toBe(0o700);
    const recorded = calls();
    const conductor = ['--state-dir', join(runFolder, 'state'), 'conductor'];
    expect(recorded.map((call) => call.argv)).toEqual([
      [...conductor, 'start', '--brief-request', join(runFolder, 'brief-request.json'), '--tier', '1'],
      [...conductor, 'run', '--live', '--once', '--max-active-runs', '1'],
    ]);
    expect(recorded[0]).toMatchObject({ cwd: paths.build, modes: [0o600, 0o600] });
    expect(harness.opened).toEqual([
      { build: paths.build, runDir: runFolder, installationFile: paths.installation, baseEnv: OPERATOR_ENV },
    ]);
    expect(harness.closed).toBe(1);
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
    expect(harness.spawned).toHaveLength(1);
    expect(harness.killed).toEqual(harness.spawned);
  });

  it('gives the child only the named variables', async () => {
    const { runFolder } = await run();
    const named = without(OPERATOR_ENV, 'FLEET_API_TOKEN', 'SECRET_THING');
    const env = { ...named, FLEET_INSTALLATION_FILE: paths.installation, GH_CONFIG_DIR: join(runFolder, 'gh-config') };
    expect(calls().map((call) => call.env)).toEqual([env, env]);
    expect(readdirSync(env.GH_CONFIG_DIR)).toEqual([]);
  });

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
    expect(calls().map((call) => call.sub)).toEqual(['start', 'abandon']);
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
