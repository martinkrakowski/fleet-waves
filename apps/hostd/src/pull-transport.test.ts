import { MAX_FRAME_BYTES, decodeJobProtocolFrame, encodeFrame } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeBaseUrl,
  createPullTransport,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type PullTransportOptions,
  type RunnerAuth,
} from './pull-transport.js';

const CANARY = 'CRED-CANARY-93b1';
const BASE = 'https://runner.example.test';
const grantLine = { v: 1, type: 'lease.grant', jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: 2_000, jobToken: 'tok-1' };
const jobLine = { v: 1, type: 'job', jobId: 'job-1', leaseId: 'lease-1', epoch: 1, verb: 'host.probe', args: {}, expiresAt: 2_000 };
const frameLine = { type: 'log.chunk', jobId: 'job-1', leaseId: 'lease-1', epoch: 1, stream: 'stdout', offset: 0, data: { bytes: 0, b64: '' } };

afterEach(() => {
  vi.useRealTimers();
});

const text = (lines: readonly unknown[]): Uint8Array =>
  new TextEncoder().encode(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
const reply = (status: number, body: Uint8Array = new Uint8Array()): HttpResponse => ({ status, body });
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function fixture(handler: (request: HttpRequest) => HttpResponse | Promise<HttpResponse>) {
  const requests: HttpRequest[] = [];
  const client: HttpClient = {
    request: vi.fn(async (request: HttpRequest) => {
      requests.push(request);
      return handler(request);
    }),
  };
  const auth: RunnerAuth = { credentialHeaders: vi.fn(() => ({ authorization: `Bearer ${CANARY}` })) };
  const sleep = vi.fn(async (_ms: number) => undefined);
  const make = (overrides: Partial<PullTransportOptions> = {}) =>
    createPullTransport({
      client,
      auth,
      baseUrl: BASE,
      verbs: ['host.probe'],
      pollIntervalMs: 10,
      requestTimeoutMs: 1_000,
      sleep,
      maxQueued: 4,
      ...overrides,
    });
  return { client, auth, sleep, requests, make };
}

const route = (pull: (request: HttpRequest) => HttpResponse, frames: (request: HttpRequest) => HttpResponse = () => reply(200)) =>
  (request: HttpRequest) => (request.url.endsWith('/v1/runner/pull') ? pull(request) : frames(request));

async function nextError(iterator: AsyncIterator<Record<string, unknown>>): Promise<string> {
  try {
    await iterator.next();
    return 'resolved';
  } catch (error) {
    return error instanceof Error ? error.message : 'not-an-error';
  }
}

describe('assertSafeBaseUrl and the pull transport', () => {
  it.each(['http://example.com', 'http://10.0.0.5', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'ftp://127.0.0.1', 'https://user:pw@host'])(
    'refuses a non-TLS URL to a non-loopback host: %s',
    (url) => {
      const f = fixture(() => reply(200));
      expect(() => f.make({ baseUrl: url })).toThrow(new TypeError('unsafe runner url'));
      expect(f.client.request).not.toHaveBeenCalled();
    },
  );

  it('accepts https and plain http to a loopback host', () => {
    for (const url of ['https://example.com', 'http://localhost:8080', 'http://127.0.0.1:9', 'http://[::1]:9']) {
      expect(() => assertSafeBaseUrl(url)).not.toThrow();
    }
    expect(() => assertSafeBaseUrl('https://host/#fragment')).toThrow(new TypeError('unsafe runner url'));
  });

  it('credential headers come only from the auth port and never appear in the body or the URL', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const transport = f.make();
    const iterator = transport.receive()[Symbol.asyncIterator]();
    await iterator.next();
    transport.send(frameLine);
    await settle();
    const [pull, frames] = f.requests;
    expect(pull?.headers['authorization']).toBe(`Bearer ${CANARY}`);
    expect(frames?.headers['authorization']).toBe(`Bearer ${CANARY}`);
    for (const request of f.requests) {
      expect(request.url).not.toContain(CANARY);
      expect(new TextDecoder().decode(request.body)).not.toContain(CANARY);
    }
    expect(new TextDecoder().decode(pull?.body)).toBe('{"v":1,"verbs":["host.probe"]}');
  });

  it('an auth port that throws or returns a non-object refuses the request', async () => {
    const variants: unknown[] = [
      () => {
        throw new Error(CANARY);
      },
      async () => {
        throw new Error(CANARY);
      },
      () => 'not-an-object',
      () => null,
      () => [],
      () => ({ authorization: '' }),
      () => ({ authorization: 42 }),
      () => ({
        get authorization(): string {
          throw new Error(CANARY);
        },
      }),
      () =>
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error(CANARY);
            },
          },
        ),
    ];
    for (const credentialHeaders of variants) {
      const f = fixture(() => reply(200));
      const transport = createPullTransport({
        client: f.client,
        auth: { credentialHeaders } as unknown as RunnerAuth,
        baseUrl: BASE,
        verbs: [],
        pollIntervalMs: 10,
        requestTimeoutMs: 1_000,
        sleep: f.sleep,
        maxQueued: 4,
      });
      await expect(nextError(transport.receive()[Symbol.asyncIterator]())).resolves.toBe('auth-failed');
      expect(f.client.request).not.toHaveBeenCalled();
    }
  });

  it('a thrown transport error never contains the credential value', async () => {
    const f = fixture(() => {
      throw new Error(`leak ${CANARY}`);
    });
    const message = await nextError(f.make().receive()[Symbol.asyncIterator]());
    expect(message).toBe('http-failed');
    expect(message).not.toContain(CANARY);
  });

  it('yields only frames the job protocol decoder accepts', async () => {
    const pulls: HttpResponse[] = [reply(200), reply(200, text([grantLine, jobLine])), reply(200, text([frameLine]))];
    const f = fixture(route(() => pulls.shift() ?? reply(204)));
    const iterator = f.make().receive()[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: expect.objectContaining({ type: 'lease.grant' }) });
    expect(await iterator.next()).toEqual({ done: false, value: expect.objectContaining({ type: 'job' }) });
    expect(f.sleep).toHaveBeenCalledWith(10);
    expect(await nextError(iterator)).toBe('bad-frame');
    expect(decodeJobProtocolFrame(new Proxy({}, {})).ok).toBe(false);
    const hostile = { ...grantLine, ['__proto__']: { polluted: true } };
    const proto = await nextError(fixture(route(() => reply(200, text([hostile])))).make().receive()[Symbol.asyncIterator]());
    expect(proto).toBe('bad-frame');
    const typed = await nextError(fixture(route(() => reply(200, text([{ v: 1, type: 5 }])))).make().receive()[Symbol.asyncIterator]());
    expect(typed).toBe('bad-frame');
  });

  it('a malformed, oversize or non-object line ends receive', async () => {
    const oversize = new Uint8Array(MAX_FRAME_BYTES + 2).fill(0x61);
    oversize[oversize.length - 1] = 0x0a;
    const bodies: Uint8Array[] = [
      new Uint8Array([0xff, 0x0a]),
      new TextEncoder().encode('{x\n'),
      new TextEncoder().encode('[1]\n'),
      new TextEncoder().encode('null\n'),
      new TextEncoder().encode('{}'),
      new TextEncoder().encode('{"v":1,"type":"lease.grant","jobId":"job-1","expiresAt":"soon"}\n'),
      oversize,
    ];
    for (const body of bodies) {
      const f = fixture(route(() => reply(200, body)));
      expect(await nextError(f.make().receive()[Symbol.asyncIterator]())).toBe('bad-frame');
    }
  });

  it('a response over the frame or byte bound is refused whole, yielding nothing', async () => {
    const many = text(Array.from({ length: 5 }, () => grantLine));
    const f = fixture(route(() => reply(200, many)));
    const iterator = f.make({ maxResponseFrames: 4 }).receive()[Symbol.asyncIterator]();
    expect(await nextError(iterator)).toBe('response-too-large');
    const big = fixture(route(() => reply(200, many)));
    expect(await nextError(big.make({ maxResponseBytes: many.byteLength - 1 }).receive()[Symbol.asyncIterator]())).toBe('response-too-large');
    const within = fixture(route(() => reply(200, many)));
    const ok = within.make({ maxResponseFrames: 5 }).receive()[Symbol.asyncIterator]();
    expect((await ok.next()).done).toBe(false);
  });

  it('every request carries the response limits, and a client that enforces them while streaming ends receive with response-too-large', async () => {
    const f = fixture((request) => {
      expect(request.maxResponseBytes).toBe(100);
      expect(request.maxResponseFrames).toBe(3);
      let read = 0;
      for (const chunk of [new Uint8Array(60), new Uint8Array(60), new Uint8Array(60)]) {
        read += chunk.byteLength;
        if (read > request.maxResponseBytes) throw new Error('response-too-large');
      }
      return reply(200);
    });
    const transport = f.make({ maxResponseBytes: 100, maxResponseFrames: 3 });
    expect(await nextError(transport.receive()[Symbol.asyncIterator]())).toBe('response-too-large');
    expect(f.requests.length).toBeGreaterThan(0);
    expect(f.requests.every((request) => request.maxResponseBytes === 100 && request.maxResponseFrames === 3)).toBe(true);
  });

  it('frame posts also carry the limits', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const transport = f.make();
    const iterator = transport.receive()[Symbol.asyncIterator]();
    await iterator.next();
    transport.send(frameLine);
    await settle();
    await settle();
    expect(f.requests.length).toBeGreaterThanOrEqual(2);
    expect(f.requests.every((request) => request.maxResponseBytes === 4 * 1024 * 1024 && request.maxResponseFrames === 64)).toBe(true);
  });

  it.each([Infinity, NaN, -1, 0, 1.5])('an invalid limit (%s) falls back to the default bound, never unbounded', async (bad) => {
    const many = text(Array.from({ length: 65 }, () => grantLine));
    const f = fixture(route(() => reply(200, many)));
    const transport = f.make({ maxResponseFrames: bad, maxResponseBytes: bad });
    expect(await nextError(transport.receive()[Symbol.asyncIterator]())).toBe('response-too-large');
    expect(f.requests[0]?.maxResponseBytes).toBe(4 * 1024 * 1024);
    expect(f.requests[0]?.maxResponseFrames).toBe(64);
  });

  it('close aborts the in-flight request so a pending read ends promptly', async () => {
    let signal: AbortSignal | undefined;
    const f = fixture(
      (request) =>
        new Promise<HttpResponse>((_resolve, reject) => {
          signal = request.signal;
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const transport = f.make({ requestTimeoutMs: 60_000 });
    const pending = nextError(transport.receive()[Symbol.asyncIterator]());
    await settle();
    transport.close();
    expect(signal?.aborted).toBe(true);
    await expect(pending).resolves.toBe('http-failed');
  });

  it('a non-200 and non-204 status ends receive', async () => {
    for (const status of [500, 404]) {
      const f = fixture(route(() => reply(status)));
      expect(await nextError(f.make().receive()[Symbol.asyncIterator]())).toBe(`http-${status}`);
    }
  });

  it('a client that never answers is cut off at the request timeout', async () => {
    vi.useFakeTimers();
    const f = fixture(() => new Promise<HttpResponse>(() => undefined));
    const pending = nextError(f.make().receive()[Symbol.asyncIterator]());
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe('http-failed');
  });

  it('send throws after close and when the queue is full', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const transport = f.make({ maxQueued: 1 });
    await transport.receive()[Symbol.asyncIterator]().next();
    // A non-log frame: log chunks are refused earlier, by the reserve below.
    const result = { ...frameLine, type: 'artifact' };
    transport.send(result);
    expect(() => transport.send(result)).toThrow('queue-full');
    transport.close();
    expect(() => transport.send(result)).toThrow('transport-closed');
  });

  it('reports its free queue slots as headroom', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => new Promise<HttpResponse>(() => undefined) as never));
    const transport = f.make({ maxQueued: 4 });
    expect(transport.headroom?.()).toBe(4);
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    expect(transport.headroom?.()).toBe(3);
    transport.close();
  });

  it('refuses log chunks once occupancy reaches maxQueued - 2 while other frames still fit', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => new Promise<HttpResponse>(() => undefined) as never));
    const transport = f.make({ maxQueued: 4 });
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    transport.send(frameLine);
    expect(() => transport.send(frameLine)).toThrow('queue-full');
    const result = { ...frameLine, type: 'artifact' };
    transport.send(result);
    transport.send(result);
    expect(() => transport.send(result)).toThrow('queue-full');
    transport.close();
  });

  it('a failed pump makes the next send throw', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(500)));
    const transport = f.make();
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    await settle();
    expect(() => transport.send(frameLine)).toThrow('transport-failed');
    expect(await nextError(transport.receive()[Symbol.asyncIterator]())).toBe('transport-failed');
  });

  it('close drains an in-flight frame post before it aborts, so the final frame reaches the client', async () => {
    const bodies: Uint8Array[] = [];
    const signals: AbortSignal[] = [];
    const f = fixture((request) => {
      if (request.url.endsWith('/v1/runner/pull')) return reply(200, text([grantLine]));
      signals.push(request.signal);
      return (async () => {
        for (let tick = 0; tick < 3; tick += 1) await settle();
        bodies.push(request.body);
        return reply(200);
      })();
    });
    const transport = f.make();
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    await transport.close();
    expect(bodies).toEqual([encodeFrame(frameLine)]);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('close with a pending receive still delivers every queued frame, in order', async () => {
    const posted: Uint8Array[] = [];
    let pulls = 0;
    const f = fixture((request) => {
      if (request.url.endsWith('/v1/runner/pull')) {
        pulls += 1;
        if (pulls === 1) return reply(200, text([grantLine]));
        return new Promise<HttpResponse>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return (async () => {
        for (let tick = 0; tick < 3; tick += 1) await settle();
        posted.push(request.body);
        return reply(200);
      })();
    });
    const transport = f.make();
    const iterator = transport.receive()[Symbol.asyncIterator]();
    await iterator.next();
    const pending = nextError(iterator);
    await settle();
    transport.send({ ...frameLine, offset: 0 });
    transport.send({ ...frameLine, offset: 1 });
    await transport.close();
    await expect(pending).resolves.toBe('http-failed');
    expect(posted).toEqual([encodeFrame({ ...frameLine, offset: 0 }), encodeFrame({ ...frameLine, offset: 1 })]);
  });

  it('close aborts a frame post that outlives closeDrainMs', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const f = fixture((request) => {
      if (request.url.endsWith('/v1/runner/pull')) return reply(200, text([grantLine]));
      signals.push(request.signal);
      return new Promise<HttpResponse>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const transport = f.make({ closeDrainMs: 50 });
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    expect(signals).toHaveLength(1);
    const drained = transport.close();
    let settled = false;
    void Promise.resolve(drained).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    expect(signals[0]?.aborted).toBe(true);
    expect(settled).toBe(true);
    expect(() => transport.send(frameLine)).toThrow('transport-closed');
  });

  it('close called twice returns the same settled drain', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const transport = f.make();
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    const first = transport.close();
    const second = transport.close();
    expect(second).toBe(first);
    await expect(second).resolves.toBeUndefined();
    expect(transport.close()).toBe(first);
  });

  it('send after close started throws transport-closed', async () => {
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const transport = f.make();
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    const drained = transport.close();
    expect(() => transport.send(frameLine)).toThrow('transport-closed');
    await drained;
  });

  it('a close during readCredentialHeaders is re-checked before the pull request', async () => {
    let releaseHeaders: (headers: Record<string, string>) => void = () => undefined;
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const auth: RunnerAuth = {
      credentialHeaders: vi.fn(
        () =>
          new Promise<Record<string, string>>((resolve) => {
            releaseHeaders = resolve;
          }),
      ),
    };
    const transport = f.make({ auth });
    const pending = nextError(transport.receive()[Symbol.asyncIterator]());
    await settle();
    void transport.close();
    releaseHeaders({ authorization: `Bearer ${CANARY}` });
    await expect(pending).resolves.toBe('transport-closed');
    expect(f.client.request).not.toHaveBeenCalled();
  });

  it('a close during readCredentialHeaders is re-checked before the frame post', async () => {
    vi.useFakeTimers();
    let releaseJob: (headers: Record<string, string>) => void = () => undefined;
    const f = fixture(route(() => reply(200, text([grantLine])), () => reply(200)));
    const auth: RunnerAuth = {
      credentialHeaders: vi.fn((use: { readonly kind: string }) =>
        use.kind === 'job'
          ? new Promise<Record<string, string>>((resolve) => {
              releaseJob = resolve;
            })
          : { authorization: `Bearer ${CANARY}` },
      ),
    };
    const transport = f.make({ auth, closeDrainMs: 20 });
    await transport.receive()[Symbol.asyncIterator]().next();
    transport.send(frameLine);
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    const drained = transport.close();
    await vi.advanceTimersByTimeAsync(20);
    releaseJob({ authorization: `Bearer ${CANARY}` });
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    await drained;
    expect(f.requests.filter((request) => request.url.endsWith('/v1/runner/frames'))).toEqual([]);
  });

  it('a close during the poll sleep ends receive before another request', async () => {
    let wake: () => void = () => undefined;
    const f = fixture(route(() => reply(204)));
    const transport = f.make({
      sleep: () =>
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
    });
    const pending = nextError(transport.receive()[Symbol.asyncIterator]());
    await settle();
    void transport.close();
    wake();
    await expect(pending).resolves.toBe('transport-closed');
    expect(f.requests).toHaveLength(1);
  });
});
