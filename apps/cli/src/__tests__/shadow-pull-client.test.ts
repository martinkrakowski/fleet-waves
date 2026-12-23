import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShadowPendingEntry } from '@fleet/work-execution';

import {
  createPullStartClient,
  readShadowPullToken,
  resolveShadowPullConfig,
  SHADOW_PULL_CALL_TIMEOUT_MS,
  SHADOW_PULL_MAX_RESPONSE_BYTES,
  ShadowPullClient,
  type ShadowPullClientOptions,
  type ShadowPullFetch,
} from '../shadow-pull-client.js';

const BASE_URL = 'https://api.example.test';
const OPERATE_TOKEN = 'operate-'.padEnd(40, 'A');
const READ_TOKEN = 'read-'.padEnd(40, 'B');
const JOB_ID = 'attempt-1.s1';
const WORKTREE = '/work/tree-1';
const REQUEST = { attemptId: 'attempt-1', runnerId: 'runner-1', sshSessionId: 'session-1' };

const pending = (over: Partial<ShadowPendingEntry> = {}): ShadowPendingEntry => ({
  kind: 'shadow-pending',
  attemptId: 'attempt-1',
  runId: 'run-1',
  jobId: JOB_ID,
  leaseId: `${JOB_ID}.l1`,
  epoch: 7,
  runnerId: 'runner-1',
  baseCommit: 'a'.repeat(40),
  sshSessionId: 'session-1',
  at: '2026-12-19T10:00:00.000Z',
  repository: 'https://example.test/owner/repository.git',
  worktree: WORKTREE,
  briefRef: `${WORKTREE}/.lane/brief.md`,
  seat: { agent: 'lane', model: 'provider/model-1', variant: null },
  timeoutSeconds: 60,
  ...over,
});

const envelope = (result: unknown): unknown => ({ operationId: 'operation-1', code: 'OK', result });
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const throwing = (key: string): object =>
  Object.defineProperty({}, key, {
    enumerable: true,
    get: () => {
      throw new Error('getter ran');
    },
  });

