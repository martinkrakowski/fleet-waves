import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ShadowPendingEntry } from '@fleet/work-execution';

import {
  ShadowPullClient,
  readShadowPullToken,
  type ShadowPullFetch,
} from '../shadow-pull-client.js';

const BASE_URL = 'https://api.example.test';
const TOKEN = 'A'.repeat(40);
const NOW_MS = 1_700_000_000_000;
/** An operation id in the form the routes mint (a random UUID). */
const OPERATION_ID = '3f2b8c1e-5a47-4d0e-9b6a-1c2d3e4f5a6b';

function pending(overrides: Partial<ShadowPendingEntry> = {}): ShadowPendingEntry {
  return {
    kind: 'shadow-pending',
    attemptId: 'attempt-1',
    runId: 'run-1',
    jobId: 'attempt-1.s1',
    leaseId: 'attempt-1.s1.l1',
    epoch: 1,
    runnerId: 'runner-1',
    baseCommit: 'a'.repeat(40),
    sshSessionId: 'session-1',
    at: '2026-12-19T10:00:00.000Z',
    repository: 'owner/repository',
    worktree: '/tmp/fleet-shadow-worktree',
    briefRef: 'brief.md',
    seat: { agent: 'opencode', model: 'model-1', variant: null },
    timeoutSeconds: 60,
    ...overrides,
  };
}

