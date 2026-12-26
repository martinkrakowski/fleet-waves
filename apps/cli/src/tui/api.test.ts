import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import {
  MAX_PERMISSIONS,
  MAX_QUESTIONS,
  MAX_RESPONSE_BYTES,
  createTuiApiClient,
  exchangeSessionToken,
} from './api.js';

const BASE = 'http://api.test';
const TOKEN = 'tok-in-memory';

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(
  status: number,
  body: unknown,
  calls: Call[] = [],
): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, text: async () => text } as unknown as Response;
  }) as unknown as typeof fetch;
}

const question = (over: Record<string, unknown> = {}) => ({
  questionId: 'q-1',
  revision: 2,
  title: 'Pick one',
  body: 'Body text',
  options: [{ id: 'o-1', label: 'One', consequence: 'does one' }],
  recommendation: { optionId: 'o-1', because: 'it is simplest' },
  doorKind: 'two-way',
  state: 'open',
  ...over,
});

const okQuestions = (questions: unknown[]) => ({ operationId: 'op', code: 'OK', result: { questions } });
const client = (fetchImpl: typeof fetch, token: string | null = TOKEN, extra: object = {}) =>
  createTuiApiClient({ baseUrl: BASE, ...(token === null ? {} : { token }), fetchImpl, ...extra });

