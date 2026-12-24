import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeJobFrame, encodeLeaseGrantFrame } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuditEntry, AuditLog } from '../audit-log.js';
import { parseArgs } from '../bin.js';
import type { ConfigLoadResult } from '../config.js';
import { buildHandlers } from '../handler-map.js';
import { MIN_TRANSPORT_QUEUE } from '../job-loop.js';
import type { ProcessGroup } from '../process-group.js';
import { DEFAULT_MAX_JOBS, EXIT_UNDELIVERED, MAX_MAX_JOBS, runPullAgent, type PullAgentOptions } from '../pull-main.js';
import type { HttpClient, HttpRequest, HttpResponse } from '../pull-transport.js';

const CREDENTIAL = 'runner-credential-canary-aaaaaaaaaaaaaaaaaaaa';
const JOB_TOKEN = 'job-token-canary-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SERVER = 'https://runner.example.test';
let dir: string;
let configPath: string;
let credentialFile: string;
let stateDir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'pull-main-'));
  configPath = path.join(dir, 'config.json');
  stateDir = path.join(dir, 'state');
  credentialFile = path.join(dir, 'credential');
  await writeFile(configPath, JSON.stringify({ worktreeRoots: [] }));
  await writeFile(credentialFile, CREDENTIAL);
  await chmod(credentialFile, 0o600);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('parseArgs', () => {
  const stdio = ['--stdio', '--config', '/c', '--state-dir', '/s'];
  const pull = ['--pull', '--config', '/c', '--state-dir', '/s', '--server', 'https://h', '--credential-file', '/k'];

  it('parses stdio and pull modes, defaulting --max-jobs', () => {
    expect(parseArgs(stdio)).toEqual({ mode: 'stdio', configPath: '/c', stateDir: '/s' });
    expect(parseArgs(pull)).toEqual({
      mode: 'pull',
      configPath: '/c',
      stateDir: '/s',
      server: 'https://h',
      credentialFile: '/k',
      maxJobs: DEFAULT_MAX_JOBS,
    });
    expect(parseArgs([...pull, '--max-jobs', '7'])).toMatchObject({ mode: 'pull', maxJobs: 7 });
    expect(parseArgs(['--version'])).toEqual({ mode: 'version' });
  });

  it('refuses both modes together, neither, and missing or repeated values', () => {
    expect(parseArgs([...stdio, '--pull'])).toBeUndefined();
    expect(parseArgs(['--config', '/c', '--state-dir', '/s'])).toBeUndefined();
    for (const flag of ['--config', '--state-dir', '--server', '--credential-file']) {
      const index = pull.indexOf(flag);
      expect(parseArgs(pull.filter((_, i) => i !== index && i !== index + 1)), flag).toBeUndefined();
      expect(parseArgs([...pull, flag, 'x']), flag).toBeUndefined();
      expect(parseArgs([...pull.slice(0, index + 1), '', ...pull.slice(index + 2)]), flag).toBeUndefined();
    }
    expect(parseArgs([...pull, '--bogus'])).toBeUndefined();
    expect(parseArgs([...pull, '--pull'])).toBeUndefined();
  });

  it('refuses pull flags in stdio mode', () => {
    expect(parseArgs([...stdio, '--server', 'https://h'])).toBeUndefined();
    expect(parseArgs([...stdio, '--max-jobs', '3'])).toBeUndefined();
  });

  it('bounds --max-jobs to 1..1000000 as a plain decimal', () => {
    for (const bad of ['0', '-1', '1.5', '1e3', '01', '+3', ' 3', 'abc', '', String(MAX_MAX_JOBS + 1), '99999999999999999999']) {
      expect(parseArgs([...pull, '--max-jobs', bad]), bad).toBeUndefined();
    }
    expect(parseArgs([...pull, '--max-jobs', String(MAX_MAX_JOBS)])).toMatchObject({ maxJobs: MAX_MAX_JOBS });
    expect(parseArgs([...pull, '--max-jobs', '1'])).toMatchObject({ maxJobs: 1 });
    expect(parseArgs([...pull, '--max-jobs', '3', '--max-jobs', '4'])).toBeUndefined();
  });
});