function response(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function runnerEnvelope(ageMs = 10): unknown {
  return {
    operationId: OPERATION_ID,
    code: 'OK',
    result: [{ runnerId: 'runner-1', ageMs }],
  };
}

function runnerJobEnvelope(result: unknown): unknown {
  return { operationId: OPERATION_ID, code: 'OK', result };
}

describe('ShadowPullClient', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-client-'));
    dirs.push(dir);
    return dir;
  }

  function tokenFile(dir = tempDir(), mode = 0o600): string {
    const path = join(dir, 'token');
    writeFileSync(path, `${TOKEN}\n`, { mode, encoding: 'utf8' });
    chmodSync(path, mode);
    return path;
  }

  function registryFile(
    dir = tempDir(),
    overrides: Record<string, unknown> = {},
  ): string {
    const path = join(dir, 'registry.json');
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        runners: [
          {
            runnerId: 'runner-1',
            host: 'host-1',
            leaseScope: 'scope-1',
            credentialFile: '/runner/credential',
            maxHeartbeatAgeMs: 120_000,
          },
        ],
        ...overrides,
      }),
      { mode: 0o600, encoding: 'utf8' },
    );
    return path;
  }

  function client(options: {
    readonly fetchImpl: ShadowPullFetch;
    readonly registryPath?: string;
    readonly operateTokenPath?: string;
    readonly readTokenPath?: string;
    readonly fileMode?: (host: string, path: string) => Promise<number | undefined>;
    readonly hasUnfinishedJob?: (runnerId: string) => Promise<boolean> | boolean;
    readonly timeoutMs?: number;
  }): ShadowPullClient {
    return new ShadowPullClient({
      baseUrl: BASE_URL,
      operateTokenFile: options.operateTokenPath ?? tokenFile(),
      readTokenFile: options.readTokenPath ?? tokenFile(),
      registryPath: options.registryPath ?? registryFile(),
      fetchImpl: options.fetchImpl,
      fileMode: options.fileMode ?? (async () => 0o600),
      ...(options.hasUnfinishedJob === undefined ? {} : { hasUnfinishedJob: options.hasUnfinishedJob }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      nowMs: () => NOW_MS,
    });
  }

  it('reads only a 0600 regular non-symlink token file', () => {
    const dir = tempDir();
    const path = join(dir, 'token');
    writeFileSync(path, `${TOKEN}\n`, { mode: 0o600, encoding: 'utf8' });
    chmodSync(path, 0o600);
    expect(readShadowPullToken(path)).toBe(TOKEN);

    chmodSync(path, 0o640);
    expect(readShadowPullToken(path)).toBeNull();
    chmodSync(path, 0o600);

    const link = join(dir, 'token-link');
    symlinkSync(path, link);
    expect(readShadowPullToken(link)).toBeNull();
    expect(readShadowPullToken(join(dir, 'missing'))).toBeNull();
    expect(readShadowPullToken('relative/token')).toBeNull();
    expect(readShadowPullToken(dir)).toBeNull();

    writeFileSync(path, '', { mode: 0o600, encoding: 'utf8' });
    chmodSync(path, 0o600);
    expect(readShadowPullToken(path)).toBeNull();
    writeFileSync(path, `${TOKEN}.invalid\n`, { mode: 0o600, encoding: 'utf8' });
    chmodSync(path, 0o600);
    expect(readShadowPullToken(path)).toBeNull();
  });

  it('submits the pending entry through the operate scope without putting the token in the body', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl: ShadowPullFetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return response(runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'queued' }), 202);
    };
    const api = client({ fetchImpl });

    await expect(api.submit(pending())).resolves.toEqual({
      outcome: 'submitted',
      jobId: 'attempt-1.s1',
    });
    expect(capturedUrl).toBe(`${BASE_URL}/v1/runner-jobs`);
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      repository: 'owner/repository',
      attemptId: 'attempt-1',
      jobId: 'attempt-1.s1',
      leaseId: 'attempt-1.s1.l1',
      epoch: 1,
      seat: { agent: 'opencode', model: 'model-1' },
    });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('reads job state from the successful runner-job result envelope', async () => {
    const api = client({
      fetchImpl: async () =>
        response(
          runnerJobEnvelope({
            jobId: 'attempt-1.s1',
            state: 'pending',
            outcome: null,
          }),
        ),
    });

    await expect(api.status('attempt-1.s1')).resolves.toEqual({
      ok: true,
      state: 'pending',
      outcome: 'pending',
    });
  });

  it('maps cancel 200, 404 and 409 without treating them as request failures', async () => {
    const cancelled = client({
      fetchImpl: async () => response(runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'cancel-queued' })),
    });
    await expect(cancelled.cancel('attempt-1.s1')).resolves.toEqual({
      ok: true,
      outcome: 'cancelled',
    });

    const notLive = client({ fetchImpl: async () => response('', 404) });
    await expect(notLive.cancel('attempt-1.s1')).resolves.toEqual({
      ok: true,
      outcome: 'not-live',
    });

    const conflict = client({ fetchImpl: async () => response('', 409) });
    await expect(conflict.cancel('attempt-1.s1')).resolves.toEqual({
      ok: true,
      outcome: 'conflict',
    });
  });

  it('a 200 cancel answer confirms nothing unless it is the routes own cancel-queued answer for that job', async () => {
    const unconfirmed: readonly unknown[] = [
      {},
      [],
      'ok',
      null,
      { operationId: OPERATION_ID, code: 'OK' },
      { operationId: OPERATION_ID, code: 'OK', result: {} },
      { operationId: OPERATION_ID, code: 'FAILED', result: { jobId: 'attempt-1.s1', status: 'cancel-queued' } },
      { jobId: 'attempt-1.s1', status: 'cancel-queued' },
      { ok: true, result: { jobId: 'attempt-1.s1', status: 'cancel-queued' } },
      runnerJobEnvelope({ jobId: 'attempt-other.s1', status: 'cancel-queued' }),
      runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'queued' }),
      runnerJobEnvelope({ jobId: 'attempt-1.s1' }),
    ];
    for (const body of unconfirmed) {
      const api = client({ fetchImpl: async () => response(body) });
      await expect(api.cancel('attempt-1.s1')).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    }
    const empty = client({ fetchImpl: async () => new Response(null, { status: 200 }) });
    await expect(empty.cancel('attempt-1.s1')).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    const confirmed = client({
      fetchImpl: async () => response(runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'cancel-queued' })),
    });
    await expect(confirmed.cancel('attempt-1.s1')).resolves.toEqual({ ok: true, outcome: 'cancelled' });
  });

  describe('the routes envelope is exact for every call', () => {
    const job = { jobId: 'attempt-1.s1', state: 'pending', outcome: null };
    const cancelJob = { jobId: 'attempt-1.s1', status: 'cancel-queued' };
    const queued = { jobId: 'attempt-1.s1', status: 'queued' };
    const runnersList = [{ runnerId: 'runner-1', ageMs: 10 }];

    function variants(result: unknown): readonly unknown[] {
      return [
        { code: 'OK', result },
        { operationId: '', code: 'OK', result },
        { operationId: 'op-1', code: 'OK', result },
        { operationId: 7, code: 'OK', result },
        { operationId: OPERATION_ID.toUpperCase(), code: 'OK', result },
        { operationId: OPERATION_ID, code: 'OK', result, extra: true },
        { operationId: OPERATION_ID, code: 'OK' },
      ];
    }

    const rows: readonly {
      readonly call: string;
      readonly result: unknown;
      readonly run: (api: ShadowPullClient) => Promise<unknown>;
      readonly refusal: unknown;
      readonly accepted: unknown;
    }[] = [
      {
        call: 'submit',
        result: queued,
        run: (api) => api.submit(pending()),
        refusal: { outcome: 'unknown', reason: 'submit-unconfirmed' },
        accepted: { outcome: 'submitted', jobId: 'attempt-1.s1' },
      },
      {
        call: 'status',
        result: job,
        run: (api) => api.status('attempt-1.s1'),
        refusal: { ok: false, reason: 'malformed-response' },
        accepted: { ok: true, state: 'pending', outcome: 'pending' },
      },
      {
        call: 'cancel',
        result: cancelJob,
        run: (api) => api.cancel('attempt-1.s1'),
        refusal: { ok: false, reason: 'malformed-response' },
        accepted: { ok: true, outcome: 'cancelled' },
      },
      {
        call: 'runners',
        result: runnersList,
        run: (api) => api.runners(),
        refusal: { ok: false, reason: 'malformed-response' },
        accepted: undefined,
      },
    ];

    it.each(rows)('$call refuses an answer without the exact operationId, code and result keys', async (row) => {
      for (const body of variants(row.result)) {
        const api = client({ fetchImpl: async () => response(body, row.call === 'submit' ? 202 : 200) });
        await expect(row.run(api)).resolves.toEqual(row.refusal);
      }
      const exact = client({
        fetchImpl: async () => response({ operationId: OPERATION_ID, code: 'OK', result: row.result }, row.call === 'submit' ? 202 : 200),
      });
      const answered = await row.run(exact);
      if (row.accepted !== undefined) expect(answered).toEqual(row.accepted);
      else expect(answered).toMatchObject({ ok: true });
    });
  });

  describe('bounded response body', () => {
    const limit = 262_144;
    const jsonText = JSON.stringify(runnerEnvelope());

    function streamOf(chunks: readonly Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[index];
          index += 1;
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          onCancel?.();
        },
      });
    }

    it('refuses a body over the limit that declares no Content-Length, and cancels the stream at the limit', async () => {
      let cancelled = false;
      let pulled = 0;
      const chunk = new TextEncoder().encode('x'.repeat(65_536));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const api = client({ fetchImpl: async () => new Response(body, { status: 200 }) });
      await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      expect(cancelled).toBe(true);
      // The reader stopped at the limit instead of draining an endless stream.
      expect(pulled).toBeLessThanOrEqual(limit / 65_536 + 4);
    });

    it('refuses a body larger than a Content-Length that understates it', async () => {
      const chunks = [new TextEncoder().encode(jsonText.slice(0, 10)), new TextEncoder().encode('y'.repeat(limit + 1))];
      const api = client({
        fetchImpl: async () => new Response(streamOf(chunks), { status: 200, headers: { 'content-length': '10' } }),
      });
      await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    });

    it('refuses a declared length over the limit without reading it', async () => {
      let read = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read = true;
            controller.enqueue(new TextEncoder().encode(jsonText));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const api = client({
        fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-length': String(limit + 1) } }),
      });
      await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      expect(read).toBe(false);
    });

    it('a body that never ends is ended by the call timeout and its stream is cancelled', async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"operationId":'));
        },
        pull: () => new Promise<void>(() => undefined),
        cancel() {
          cancelled = true;
        },
      });
      const api = client({ timeoutMs: 20, fetchImpl: async () => new Response(body, { status: 200 }) });
      await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'timeout' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(cancelled).toBe(true);
    });

    it('reads a body split over many chunks, and refuses bytes that are not UTF-8 or not JSON', async () => {
      const bytes = new TextEncoder().encode(jsonText);
      const pieces = Array.from(bytes, (byte) => Uint8Array.of(byte));
      const split = client({ fetchImpl: async () => new Response(streamOf(pieces), { status: 200 }) });
      await expect(split.runners()).resolves.toMatchObject({ ok: true });
      for (const bad of [Uint8Array.of(0xff, 0xfe, 0xfd), new TextEncoder().encode('not json')]) {
        const api = client({ fetchImpl: async () => new Response(streamOf([bad]), { status: 200 }) });
        await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      }
    });

    it.each([400, 404, 409, 500, 503])('releases the body of a %i answer it does not read, for every call', async (status) => {
      const calls: readonly ((api: ShadowPullClient) => Promise<unknown>)[] = [
        (api) => api.submit(pending()),
        (api) => api.status('attempt-1.s1'),
        (api) => api.cancel('attempt-1.s1'),
        (api) => api.runners(),
      ];
      for (const call of calls) {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":"x"}'));
          },
          pull: () => new Promise<void>(() => undefined),
          cancel() {
            cancelled = true;
          },
        });
        const api = client({ fetchImpl: async () => new Response(body, { status }) });
        await call(api);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(cancelled).toBe(true);
      }
    });

    it('the same bound serves submit and status', async () => {
      const huge = new TextEncoder().encode('z'.repeat(limit + 1));
      const api = client({ fetchImpl: async () => new Response(streamOf([huge]), { status: 200 }) });
      await expect(api.submit(pending())).resolves.toEqual({ outcome: 'unknown', reason: 'submit-unconfirmed' });
      await expect(api.status('attempt-1.s1')).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    });
  });

  it('failed or empty HTTP response returns typed refusal', async () => {
    const rejected = client({
      fetchImpl: async () => {
        throw new Error('network down');
      },
    });
    await expect(rejected.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'request-failed',
    });

    const empty = client({ fetchImpl: async () => response('', 200) });
    await expect(empty.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'malformed-response',
    });

    const refused = client({ fetchImpl: async () => response({ error: 'no' }, 503) });
    await expect(refused.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'request-failed',
    });
  });

  it('unreadable or loose-mode token file refuses without fetch', async () => {
    const fetchImpl = vi.fn(async () => response(runnerEnvelope()));
    const loose = tokenFile(tempDir(), 0o644);
    const api = client({ fetchImpl, readTokenPath: loose });

    await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'token-unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();

    const missing = client({
      fetchImpl,
      readTokenPath: join(tempDir(), 'missing-token'),
    });
    await expect(missing.runners()).resolves.toEqual({ ok: false, reason: 'token-unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('missing or unreadable registry file refuses admission', async () => {
    const fetchImpl = vi.fn(async () => response(runnerEnvelope()));
    const api = client({
      fetchImpl,
      registryPath: join(tempDir(), 'missing-registry'),
    });

    await expect(
      api.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('malformed response record is refused, never treated as ok', async () => {
    const api = client({
      fetchImpl: async () => response(runnerJobEnvelope({ jobId: 42, state: 'pending' })),
    });
    await expect(api.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'malformed-response',
    });

    const invalidJson = client({ fetchImpl: async () => response('{', 200) });
    await expect(invalidJson.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'malformed-response',
    });

    const nonObject = client({ fetchImpl: async () => response([], 200) });
    await expect(nonObject.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'malformed-response',
    });
  });

  it('non-array runners payload refuses admission', async () => {
    const api = client({
      fetchImpl: async () => response({ operationId: OPERATION_ID, code: 'OK', result: {} }),
    });
    await expect(
      api.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
  });

  it('null and undefined inputs return typed refusals', async () => {
    const api = client({ fetchImpl: async () => response(runnerEnvelope()) });
    await expect(api.submit(null as unknown as ShadowPendingEntry)).resolves.toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    await expect(api.status(undefined as unknown as string)).resolves.toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    await expect(
      api.check(null as unknown as { attemptId: string; runnerId: string; sshSessionId: string }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
  });

  it('throwing getter on response or input is refused without throwing', async () => {
    let getterCalls = 0;
    const hostileResponse = {
      status: 200,
      ok: true,
      get body(): never {
        getterCalls += 1;
        throw new Error('boom');
      },
    } as unknown as Response;
    const api = client({ fetchImpl: async () => hostileResponse });
    await expect(api.status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'malformed-response',
    });
    const hostileStatus = {
      get status(): never {
        throw new Error('boom');
      },
    } as unknown as Response;
    await expect(client({ fetchImpl: async () => hostileStatus }).status('attempt-1.s1')).resolves.toEqual({
      ok: false,
      reason: 'request-failed',
    });

    let trapCalls = 0;
    const hostileInput = new Proxy(
      {},
      {
        get: () => {
          trapCalls += 1;
          throw new Error('boom');
        },
        ownKeys: () => {
          trapCalls += 1;
          throw new Error('boom');
        },
      },
    );
    await expect(api.submit(hostileInput as unknown as ShadowPendingEntry)).resolves.toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    // The hostile body getter was reached once and contained; the hostile input was never touched.
    expect(getterCalls).toBe(1);
    expect(trapCalls).toBe(0);
  });

  it('per-call timeout aborts and returns timeout', async () => {
    let aborted = false;
    const fetchImpl: ShadowPullFetch = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
    const api = client({ fetchImpl, timeoutMs: 10 });

    await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'timeout' });
    expect(aborted).toBe(true);

    const hangingBody = client({
      timeoutMs: 10,
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }), { status: 200 }),
    });
    await expect(hangingBody.runners()).resolves.toEqual({ ok: false, reason: 'timeout' });
  });

  it('unhealthy or stale runner is skipped with a reason code', async () => {
    const unhealthy = client({
      fetchImpl: async () => response(runnerEnvelope()),
      fileMode: async () => 0o644,
    });
    await expect(
      unhealthy.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'doctor-not-ok' });

    const staleRegistry = tempDir();
    const stalePath = join(staleRegistry, 'registry.json');
    writeFileSync(
      stalePath,
      JSON.stringify({
        schemaVersion: 1,
        runners: [
          {
            runnerId: 'runner-1',
            host: 'host-1',
            leaseScope: 'scope-1',
            credentialFile: '/runner/credential',
            maxHeartbeatAgeMs: 1_000,
          },
        ],
      }),
      { mode: 0o600, encoding: 'utf8' },
    );
    const stale = client({
      fetchImpl: async () => response(runnerEnvelope(2_000)),
      registryPath: stalePath,
    });
    await expect(
      stale.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'liveness-stale' });
  });

  it('an unknown doctor line is doctor-not-ok, never admitted', async () => {
    const api = client({
      fetchImpl: async () => response({
        operationId: OPERATION_ID,
        code: 'OK',
        result: [{ runnerId: 'another-runner', ageMs: 1 }],
      }),
    });
    await expect(
      api.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'doctor-not-ok' });
  });

  it('runner with unfinished shadow job refuses admission', async () => {
    const fetchImpl: ShadowPullFetch = async (input) => {
      if (String(input).endsWith('/v1/runner-jobs')) {
        return response(runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'queued' }), 202);
      }
      return response(runnerEnvelope());
    };
    const api = client({ fetchImpl });
    await expect(api.submit(pending())).resolves.toEqual({
      outcome: 'submitted',
      jobId: 'attempt-1.s1',
    });
    await expect(
      api.check({ attemptId: 'attempt-2', runnerId: 'runner-1', sshSessionId: 'session-2' }),
    ).resolves.toEqual({ outcome: 'refused', reasonCode: 'runner-busy' });
  });

  it('tokens are not in argv or logs', async () => {
    const logs: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });
    }
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      logs.push(String(chunk));
      return true;
    });
    let capturedUrl = '';
    let capturedBody = '';
    let capturedAuthorization = '';
    const fetchImpl: ShadowPullFetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? '');
      capturedAuthorization = new Headers(init?.headers).get('authorization') ?? '';
      return response(runnerJobEnvelope({ jobId: 'attempt-1.s1', status: 'queued' }), 202);
    };
    const api = client({ fetchImpl });
    const result = await api.submit(pending());

    // The token travels only in the authorization header, never in the URL or the body.
    expect(capturedAuthorization).toContain(TOKEN);
    expect(capturedUrl).not.toContain(TOKEN);
    expect(capturedBody).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);

    // A failing call that carries the token in its own error text leaks it nowhere.
    const failing = client({
      fetchImpl: async () => {
        throw new Error(`connect failed with ${TOKEN}`);
      },
    });
    const failure = await failing.submit(pending());
    const status = await failing.status('attempt-1.s1');
    expect(JSON.stringify([failure, status])).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(TOKEN);
    stderr.mockRestore();
  });
});
