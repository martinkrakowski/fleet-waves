/**
 * Pull runner loopback end to end: the built host agent (`apps/hostd/dist/bin.js --pull`) against a loopback
 * HTTP server that speaks the runner guard's contract (paths, bearer shapes, a job token per lease). The
 * server side is written here, byte for byte from the wire contract, because it exercises hostile servers and
 * credential files outside the real contract; the real guard and routes are covered in
 * apps/api/test/pull-runner-real-guard.e2e.test.ts. The frames the agent sends are checked independently of the protocol package (plain JSON, the
 * SHA-256 recomputed from the decoded bytes). Runs only with FLEET_E2E_SSH=1, like the other e2e suites; when
 * the agent is not built the suite fails at beforeAll, never a silent pass.
 *
 * Not covered here, by design of the agent: the job loop runs read-class verbs only (host.probe,
 * worktree.inspect, gate.poll, gate.list), none of which spawns a process or writes a log, so process group
 * termination and log chunking are proved by the job loop's own unit tests, not through the binary.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

/** The opt-in rule shared with the other e2e suites: exactly the string `1`. */
export function e2eEnabled(value: unknown): boolean {
  return value === '1';
}

const ENABLED = e2eEnabled(process.env['FLEET_E2E_SSH']);
const MAX_FRAME_BYTES = 1_048_576;
const AGENT_BIN = fileURLToPath(new URL('../../../../hostd/dist/bin.js', import.meta.url));
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const bearerOf = (header: string | undefined): string | undefined =>
  header?.startsWith('Bearer ') === true && TOKEN.test(header.slice(7)) ? header.slice(7) : undefined;
const newToken = (): string => randomBytes(32).toString('base64url');

type Json = Record<string, unknown>;
interface Recorded {
  readonly kind: 'pull' | 'post';
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
  readonly status: number;
  readonly at: number;
}

interface ScriptedResponse {
  readonly status: number;
  readonly body?: Buffer | string;
}

/** A scripted server: each pull answers the next scripted response (then 204), each post is recorded. */
class RunnerServer {
  readonly records: Recorded[] = [];
  readonly frames: Json[] = [];
  private pulls = 0;
  private server: Server | undefined;
  constructor(
    readonly pullCredential: string,
    readonly jobTokens: ReadonlyMap<string, string>,
    private readonly script: (
      pull: number,
      server: RunnerServer,
    ) => ScriptedResponse | undefined | Promise<ScriptedResponse | undefined>,
  ) {}

  private readonly frameWaiters: Array<{ type: string; resolve: () => void }> = [];

  /**
   * Resolves once a frame of `type` has been recorded (immediately when one already was), or after `maxMs` as a
   * backstop so a missing frame fails the assertions instead of hanging. Waiting on the frame itself replaces a
   * sleep or a polling cadence: the answer is held until the event happens, however slow the host is.
   */
  async frameArrived(type: string, maxMs = 10_000): Promise<boolean> {
    if (this.frames.some((frame) => frame['type'] === type)) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = new Promise<boolean>((resolve) => {
      this.frameWaiters.push({ type, resolve: () => resolve(true) });
      timer = setTimeout(() => resolve(false), maxMs);
    });
    try {
      return await arrived;
    } finally {
      clearTimeout(timer);
    }
  }

  async listen(): Promise<string> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = request.url ?? '';
    const token = bearerOf(request.headers.authorization);
    const reply = (status: number, payload: Buffer | string = ''): void => {
      response.writeHead(status, { 'content-type': 'application/x-ndjson' });
      response.end(payload);
    };
    const record = (kind: 'pull' | 'post', status: number): void => {
      this.records.push({ kind, path: url, headers: request.headers, body, status, at: Date.now() });
    };
    if (request.method !== 'POST') return reply(405);
    if (request.headers.origin !== undefined) {
      record('post', 403);
      return reply(403);
    }
    if (url === '/runner/v1/leases') {
      if (token !== this.pullCredential) {
        record('pull', 401);
        return reply(401);
      }
      this.pulls += 1;
      const answer = (await this.script(this.pulls, this)) ?? { status: 204 };
      record('pull', answer.status);
      return reply(answer.status, answer.body);
    }
    const match = /^\/runner\/v1\/jobs\/([^/]+)\/frames$/.exec(url);
    const jobId = match?.[1];
    if (jobId === undefined || !ID.test(jobId) || token === undefined || token !== this.jobTokens.get(jobId)) {
      record('post', jobId === undefined ? 404 : 401);
      return reply(jobId === undefined ? 404 : 401);
    }
    for (const line of body.toString('utf8').split('\n')) if (line !== '') this.frames.push(JSON.parse(line) as Json);
    record('post', 200);
    for (const waiter of this.frameWaiters.splice(0)) {
      if (this.frames.some((frame) => frame['type'] === waiter.type)) waiter.resolve();
      else this.frameWaiters.push(waiter);
    }
    return reply(200);
  }
}

