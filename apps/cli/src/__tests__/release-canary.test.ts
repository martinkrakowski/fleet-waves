import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CanaryApi, OpenCanaryApiResult } from '../release-canary-api.js';
import { buildCalls } from '../release-canary-api-calls.js';
import type { CanaryFetch } from '../release-canary-answer.js';
import {
  MAX_CANARY_CHILD_BYTES,
  runReleaseCanary,
  type CanaryApiOpenInput,
  type CanaryChildHandle,
  type CanaryChildResult,
  type CanaryChildSpec,
  type CanaryClock,
  type CanaryRunDeps,
  type CanaryRunInput,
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

const OPERATOR_ENV: Record<string, string | undefined> = {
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
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { conductor: { enabled: true } },
  shelf: { provider: 'local' },
  forge: { mode: 'none' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

/** The script that stands in for the command line of the build under test. */
const SCRIPT = `const { readFileSync, appendFileSync, statSync } = require('node:fs');
const { dirname, join } = require('node:path');
const argv = process.argv.slice(2);
const reply = JSON.parse(readFileSync(join(__dirname, 'reply.json'), 'utf8'));
const stateAt = argv.indexOf('--state-dir');
const stateDir = stateAt === -1 ? '' : argv[stateAt + 1];
const runFolder = stateDir === '' ? '' : dirname(stateDir);
const conductorAt = argv.indexOf('conductor');
const sub = argv.includes('--abandon') ? 'abandon' : (conductorAt === -1 ? '' : argv[conductorAt + 1]);
const modeOf = (name) => {
  try { return statSync(join(runFolder, name)).mode & 0o777; } catch { return null; }
};
appendFileSync(join(__dirname, 'calls.log'), JSON.stringify({
  script: process.argv[1],
  argv,
  sub,
  env: Object.keys(process.env).sort(),
  installation: process.env.FLEET_INSTALLATION_FILE,
  gh: process.env.GH_CONFIG_DIR,
  cwd: process.cwd(),
  briefMode: modeOf('brief.md'),
  requestMode: modeOf('brief-request.json'),
}) + '\\n');
const answer = reply[sub];
if (answer === undefined) { process.exit(0); }
process.stdout.write(answer.out === undefined ? '' : answer.out);
if (answer.holdMs === undefined) { process.exit(answer.code === undefined ? 0 : answer.code); }
else { setTimeout(() => process.exit(answer.code === undefined ? 0 : answer.code), answer.holdMs); }
`;

interface CallRecord {
  readonly script: string;
  readonly argv: string[];
  readonly sub: string;
  readonly env: string[];
  readonly installation: string | undefined;
  readonly gh: string | undefined;
  readonly cwd: string;
  readonly briefMode: number | null;
  readonly requestMode: number | null;
}

const paths = { root: '', build: '', dist: '', config: '', installation: '', work: '' };

/** The calls the script of the build recorded. */
function calls(): CallRecord[] {
  const text = readFileSync(join(paths.dist, 'calls.log'), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as CallRecord);
}

/** The answers the script of the build gives, by subcommand. */
function writeReply(
  reply: Record<string, { readonly out?: string; readonly code?: number; readonly holdMs?: number }>,
): void {
  writeFileSync(join(paths.dist, 'reply.json'), JSON.stringify(reply));
}

/** The operator's file of the test order with an own key of the given name. */
function configTextWith(key: string, value: unknown): string {
  const config = JSON.parse(JSON.stringify(CONFIG)) as Record<string, unknown>;
  // Defined, not assigned: `__proto__` must become a key of the text.
  Object.defineProperty(config, key, { value, enumerable: true, configurable: true, writable: true });
  return JSON.stringify(config);
}

/** The operator's file of the test order without the given key. */
function configTextWithout(key: string): string {
  const config = JSON.parse(JSON.stringify(CONFIG)) as Record<string, unknown>;
  delete config[key];
  return JSON.stringify(config);
}

/** The answer of a start with an own key of the given name. */
function answerTextWith(key: string, value: unknown): string {
  const answer: Record<string, unknown> = { outcome: 'started', runId: RUN_ID, attemptId: ATTEMPT_ID };
  Object.defineProperty(answer, key, { value, enumerable: true, configurable: true, writable: true });
  return JSON.stringify(answer);
}

/** The operator's file of the test order, with the given changes. */
function writeConfig(overrides: Record<string, unknown> = {}, drop: readonly string[] = []): void {
  const config = JSON.parse(JSON.stringify(CONFIG)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(config, key, { value, enumerable: true, configurable: true, writable: true });
  }
  for (const key of drop) delete config[key];
  writeFileSync(paths.config, JSON.stringify(config));
}

/** The clock of the test: it moves only when the driver waits. */
function makeClock(): { readonly clock: CanaryClock; readonly advance: (ms: number) => void } {
  let current = START_TIME;
  return {
    clock: {
      now: () => current,
      wait: async (ms: number) => {
        current += ms;
      },
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface ApiFixture {
  readonly api: CanaryApi;
  readonly closed: () => boolean;
  readonly asked: () => string[];
}

/** The API of the build, over a fake transport: the readers of the answers are the real ones. */
function makeApi(routes: Map<string, unknown>): ApiFixture {
  const asked: string[] = [];
  let closed = false;
  const fetchFake: CanaryFetch = async (url, init) => {
    const path = new URL(url).pathname;
    asked.push(path);
    const route = routes.get(path);
    if (route === undefined) {
      return new Response(JSON.stringify({ operationId: 'op-1', code: 'NOT_FOUND', result: null }), { status: 404 });
    }
    const body = init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>);
    const result = typeof route === 'function' ? (route as (body: unknown) => unknown)(body) : route;
    return new Response(JSON.stringify({ operationId: 'op-1', code: 'OK', result }), { status: 200 });
  };
  const ctx = { baseUrl: 'http://127.0.0.1:1', token: 'a-token', fetch: fetchFake };
  const calls = buildCalls(ctx, { callMs: 1_000, probeMs: 1_000 }, () => false);
  const api: CanaryApi = {
    ...calls,
    close: async () => {
      closed = true;
      return 'done';
    },
  };
  return { api, closed: () => closed, asked: () => asked };
}

/** The run of the API: the state, the attempt and the evidence of a passing first round. */
function passingRoutes(overrides: {
  readonly run?: Record<string, unknown>;
  readonly attempt?: Record<string, unknown>;
  readonly review?: string;
}): Map<string, unknown> {
  const run = {
    runId: RUN_ID,
    state: 'accepting',
    round: 0,
    latestAttemptId: ATTEMPT_ID,
    parked: null,
    ...overrides.run,
  };
  const attempt = {
    state: 'collected',
    sessionId: 'session-1',
    artifacts: { headCommit: HEAD, commitsSinceBase: ['a-commit'] },
    usage: { costUsd: 0.25 },
    ...overrides.attempt,
  };
  return new Map<string, unknown>([
    ['/v1/projects', { outcome: 'registered' }],
    [`/v1/projects/${PROJECT_ID}/probe`, { outcome: 'probed', report: { checks: [{ name: 'clone', host: HOST, result: 'pass' }] } }],
    // The work order answers with the id that was asked for: the stamp of the run names it.
    ['/v1/work-orders', (body: unknown) => ({ outcome: 'registered', workOrder: { id: (body as { workOrderId: string }).workOrderId } })],
    [`/v1/runs/${RUN_ID}`, { outcome: 'listed', run }],
    [`/v1/attempts/${ATTEMPT_ID}`, { outcome: 'found', attempt }],
    [`/v1/attempts/${FIX_ATTEMPT_ID}`, { outcome: 'found', attempt: { ...attempt, state: 'running', artifacts: null } }],
    [`/v1/heads/${HEAD}/evidence`, {
      outcome: 'found',
      assessment: {
        candidateHeadSha: HEAD,
        verificationReceipts: [{ procedureName: 'node --test', result: 'pass', candidateHeadSha: HEAD }],
        reviewReceipts: [{ kind: 'code-review', result: overrides.review ?? 'pass', candidateHeadSha: HEAD }],
      },
    }],
  ]);
}

interface Harness {
  readonly input: (overrides?: Partial<CanaryRunInput>) => CanaryRunInput;
  readonly deps: CanaryRunDeps;
  readonly opened: () => CanaryApiOpenInput[];
  /** The process ids of the children the build started, in order. */
  readonly spawned: () => number[];
  /** The process ids of the children the run ended. */
  readonly killed: () => number[];
  /** Moves the clock when the build starts its pass, so that a pass can end after the deadline. */
  readonly passDelay: (ms: number) => void;
  /** Moves the clock, so that the next run gets a folder of its own. */
  readonly advance: (ms: number) => void;
}

let routes: Map<string, unknown> = new Map();
let apiFixture: ApiFixture = makeApi(new Map());

/** The deps of the test: the real script of the build, a fake API and a clock that moves on a wait. */
function makeDeps(): Harness {
  const { clock, advance } = makeClock();
  const opened: CanaryApiOpenInput[] = [];
  const spawned: number[] = [];
  const killed: number[] = [];
  const children = new Map<number, ChildProcess>();
  let passDelayMs = 0;
  const deps: CanaryRunDeps = {
    start: (spec: CanaryChildSpec): CanaryChildHandle => {
      // The clock of the test moves only when the driver waits; the pass of the build may move it too.
      if (spec.args.includes('run')) advance(passDelayMs);
      const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: ['ignore', 'pipe', 'ignore'] });
      if (child.pid !== undefined) {
        spawned.push(child.pid);
        children.set(child.pid, child);
      }
      const done = new Promise<CanaryChildResult>((resolve) => {
        child.stdout.setEncoding('utf8');
        // The output is handed over as it comes; the run keeps it within its own limit.
        child.stdout.on('data', (chunk: string) => {
          spec.onOutput(chunk);
        });
        child.once('error', () => resolve({ exitCode: null, signal: null }));
        child.once('close', (code, signal) => resolve({ exitCode: code, signal }));
      });
      return { pid: child.pid, done };
    },
    kill: (pid: number) => {
      killed.push(pid);
      children.get(pid)?.kill('SIGKILL');
    },
    openApi: async (input: CanaryApiOpenInput): Promise<OpenCanaryApiResult> => {
      opened.push(input);
      return { ok: true, api: apiFixture.api };
    },
    clock,
  };
  return {
    deps,
    opened: () => opened,
    spawned: () => spawned,
    killed: () => killed,
    passDelay: (ms: number) => {
      passDelayMs = ms;
    },
    advance,
    input: (overrides: Partial<CanaryRunInput> = {}): CanaryRunInput => ({
      build: paths.build,
      sha: SHA,
      configFile: paths.config,
      installationFile: paths.installation,
      workDir: paths.work,
      env: OPERATOR_ENV,
      deps,
      ...overrides,
    }),
  };
}

let harness: Harness;

beforeEach(() => {
  paths.root = mkdtempSync(join(tmpdir(), 'canary-run-'));
  paths.build = join(paths.root, 'build');
  paths.dist = join(paths.build, 'apps', 'cli', 'dist');
  mkdirSync(paths.dist, { recursive: true });
  writeFileSync(join(paths.dist, 'bin.js'), SCRIPT);
  writeFileSync(join(paths.dist, 'calls.log'), '');
  paths.config = join(paths.root, 'config.json');
  paths.installation = join(paths.root, 'installation.json');
  paths.work = join(paths.root, 'work');
  mkdirSync(paths.work, { mode: 0o700 });
  writeConfig();
  writeFileSync(paths.installation, JSON.stringify(INSTALLATION));
  writeReply({ start: { out: JSON.stringify({ outcome: 'started', runId: RUN_ID, attemptId: ATTEMPT_ID }) }, run: { out: '' } });
  routes = passingRoutes({});
  apiFixture = makeApi(routes);
  harness = makeDeps();
});

afterEach(() => {
  rmSync(paths.root, { recursive: true, force: true });
});

describe('the release canary', () => {
  it('starts no child process when a guard refuses', async () => {
    const refused: readonly (readonly [string, string])[] = [
      ['an unknown key', configTextWith('more', 'x')],
      ['a reserved key', configTextWith('__proto__', 'x')],
      ['another reserved key', configTextWith('constructor', 'x')],
      ['a missing field', configTextWithout('timeLimitSeconds')],
      ['text that does not parse', '{not json'],
      ['a list that is not one', configTextWith('forbiddenStateDirs', { 0: '/sample/live-state', length: 1 })],
      ['a file that is too large', `${JSON.stringify(CONFIG)} ${'x'.repeat(16 * 1024)}`],
    ];
    for (const [name, text] of refused) {
      writeFileSync(paths.config, text);
      const result = await runReleaseCanary(harness.input());
      expect(result.result, name).toBe('unable');
      expect(result.reason, name).toBe('config-invalid');
      harness.advance(1_000);
    }

    // The state directory of the operator may not hold the run folder.
    writeConfig({ forbiddenStateDirs: [paths.work] });
    const refusedState = await runReleaseCanary(harness.input());
    expect(refusedState.result).toBe('unable');
    expect(refusedState.reason).toBe('state-dir-refused');

    expect(calls()).toEqual([]);
    expect(harness.opened()).toEqual([]);
  });

  it('refuses a work directory that links into a forbidden state directory', async () => {
    const liveState = join(paths.root, 'live-state');
    const linkedWork = join(paths.root, 'work-link');
    mkdirSync(liveState, { mode: 0o700 });
    symlinkSync(liveState, linkedWork);
    writeConfig({ forbiddenStateDirs: [liveState] });
    const result = await runReleaseCanary(harness.input({ workDir: linkedWork }));
    expect(result.result).toBe('unable');
    expect(result.reason).toBe('state-dir-refused');
    expect(existsSync(join(liveState, `${SHA}-${STAMP}`))).toBe(false);
    expect(calls()).toEqual([]);
    expect(harness.opened()).toEqual([]);
  });

  it('fails a build that has no command line', async () => {
    rmSync(join(paths.dist, 'bin.js'));
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('build-incomplete');
    expect(result.review).toBe('none');
    expect(result.sha).toBe(SHA);
    expect(calls()).toEqual([]);
    expect(harness.opened()).toEqual([]);
  });

  it('passes when the new build carries the order to a passing review', async () => {
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('pass');
    expect(result.reason).toBeNull();
    expect(result.review).toBe('pass');
    expect(result.sha).toBe(SHA);
    expect(result.laneCostUsd).toBe(0.25);
    expect(result.seconds).toBe(0);
    expect(result.runFolder).toBe(join(paths.work, `${SHA}-${STAMP}`));

    // The folder of the run is private and holds the two files of the order.
    expect(statSync(result.runFolder).mode & 0o777).toBe(0o700);
    const recorded = calls();
    expect(recorded.map((call) => call.sub)).toEqual(['start', 'run']);
    expect(recorded[0]?.script).toBe(join(paths.build, 'apps', 'cli', 'dist', 'bin.js'));
    expect(recorded[0]?.argv).toEqual([
      '--state-dir',
      join(result.runFolder, 'state'),
      'conductor',
      'start',
      '--brief-request',
      join(result.runFolder, 'brief-request.json'),
      '--tier',
      '1',
    ]);
    expect(recorded[1]?.argv).toEqual([
      '--state-dir',
      join(result.runFolder, 'state'),
      'conductor',
      'run',
      '--live',
      '--once',
      '--max-active-runs',
      '1',
    ]);
    expect(recorded[0]?.cwd).toBe(paths.build);
    expect(recorded[0]?.briefMode).toBe(0o600);
    expect(recorded[0]?.requestMode).toBe(0o600);
    expect(apiFixture.closed()).toBe(true);
  });

  it('starts no further pass after a failed review and reports the review of the first attempt', async () => {
    writeConfig({ timeLimitSeconds: 60 });

    // The run stays in its first round: only the failed review can stop the driver.
    routes = passingRoutes({ review: 'fail' });
    apiFixture = makeApi(routes);
    const first = await runReleaseCanary(harness.input());
    expect(first.result).toBe('fail');
    expect(first.reason).toBe('review-failed');
    expect(first.review).toBe('fail');
    expect(calls().filter((call) => call.sub === 'run')).toHaveLength(1);

    harness.advance(1_000);
    // The pass prepared the fix round and started its session; the fix attempt has no head yet.
    routes = passingRoutes({
      review: 'fail',
      run: { state: 'fixing', round: 1, latestAttemptId: FIX_ATTEMPT_ID },
    });
    apiFixture = makeApi(routes);
    const second = await runReleaseCanary(harness.input());
    expect(second.result).toBe('fail');
    expect(second.reason).toBe('review-failed');
    expect(second.review).toBe('fail');

    // The attempt of the start answer is the one that is read, never the latest one.
    const asked = apiFixture.asked();
    expect(asked).toContain(`/v1/attempts/${ATTEMPT_ID}`);
    expect(asked).not.toContain(`/v1/attempts/${FIX_ATTEMPT_ID}`);
  });

  it('reports the deadline as unable only while the session is still running', async () => {
    writeConfig({ timeLimitSeconds: 60 });
    routes = passingRoutes({ attempt: { state: 'running', artifacts: null, usage: null } });
    apiFixture = makeApi(routes);
    const running = await runReleaseCanary(harness.input());
    expect(running.result).toBe('unable');
    expect(running.reason).toBe('time-limit-in-lane');
    expect(running.seconds).toBe(60);
    expect(running.laneCostUsd).toBeNull();

    harness.advance(1_000);
    routes = passingRoutes({ attempt: { state: 'ended', artifacts: null, usage: null } });
    apiFixture = makeApi(routes);
    const ended = await runReleaseCanary(harness.input());
    expect(ended.result).toBe('fail');
    expect(ended.reason).toBe('time-limit');
  });

  it('refuses a pass that ends after the deadline', async () => {
    writeConfig({ timeLimitSeconds: 60 });
    // The pass of the build ends after the deadline of the operator's file.
    harness.passDelay(61_000);
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('time-limit');
    // The review of the head passed; the deadline is what ended the run.
    expect(result.review).toBe('pass');
    expect(result.seconds).toBe(61);

    harness.advance(1_000);
    routes = passingRoutes({ attempt: { state: 'running', artifacts: null, usage: null } });
    apiFixture = makeApi(routes);
    const running = await runReleaseCanary(harness.input());
    expect(running.result).toBe('unable');
    expect(running.reason).toBe('time-limit-in-lane');
  });

  it('never passes on output it cannot read', async () => {
    const unreadable: readonly (readonly [string, string, number | undefined])[] = [
      ['text that does not parse', 'not json at all', undefined],
      ['an answer without an outcome', JSON.stringify({ runId: RUN_ID, attemptId: ATTEMPT_ID }), undefined],
      ['a null outcome', JSON.stringify({ outcome: null, runId: RUN_ID, attemptId: ATTEMPT_ID }), undefined],
      ['an outcome of the wrong type', JSON.stringify({ outcome: 7, runId: RUN_ID, attemptId: ATTEMPT_ID }), undefined],
      ['a reserved key', answerTextWith('__proto__', { x: 1 }), undefined],
      // The child holds the answer, so that the whole mebibyte reaches the run.
      ['more than a mebibyte', answerTextWith('extra', 'x'.repeat(1024 * 1024)), 2_000],
    ];
    for (const [name, out, holdMs] of unreadable) {
      writeReply({ start: { out, holdMs }, run: { out: '' } });
      const result = await runReleaseCanary(harness.input());
      expect(result.result, name).not.toBe('pass');
      expect(result.reason, name).toBe('facts-missing');
      expect(calls().filter((call) => call.sub === 'run'), name).toEqual([]);
      harness.advance(1_000);
    }
  });

  it('ends a child that writes more than the limit and reads no answer of it', async () => {
    // The start child of the build streams more than the limit of the output and ends by itself later.
    writeReply({ start: { out: 'x'.repeat(MAX_CANARY_CHILD_BYTES + 4096), holdMs: 2_000 }, run: { out: '' } });
    const result = await runReleaseCanary(harness.input());
    expect(result.result).not.toBe('pass');
    expect(result.reason).toBe('facts-missing');
    // The child was ended by its process id while it streamed, before its answer was read.
    const started = harness.spawned();
    expect(started).toHaveLength(1);
    expect(harness.killed()).toEqual([started[0]]);
    // No pass of the build was started after an answer that could not be read.
    expect(calls().filter((call) => call.sub === 'run')).toEqual([]);
  });

  it('gives the child only the named variables', async () => {
    const result = await runReleaseCanary(harness.input());
    const recorded = calls();
    expect(recorded.map((call) => call.sub)).toEqual(['start', 'run']);
    for (const call of recorded) {
      expect(call.env).toEqual([
        'FLEET_INSTALLATION_FILE',
        'FLEET_WORKTREE_SSH_HOST',
        'GH_CONFIG_DIR',
        'HOME',
        'OCM_HOST',
        'OCM_REMOTE_PORT',
        'OPENCODE_AUTH_FILE',
        'PATH',
        'TMPDIR',
      ]);
      expect(call.env).not.toContain('FLEET_API_TOKEN');
      expect(call.env).not.toContain('SECRET_THING');
    }
    expect(recorded[0]?.installation).toBe(paths.installation);
    expect(recorded[0]?.gh).toBe(join(result.runFolder, 'gh-config'));
    expect(result.runFolder).not.toBe('');
  });

  it('ignores an unknown key in the answer of the child', async () => {
    writeReply({
      start: { out: JSON.stringify({ outcome: 'started', runId: RUN_ID, attemptId: ATTEMPT_ID, aNewField: 'from a newer build' }) },
      run: { out: '' },
    });
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('pass');
    expect(result.review).toBe('pass');
  });

  it('reads an attempt whose commits are not an array as a missing fact', async () => {
    // The run is parked, so the driver stops after the first pass.
    routes.set(`/v1/runs/${RUN_ID}`, {
      outcome: 'listed',
      run: { runId: RUN_ID, state: 'parked', round: 0, latestAttemptId: ATTEMPT_ID, parked: { reason: 'step-refused' } },
    });
    routes.set(`/v1/attempts/${ATTEMPT_ID}`, {
      outcome: 'found',
      attempt: {
        state: 'collected',
        sessionId: 'session-1',
        artifacts: { headCommit: HEAD, commitsSinceBase: { 0: 'a-commit', length: 1 } },
        usage: { costUsd: 0.25 },
      },
    });
    apiFixture = makeApi(routes);
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('facts-missing');
    expect(result.laneCostUsd).toBeNull();
  });

  it('abandons a start that did not finish and refuses it', async () => {
    writeReply({
      start: { out: JSON.stringify({ outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'brief', reason: 'brief-rejected' }), code: 1 },
      abandon: { out: '' },
      run: { out: '' },
    });
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('start-refused');
    const recorded = calls();
    expect(recorded.map((call) => call.sub)).toEqual(['start', 'abandon']);
    expect(recorded[1]?.argv).toEqual([
      '--state-dir',
      join(result.runFolder, 'state'),
      'conductor',
      'start',
      '--abandon',
      '--run-id',
      RUN_ID,
      '--attempt-id',
      ATTEMPT_ID,
    ]);
  });

  it('reports a registration that was refused as a failure of the build', async () => {
    routes.set('/v1/projects', { outcome: 'registered' });
    routes.set('/v1/work-orders', { outcome: 'not-registered' });
    apiFixture = makeApi(routes);
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('registration-refused');
    expect(calls()).toEqual([]);
  });

  it('reports a host that did not answer its checks as outside the build', async () => {
    routes.set(`/v1/projects/${PROJECT_ID}/probe`, {
      outcome: 'probed',
      report: { checks: [{ name: 'clone', host: HOST, result: 'fail' }] },
    });
    apiFixture = makeApi(routes);
    const result = await runReleaseCanary(harness.input());
    expect(result.result).toBe('unable');
    expect(result.reason).toBe('host-unreachable');
    expect(calls()).toEqual([]);
  });

  it('keeps the run folder of the build away from the live state directory', async () => {
    const result = await runReleaseCanary(harness.input());
    expect(result.runFolder.startsWith(paths.work)).toBe(true);
    expect(result.runFolder).not.toContain('/sample/live-state');
    const opened = harness.opened();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.runDir).toBe(result.runFolder);
    expect(opened[0]?.installationFile).toBe(paths.installation);
    expect(opened[0]?.baseEnv).toBe(OPERATOR_ENV);
  });
});