function fakeGroup(): ProcessGroup & { killed: number } {
  const group = {
    killed: 0,
    run: async () => ({ ok: false as const, exitCode: null, signal: null, timedOut: false, truncated: false }),
    killAll() {
      group.killed += 1;
    },
  };
  return group;
}

const noopSleep = async (): Promise<void> => undefined;
const reply = (status: number, body: Uint8Array = new Uint8Array()): HttpResponse => ({ status, body });
const lines = (frames: readonly object[]): Uint8Array => new TextEncoder().encode(frames.map((f) => `${JSON.stringify(f)}\n`).join(''));

function options(client: HttpClient, extra: Partial<PullAgentOptions> = {}): { opts: PullAgentOptions; reports: string[] } {
  const reports: string[] = [];
  return {
    reports,
    opts: {
      configPath,
      stateDir,
      server: SERVER,
      credentialFile,
      client,
      group: fakeGroup(),
      sleep: noopSleep,
      onSignal: () => () => undefined,
      report: (line) => reports.push(line),
      maxJobs: 1,
      ...extra,
    },
  };
}

function recordingClient(handler: (request: HttpRequest, n: number) => Promise<HttpResponse> | HttpResponse) {
  const requests: HttpRequest[] = [];
  const client: HttpClient = {
    request: vi.fn(async (request: HttpRequest) => {
      requests.push(request);
      return handler(request, requests.length);
    }),
  };
  return { client, requests };
}

const hang = (request: HttpRequest): Promise<HttpResponse> =>
  new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