const lines = (frames: readonly Json[]): string => frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');
const grant = (over: Json = {}): Json => ({
  v: 1,
  type: 'lease.grant',
  jobId: 'job-1',
  leaseId: 'lease-1',
  epoch: 1,
  expiresAt: Date.now() + 60_000,
  jobToken: 'x',
  ...over,
});
const jobFrame = (over: Json = {}): Json => ({
  v: 1,
  type: 'job',
  jobId: 'job-1',
  leaseId: 'lease-1',
  epoch: 1,
  verb: 'host.probe',
  args: {},
  expiresAt: Date.now() + 60_000,
  ...over,
});

interface RunResult {
  readonly code: number | null;
  readonly stderr: string;
  readonly audit: string;
}

describe('pull runner e2e opt-in guard', () => {
  it('is on only for exactly "1"', () => {
    for (const value of [undefined, null, '', '0', 'true', 'yes', 1, ' 1', '11']) expect(e2eEnabled(value)).toBe(false);
    expect(e2eEnabled('1')).toBe(true);
  });
});

describe.skipIf(!ENABLED)('pull runner loopback', () => {
  let dir: string;
  let configPath: string;
  let credentialFile: string;
  let pullCredential: string;
  let counter = 0;
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    if (!existsSync(AGENT_BIN)) throw new Error(`the host agent is not built: ${AGENT_BIN}`);
    dir = await mkdtemp(path.join(tmpdir(), 'pull-runner-e2e-'));
    configPath = path.join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({ worktreeRoots: [] }));
    pullCredential = newToken();
    credentialFile = path.join(dir, 'credential');
    await writeFile(credentialFile, `${pullCredential}\n`);
    await chmod(credentialFile, 0o600);
  });
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function runAgent(
    server: RunnerServer,
    options: { maxJobs?: number; credential?: string; terminateAfterFirstPull?: boolean } = {},
  ): Promise<RunResult> {
    counter += 1;
    const stateDir = path.join(dir, `state-${counter}`);
    const url = await server.listen();
    try {
      const child = spawn(
        process.execPath,
        [AGENT_BIN, '--pull', '--config', configPath, '--state-dir', stateDir, '--server', url, '--credential-file', options.credential ?? credentialFile, '--max-jobs', String(options.maxJobs ?? 1)],
        { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env['PATH'] ?? '' } },
      );
      children.push(child);
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      // SIGTERM once the server has recorded a pull, so the signal always lands on a running pull loop.
      const killer = options.terminateAfterFirstPull
        ? setInterval(() => {
            if (server.records.some((record) => record.kind === 'pull')) {
              child.kill('SIGTERM');
              clearInterval(killer);
            }
          }, 20)
        : undefined;
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      clearTimeout(timer);
      if (killer !== undefined) clearInterval(killer);
      const audit = await readFile(path.join(stateDir, 'audit.jsonl'), 'utf8').catch(() => '');
      return { code, stderr, audit };
    } finally {
      await server.close();
    }
  }

  /** The decoded bytes of the one outcome artifact, with every frame's SHA-256 recomputed from them. */
  function outcomeOf(frames: readonly Json[]): Json {
    const artifacts = frames.filter((frame) => frame['type'] === 'artifact' && frame['name'] === 'outcome.json');
    expect(artifacts.length).toBeGreaterThan(0);
    const parts: Buffer[] = [];
    let offset = 0;
    artifacts.forEach((frame, index) => {
      const data = Buffer.from((frame['data'] as { b64: string }).b64, 'base64');
      expect(frame['offset']).toBe(offset);
      expect(frame['sha256']).toBe(createHash('sha256').update(data).digest('hex'));
      expect(frame['final']).toBe(index === artifacts.length - 1);
      offset += data.byteLength;
      parts.push(data);
    });
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as Json;
  }

  it('answers one granted job: right credential per class, digest-verified outcome, intent before result', async () => {
    const jobToken = newToken();
    const server = new RunnerServer(pullCredential, new Map([['job-1', jobToken]]), (pull) =>
      pull === 1 ? { status: 200, body: lines([grant({ jobToken }), jobFrame()]) } : undefined,
    );
    const { code, stderr, audit } = await runAgent(server);
    expect(code, stderr).toBe(0);
    const pulls = server.records.filter((record) => record.kind === 'pull');
    const posts = server.records.filter((record) => record.kind === 'post');
    expect(pulls.length).toBeGreaterThan(0);
    expect(posts.length).toBeGreaterThan(0);
    for (const record of pulls) {
      expect(record.headers.authorization).toBe(`Bearer ${pullCredential}`);
      expect(record.status).not.toBe(401);
    }
    for (const record of posts) {
      expect(record.path).toBe('/runner/v1/jobs/job-1/frames');
      expect(record.headers.authorization).toBe(`Bearer ${jobToken}`);
      expect(record.headers.origin).toBeUndefined();
      expect(record.status).toBe(200);
    }
    for (const record of server.records) {
      expect(record.body.toString('utf8')).not.toContain(pullCredential);
      expect(record.body.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    }
    const outcome = outcomeOf(server.frames);
    expect(outcome['ok']).toBe(true);
    expect((outcome['result'] as Json)['protocolVersion']).toBe(1);
    for (const frame of server.frames) {
      expect(frame['jobId']).toBe('job-1');
      expect(frame['leaseId']).toBe('lease-1');
      expect(frame['epoch']).toBe(1);
      expect(JSON.stringify(frame)).not.toContain(jobToken);
    }
    const entries = audit.trim().split('\n').map((line) => JSON.parse(line) as Json);
    expect(entries.map((entry) => entry['id'])).toEqual(['job-1/intent', 'job-1/result']);
    expect(entries.every((entry) => entry['epoch'] === 1)).toBe(true);
    expect(audit).not.toContain(pullCredential);
    expect(stderr).not.toContain(pullCredential);
  });

  it('renews the lease before it expires, with the grant token in the renewal frame', async () => {
    const jobToken = newToken();
    let grantedAt = 0;
    let renewedAt = 0;
    const server = new RunnerServer(pullCredential, new Map([['job-1', jobToken]]), async (pull, self) => {
      if (pull === 1) {
        grantedAt = Date.now();
        return { status: 200, body: lines([grant({ jobToken, expiresAt: grantedAt + 3_000 })]) };
      }
      // Hold the next pull until the renewal frame has actually arrived, then answer it at once: no poll cadence or
      // sleep decides whether the extension reaches the agent before the original lease runs out.
      if (!(await self.frameArrived('lease.renew'))) return undefined;
      renewedAt ||= Date.now();
      return { status: 200, body: lines([grant({ jobToken, expiresAt: Date.now() + 60_000 }), jobFrame()]) };
    });
    const { code, stderr } = await runAgent(server);
    expect(code, stderr).toBe(0);
    const renewals = server.frames.filter((frame) => frame['type'] === 'lease.renew');
    expect(renewals.length).toBeGreaterThan(0);
    expect(renewals[0]).toMatchObject({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, jobToken });
    expect(renewedAt).toBeGreaterThan(0);
    // The agent renews at half the granted life (3 s): the renewal post lands after a quarter and before expiry.
    const renewPost = server.records.find((record) => record.kind === 'post' && record.body.toString('utf8').includes('"lease.renew"'));
    expect(renewPost).toBeDefined();
    expect((renewPost?.at ?? 0) - grantedAt).toBeGreaterThanOrEqual(750);
    expect((renewPost?.at ?? 0)).toBeLessThan(grantedAt + 3_000);
    expect(outcomeOf(server.frames)['ok']).toBe(true);
  }, 30_000);

  it('fences a stale epoch: a job frame below the lease epoch is ignored and the current one runs', async () => {
    const jobToken = newToken();
    const server = new RunnerServer(pullCredential, new Map([['job-1', jobToken]]), (pull) =>
      pull === 1 ? { status: 200, body: lines([grant({ jobToken, epoch: 2 }), jobFrame({ epoch: 1, verb: 'worktree.inspect' }), jobFrame({ epoch: 2 })]) } : undefined,
    );
    const { code, stderr, audit } = await runAgent(server);
    expect(code, stderr).toBe(0);
    const entries = audit.trim().split('\n').map((line) => JSON.parse(line) as Json);
    expect(entries.map((entry) => [entry['id'], entry['epoch'], entry['verb']])).toEqual([
      ['job-1/intent', 2, 'host.probe'],
      ['job-1/result', 2, 'host.probe'],
    ]);
    expect(server.frames.every((frame) => frame['epoch'] === 2)).toBe(true);
  });

  it('cancel before the job runs: the job never starts and one cancelled outcome is sent', async () => {
    const jobToken = newToken();
    const cancel = { v: 1, type: 'cancel', jobId: 'job-1', leaseId: 'lease-1', epoch: 1, reason: 'operator' };
    const server = new RunnerServer(pullCredential, new Map([['job-1', jobToken]]), (pull) =>
      pull === 1 ? { status: 200, body: lines([grant({ jobToken }), cancel, jobFrame()]) } : undefined,
    );
    const { code, stderr, audit } = await runAgent(server);
    expect(code, stderr).toBe(0);
    expect(audit).toBe('');
    expect(outcomeOf(server.frames)).toEqual({ ok: false, code: 'cancelled' });
  });

  it('refuses an unregistered verb with a typed outcome and runs nothing', async () => {
    const jobToken = newToken();
    const server = new RunnerServer(pullCredential, new Map([['job-1', jobToken]]), (pull) =>
      pull === 1 ? { status: 200, body: lines([grant({ jobToken }), jobFrame({ verb: 'gate.start' })]) } : undefined,
    );
    const { code, stderr } = await runAgent(server);
    expect(code, stderr).toBe(0);
    expect(outcomeOf(server.frames)).toEqual({ ok: false, code: 'refused-verb' });
  });

  it('a SIGTERM while idle exits 0 without a job', async () => {
    const server = new RunnerServer(pullCredential, new Map(), () => undefined);
    const { code } = await runAgent(server, { maxJobs: 5, terminateAfterFirstPull: true });
    expect(server.records.filter((record) => record.kind === 'pull').length).toBeGreaterThanOrEqual(1);
    expect(code).toBe(0);
    expect(server.frames).toEqual([]);
  });

  describe('hostile servers and credentials', () => {
    const hostile = async (body: Buffer | string, status = 200) => {
      const server = new RunnerServer(pullCredential, new Map(), (pull) => (pull === 1 ? { status, body } : undefined));
      return { server, result: await runAgent(server, { maxJobs: 5 }) };
    };

    it('ends with exit 1 on a malformed line, a non-object frame, an oversize response and a frame the server may never send', async () => {
      for (const body of [
        '{not json}\n',
        '[1,2,3]\n',
        `${'x'.repeat(5 * 1024 * 1024)}\n`,
        `${JSON.stringify({ v: 1, type: 'log.chunk', jobId: 'job-1', leaseId: 'lease-1', epoch: 1, stream: 'stdout', offset: 0, data: { bytes: 0, b64: '' } })}\n`,
        `${JSON.stringify(grant({ jobToken: 'x' }))}`,
      ]) {
        const { server, result } = await hostile(body);
        expect(result.code, body.slice(0, 40)).toBe(1);
        expect(server.frames).toEqual([]);
      }
    }, 60_000);

    it('ends with exit 1 on a 401 or 500 pull', async () => {
      for (const status of [401, 500]) {
        const { result } = await hostile('', status);
        expect(result.code).toBe(1);
      }
    });

    it('a credential file the guard would not accept never reaches the network', async () => {
      for (const [name, content, mode] of [
        ['wide', `${newToken()}\n`, 0o644],
        ['short', 'short\n', 0o600],
        ['ctl', `${newToken()}\u0001\n`, 0o600],
      ] as const) {
        const file = path.join(dir, `bad-${name}`);
        await writeFile(file, content);
        await chmod(file, mode);
        const server = new RunnerServer(pullCredential, new Map(), () => undefined);
        const result = await runAgent(server, { credential: file });
        expect(result.code, name).toBe(1);
        expect(server.records, name).toEqual([]);
        expect(result.stderr).not.toContain(content.trim());
      }
    });

    it('a wrong pull credential is refused by the server and the agent exits 1', async () => {
      const file = path.join(dir, 'wrong');
      await writeFile(file, `${newToken()}\n`);
      await chmod(file, 0o600);
      const server = new RunnerServer(pullCredential, new Map(), () => undefined);
      const result = await runAgent(server, { credential: file });
      expect(result.code).toBe(1);
      expect(server.records.map((record) => record.status)).toEqual([401]);
    });

    it('a job token the server did not issue is refused: every post is a 401 and the server accepts no frame', async () => {
      const server = new RunnerServer(pullCredential, new Map([['job-1', newToken()]]), (pull) =>
        pull === 1 ? { status: 200, body: lines([grant({ jobToken: newToken() }), jobFrame()]) } : undefined,
      );
      const result = await runAgent(server);
      // The loop stops at --max-jobs once the job has ended; the refusal of the outcome post that follows exits 3.
      expect(result.code).toBe(3);
      const posts = server.records.filter((record) => record.kind === 'post');
      expect(posts.length).toBeGreaterThan(0);
      expect(posts.every((record) => record.status === 401)).toBe(true);
      expect(server.frames).toEqual([]);
    });
  });
});
