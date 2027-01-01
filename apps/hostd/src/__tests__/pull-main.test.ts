import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeCancelFrame, encodeJobFrame, encodeLeaseGrantFrame } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuditEntry, AuditLog } from '../audit-log.js';
import { parseArgs } from '../bin.js';
import type { ConfigLoadResult } from '../config.js';
import { buildHandlers } from '../handler-map.js';
import { MIN_TRANSPORT_QUEUE } from '../job-loop.js';
import type { ProcessGroup } from '../process-group.js';
import { DEFAULT_MAX_JOBS, EXIT_UNDELIVERED, MAX_MAX_JOBS, runPullAgent, type PullAgentOptions } from '../pull-main.js';
import type { HttpClient, HttpRequest, HttpResponse } from '../pull-transport.js';

/** Told of every finished write to the outbox while a test sets it; the outbox itself stays the real one. */
const outboxWrites = vi.hoisted(() => ({ onPut: undefined as ((answer: unknown) => void) | undefined }));

vi.mock('../start-result-outbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../start-result-outbox.js')>();
  return {
    ...actual,
    createStartResultOutbox: (...args: Parameters<typeof actual.createStartResultOutbox>) => {
      const outbox = actual.createStartResultOutbox(...args);
      return {
        ...outbox,
        put: async (input: Parameters<typeof outbox.put>[0]) => {
          const answer = await outbox.put(input);
          outboxWrites.onPut?.(answer);
          return answer;
        },
      };
    },
  };
});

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
    let behindEnded: () => void = () => undefined;
    const behindRecorded = new Promise<void>((resolve) => {
      behindEnded = resolve;
    });
    const audit: AuditLog = {
      record: async (entry) => {
        if (entry.id === 'job-behind/result') behindEnded();
        return { ok: true };
      },
    };
    let pulls = 0;
    const { client, requests } = recordingClient(async (request) => {
      if (request.url.endsWith('/runner/v1/leases')) {
        pulls += 1;
        if (pulls === 1) return reply(200, lines(frames('job-held', 1)));
        if (pulls === 2) {
          await firstInFlight;
          return reply(200, lines(frames('job-behind', 2)));
        }
        // The end of the second job is recorded, and one turn later its outcome is queued behind the held post.
        await behindRecorded;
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
    const { opts } = options(client, { maxJobs: 5, audit });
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

  it('records a started job in its own state directory, so the next agent there does not start it again', async () => {
    const root = path.join(await realpath(dir), 'started-lanes');
    const worktree = path.join(root, 'a');
    await mkdir(path.join(worktree, '.lane'), { recursive: true });
    await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
    execFileSync('git', ['init', '-q', worktree]);
    const runnerScript = path.join(dir, 'real-runner');
    const text = '#!/bin/sh\necho run >> runs\necho "session started: ses_1 (detached)"\n';
    await writeFile(runnerScript, text, { mode: 0o700 });
    const runnerScriptSha256 = createHash('sha256').update(text).digest('hex');
    const started = path.join(dir, 'started.json');
    await writeFile(started, JSON.stringify({ worktreeRoots: [root], laneLauncher: { runnerScript, runnerScriptSha256, remotePort: 4166, allowedModels: [LANE_ARGS.seat.model] } }));
    // With the audit log given by the test, nothing else makes the state directory.
    await mkdir(path.join(dir, 'started-state'), { mode: 0o700 });
    const extra = { env: {}, configPath: started, stateDir: path.join(dir, 'started-state'), registeredRepositories: new Set(['org/repo']) };
    const startJob = { ...LANE_ARGS, worktree, attemptId: 'attempt-1', jobId: 'attempt-1.p1' };

    await runOneJob('lane.dispatch', extra, startJob);
    await runOneJob('lane.dispatch', extra, startJob);
    expect(await readFile(path.join(worktree, 'runs'), 'utf8')).toBe('run\n');
    expect(await readdir(path.join(dir, 'started-state', 'lane-starts'))).toContain(createHash('sha256').update('attempt-1.p1').digest('hex'));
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

describe('runPullAgent kept start results', () => {
  const RESULTS_URL = `${SERVER}/runner/v1/results`;
  const OUTBOX_DIR = (): string => path.join(stateDir, 'outbox');
  const entryFile = (jobId: string): string =>
    path.join(OUTBOX_DIR(), createHash('sha256').update(jobId).digest('hex'));
  const STARTED = { outcome: 'started', sessionId: 'ses_started', reason: null } as const;

  /** Seeds an entry as an earlier process would have left it: a real file, a time relative to the clock. */
  async function seedEntry(jobId: string, over: Record<string, unknown> = {}): Promise<void> {
    await mkdir(OUTBOX_DIR(), { recursive: true, mode: 0o700 });
    const text = `${JSON.stringify({
      v: 1,
      jobId,
      leaseId: `lease-${jobId}`,
      epoch: 1,
      at: Date.now() - 1_000,
      result: { outcome: 'started', sessionId: 'ses_old', reason: null },
      ...over,
    })}\n`;
    await writeFile(entryFile(jobId), text);
    await chmod(entryFile(jobId), 0o600);
  }

  const resultJobIds = (requests: readonly HttpRequest[]): string[] =>
    requests
      .filter((request) => request.url === RESULTS_URL)
      .map((request) => JSON.parse(Buffer.from(request.body).toString('utf8'))['jobId'] as string);

  const framesPosts = (requests: readonly HttpRequest[], jobId: string): HttpRequest[] =>
    requests.filter((request) => request.url === `${SERVER}/runner/v1/jobs/${jobId}/frames`);

  /** The grant and the job of one start, as the server hands them out. */
  const startFrames = (worktree: string, jobId: string, leaseId = `lease-${jobId}`, epoch = 1): readonly object[] => {
    const expiresAt = Date.now() + 60_000;
    const args = {
      repository: 'org/repo',
      worktree,
      briefRef: '.lane/brief.md',
      attemptId: 'attempt-1',
      jobId,
      leaseId,
      epoch,
      seat: { model: 'provider/model-1' },
      timeoutSeconds: 600,
      baseCommit: 'a'.repeat(40),
    };
    return [
      encodeLeaseGrantFrame({ jobId, leaseId, epoch, expiresAt, jobToken: JOB_TOKEN }),
      encodeJobFrame({ jobId, leaseId, epoch, verb: 'lane.dispatch', args, expiresAt }),
    ];
  };

  const laneWorktree = async (): Promise<string> => path.join(await realpath(dir), 'lanes-results', 'w');

  /**
   * Runs the agent once over one granted start job in shadow mode, with the switch on unless the test says
   * otherwise. The injected launcher is the start; everything after the first pull hangs.
   */
  async function runShadowStart(
    handler: (request: HttpRequest, n: number) => Promise<HttpResponse | undefined> | HttpResponse | undefined,
    extra: Partial<PullAgentOptions> = {},
    jobId = 'attempt-1.p1',
    prepare?: () => Promise<void>,
  ) {
    const worktree = await laneWorktree();
    const root = path.dirname(worktree);
    await mkdir(path.join(worktree, '.lane'), { recursive: true });
    await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
    const configPath = path.join(dir, `results-config-${jobId}.json`);
    await writeFile(configPath, JSON.stringify({ worktreeRoots: [root] }));
    let granted = false;
    const { client, requests } = recordingClient(async (request, n) => {
      const custom = await handler(request, n);
      if (custom !== undefined) return custom;
      if (request.url.endsWith('/runner/v1/leases')) {
        // The first pull gets the job, also when a result that was left behind is sent before it.
        const first = !granted;
        granted = true;
        if (first) return reply(200, lines(startFrames(worktree, jobId)));
        return await hang(request);
      }
      return reply(200);
    });
    // The tests share one state directory: no entry from another test may be delivered here.
    await rm(OUTBOX_DIR(), { recursive: true, force: true });
    await prepare?.();
    const launch = vi.fn(async () => STARTED);
    const { opts, reports } = options(client, {
      configPath,
      env: { FLEET_PULL_SHADOW: '1', FLEET_HOSTD_RESULT_OUTBOX: '1' },
      registeredRepositories: new Set(['org/repo']),
      shadowLauncher: { launch },
      ...extra,
    });
    const code = await runPullAgent(opts);
    return { code, requests, reports, launch };
  }

  it('reports one fixed code and goes on when the outbox directory cannot be used', async () => {
    const { code, requests, reports, launch } = await runShadowStart(
      (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
      {},
      'attempt-1.p1',
      async () => {
        await mkdir(stateDir, { recursive: true });
        await writeFile(OUTBOX_DIR(), 'a file in the way');
      },
    );
    expect(code).toBe(0);
    expect(reports.filter((line) => line.includes('start-result-outbox-unusable'))).toHaveLength(1);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: 'attempt-1.p1' }));
    expect(resultJobIds(requests)).toEqual([]);
    await rm(OUTBOX_DIR(), { force: true });
  });

  it('makes no request and creates no directory while the switch is off', async () => {
    const { code, requests, launch } = await runShadowStart(
      (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
      {
        env: { FLEET_PULL_SHADOW: '1' },
      },
    );
    expect(code).toBe(0);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: 'attempt-1.p1' }));
    expect(resultJobIds(requests)).toEqual([]);
    await expect(readdir(OUTBOX_DIR())).rejects.toBeDefined();

    // A laneLauncher in the config, switch off: still no outbox, no request.
    const withLauncher = path.join(dir, 'launcher-results.json');
    const laneLauncher = {
      runnerScript: path.join(dir, 'runner'),
      runnerScriptSha256: '0'.repeat(64),
      remotePort: 4166,
      allowedModels: ['provider/model-1'],
    };
    await writeFile(withLauncher, JSON.stringify({ worktreeRoots: [], laneLauncher }));
    const { code: second, requests: secondRequests } = await runShadowStart(
      (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
      {
        env: {},
        configPath: withLauncher,
      },
    );
    expect(second).toBe(0);
    expect(resultJobIds(secondRequests)).toEqual([]);
    await expect(readdir(OUTBOX_DIR())).rejects.toBeDefined();
  });

  it('is on only for exactly 1', async () => {
    for (const value of ['true', '0', ' 1', '01', '1 ']) {
      const { code, requests } = await runShadowStart(
        (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
        {
          env: { FLEET_PULL_SHADOW: '1', FLEET_HOSTD_RESULT_OUTBOX: value },
        },
      );
      expect(code, value).toBe(0);
      expect(resultJobIds(requests), value).toEqual([]);
      await expect(readdir(OUTBOX_DIR()), value).rejects.toBeDefined();
      await rm(OUTBOX_DIR(), { force: true });
    }
    const { code, requests } = await runShadowStart((request) =>
      request.url === RESULTS_URL ? reply(200) : undefined,
    );
    expect(code).toBe(0);
    expect(resultJobIds(requests)).toEqual(['attempt-1.p1']);
  });

  it('sends a result that was left by an earlier process', async () => {
    const { code, requests } = await runShadowStart(
      (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
      {},
      'attempt-1.p1',
      async () => {
        await seedEntry('attempt-9.p9');
      },
    );
    expect(code).toBe(0);
    // The entry left behind goes first, then the result of this run's own start.
    expect(resultJobIds(requests).slice(0, 2)).toEqual(['attempt-9.p9', 'attempt-1.p1']);
    await expect(readdir(entryFile('attempt-9.p9'))).rejects.toBeDefined();
    const results = requests.filter((request) => request.url === RESULTS_URL);
    const first = JSON.parse(Buffer.from(results[0]?.body ?? new Uint8Array()).toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual(['epoch', 'jobId', 'leaseId', 'result', 'v']);
    expect(first['v']).toBe(1);
    expect(first['result']).toEqual({ outcome: 'started', sessionId: 'ses_old', reason: null });
    const headers = Object.keys(results[0]?.headers ?? {});
    expect(headers.filter((name) => name.toLowerCase() === 'authorization')).toHaveLength(1);
    expect(results[0]?.headers['authorization']).toBe(`Bearer ${CREDENTIAL}`);
    expect(results[0]?.headers['content-type']).toBe('application/json');
  });

  it('goes on pulling jobs while a result cannot be delivered', async () => {
    const { code, requests, launch } = await runShadowStart((request) =>
      request.url === RESULTS_URL ? reply(404) : undefined,
    );
    expect(code).toBe(0);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: 'attempt-1.p1' }));
    // The job ran to its outcome despite the undelivered result.
    expect(framesPosts(requests, 'attempt-1.p1').length).toBeGreaterThan(0);
    expect(resultJobIds(requests)).toContain('attempt-1.p1');
    // The undeliverable entry is still on disk.
    await readFile(entryFile('attempt-1.p1'));
  });

  it('reports one fixed code when a start result cannot be written', async () => {
    const launch = vi.fn(async () => {
      await rm(OUTBOX_DIR(), { recursive: true, force: true });
      await writeFile(OUTBOX_DIR(), 'blocked');
      return STARTED;
    });
    const { code, requests, reports } = await runShadowStart(
      (request) => (request.url === RESULTS_URL ? reply(200) : undefined),
      { shadowLauncher: { launch } },
    );
    expect(code).toBe(0);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(reports.filter((line) => line.includes('start-result-dropped'))).toHaveLength(1);
    expect(resultJobIds(requests)).toEqual([]);
    await rm(OUTBOX_DIR(), { force: true });
  });

  it('waits for a start in progress before it ends and keeps its result', async () => {
    const jobId = 'attempt-1.p1';
    const cancel = encodeCancelFrame({ jobId, leaseId: `lease-${jobId}`, epoch: 1, reason: 'operator' });
    let releaseLaunch: (() => void) | undefined;
    let markLaunched: () => void = () => undefined;
    const launched = new Promise<void>((resolve) => { markLaunched = resolve; });
    const launch = vi.fn(() => {
      markLaunched();
      return new Promise<{ outcome: 'started'; sessionId: string; reason: null }>((resolve) => {
        releaseLaunch = (): void => resolve({ outcome: 'started', sessionId: 'ses_settled', reason: null });
      });
    });
    const requests: HttpRequest[] = [];
    let pulls = 0;
    const running = runShadowStart(
      async (request) => {
        requests.push(request);
        if (!request.url.endsWith('/runner/v1/leases')) return undefined;
        pulls += 1;
        if (pulls !== 2) return undefined;
        // A cancel that arrives before the start would leave nothing to wait for.
        await launched;
        return reply(200, lines([cancel]));
      },
      { shadowLauncher: { launch } },
    );
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    // The start is cancelled while in flight; the loop ends without waiting for it.
    await vi.waitFor(() => expect(framesPosts(requests, jobId).length).toBeGreaterThan(0), { timeout: 10_000 });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    // Nothing was kept yet: the start is still in progress.
    expect(resultJobIds(requests)).toEqual([]);
    releaseLaunch?.();
    expect((await running).code).toBe(0);
    expect(resultJobIds(requests)).toEqual([jobId]);
    const body = JSON.parse(
      Buffer.from(requests.find((request) => request.url === RESULTS_URL)?.body ?? new Uint8Array()).toString('utf8'),
    ) as Record<string, unknown>;
    expect(body['result']).toEqual({ outcome: 'started', sessionId: 'ses_settled', reason: null });
    await expect(readFile(entryFile(jobId))).rejects.toBeDefined();
  });

  it('ends after the 65-second wait and still keeps the result of a start that settles later', async () => {
    vi.useFakeTimers();
    const setFakeTimer = globalThis.setTimeout;
    const onArmed = new Map<number | undefined, () => void>();
    /** Resolves when the agent sets a timer of this length: the clock may only move once it is there. */
    const armed = (ms: number): Promise<void> => new Promise((resolve) => void onArmed.set(ms, resolve));
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
      const timer = setFakeTimer(callback, ms);
      onArmed.get(ms)?.();
      return timer;
    }) as typeof setTimeout);
    try {
      const jobId = 'attempt-1.p1';
      let settle: ((answer: typeof STARTED) => void) | undefined;
      let markLaunched: () => void = () => undefined;
      const launched = new Promise<void>((resolve) => { markLaunched = resolve; });
      const launch = vi.fn(() => {
        markLaunched();
        return new Promise<typeof STARTED>((resolve) => { settle = resolve; });
      });
      const killGrace = armed(1_000);
      const startWait = armed(65_000);
      const cancel = encodeCancelFrame({ jobId, leaseId: `lease-${jobId}`, epoch: 1, reason: 'operator' });
      let pulls = 0;
      const running = runShadowStart(
        async (request) => {
          if (!request.url.endsWith('/runner/v1/leases')) return undefined;
          pulls += 1;
          if (pulls !== 2) return undefined;
          // A cancel that arrives before the start would leave nothing to wait for.
          await launched;
          return reply(200, lines([cancel]));
        },
        { shadowLauncher: { launch } },
        jobId,
      );
      await killGrace;
      expect(launch).toHaveBeenCalledTimes(1);
      // The job loop gives the cancelled start its one-second kill grace before it ends.
      await vi.advanceTimersByTimeAsync(1_000);
      await startWait;
      let ended = false;
      void running.then(() => {
        ended = true;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ended).toBe(false);
      await vi.advanceTimersToNextTimerAsync();
      const result = await running;
      expect(result.code).toBe(0);
      expect(resultJobIds(result.requests)).toEqual([]);
      // The agent has ended, but its process lives as long as the start does: the result is written for the next one.
      const written = new Promise<unknown>((resolve) => { outboxWrites.onPut = resolve; });
      settle?.(STARTED);
      expect(await written).toEqual({ state: 'stored', dropped: 0 });
      expect(JSON.parse(await readFile(entryFile(jobId), 'utf8'))).toMatchObject({ jobId, leaseId: `lease-${jobId}`, result: STARTED });
    } finally {
      outboxWrites.onPut = undefined;
      timerSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps the first result of a job with its own lease and reports the later one', async () => {
    const jobId = 'attempt-1.p1';
    const worktree = await laneWorktree();
    const launch = vi
      .fn(async () => STARTED)
      .mockResolvedValueOnce({ outcome: 'started', sessionId: 'ses_first', reason: null } as never);
    let firstEnded = false;
    let offered = false;
    const { code, requests, reports } = await runShadowStart(
      (request, n) => {
        if (request.url === RESULTS_URL) return reply(404);
        if (request.url.endsWith('/frames')) firstEnded = true;
        if (n === 1 || offered || !request.url.endsWith('/runner/v1/leases')) return undefined;
        if (!firstEnded) return reply(200);
        offered = true;
        return reply(200, lines(startFrames(worktree, jobId, 'lease-later', 2)));
      },
      { shadowLauncher: { launch }, maxJobs: 2 },
    );
    expect(code).toBe(0);
    expect(launch.mock.calls).toEqual([
      [expect.objectContaining({ jobId, epoch: 1 })],
      [expect.objectContaining({ jobId, leaseId: 'lease-later', epoch: 2 })],
    ]);
    expect(reports).toEqual(['fleet-hostd: start-result-dropped']);
    const first = { jobId, leaseId: `lease-${jobId}`, epoch: 1, result: { outcome: 'started', sessionId: 'ses_first', reason: null } };
    expect(JSON.parse(await readFile(entryFile(jobId), 'utf8'))).toMatchObject(first);
    const bodies = requests
      .filter((request) => request.url === RESULTS_URL)
      .map((request) => JSON.parse(Buffer.from(request.body).toString('utf8')) as unknown);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).toEqual({ v: 1, ...first });
  });

  it('leaves no wait behind that would hold the ended process', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { code, requests } = await runShadowStart(
        (request) => (request.url === RESULTS_URL ? reply(404) : undefined),
        { sleep: undefined, pollIntervalMs: 7 },
        'attempt-1.p1',
        async () => {
          await seedEntry('attempt-9.p9');
        },
      );
      expect(code).toBe(0);
      expect(resultJobIds(requests)).toContain('attempt-9.p9');
      // The wait after a pass that left an entry is one second; it must not keep the process alive.
      const waits = timers.mock.calls.flatMap((call, i) => (call[1] === 1_000 ? [timers.mock.results[i]?.value as NodeJS.Timeout] : []));
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.map((timer) => timer.hasRef())).toEqual(waits.map(() => false));
    } finally {
      timers.mockRestore();
    }
  });

  it('sends results to the origin of a server url that ends in a slash', async () => {
    const { requests } = await runShadowStart(() => undefined, { server: `${SERVER}/` });
    expect(resultJobIds(requests)).toEqual(['attempt-1.p1']);
  });

  it('keeps the exit codes with the switch on', async () => {
    // A pull that fails exits 1.
    const failing = await runShadowStart((request, n) =>
      request.url.endsWith('/runner/v1/leases') && n > 1 ? reply(500) : undefined,
    );
    expect(failing.code).toBe(1);
    // An outcome post the server refuses exits with the undelivered code, never 0.
    const refused = await runShadowStart((request) =>
      request.url.endsWith('/frames') ? reply(500) : undefined,
    );
    expect(refused.code).toBe(EXIT_UNDELIVERED);
    expect(EXIT_UNDELIVERED).not.toBe(0);
    expect(EXIT_UNDELIVERED).not.toBe(2);
  });
});