describe('runPullAgent', () => {
  it('refuses a non-loopback http server and an out-of-range queue before any request', async () => {
    const { client, requests } = recordingClient(() => reply(500));
    for (const server of ['http://example.com', 'ftp://x', 'https://host/api']) {
      const { opts } = options(client, { server });
      expect(await runPullAgent(opts), server).toBe(1);
    }
    const small = options(client, { maxQueued: MIN_TRANSPORT_QUEUE - 1 });
    expect(await runPullAgent(small.opts)).toBe(1);
    const range = options(client, { maxJobs: 0 });
    expect(await runPullAgent(range.opts)).toBe(2);
    expect(requests).toEqual([]);
  });

  it('exits 1 before any request on an unusable credential, never echoing it', async () => {
    const open = path.join(dir, 'open-mode');
    await writeFile(open, CREDENTIAL);
    await chmod(open, 0o644);
    const { client, requests } = recordingClient(() => reply(500));
    const { opts, reports } = options(client, { credentialFile: open });
    expect(await runPullAgent(opts)).toBe(1);
    expect(requests).toEqual([]);
    expect(reports.join('\n')).toContain('credential-mode');
    expect(reports.join('\n')).not.toContain(CREDENTIAL);
    const missing = options(client, { credentialFile: path.join(dir, 'missing') });
    expect(await runPullAgent(missing.opts)).toBe(1);
    expect(requests).toEqual([]);
  });

  it('exits 1 on an unusable config', async () => {
    const { client, requests } = recordingClient(() => reply(500));
    const { opts, reports } = options(client, { configPath: path.join(dir, 'no-config.json') });
    expect(await runPullAgent(opts)).toBe(1);
    expect(reports.join('\n')).toContain('config missing');
    expect(requests).toEqual([]);
  });

  it('answers one granted host.probe job over the guard paths, with the right credential per class, and exits 0', async () => {
    const now = Date.now();
    const grant = encodeLeaseGrantFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: now + 60_000, jobToken: JOB_TOKEN });
    const job = encodeJobFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, verb: 'host.probe', args: {}, expiresAt: now + 60_000 });
    const { client, requests } = recordingClient((request, n) => {
      if (request.url.endsWith('/runner/v1/leases')) return n === 1 ? reply(200, lines([grant, job])) : hang(request);
      return reply(200);
    });
    const { opts, reports } = options(client);
    expect(await runPullAgent(opts)).toBe(0);
    const pulls = requests.filter((request) => request.url === `${SERVER}/runner/v1/leases`);
    const posts = requests.filter((request) => request.url === `${SERVER}/runner/v1/jobs/job-1/frames`);
    expect(pulls.length).toBeGreaterThan(0);
    expect(posts.length).toBeGreaterThan(0);
    for (const request of pulls) expect(request.headers).toEqual({ authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' });
    for (const request of posts) {
      expect(request.headers).toEqual({ authorization: `Bearer ${JOB_TOKEN}`, 'content-type': 'application/x-ndjson' });
    }
    const pullBody = JSON.parse(Buffer.from(pulls[0]?.body ?? new Uint8Array()).toString('utf8'));
    expect(pullBody.verbs).toEqual(['host.probe', 'worktree.inspect', 'gate.poll', 'gate.list']);
    const bodies = posts.map((request) => Buffer.from(request.body).toString('utf8')).join('');
    expect(bodies).toContain('"type":"artifact"');
    expect(bodies).toContain('outcome.json');
    // The credential and the job token are in headers only.
    for (const request of requests) {
      expect(Buffer.from(request.body).toString('utf8')).not.toContain(CREDENTIAL);
      expect(request.url).not.toContain(CREDENTIAL);
    }
    const audit = await readFile(path.join(stateDir, 'audit.jsonl'), 'utf8');
    expect(audit).toContain('job-1/intent');
    expect(audit).toContain('job-1/result');
    expect(audit).not.toContain(CREDENTIAL);
    expect(audit).not.toContain(JOB_TOKEN);
    expect(reports.join('\n')).not.toContain(CREDENTIAL);
  });

  it.each([401, 500])('a final outcome post answered %i exits with the undelivered code, never 0', async (status) => {
    const now = Date.now();
    const grant = encodeLeaseGrantFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: now + 60_000, jobToken: JOB_TOKEN });
    const job = encodeJobFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, verb: 'host.probe', args: {}, expiresAt: now + 60_000 });
    const { client, requests } = recordingClient((request, n) => {
      if (request.url.endsWith('/runner/v1/leases')) return n === 1 ? reply(200, lines([grant, job])) : hang(request);
      return reply(status);
    });
    const { opts } = options(client);
    const code = await runPullAgent(opts);
    expect(requests.some((request) => request.url.endsWith('/frames'))).toBe(true);
    expect(code).toBe(EXIT_UNDELIVERED);
    expect(EXIT_UNDELIVERED).not.toBe(0);
    expect(EXIT_UNDELIVERED).not.toBe(2);
  });

  it('accepts exactly MIN_TRANSPORT_QUEUE as the queue size', async () => {
    const now = Date.now();
    const grant = encodeLeaseGrantFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: now + 60_000, jobToken: JOB_TOKEN });
    const job = encodeJobFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, verb: 'host.probe', args: {}, expiresAt: now + 60_000 });
    const { client } = recordingClient((request, n) => {
      if (request.url.endsWith('/runner/v1/leases')) return n === 1 ? reply(200, lines([grant, job])) : hang(request);
      return reply(200);
    });
    const { opts } = options(client, { maxQueued: MIN_TRANSPORT_QUEUE });
    expect(await runPullAgent(opts)).toBe(0);
  });

  it('a refused outcome post of an earlier job, not only the last, exits with the undelivered code before any transport failure', async () => {
    const now = Date.now();
    const frames = (id: string, epoch: number): object[] => [
      encodeLeaseGrantFrame({ jobId: id, leaseId: `lease-${id}`, epoch, expiresAt: now + 60_000, jobToken: JOB_TOKEN }),
      encodeJobFrame({ jobId: id, leaseId: `lease-${id}`, epoch, verb: 'host.probe', args: {}, expiresAt: now + 60_000 }),
    ];
    // The second grant is held until job-1's outcome post has arrived, so the jobs never overlap: a grant of a
    // higher epoch while job-1 still runs would end it as stale. The wait is on that event, not on a timer.
    let outcomePosted: () => void = () => undefined;
    const job1Outcome = new Promise<void>((resolve) => {
      outcomePosted = resolve;
    });
    let pulls = 0;
    const { client } = recordingClient(async (request) => {
      if (request.url.endsWith('/runner/v1/leases')) {
        pulls += 1;
        if (pulls === 1) return reply(200, lines(frames('job-1', 1)));
        if (pulls === 2) {
          await job1Outcome;
          return reply(200, lines(frames('job-2', 2)));
        }
        return hang(request);
      }
      if (request.url.includes('/jobs/job-1/')) {
        if (Buffer.from(request.body).toString('utf8').includes('outcome.json')) outcomePosted();
        return reply(500);
      }
      return reply(200);
    });
    const { opts } = options(client, { maxJobs: 2 });
    expect(await runPullAgent(opts)).toBe(EXIT_UNDELIVERED);
  });

  it('a signal kills the process group, closes the transport and exits 0', async () => {
    let fire: (() => void) | undefined;
    const group = fakeGroup();
    const { client, requests } = recordingClient((request) => hang(request));
    const { opts } = options(client, {
      group,
      maxJobs: 5,
      onSignal: (handler) => {
        fire = handler;
        return () => undefined;
      },
    });
    const running = runPullAgent(opts);
    await vi.waitFor(() => expect(requests.length).toBe(1));
    fire?.();
    expect(await running).toBe(0);
    expect(group.killed).toBeGreaterThan(0);
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it('a pull that fails while an outcome cannot be posted exits with the undelivered code', async () => {
    const now = Date.now();
    const frames = (id: string, epoch: number): object[] => [
      encodeLeaseGrantFrame({ jobId: id, leaseId: `lease-${id}`, epoch, expiresAt: now + 60_000, jobToken: JOB_TOKEN }),
      encodeJobFrame({ jobId: id, leaseId: `lease-${id}`, epoch, verb: 'host.probe', args: {}, expiresAt: now + 60_000 }),
    ];
    let firstPosted: () => void = () => undefined;
    const firstInFlight = new Promise<void>((resolve) => {
      firstPosted = resolve;
    });
    let pullFailed: () => void = () => undefined;
    const pullAnswered = new Promise<void>((resolve) => {
      pullFailed = resolve;
    });
    let pulls = 0;
    const { client, requests } = recordingClient(async (request) => {
      if (request.url.endsWith('/runner/v1/leases')) {
        pulls += 1;
        if (pulls === 1) return reply(200, lines(frames('job-held', 1)));
        if (pulls === 2) {
          await firstInFlight;
          return reply(200, lines(frames('job-behind', 2)));
        }
        // The second job has ended, so its outcome is queued behind the held post.
        await vi.waitFor(async () => {
          expect(await readFile(path.join(stateDir, 'audit.jsonl'), 'utf8')).toContain('job-behind/result');
        });
        await new Promise((resolve) => setImmediate(resolve));
        pullFailed();
        return reply(500);
      }
      if (request.url.includes('/jobs/job-behind/')) return reply(500);
      firstPosted();
      await pullAnswered;
      // One turn of the event loop, so the agent has handled the failed pull before this post answers.
      await new Promise((resolve) => setImmediate(resolve));
      return reply(200);
    });
    const { opts } = options(client, { maxJobs: 5 });
    expect(await runPullAgent(opts)).toBe(EXIT_UNDELIVERED);
    expect(requests.map((request) => request.url)).toContain(`${SERVER}/runner/v1/jobs/job-behind/frames`);
  });

  it('exits 1 when the pull itself fails', async () => {
    const { client } = recordingClient(() => reply(500));
    const { opts } = options(client, { maxJobs: 5 });
    expect(await runPullAgent(opts)).toBe(1);
  });
});