describe('createTuiApiClient', () => {
  it('lists open questions with a bearer header and never a token in the URL', async () => {
    const calls: Call[] = [];
    const result = await client(fakeFetch(200, okQuestions([question()]), calls)).listOpenQuestions();
    expect(result).toMatchObject({ ok: true, truncated: false });
    expect(result.ok && result.questions[0].questionId).toBe('q-1');
    expect(calls[0].url).toBe(`${BASE}/v1/questions?state=open`);
    expect(calls[0].url).not.toContain(TOKEN);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('the terminal client follows no redirect', async () => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? '');
      if (request.url === '/elsewhere') {
        response.writeHead(200).end(JSON.stringify(okQuestions([])));
        return;
      }
      response.writeHead(302, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const api = createTuiApiClient({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN });
      expect(await api.listOpenQuestions()).toEqual({ ok: false, reason: 'network-error' });
      expect(paths).toEqual(['/v1/questions?state=open']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('refuses when baseUrl is empty', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return {} as Response;
    }) as unknown as typeof fetch;
    const api = createTuiApiClient({ baseUrl: '   ', token: TOKEN, fetchImpl });
    expect(await api.listOpenQuestions()).toEqual({ ok: false, reason: 'api-not-configured' });
    expect(await api.listPendingPermissions('t')).toEqual({ ok: false, reason: 'api-not-configured' });
    expect(called).toBe(false);
  });

  it('refuses write and verdict calls when token is missing', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return {} as Response;
    }) as unknown as typeof fetch;
    const api = client(fetchImpl, null);
    expect(await api.answerQuestion({ questionId: 'q', questionRevision: 1, shape: 'accept' })).toEqual({ ok: false, reason: 'missing-token' });
    expect(await api.givePermissionVerdict('t', 'r', 'allow')).toEqual({ ok: false, reason: 'missing-token' });
    expect(await client(fetchImpl, '').listOpenQuestions()).toEqual({ ok: false, reason: 'missing-token' });
    expect(called).toBe(false);
  });

  it('returns request-timeout when fetch aborts', async () => {
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })) as unknown as typeof fetch;
    const result = await client(fetchImpl, TOKEN, { timeoutMs: 10 }).listOpenQuestions();
    expect(result).toEqual({ ok: false, reason: 'request-timeout' });
  });

  it('returns network-error when fetch rejects', async () => {
    const fetchImpl = (async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;
    expect(await client(fetchImpl).listOpenQuestions()).toEqual({ ok: false, reason: 'network-error' });
  });

  it('returns invalid-response on empty or non-JSON body', async () => {
    expect(await client(fakeFetch(200, '')).listOpenQuestions()).toEqual({ ok: false, reason: 'invalid-response' });
    expect(await client(fakeFetch(200, '<html>')).listOpenQuestions()).toEqual({ ok: false, reason: 'invalid-response' });
  });

  it('refuses responses exceeding MAX_RESPONSE_BYTES', async () => {
    const big = JSON.stringify(okQuestions([question({ body: 'x'.repeat(10) })])) + ' '.repeat(MAX_RESPONSE_BYTES);
    expect(await client(fakeFetch(200, big)).listOpenQuestions()).toEqual({ ok: false, reason: 'response-too-large' });
  });

  it('does not buffer a streamed body past MAX_RESPONSE_BYTES', async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(65_536));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = (async () => ({ status: 200, body: stream, text: async () => 'unused' }) as unknown as Response) as unknown as typeof fetch;
    expect(await client(fetchImpl).listOpenQuestions()).toEqual({ ok: false, reason: 'response-too-large' });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
  });

  it('refuses non-object envelopes and a response whose status getter throws', async () => {
    for (const body of ['null', '42', '"text"', '[]', JSON.stringify({ code: 'NOPE', result: {} }), JSON.stringify({ code: 'OK', result: null })]) {
      expect(await client(fakeFetch(200, body)).listOpenQuestions()).toEqual({ ok: false, reason: 'malformed-envelope' });
    }
    const hostile = (async () =>
      ({
        get status(): number {
          throw new Error('getter ran');
        },
        text: async () => '{}',
      }) as unknown as Response) as unknown as typeof fetch;
    expect(await client(hostile).listOpenQuestions()).toEqual({ ok: false, reason: 'malformed-envelope' });
  });

  it('refuses non-array questions or requests', async () => {
    expect(await client(fakeFetch(200, { code: 'OK', result: { questions: {} } })).listOpenQuestions()).toEqual({ ok: false, reason: 'malformed-list' });
    expect(await client(fakeFetch(200, { code: 'OK', result: { requests: 'x' } })).listPendingPermissions('t')).toEqual({ ok: false, reason: 'malformed-list' });
    expect(await client(fakeFetch(200, okQuestions([question({ doorKind: 'both' })]))).listOpenQuestions()).toEqual({ ok: false, reason: 'malformed-list' });
    expect(await client(fakeFetch(200, okQuestions([null]))).listOpenQuestions()).toEqual({ ok: false, reason: 'malformed-list' });
  });

  it('caps lists at the limit and says so', async () => {
    const many = Array.from({ length: MAX_QUESTIONS + 5 }, (_v, i) => question({ questionId: `q-${i}` }));
    const questions = await client(fakeFetch(200, okQuestions(many))).listOpenQuestions();
    expect(questions.ok && questions.questions.length).toBe(MAX_QUESTIONS);
    expect(questions.ok && questions.truncated).toBe(true);
    const reqs = Array.from({ length: MAX_PERMISSIONS + 1 }, (_v, i) => ({ requestId: `r-${i}`, toolCode: 'tool', deadlineAt: '2026-11-03T10:00:00.000Z' }));
    const perms = await client(fakeFetch(200, { code: 'OK', result: { requests: reqs } })).listPendingPermissions('t');
    expect(perms.ok && perms.requests.length).toBe(MAX_PERMISSIONS);
    expect(perms.ok && perms.truncated).toBe(true);
  });

  it('maps HTTP error statuses to typed refusals', async () => {
    const cases: ReadonlyArray<readonly [number, unknown, string]> = [
      [403, { code: 'FORBIDDEN', result: { reason: 'no scope' } }, 'forbidden'],
      [404, { code: 'NOT_FOUND', result: null }, 'not-found'],
      [409, { code: 'EXPIRED', result: null }, 'expired'],
      [422, { code: 'REFUSED', result: { reason: 'stale revision' } }, 'stale revision'],
      [400, { code: 'REFUSED', result: null }, 'refused'],
      [500, { code: 'INTERNAL_ERROR', result: null }, 'server-error'],
      [501, { code: 'NOT_IMPLEMENTED', result: null }, 'not-implemented'],
      [503, { code: 'STORE_UNAVAILABLE', result: null }, 'store-unavailable'],
      [418, {}, 'unexpected-status'],
    ];
    for (const [status, body, reason] of cases) {
      const result = await client(fakeFetch(status, body)).answerQuestion({ questionId: 'q', questionRevision: 1, shape: 'accept' });
      expect(result).toMatchObject({ ok: false, reason });
    }
  });

  it('posts an answer with the revision and reports a replay', async () => {
    const calls: Call[] = [];
    const result = await client(fakeFetch(200, { code: 'OK', result: { outcome: 'answered', replayed: true } }, calls)).answerQuestion({
      questionId: 'q/1',
      questionRevision: 3,
      shape: 'answer',
      optionId: 'o-1',
      text: 'because',
    });
    expect(result).toEqual({ ok: true, outcome: 'answered', replayed: true });
    expect(calls[0].url).toBe(`${BASE}/v1/questions/q%2F1/answers`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ questionRevision: 3, shape: 'answer', optionId: 'o-1', text: 'because' });
  });

  it('refuses ids that cannot be URL-encoded and answers without a boolean replayed flag', async () => {
    let called = false;
    const spy = (async () => {
      called = true;
      return {} as Response;
    }) as unknown as typeof fetch;
    const api = client(spy);
    expect(await api.answerQuestion({ questionId: '\ud800', questionRevision: 1, shape: 'accept' })).toEqual({ ok: false, reason: 'invalid-id' });
    expect(await api.listPendingPermissions('\ud800')).toEqual({ ok: false, reason: 'invalid-id' });
    expect(await api.givePermissionVerdict('t', '\ud800', 'allow')).toEqual({ ok: false, reason: 'invalid-id' });
    expect(called).toBe(false);
    const noFlag = await client(fakeFetch(200, { code: 'OK', result: { outcome: 'answered' } })).answerQuestion({ questionId: 'q', questionRevision: 1, shape: 'accept' });
    expect(noFlag).toEqual({ ok: false, reason: 'malformed-envelope', outcomeUnknown: true });
  });

  it('lists pending permissions and carries the first verdict of a 409 conflict', async () => {
    const perms = await client(fakeFetch(200, { code: 'OK', result: { requests: [{ requestId: 'r-1', toolCode: 'edit', deadlineAt: '2026-11-03T10:30:00.000Z' }] } })).listPendingPermissions('th-1');
    expect(perms.ok && perms.requests[0].requestId).toBe('r-1');
    const conflict = await client(fakeFetch(409, { code: 'OK', result: { requestId: 'r-1', decision: 'allow' } })).givePermissionVerdict('th-1', 'r-1', 'deny');
    expect(conflict).toEqual({ ok: true, decision: 'allow', conflict: true });
    const first = await client(fakeFetch(200, { code: 'OK', result: { requestId: 'r-1', decision: 'deny' } })).givePermissionVerdict('th-1', 'r-1', 'deny');
    expect(first).toEqual({ ok: true, decision: 'deny', conflict: false });
  });
});

