import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createFetchHttpClient, type FetchLike } from './fetch-http-client.js';
import { createPullTransport, type HttpRequest } from './pull-transport.js';

type FetchInit = Parameters<FetchLike>[1];

const CANARY = 'CRED-CANARY-93b1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BASE = 'https://runner.example.test';

const bytes = (length: number, fill = 1): Uint8Array => new Uint8Array(length).fill(fill);

class LyingBytes extends Uint8Array {
  override get byteLength(): number {
    return 0;
  }
}

function httpRequest(overrides: Partial<HttpRequest> = {}): HttpRequest {
  return {
    method: 'POST',
    url: `${BASE}/runner/v1/leases`,
    headers: { authorization: `Bearer ${CANARY}` },
    body: new Uint8Array([1, 2, 3]),
    signal: new AbortController().signal,
    maxResponseBytes: 100,
    maxResponseFrames: 64,
    ...overrides,
  };
}

function chunkedBody(chunks: readonly unknown[]) {
  let next = 0;
  let pulls = 0;
  const onCancel = vi.fn(() => undefined);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        const chunk = chunks[next];
        next += 1;
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk as Uint8Array);
      },
      cancel() {
        onCancel();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, onCancel, pulls: () => pulls };
}

function stubFetch(respond: (url: string, init: FetchInit) => unknown) {
  return vi.fn(async (url: string, init: FetchInit) => respond(url, init));
}

async function messageOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
    return 'resolved';
  } catch (error) {
    return error instanceof Error ? error.message : 'not-an-error';
  }
}

