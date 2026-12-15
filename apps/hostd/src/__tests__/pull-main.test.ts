import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeJobFrame, encodeLeaseGrantFrame } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../bin.js';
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

  it('exits 1 when the pull itself fails', async () => {
    const { client } = recordingClient(() => reply(500));
    const { opts } = options(client, { maxJobs: 5 });
    expect(await runPullAgent(opts)).toBe(1);
  });
});