const rejects = (async () => {
  throw new Error('down');
}) as unknown as typeof fetch;
const stalls = ((_url: string, init: RequestInit) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  })) as unknown as typeof fetch;
const cutBody = (status: number) =>
  (async () =>
    new Response(new ReadableStream({ pull: (stream) => stream.error(new Error('cut')) }), { status })) as unknown as typeof fetch;

const WRITES = [
  {
    name: 'an answer',
    send: (fetchImpl: typeof fetch, token?: string | null) =>
      client(fetchImpl, token, { timeoutMs: 10 }).answerQuestion({ questionId: 'q', questionRevision: 1, shape: 'accept' }),
  },
  {
    name: 'a verdict',
    send: (fetchImpl: typeof fetch, token?: string | null) =>
      client(fetchImpl, token, { timeoutMs: 10 }).givePermissionVerdict('t', 'r', 'allow'),
  },
];

describe.each(WRITES)('the outcome of $name', ({ send }) => {
  it.each([
    ['the fetch fails', rejects, 'network-error'],
    ['the request times out', stalls, 'request-timeout'],
    ['a 200 body is cut off', cutBody(200), 'network-error'],
    ['a 200 body is not JSON', fakeFetch(200, '<html>'), 'invalid-response'],
    ['a 200 body is too large', fakeFetch(200, 'x'.repeat(MAX_RESPONSE_BYTES + 1)), 'response-too-large'],
    ['a 403 body is not JSON', fakeFetch(403, '<html>'), 'invalid-response'],
    ['a 200 envelope cannot be read', fakeFetch(200, { code: 'OK', result: {} }), 'malformed-envelope'],
    ['the status is 500', fakeFetch(500, {}), 'server-error'],
    ['the status is 503', fakeFetch(503, {}), 'store-unavailable'],
    ['the status is not listed', fakeFetch(429, {}), 'unexpected-status'],
    ['the body of a 500 is cut off', cutBody(500), 'network-error'],
  ])('is not known when %s', async (_name, fetchImpl, reason) => {
    expect(await send(fetchImpl)).toStrictEqual({ ok: false, reason, outcomeUnknown: true });
  });

  it.each([
    [400, 'refused'],
    [401, 'unexpected-status'],
    [403, 'forbidden'],
    [404, 'not-found'],
    [409, 'conflict'],
    [415, 'unexpected-status'],
    [422, 'refused'],
    [501, 'not-implemented'],
  ])('is a refusal for status %i, whether the body is read or cut off', async (status, reason) => {
    expect(await send(fakeFetch(status, { code: 'REFUSED', result: null }))).toStrictEqual({ ok: false, reason });
    expect(await send(cutBody(status))).toStrictEqual({ ok: false, reason });
  });

  it('is a refusal when the token is missing', async () => {
    expect(await send(rejects, null)).toStrictEqual({ ok: false, reason: 'missing-token' });
  });

  it('is a refusal when the base URL holds only slashes', async () => {
    const api = createTuiApiClient({ baseUrl: '/', token: TOKEN, fetchImpl: rejects });
    expect(await api.answerQuestion({ questionId: 'q', questionRevision: 1, shape: 'accept' })).toStrictEqual({
      ok: false,
      reason: 'api-not-configured',
    });
  });
});