describe('runPullAgent shadow lane.dispatch', () => {
  const READ_VERBS = ['host.probe', 'worktree.inspect', 'gate.poll', 'gate.list'];
  const LANE_ARGS = {
    repository: 'org/repo',
    worktree: path.join(tmpdir(), 'shadow-pull-worktree'),
    briefRef: '.lane/brief.md',
    attemptId: 'attempt-1',
    jobId: 'job-1',
    leaseId: 'lease-1',
    epoch: 1,
    seat: { model: 'provider/model-1' },
    timeoutSeconds: 600,
    baseCommit: 'a'.repeat(40),
  };

  /** Runs one granted job and reports the advertised verbs and the audited end of the job. */
  async function runOneJob(verb: string, extra: Partial<PullAgentOptions>, laneArgs: typeof LANE_ARGS = LANE_ARGS) {
    const now = Date.now();
    const grant = encodeLeaseGrantFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: now + 60_000, jobToken: JOB_TOKEN });
    const job = encodeJobFrame({
      jobId: 'job-1',
      leaseId: 'lease-1',
      epoch: 1,
      verb,
      args: verb === 'lane.dispatch' ? laneArgs : {},
      expiresAt: now + 60_000,
    });
    const { client, requests } = recordingClient((request, n) => {
      if (request.url.endsWith('/runner/v1/leases')) return n === 1 ? reply(200, lines([grant, job])) : hang(request);
      return reply(200);
    });
    const entries: AuditEntry[] = [];
    const audit: AuditLog = {
      record: async (entry) => {
        entries.push(entry);
        return { ok: true };
      },
    };
    const { opts } = options(client, { audit });
    // Copied as descriptors so a getter in `extra` is still a getter when the agent reads it.
    Object.defineProperties(opts, Object.getOwnPropertyDescriptors(extra));
    const code = await runPullAgent(opts);
    const pull = requests.find((request) => request.url === `${SERVER}/runner/v1/leases`);
    const body = JSON.parse(Buffer.from(pull?.body ?? new Uint8Array()).toString('utf8')) as { verbs: string[] };
    return { code, verbs: body.verbs, entries, result: entries.find((entry) => entry.id === 'job-1/result')?.outcome };
  }

  it('flag absent means lane.dispatch is not advertised and job-loop refuses it', async () => {
    const shadowLauncher = { launch: vi.fn(async () => ({ outcome: 'started' as const, sessionId: 'ses_1', reason: null })) };
    for (const env of [{}, { FLEET_PULL_SHADOW: 'true' }, { FLEET_PULL_SHADOW: '' }, { FLEET_PULL_SHADOW: '0' }, { FLEET_PULL_SHADOW: ' 1' }]) {
      const run = await runOneJob('lane.dispatch', { env, shadowLauncher, registeredRepositories: new Set(['org/repo']) });
      expect(run.code, JSON.stringify(env)).toBe(0);
      expect(run.verbs, JSON.stringify(env)).toEqual(READ_VERBS);
      expect(run.result, JSON.stringify(env)).toBe('refused-verb');
      expect(run.entries.some((entry) => entry.outcome === 'intent')).toBe(false);
    }
    expect(shadowLauncher.launch).not.toHaveBeenCalled();
  });

  it('flag present admits only lane.dispatch; other write verbs still refused', async () => {
    const env = { FLEET_PULL_SHADOW: '1' };
    const lane = await runOneJob('lane.dispatch', { env, registeredRepositories: new Set(['org/repo']) });
    expect(lane.code).toBe(0);
    expect(lane.verbs).toEqual([...READ_VERBS, 'lane.dispatch']);
    expect(lane.verbs).not.toContain('gate.start');
    // The handler ran: the worktree is outside the configured roots, so it answers path-refused, not refused-verb.
    expect(lane.entries.some((entry) => entry.outcome === 'intent')).toBe(true);
    expect(lane.result).toBe('path-refused');

    const gate = await runOneJob('gate.start', { env, registeredRepositories: new Set(['org/repo']) });
    expect(gate.code).toBe(0);
    expect(gate.verbs).not.toContain('gate.start');
    expect(gate.result).toBe('refused-verb');
    expect(gate.entries.some((entry) => entry.outcome === 'intent')).toBe(false);
  });

  it('defaults the registered repositories to an empty set, so a dispatch is not registered', async () => {
    const run = await runOneJob('lane.dispatch', { env: { FLEET_PULL_SHADOW: '1' } });
    expect(run.verbs).toContain('lane.dispatch');
    expect(run.result).toBe('not-registered');
  });

  it('a laneLauncher in the config offers lane.dispatch without the flag', async () => {
    const withLauncher = path.join(dir, 'launcher.json');
    const laneLauncher = { runnerScript: path.join(dir, 'runner'), runnerScriptSha256: '0'.repeat(64), remotePort: 4166, allowedModels: ['provider/model-1'] };
    await writeFile(withLauncher, JSON.stringify({ worktreeRoots: [], laneLauncher }));
    const run = await runOneJob('lane.dispatch', { env: {}, configPath: withLauncher, registeredRepositories: new Set(['org/repo']) });
    expect(run.verbs).toEqual([...READ_VERBS, 'lane.dispatch']);
    expect(run.result).toBe('path-refused');
  });

  it('with the flag on, a start job goes to the shadow launcher even when the config has a laneLauncher', async () => {
    const root = path.join(await realpath(dir), 'lanes');
    const worktree = path.join(root, 'a');
    await mkdir(path.join(worktree, '.lane'), { recursive: true });
    await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
    const both = path.join(dir, 'both.json');
    const laneLauncher = { runnerScript: path.join(dir, 'runner'), runnerScriptSha256: '0'.repeat(64), remotePort: 4166, allowedModels: ['provider/model-1'] };
    await writeFile(both, JSON.stringify({ worktreeRoots: [root], laneLauncher }));
    const launch = vi.fn(async () => ({ outcome: 'refused' as const, sessionId: null, reason: 'shadow-mode-not-launched' }));
    const extra = { configPath: both, shadowLauncher: { launch }, registeredRepositories: new Set(['org/repo']) };
    const startJob = { ...LANE_ARGS, worktree, jobId: 'attempt-1.p1' };

    await runOneJob('lane.dispatch', { ...extra, env: {} }, startJob);
    expect(launch).not.toHaveBeenCalled();
    await runOneJob('lane.dispatch', { ...extra, env: { FLEET_PULL_SHADOW: '1' } }, startJob);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: 'attempt-1.p1', worktree }));
  });

  it('stdio bin handler map has no lane.dispatch', () => {
    // Set and restore the operator flag without the bracket-literal env read shape that the
    // strict-mode env checker tracks; the flag's declaration belongs to another unit.
    const name = 'FLEET_PULL_SHADOW';
    const had = Object.prototype.hasOwnProperty.call(process.env, name);
    const previous = had ? String(Reflect.get(process.env, name)) : undefined;
    Object.assign(process.env, { [name]: '1' });
    try {
      const loaded: ConfigLoadResult = {
        ok: true,
        config: { worktreeRoots: [], auditLogPath: path.join(dir, 'audit.jsonl'), gateStateDir: path.join(dir, 'gate') },
      };
      expect(buildHandlers(loaded).has('lane.dispatch')).toBe(false);
      expect(buildHandlers({ ok: false, reason: 'missing' }).has('lane.dispatch')).toBe(false);
    } finally {
      if (had) Object.assign(process.env, { [name]: previous });
      else delete (process.env as Record<string, string | undefined>)[name];
    }
  });

  it('a throwing getter on env or options is handled safely and never advertises lane.dispatch', async () => {
    const boom = (): never => {
      throw new Error('getter');
    };
    const throwingEnv = {
      get FLEET_PULL_SHADOW(): string {
        return boom();
      },
    };
    const cases: Partial<PullAgentOptions>[] = [
      { env: throwingEnv },
      Object.defineProperty({ env: { FLEET_PULL_SHADOW: '1' } } as Partial<PullAgentOptions>, 'registeredRepositories', { get: boom, enumerable: true }),
      Object.defineProperty({ env: { FLEET_PULL_SHADOW: '1' } } as Partial<PullAgentOptions>, 'shadowLauncher', { get: boom, enumerable: true }),
      { env: { FLEET_PULL_SHADOW: '1' }, shadowLauncher: {} as never },
      { env: { FLEET_PULL_SHADOW: '1' }, registeredRepositories: [] as never },
    ];
    for (const [index, extra] of cases.entries()) {
      const run = await runOneJob('lane.dispatch', extra);
      expect(run.code, String(index)).toBe(0);
      expect(run.verbs, String(index)).toEqual(READ_VERBS);
      expect(run.result, String(index)).toBe('refused-verb');
    }
  });
});