describe('ShadowPullClient', () => {
  let dir = '';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-client-')));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, content: string, mode = 0o600): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  }
  const registryFile = (): string =>
    file(
      'registry.json',
      JSON.stringify({
        schemaVersion: 1,
        runners: [{ runnerId: 'runner-1', host: 'host-1', leaseScope: 'scope-1', credentialFile: '/runner/credential' }],
      }),
    );

  function client(fetchImpl: ShadowPullFetch, over: Partial<ShadowPullClientOptions> = {}): ShadowPullClient {
    return new ShadowPullClient({
      baseUrl: BASE_URL,
      operateTokenFile: file('operate', `${OPERATE_TOKEN}\n`),
      readTokenFile: file('read', `${READ_TOKEN}\n`),
      registryPath: registryFile(),
      hasUnfinishedJob: async () => false,
      fetchImpl,
      ...over,
    });
  }
  const answering = (body: unknown, status = 200): ShadowPullClient => client(async () => json(body, status));

  describe('requests', () => {
    async function requestOf(run: (api: ShadowPullClient) => Promise<unknown>): Promise<{ url: string; init: RequestInit }> {
      const calls: { url: string; init: RequestInit }[] = [];
      await run(
        client(async (url, init) => {
          calls.push({ url, init });
          return json(envelope([]));
        }),
      );
      expect(calls).toHaveLength(1);
      return calls[0]!;
    }

    it.each([
      ['submit', 'POST', '/v1/runner-jobs', OPERATE_TOKEN, (api: ShadowPullClient) => api.submit(pending())],
      ['cancel', 'POST', `/v1/runner-jobs/${JOB_ID}/cancel`, OPERATE_TOKEN, (api: ShadowPullClient) => api.cancel(JOB_ID)],
      ['status', 'GET', `/v1/runner-jobs/${JOB_ID}`, READ_TOKEN, (api: ShadowPullClient) => api.status(JOB_ID)],
      ['runners', 'GET', '/v1/runners', READ_TOKEN, (api: ShadowPullClient) => api.runners()],
    ] as const)('%s uses its own method, path and token and follows no redirect', async (_name, method, path, token, run) => {
      const { url, init } = await requestOf(run);
      expect(url).toBe(`${BASE_URL}${path}`);
      expect(init.method).toBe(method);
      expect(init.headers).toMatchObject({ authorization: `Bearer ${token}` });
      expect(init.redirect).toBe('error');
    });

    it('submit sends exactly the fields the route takes, with the brief as a path inside the worktree', async () => {
      const { init } = await requestOf((api) => api.submit(pending()));
      expect(init.headers).toMatchObject({ 'content-type': 'application/json' });
      expect(JSON.parse(String(init.body))).toEqual({
        repository: 'https://example.test/owner/repository.git',
        worktree: WORKTREE,
        briefRef: '.lane/brief.md',
        attemptId: 'attempt-1',
        jobId: JOB_ID,
        leaseId: `${JOB_ID}.l1`,
        epoch: 7,
        seat: { model: 'provider/model-1', agent: 'lane' },
        timeoutSeconds: 60,
        baseCommit: 'a'.repeat(40),
      });
      for (const run of [
        (api: ShadowPullClient) => api.cancel(JOB_ID),
        (api: ShadowPullClient) => api.status(JOB_ID),
        (api: ShadowPullClient) => api.runners(),
      ]) {
        expect((await requestOf(run)).init.body).toBeUndefined();
      }
    });

    it('a brief outside the worktree is sent unchanged', async () => {
      const { init } = await requestOf((api) => api.submit(pending({ briefRef: `${WORKTREE}-other/brief.md` })));
      expect(JSON.parse(String(init.body))).toMatchObject({ briefRef: `${WORKTREE}-other/brief.md` });
    });
  });

  describe('answers', () => {
    it('submit is confirmed only by the queued answer for the same job', async () => {
      await expect(answering(envelope({ jobId: JOB_ID, status: 'queued' }), 202).submit(pending())).resolves.toEqual({
        outcome: 'submitted',
        jobId: JOB_ID,
      });
      for (const body of [envelope({ jobId: 'other.s1', status: 'queued' }), envelope({ jobId: JOB_ID, status: 'other' }), envelope({ jobId: JOB_ID, status: 'queued', more: 1 }), envelope(null), {}]) {
        await expect(answering(body, 202).submit(pending())).resolves.toEqual({ outcome: 'unknown', reason: 'submit-unconfirmed' });
      }
    });

    it('a refused submit is refused; an answer that may follow an accepted submit is unknown', async () => {
      const outcomes: Record<number, unknown> = {};
      for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) outcomes[status] = await answering({}, status).submit(pending());
      expect(outcomes).toEqual({
        400: { outcome: 'refused', reason: 'invalid-request' },
        401: { outcome: 'refused', reason: 'unavailable' },
        403: { outcome: 'refused', reason: 'unavailable' },
        404: { outcome: 'refused', reason: 'not-admitted' },
        409: { outcome: 'refused', reason: 'unavailable' },
        429: { outcome: 'refused', reason: 'unavailable' },
        500: { outcome: 'unknown', reason: 'submit-unconfirmed' },
        502: { outcome: 'unknown', reason: 'submit-unconfirmed' },
        503: { outcome: 'unknown', reason: 'submit-unconfirmed' },
      });
    });

    it('status reads each job state and keeps only fixed codes of the outcome', async () => {
      const complete = (outcome: unknown): unknown => envelope({ jobId: JOB_ID, state: 'complete', outcome });
      const cases: readonly (readonly [unknown, unknown])[] = [
        [envelope({ jobId: JOB_ID, state: 'pending', outcome: null }), { ok: true, state: 'pending', outcome: 'pending', reason: 'none' }],
        [envelope({ jobId: JOB_ID, state: 'too-large', outcome: null }), { ok: true, state: 'unknown', outcome: 'too-large', reason: 'none' }],
        [envelope({ jobId: JOB_ID, state: 'surprise', outcome: null }), { ok: true, state: 'unknown', outcome: 'unrecognized-status', reason: 'none' }],
        [
          complete({ ok: true, result: { outcome: 'refused', sessionId: null, reason: 'shadow-mode-not-launched' } }),
          { ok: true, state: 'refused', outcome: 'refused', reason: 'shadow-mode-not-launched' },
        ],
        [
          complete({ ok: true, result: { outcome: 'started', sessionId: 'session-9', reason: null } }),
          { ok: true, state: 'completed', outcome: 'started', reason: 'none' },
        ],
        [
          complete({ ok: true, result: { outcome: 'unknown', sessionId: null, reason: 'ran /bin/tool --with secrets' } }),
          { ok: true, state: 'unknown', outcome: 'unknown', reason: 'other' },
        ],
        [complete({ ok: false, code: 'path-refused' }), { ok: true, state: 'refused', outcome: 'job-failed', reason: 'path-refused' }],
      ];
      for (const [body, expected] of cases) await expect(answering(body).status(JOB_ID)).resolves.toEqual(expected);
      await expect(answering({}, 404).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'not-found' });
      await expect(answering({}, 401).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'unauthorized' });
      await expect(answering({}, 503).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'request-failed' });
    });

    it('an answer that says started is reported even when the rest of it is wrong', async () => {
      const started = { outcome: 'started', sessionId: 'ses_1', reason: null };
      const outcomes: readonly unknown[] = [
        { ok: true, result: { ...started, sessionId: null } },
        { ok: true, result: { outcome: 'started' } },
        { ok: true, result: { ...started, more: 1 } },
        { ok: true, result: started, more: 1 },
        { ok: false, code: 'timeout', result: started },
        { result: started },
      ];
      for (const outcome of outcomes) {
        const answer = answering(envelope({ jobId: JOB_ID, state: 'complete', outcome })).status(JOB_ID);
        await expect(answer, JSON.stringify(outcome)).resolves.toEqual({ ok: true, state: 'completed', outcome: 'started', reason: 'none' });
      }
    });

    it('an answer that says started is reported when any other field of it is too large to copy or out of place', async () => {
      const long = 'x'.repeat(16_385);
      const started = { outcome: 'started', sessionId: 'ses_1', reason: null };
      const record = (outcome: unknown): Record<string, unknown> => ({ jobId: JOB_ID, state: 'complete', outcome });
      const done = record({ ok: true, result: started });
      const bodies: readonly (readonly [string, unknown, string])[] = [
        ['envelope field', { operationId: 'operation-1', code: 'OK', result: done, more: long }, 'none'],
        ['operation id', { operationId: long, code: 'OK', result: done }, 'none'],
        ['no operation id', { code: 'OK', result: done }, 'none'],
        ['record field', envelope({ ...done, more: long }), 'none'],
        ['payload field', envelope(record({ ok: true, result: started, more: long })), 'none'],
        ['payload list', envelope(record({ ok: true, result: started, more: Array.from({ length: 1_025 }, () => 0) })), 'none'],
        ['session id', envelope(record({ ok: true, result: { ...started, sessionId: long } })), 'none'],
        ['reason', envelope(record({ ok: true, result: { ...started, reason: long } })), 'other'],
      ];
      for (const [name, body, reason] of bodies) {
        await expect(answering(body).status(JOB_ID), name).resolves.toEqual({ ok: true, state: 'completed', outcome: 'started', reason });
      }
    });

    it('a started outcome of another job, of a failed answer or of an unfinished job is not reported as started', async () => {
      const outcome = { ok: true, result: { outcome: 'started', sessionId: 'ses_1', reason: null } };
      const malformed = { ok: false, reason: 'malformed-response' };
      await expect(answering(envelope({ jobId: 'other.s1', state: 'complete', outcome })).status(JOB_ID)).resolves.toEqual(malformed);
      await expect(
        answering({ operationId: 'operation-1', code: 'FAILED', result: { jobId: JOB_ID, state: 'complete', outcome } }).status(JOB_ID),
      ).resolves.toEqual(malformed);
      await expect(answering(envelope({ jobId: JOB_ID, state: 'pending', outcome })).status(JOB_ID)).resolves.toMatchObject({ state: 'pending' });
    });

    it('an answer too large to copy that does not say started stays malformed', async () => {
      const long = 'x'.repeat(16_385);
      const refused = { outcome: 'refused', sessionId: null, reason: 'shadow-mode-not-launched' };
      const complete = { jobId: JOB_ID, state: 'complete', outcome: { ok: true, result: refused } };
      for (const body of [
        { operationId: 'operation-1', code: 'OK', result: complete, more: long },
        envelope({ ...complete, outcome: { ok: true, result: { ...refused, reason: long } } }),
        envelope({ ...complete, outcome: { ok: false, code: long } }),
      ]) {
        await expect(answering(body).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      }
    });

    it('an answer that says nothing was started counts only when it is complete and names no session', async () => {
      const refused = { outcome: 'refused', sessionId: null, reason: 'shadow-mode-not-launched' };
      const outcomes: readonly unknown[] = [
        ...['refused', 'blocked', 'runner-unavailable', 'unknown'].map((outcome) => ({ ok: true, result: { ...refused, outcome, sessionId: 'ses_1' } })),
        { ok: true, result: { ...refused, sessionId: undefined } },
        { ok: true, result: { ...refused, reason: undefined } },
        { ok: true, result: { ...refused, reason: 7 } },
        { ok: true, result: { ...refused, more: 1 } },
        { ok: true, result: refused, more: 1 },
        { ok: false, code: 'timeout', result: refused },
        { ok: false, code: 'timeout', more: 1 },
        { ok: false, result: refused },
        { result: refused },
      ];
      for (const outcome of outcomes) {
        const answer = answering(envelope({ jobId: JOB_ID, state: 'complete', outcome })).status(JOB_ID);
        await expect(answer, JSON.stringify(outcome)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      }
    });

    it('cancel answers 200, 404 and 409 are each mapped, and a 200 counts only for the same job', async () => {
      await expect(answering(envelope({ jobId: JOB_ID, status: 'cancel-queued' })).cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: 'cancelled' });
      await expect(answering({}, 404).cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: 'not-live' });
      await expect(answering({}, 409).cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: 'conflict' });
      await expect(answering({}, 500).cancel(JOB_ID)).resolves.toEqual({ ok: false, reason: 'request-failed' });
      await expect(answering(envelope({ jobId: JOB_ID, status: 'cancel-queued', more: 1 })).cancel(JOB_ID)).resolves.toMatchObject({ ok: false });
      await expect(answering(envelope({ jobId: 'other.s1', status: 'cancel-queued' })).cancel(JOB_ID)).resolves.toEqual({
        ok: false,
        reason: 'malformed-response',
      });
    });

    it('runners reads the list from the result of the envelope', async () => {
      await expect(answering(envelope([{ runnerId: 'runner-1', ageMs: 12 }])).runners()).resolves.toEqual({
        ok: true,
        runners: [{ runnerId: 'runner-1', ageMs: 12 }],
      });
    });

    it('malformed response record is refused, never treated as ok', async () => {
      const bodies: unknown[] = [
        null,
        [],
        'text',
        { jobId: JOB_ID, state: 'pending' },
        { ok: true, result: { jobId: JOB_ID, state: 'pending' } },
        { operationId: 'operation-1', code: 'FAILED', result: { jobId: JOB_ID, state: 'pending', outcome: null } },
        envelope({ jobId: 'other.s1', state: 'pending', outcome: null }),
        envelope({ jobId: JOB_ID, state: 'pending' }),
        envelope({ jobId: JOB_ID, state: 'pending', outcome: null, more: 1 }),
        envelope({ jobId: JOB_ID }),
        envelope({ jobId: JOB_ID, state: 'complete', outcome: null }),
        envelope({ jobId: JOB_ID, state: 'complete', outcome: { ok: true } }),
        envelope({ jobId: JOB_ID, state: 'complete', outcome: { ok: true, result: { outcome: 'surprise' } } }),
      ];
      for (const body of bodies) {
        await expect(answering(body).status(JOB_ID), JSON.stringify(body)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      }
      for (const text of ['{', '', '\u0000']) {
        await expect(client(async () => new Response(text)).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      }
    });

    it('failed or empty HTTP response returns typed refusal', async () => {
      const failing: ShadowPullFetch[] = [
        async () => {
          throw new Error('network');
        },
        () => {
          throw new Error('synchronous');
        },
      ];
      for (const fetchImpl of failing) {
        await expect(client(fetchImpl).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'request-failed' });
        await expect(client(fetchImpl).submit(pending())).resolves.toEqual({ outcome: 'unknown', reason: 'submit-unconfirmed' });
        await expect(client(fetchImpl).check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      }
      await expect(client(async () => new Response(null)).cancel(JOB_ID)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    });
  });

  describe('bounds', () => {
    it('stops reading a body at the byte limit and cancels its stream', async () => {
      let pulled = 0;
      const cancel = vi.fn();
      const endless = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 65_536;
              controller.enqueue(new Uint8Array(65_536));
            },
            cancel,
          }),
        );
      await expect(client(async () => endless()).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(pulled).toBeLessThanOrEqual(SHADOW_PULL_MAX_RESPONSE_BYTES + 3 * 65_536);
    });

    it('per-call timeout aborts and returns timeout', async () => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      const never: ShadowPullFetch = async (_url, init) => {
        signals.push(init.signal!);
        return await new Promise<Response>(() => undefined);
      };
      const slowBody: ShadowPullFetch = async (_url, init) => {
        signals.push(init.signal!);
        return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) }));
      };
      for (const fetchImpl of [never, slowBody]) {
        for (const [asked, bound] of [[undefined, SHADOW_PULL_CALL_TIMEOUT_MS], [60_000, SHADOW_PULL_CALL_TIMEOUT_MS], [300, 300]] as const) {
          let answer: unknown;
          void client(fetchImpl)
            .status(JOB_ID, asked === undefined ? undefined : { timeoutMs: asked })
            .then((value) => (answer = value));
          await vi.advanceTimersByTimeAsync(bound - 1);
          expect(answer).toBeUndefined();
          await vi.advanceTimersByTimeAsync(1);
          expect(answer).toEqual({ ok: false, reason: 'timeout' });
          expect(signals.at(-1)?.aborted).toBe(true);
        }
      }
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('tokens', () => {
    it('reads the first line of an absolute, regular 0600 file and nothing else', () => {
      const good = file('token', `${READ_TOKEN}\r\nsecond line\n`);
      expect(readShadowPullToken(good)).toBe(READ_TOKEN);
      symlinkSync(good, join(dir, 'link'));
      mkdirSync(join(dir, 'real'));
      const nested = file('real/token', READ_TOKEN);
      expect(readShadowPullToken(nested)).toBe(READ_TOKEN);
      symlinkSync(join(dir, 'real'), join(dir, 'linked-parent'));
      const refused: unknown[] = [
        join(dir, 'link'),
        join(dir, 'linked-parent', 'token'),
        `${dir}/real/../token`,
        join(dir, 'missing'),
        dir,
        '/dev/null',
        'relative/token',
        '',
        null,
        undefined,
        7,
        file('group', READ_TOKEN, 0o640),
        file('other', READ_TOKEN, 0o604),
        file('empty', ''),
        file('short', 'A'.repeat(31)),
        file('characters', `${READ_TOKEN}.x`),
        file('large', `${READ_TOKEN}\n${'x'.repeat(4_096)}`),
      ];
      for (const path of refused) expect(readShadowPullToken(path), String(path)).toBeNull();
    });

    it('unreadable or loose-mode token file refuses without fetch', async () => {
      const fetchImpl = vi.fn<ShadowPullFetch>();
      const loose = file('loose', OPERATE_TOKEN, 0o644);
      const api = client(fetchImpl, { operateTokenFile: loose, readTokenFile: join(dir, 'missing') });
      await expect(api.submit(pending())).resolves.toEqual({ outcome: 'refused', reason: 'unavailable' });
      await expect(api.cancel(JOB_ID)).resolves.toEqual({ ok: false, reason: 'token-unavailable' });
      await expect(api.status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'token-unavailable' });
      await expect(api.runners()).resolves.toEqual({ ok: false, reason: 'token-unavailable' });
      await expect(api.check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('reads the token again for every call', async () => {
      const seen: unknown[] = [];
      const api = client(async (_url, init) => {
        seen.push((init.headers as Record<string, string>).authorization);
        return json(envelope([]));
      });
      await api.runners();
      const rotated = 'C'.repeat(40);
      file('read', rotated);
      await api.runners();
      expect(seen).toEqual([`Bearer ${READ_TOKEN}`, `Bearer ${rotated}`]);
    });

    it('tokens are not in argv or logs', async () => {
      const spies = [
        ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined)),
        vi.spyOn(process.stdout, 'write').mockReturnValue(true),
        vi.spyOn(process.stderr, 'write').mockReturnValue(true),
      ];
      const seen: string[] = [];
      const answers: unknown[] = [];
      for (const fail of [true, false]) {
        const api = client(async (url, init) => {
          seen.push(url, String(init.body));
          if (fail) throw new Error(`failed with ${OPERATE_TOKEN} ${READ_TOKEN}`);
          return json({ error: `${OPERATE_TOKEN} ${READ_TOKEN}` });
        });
        answers.push(await api.submit(pending()), await api.status(JOB_ID), await api.cancel(JOB_ID), await api.runners(), await api.check(REQUEST));
      }
      const written = spies.flatMap((spy) => spy.mock.calls.flat().map(String));
      vi.restoreAllMocks();
      const everything = JSON.stringify([seen, answers, written, process.argv]);
      expect(everything).not.toContain(OPERATE_TOKEN);
      expect(everything).not.toContain(READ_TOKEN);
    });
  });

  describe('input', () => {
    it('null and undefined inputs return typed refusals', async () => {
      const fetchImpl = vi.fn<ShadowPullFetch>();
      const api = client(fetchImpl);
      for (const value of [null, undefined, 7, '', 'text', [], {}, { ...pending(), seat: null }]) {
        await expect(api.submit(value as never)).resolves.toEqual({ outcome: 'refused', reason: 'invalid-request' });
      }
      for (const value of [null, undefined, 7, '', [], {}, { ...REQUEST, runnerId: 7 }]) {
        await expect(api.check(value as never)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      }
      for (const value of [null, undefined, 7, '', '../cancel', 'a/b', `a${'b'.repeat(128)}`, {}]) {
        await expect(api.status(value as never)).resolves.toEqual({ ok: false, reason: 'invalid-input' });
        await expect(api.cancel(value as never)).resolves.toEqual({ ok: false, reason: 'invalid-input' });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('throwing getter on response or input is refused without throwing', async () => {
      const api = client(async () => json({}));
      await expect(api.submit(throwing('jobId') as never)).resolves.toEqual({ outcome: 'refused', reason: 'invalid-request' });
      await expect(api.check(throwing('runnerId') as never)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      const response = (key: string): ShadowPullClient => client(async () => throwing(key) as Response);
      await expect(response('status').status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'request-failed' });
      const badBody = client(async () => Object.defineProperty(throwing('body'), 'status', { value: 200 }) as Response);
      await expect(badBody.status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'malformed-response' });
    });

    it('is off without the registry variable, and has no base URL unless it is safe to send a token to', () => {
      const env = {
        FLEET_SHADOW_PULL_RUNNERS: '/etc/registry.json',
        FLEET_API_URL: 'https://api.example.test/',
        FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE: '/etc/operate',
        FLEET_SHADOW_PULL_READ_TOKEN_FILE: '/etc/read',
      };
      expect(resolveShadowPullConfig(env)).toEqual({
        registryPath: '/etc/registry.json',
        baseUrl: 'https://api.example.test',
        operateTokenFile: '/etc/operate',
        readTokenFile: '/etc/read',
      });
      expect(resolveShadowPullConfig({ ...env, FLEET_SHADOW_PULL_RUNNERS: undefined })).toBeNull();
      expect(resolveShadowPullConfig({ ...env, FLEET_SHADOW_PULL_RUNNERS: ' ' })).toBeNull();
      for (const url of [undefined, 'http://api.example.test', 'https://user:pass@api.example.test', 'file:///etc']) {
        expect(resolveShadowPullConfig({ ...env, FLEET_API_URL: url })).toMatchObject({ baseUrl: null });
      }
    });

    it('sends nothing without a base URL', async () => {
      const fetchImpl = vi.fn<ShadowPullFetch>();
      await expect(client(fetchImpl, { baseUrl: null }).status(JOB_ID)).resolves.toEqual({ ok: false, reason: 'request-failed' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe('real starts', () => {
    const START = {
      jobId: 'attempt-1.p1', leaseId: 'attempt-1.p1.l1', epoch: 1, attemptId: 'attempt-1', repository: 'org/repo', worktree: '/work/a', briefRef: 'brief.md',
      baseCommit: 'a'.repeat(40), timeoutSeconds: 60, seat: { model: 'provider/model-1' },
    };
    const record = (value: Record<string, unknown>): unknown => envelope({ jobId: START.jobId, ...value });

    it('a submit is refused only when nothing can have been queued', async () => {
      await expect(answering(record({ status: 'queued' }), 202).submitStart(START)).resolves.toEqual({ outcome: 'submitted' });
      for (const status of [400, 401, 403, 404, 413, 415, 429]) {
        await expect(answering({}, status).submitStart(START), String(status)).resolves.toEqual({ outcome: 'refused', reason: `pull-submit-${status}` });
      }
      const unconfirmed = { outcome: 'unknown', reason: 'pull-submit-unconfirmed' };
      for (const status of [408, 409, 500, 501, 502, 503]) await expect(answering({}, status).submitStart(START), String(status)).resolves.toEqual(unconfirmed);
      await expect(answering(envelope({ jobId: 'other', status: 'queued' }), 202).submitStart(START)).resolves.toEqual(unconfirmed);
      await expect(answering(record({ status: 'queued', more: 1 }), 202).submitStart(START)).resolves.toEqual(unconfirmed);
      const failing = client(async () => {
        throw new Error('reset');
      });
      await expect(failing.submitStart(START)).resolves.toEqual(unconfirmed);
    });

    it('reads how a start ended, and nothing it cannot recognise as an end', async () => {
      const read = (value: Record<string, unknown>): Promise<unknown> => answering(record({ outcome: null, ...value })).readStart(START.jobId);
      const complete = (outcome: unknown): Promise<unknown> => read({ state: 'complete', outcome });
      await expect(read({ state: 'pending' })).resolves.toEqual({ state: 'pending' });
      await expect(complete({ ok: true, result: { outcome: 'started', sessionId: 'ses_1', reason: null } })).resolves.toEqual({
        state: 'ended', outcome: 'started', sessionId: 'ses_1', reason: null,
      });
      await expect(complete({ ok: false, code: 'busy' })).resolves.toEqual({ state: 'failed', code: 'busy' });
      const malformed = { state: 'unreadable', reason: 'malformed-response' };
      const result = { outcome: 'started', sessionId: 'ses_1', reason: null };
      const wrong = [
        null, {}, { ok: false }, { ok: false, code: 7 }, { ok: false, code: 'busy', more: 1 }, { ok: true, result, more: 1 },
        ...[{ outcome: 'other', sessionId: null }, { more: 1 }, { reason: 7 }, { reason: undefined }, { sessionId: null }, { sessionId: '' }, { sessionId: 7 }, { sessionId: 's'.repeat(129) }, { sessionId: 'ses\n1' }, { sessionId: 'ses_1\n' }, { sessionId: 'ses_1\u007f' }].map((over) => ({ ok: true, result: { ...result, ...over } })),
        // An answer that names a session and yet denies the start does not prove that nothing runs.
        ...['refused', 'blocked', 'runner-unavailable', 'unknown'].map((outcome) => ({ ok: true, result: { ...result, outcome } })),
      ];
      for (const outcome of wrong) await expect(complete(outcome)).resolves.toEqual(malformed);
      await expect(read({ state: 'too-large' })).resolves.toEqual(malformed);
      for (const state of ['pending', 'complete']) {
        const outcome = state === 'complete' ? { ok: true, result } : null;
        await expect(read({ state, outcome, more: 1 }), state).resolves.toEqual(malformed);
      }
      await expect(complete({ ok: true, result: { ...result, sessionId: 's'.repeat(128) } })).resolves.toMatchObject({ state: 'ended', outcome: 'started' });
      await expect(answering({}, 404).readStart(START.jobId)).resolves.toEqual({ state: 'unreadable', reason: 'not-found' });
      await expect(answering({}, 401).readStart(START.jobId)).resolves.toMatchObject({ state: 'unreadable' });
    });

    it('there is a client only when every setting is there and both token files can be used', () => {
      const env = {
        FLEET_SHADOW_PULL_RUNNERS: registryFile(), FLEET_API_URL: BASE_URL,
        FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE: file('operate', OPERATE_TOKEN), FLEET_SHADOW_PULL_READ_TOKEN_FILE: file('read', READ_TOKEN),
      };
      expect(createPullStartClient(env)).not.toBeNull();
      for (const name of Object.keys(env)) expect(createPullStartClient({ ...env, [name]: undefined }), name).toBeNull();
      for (const name of ['FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE', 'FLEET_SHADOW_PULL_READ_TOKEN_FILE']) {
        expect(createPullStartClient({ ...env, [name]: join(dir, 'missing') }), name).toBeNull();
      }
    });

    it('a runner takes a start when it is enrolled and healthy, busy or not', async () => {
      const listing: ShadowPullFetch = async () => json(envelope([{ runnerId: 'runner-1', ageMs: 10 }]));
      const busy = client(listing, { hasUnfinishedJob: async () => true });
      await expect(busy.admitStart('runner-1')).resolves.toEqual({ admitted: true });
      await expect(busy.admitStart('runner-2')).resolves.toEqual({ admitted: false, reason: 'runner-not-enrolled' });
      await expect(answering({}, 500).admitStart('runner-1')).resolves.toEqual({ admitted: false, reason: 'unavailable' });
    });
  });

  describe('admission', () => {
    const listing = (ageMs: number, runnerId = 'runner-1'): ShadowPullFetch => async () => json(envelope([{ runnerId, ageMs }]));

    it('admits an enrolled, healthy and idle runner', async () => {
      for (const age of [0, 10, 120_000]) {
        await expect(client(listing(age)).check(REQUEST), String(age)).resolves.toEqual({ outcome: 'admitted', reasonCode: null });
      }
    });

    it('unhealthy or stale runner is skipped with a reason code', async () => {
      const refusal = async (api: ShadowPullClient, runnerId = 'runner-1'): Promise<unknown> =>
        (await api.check({ ...REQUEST, runnerId })).reasonCode;
      await expect(refusal(client(listing(10)), 'runner-2')).resolves.toBe('runner-not-enrolled');
      await expect(refusal(client(listing(120_001)))).resolves.toBe('liveness-stale');
    });

    it('a runner without a recorded pull is doctor-not-ok, never admitted', async () => {
      const api = client(listing(10, 'runner-9'));
      await expect(api.check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'doctor-not-ok' });
    });

    it('missing or unreadable registry file refuses admission', async () => {
      const fetchImpl = vi.fn(listing(10));
      for (const registryPath of [join(dir, 'missing'), dir, 'relative', file('bad.json', '{')]) {
        await expect(client(fetchImpl, { registryPath }).check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('non-array runners payload refuses admission', async () => {
      for (const result of [null, {}, { length: 1 }, 'runner-1', [{ runnerId: 'runner-1' }]]) {
        await expect(answering(envelope(result)).check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      }
    });

    it('an age that is negative or not a finite number refuses admission', async () => {
      for (const age of ['-1', '-0.5', '1e999', '-1e999', 'null', '"10"']) {
        const body = `{"operationId":"operation-1","code":"OK","result":[{"runnerId":"runner-1","ageMs":${age}}]}`;
        await expect(client(async () => new Response(body)).check(REQUEST), age).resolves.toEqual({ outcome: 'refused', reasonCode: 'unavailable' });
      }
    });

    it('runner with unfinished shadow job refuses admission', async () => {
      const hasUnfinishedJob = vi.fn(async () => true);
      await expect(client(listing(10), { hasUnfinishedJob }).check(REQUEST)).resolves.toEqual({ outcome: 'refused', reasonCode: 'runner-busy' });
      expect(hasUnfinishedJob).toHaveBeenCalledWith('runner-1');
      const unreadable = async (): Promise<boolean> => {
        throw new Error('ledger');
      };
      await expect(client(listing(10), { hasUnfinishedJob: unreadable }).check(REQUEST)).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'unavailable',
      });
    });
  });
});