describe('a verdict conflict that cannot be read', () => {
  it('is a refusal, because the server holds another verdict', async () => {
    const api = client(fakeFetch(409, { code: 'OK', result: {} }));
    expect(await api.givePermissionVerdict('t', 'r', 'allow')).toStrictEqual({ ok: false, reason: 'conflict' });
  });
});

describe('a read that fails', () => {
  it.each([
    ['the fetch fails', rejects, 'network-error'],
    ['the request times out', stalls, 'request-timeout'],
    ['a 200 body is cut off', cutBody(200), 'network-error'],
    ['a 403 body is cut off', cutBody(403), 'network-error'],
    ['the envelope cannot be read', fakeFetch(200, { code: 'OK' }), 'malformed-envelope'],
    ['the status is 500', fakeFetch(500, {}), 'server-error'],
  ])('says nothing about an outcome when %s', async (_name, fetchImpl, reason) => {
    const api = client(fetchImpl, TOKEN, { timeoutMs: 10 });
    expect(await api.listOpenQuestions()).toStrictEqual({ ok: false, reason });
    expect(await api.listPendingPermissions('t')).toStrictEqual({ ok: false, reason });
  });
});

describe('exchangeSessionToken', () => {
  it('says nothing about an outcome when the exchange fails', async () => {
    for (const fetchImpl of [rejects, cutBody(500), fakeFetch(200, {})]) {
      expect(await exchangeSessionToken(BASE, 's', ['read'], { fetchImpl })).not.toHaveProperty('outcomeUnknown');
    }
  });

  it('returns the in-memory token with the header and no token in the URL', async () => {
    const calls: Call[] = [];
    const result = await exchangeSessionToken(BASE, 'secret-1', ['read'], {
      fetchImpl: fakeFetch(200, { token: 'minted', scopes: ['read'] }, calls),
    });
    expect(result).toEqual({ ok: true, token: 'minted', scopes: ['read'] });
    expect(calls[0].url).toBe(`${BASE}/sessions/exchange`);
    expect((calls[0].init.headers as Record<string, string>)['x-fleet-session-exchange']).toBe('secret-1');
  });

  it('returns refusal when session exchange returns 403', async () => {
    for (const [status, body] of [[403, { error: 'Forbidden' }], [415, {}], [200, { scopes: ['read'] }]] as const) {
      expect(await exchangeSessionToken(BASE, 's', ['read'], { fetchImpl: fakeFetch(status, body) })).toEqual({ ok: false, reason: 'session-exchange-refused' });
    }
    const down = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    expect(await exchangeSessionToken(BASE, 's', ['read'], { fetchImpl: down })).toEqual({ ok: false, reason: 'network-error' });
    expect(await exchangeSessionToken('', 's', ['read'])).toEqual({ ok: false, reason: 'api-not-configured' });
  });

  it('names a failed connection and a server error apart from a refusal', async () => {
    const reasonFor = async (fetchImpl: typeof fetch, timeoutMs?: number) => {
      const result = await exchangeSessionToken(BASE, 's', ['read'], {
        fetchImpl,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      return result.ok ? 'ok' : result.reason;
    };
    const down = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    const slow = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    expect(await reasonFor(down)).toBe('network-error');
    expect(await reasonFor(slow, 5)).toBe('request-timeout');
    const serverAnswers = [
      [500, { error: 'Error' }],
      [502, '<html>Bad Gateway</html>'],
      [503, ''],
      [502, 'x'.repeat(MAX_RESPONSE_BYTES + 1)],
    ] as const;
    for (const [status, body] of serverAnswers) {
      expect(await reasonFor(fakeFetch(status, body))).toBe('session-exchange-unavailable');
    }
    for (const [status, body] of [[403, '<html></html>'], [429, {}], [200, 'not json']] as const) {
      expect(await reasonFor(fakeFetch(status, body))).toBe('session-exchange-refused');
    }
  });

  it('judges an answer whose body is cut off by its status', async () => {
    const cutOff = (status: number) =>
      (async () =>
        new Response(new ReadableStream({ pull: (stream) => stream.error(new Error('cut')) }), {
          status,
        })) as unknown as typeof fetch;
    for (const [status, reason] of [
      [200, 'session-exchange-refused'],
      [403, 'session-exchange-refused'],
      [499, 'session-exchange-refused'],
      [500, 'session-exchange-unavailable'],
      [502, 'session-exchange-unavailable'],
    ] as const) {
      expect(await exchangeSessionToken(BASE, 's', ['read'], { fetchImpl: cutOff(status) })).toEqual({ ok: false, reason });
    }
  });

  it('refuses a 403 whose body outlasts the time limit', async () => {
    const stalled = (async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start: (stream) => {
            init.signal?.addEventListener('abort', () => stream.error(new Error('aborted')));
          },
        }),
        { status: 403 },
      )) as unknown as typeof fetch;
    expect(await exchangeSessionToken(BASE, 's', ['read'], { fetchImpl: stalled, timeoutMs: 5 })).toEqual({
      ok: false,
      reason: 'session-exchange-refused',
    });
  });
});