describe('createFetchHttpClient', () => {
  it('counts bytes while reading and fails with response-too-large', async () => {
    const body = chunkedBody([bytes(60), bytes(60), bytes(60)]);
    const fetch = stubFetch(() => ({ status: 200, headers: { 'content-length': '1' }, body: body.stream }));
    const client = createFetchHttpClient({ fetch });

    expect(await messageOf(client.request(httpRequest()))).toBe('response-too-large');
    expect(body.onCancel).toHaveBeenCalledTimes(1);
    expect(body.pulls()).toBeLessThanOrEqual(2);
  });

  it('a chunk whose byteLength getter throws gives http-failed without leaking the getter message', async () => {
    const hostile = new (class extends Uint8Array {
      override get byteLength(): number {
        throw new Error(CANARY);
      }
    })(3);
    const body = chunkedBody([bytes(10), hostile]);
    const fetch = stubFetch(() => ({ status: 200, body: body.stream }));
    const client = createFetchHttpClient({ fetch });

    const message = await messageOf(client.request(httpRequest()));
    expect(message).toBe('http-failed');
    expect(message).not.toContain(CANARY);
  });

  it('preserves response-too-large even when reader.cancel() never settles', async () => {
    const never = new Promise<never>(() => undefined);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(bytes(60));
        },
        cancel() {
          return never;
        },
      },
      { highWaterMark: 0 },
    );
    const fetch = stubFetch(() => ({ status: 200, body: stream }));
    const client = createFetchHttpClient({ fetch });

    const message = await Promise.race([
      messageOf(client.request(httpRequest())),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 1_000)),
    ]);
    expect(message).toBe('response-too-large');
  });

  it.each([
    ['rejects', () => Promise.reject(new Error(CANARY))],
    [
      'throws',
      () => {
        throw new Error(CANARY);
      },
    ],
  ])('preserves response-too-large when reader.cancel() %s', async (_name, cancelImpl: () => Promise<unknown>) => {
    const cancel = vi.fn(cancelImpl);
    const releaseLock = vi.fn();
    const reader = { read: async () => ({ done: false, value: bytes(101) }), cancel, releaseLock };
    const client = createFetchHttpClient({ fetch: stubFetch(() => ({ status: 200, body: { getReader: () => reader } })) });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      expect(await messageOf(client.request(httpRequest()))).toBe('response-too-large');
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a Uint8Array subclass reporting byteLength 0 still trips response-too-large', async () => {
    const body = chunkedBody([new LyingBytes(60), new LyingBytes(60), new LyingBytes(60)]);
    const client = createFetchHttpClient({ fetch: stubFetch(() => ({ status: 200, body: body.stream })) });

    const message = await messageOf(client.request(httpRequest()));
    expect(message).toBe('response-too-large');
    expect(body.onCancel).toHaveBeenCalledTimes(1);
    expect(body.pulls()).toBeLessThanOrEqual(2);
  });

  it('a failure while assembling the response body is mapped to http-failed', async () => {
    let first: Uint8Array | undefined;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            first = bytes(10);
            controller.enqueue(first);
          } else {
            if (first) {
              const buffer = first.buffer as ArrayBuffer;
              // the structured-transfer form is not in this package's lib
              // target; the cast keeps the runtime behaviour without a
              // compiler option change
              const detach = structuredClone as unknown as (
                value: ArrayBuffer,
                options: { transfer: ArrayBuffer[] },
              ) => ArrayBuffer;
              detach(buffer, { transfer: [buffer] });
            }
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    const client = createFetchHttpClient({ fetch: stubFetch(() => ({ status: 200, body: stream })) });

    const message = await messageOf(client.request(httpRequest()));
    expect(message).toBe('http-failed');
    expect(message).not.toContain('RangeError');
    expect(message).not.toContain('TypeError');
    expect(message).not.toContain(CANARY);
  });

  it('a body of exactly maxResponseBytes is accepted and one byte more is refused', async () => {
    const exact = chunkedBody([bytes(50), bytes(50)]);
    const client = createFetchHttpClient({ fetch: stubFetch(() => ({ status: 200, body: exact.stream })) });
    const response = await client.request(httpRequest());
    expect(response.status).toBe(200);
    expect(response.body.byteLength).toBe(100);

    const oneMore = chunkedBody([bytes(50), bytes(51)]);
    const tooMany = createFetchHttpClient({ fetch: stubFetch(() => ({ status: 200, body: oneMore.stream })) });
    expect(await messageOf(tooMany.request(httpRequest()))).toBe('response-too-large');
    expect(oneMore.onCancel).toHaveBeenCalledTimes(1);
  });

  it('a lying huge Content-Length with a small body is not trusted and succeeds', async () => {
    const body = chunkedBody([bytes(3, 7)]);
    const fetch = stubFetch(() => ({ status: 200, headers: { 'content-length': '99999999999' }, body: body.stream }));
    const response = await createFetchHttpClient({ fetch }).request(httpRequest());
    expect(response.status).toBe(200);
    expect(Array.from(response.body)).toEqual([7, 7, 7]);
  });

  it('a null body (204) returns an empty body with the status', async () => {
    const fetch = stubFetch(() => ({ status: 204, body: null }));
    const response = await createFetchHttpClient({ fetch }).request(httpRequest());
    expect(response.status).toBe(204);
    expect(response.body).toEqual(new Uint8Array());
  });

  it('every malformed fetch result is http-failed and never echoes the canary', async () => {
    const throwingReader = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error(CANARY);
      },
    });
    const nonBytes = new ReadableStream<unknown>({
      pull(controller) {
        controller.enqueue(CANARY);
      },
    });
    const proxy = new Proxy(
      {},
      {
        get(_target, key) {
          if (key === 'then') return undefined;
          throw new Error(CANARY);
        },
      },
    );
    const throwingStatus = {
      get status(): number {
        throw new Error(CANARY);
      },
      body: null,
    };
    const cases: Array<[string, () => unknown]> = [
      ['a fetch that throws', () => {
        throw new Error(CANARY);
      }],
      ['a fetch that rejects', async () => {
        throw new Error(CANARY);
      }],
      ['a zero status', () => ({ status: 0, body: null })],
      ['a non-integer status', () => ({ status: 200.5, body: null })],
      ['an out-of-range status', () => ({ status: 700, body: null })],
      ['a string status', () => ({ status: '200', body: null })],
      ['a reader that throws', () => ({ status: 200, body: throwingReader })],
      ['a non-Uint8Array chunk', () => ({ status: 200, body: nonBytes })],
      ['a null response', () => null],
      ['an undefined response', () => undefined],
      ['a body without getReader', () => ({ status: 200, body: {} })],
      ['a string body', () => ({ status: 200, body: CANARY })],
      ['a status getter that throws', () => throwingStatus],
      ['a Proxy response whose traps throw', () => proxy],
    ];
    for (const [label, respond] of cases) {
      const client = createFetchHttpClient({ fetch: stubFetch(respond) });
      const message = await messageOf(client.request(httpRequest()));
      expect(message, label).toBe('http-failed');
      expect(message, label).not.toContain(CANARY);
    }
  });

  it('a maxResponseBytes of 0, NaN, -1, 1.5 or Infinity is refused before fetch is called', async () => {
    const fetch = stubFetch(() => ({ status: 200, body: null }));
    const client = createFetchHttpClient({ fetch });
    for (const value of [0, Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(await messageOf(client.request(httpRequest({ maxResponseBytes: value }))), String(value)).toBe('http-failed');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes POST, redirect manual, the headers, the body and the signal to fetch, and returns a 302 as a status without following it', async () => {
    const fetch = stubFetch(() => ({ status: 302, body: null }));
    const client = createFetchHttpClient({ fetch });
    const headers = { authorization: `Bearer ${CANARY}` };
    const body = new Uint8Array([4, 5, 6]);
    const signal = new AbortController().signal;

    const response = await client.request(httpRequest({ url: `${BASE}/x`, headers, body, signal }));

    expect(response).toEqual({ status: 302, body: new Uint8Array() });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, FetchInit];
    expect(url).toBe(`${BASE}/x`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.headers).toBe(headers);
    expect(init.body).toBe(body);
    expect(init.signal).toBe(signal);
  });

  it('an abort mid-body gives http-failed', async () => {
    const abort = new AbortController();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let pulls = 0;
    let resolveSecondPull: () => void = () => undefined;
    const secondPull = new Promise<void>((resolve) => {
      resolveSecondPull = resolve;
    });
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          streamController = controller;
        },
        pull(controller) {
          pulls += 1;
          if (pulls === 1) controller.enqueue(bytes(10));
          else resolveSecondPull();
        },
      },
      { highWaterMark: 0 },
    );
    const fetch = stubFetch((_url, init) => {
      init.signal.addEventListener('abort', () => streamController?.error(new Error(CANARY)));
      return { status: 200, body: stream };
    });
    const client = createFetchHttpClient({ fetch });

    const pending = client.request(httpRequest({ signal: abort.signal }));
    await secondPull;
    abort.abort();

    const message = await messageOf(pending);
    expect(message).toBe('http-failed');
    expect(message).not.toContain(CANARY);
  });

  it('with createPullTransport an oversize pull response ends receive with response-too-large', async () => {
    const body = chunkedBody([bytes(60), bytes(60)]);
    const fetch = stubFetch(() => ({ status: 200, body: body.stream }));
    const transport = createPullTransport({
      client: createFetchHttpClient({ fetch }),
      auth: { credentialHeaders: () => ({ authorization: `Bearer ${CANARY}` }) },
      baseUrl: BASE,
      verbs: ['host.probe'],
      pollIntervalMs: 10,
      requestTimeoutMs: 1_000,
      sleep: async () => undefined,
      maxQueued: 4,
      maxResponseBytes: 100,
    });

    const message = await messageOf(transport.receive()[Symbol.asyncIterator]().next());

    expect(message).toBe('response-too-large');
    expect(message).not.toContain(CANARY);
    expect(message).not.toContain('runner.example.test');
    expect(body.onCancel).toHaveBeenCalledTimes(1);
  });

  it('defaultFetch handles 200, unfollowed 302, response-too-large, abort and refused on loopback', async () => {
    let targetHits = 0;
    let stalled: ServerResponse | undefined;
    let onStalledRequest: () => void = () => undefined;
    const stalledRequest = new Promise<void>((resolve) => {
      onStalledRequest = resolve;
    });
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/ok') {
        const probe = req.headers['x-probe'];
        res.writeHead(200);
        res.end(Buffer.from([probe === 'probe-value' && req.method === 'POST' ? 1 : 0, 2, 3]));
      } else if (req.url === '/redirect') {
        res.writeHead(302, { location: '/redirect-target' });
        res.end();
      } else if (req.url === '/redirect-target') {
        targetHits += 1;
        res.writeHead(200);
        res.end();
      } else if (req.url === '/big') {
        res.writeHead(200);
        res.end(Buffer.alloc(200, 5));
      } else if (req.url === '/stall') {
        stalled = res;
        onStalledRequest();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = `http://127.0.0.1:${port}`;
    const closeServer = async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };

    try {
      const client = createFetchHttpClient();

      const ok = await client.request(httpRequest({ url: `${root}/ok`, headers: { 'x-probe': 'probe-value' }, maxResponseBytes: 100 }));
      expect(ok.status).toBe(200);
      expect(Array.from(ok.body)).toEqual([1, 2, 3]);

      const redirect = await client.request(httpRequest({ url: `${root}/redirect`, maxResponseBytes: 100 }));
      expect(redirect.status).toBe(302);
      expect(targetHits).toBe(0);

      expect(await messageOf(client.request(httpRequest({ url: `${root}/big`, maxResponseBytes: 100 })))).toBe('response-too-large');

      const controller = new AbortController();
      const aborted = messageOf(client.request(httpRequest({ url: `${root}/stall`, signal: controller.signal, maxResponseBytes: 100 })));
      await stalledRequest;
      controller.abort();
      expect(await aborted).toBe('http-failed');
      expect(stalled).toBeDefined();

      await closeServer();
      expect(await messageOf(client.request(httpRequest({ url: `${root}/ok`, maxResponseBytes: 100 })))).toBe('http-failed');
    } finally {
      await closeServer();
    }
  });
});
