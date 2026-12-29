/**
 * Tests for the owner-alert ntfy adapter: plain delivery, closed failure codes,
 * per-send token reads, endpoint and header safety, and hostile caller objects.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  OWNER_ALERT_NTFY_PUBLISHER,
  OwnerAlertNtfyAdapter,
  type OwnerAlertNtfyOptions,
} from '../OwnerAlertNtfyAdapter.adapter.js';

const TOKEN = ['fixture-', 'alert-', 'material'].join('');
const SECRET = `sk-${'a1B2c3D4'.repeat(4)}`;
const MESSAGE = { title: 'Owner alert', body: 'A sentinel check needs attention' };

let dir: string;
let tokenFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-alert-ntfy-'));
  tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: string;
  redirect?: RequestRedirect;
  signal?: AbortSignal;
}

function adapterWith(
  over: Partial<OwnerAlertNtfyOptions> = {},
  respond: () => Response | Promise<Response> = () => new Response('ok', { status: 200 }),
) {
  const sent: Sent[] = [];
  const adapter = new OwnerAlertNtfyAdapter({
    endpoint: 'https://ntfy.example/owner',
    tokenFile,
    fetchImpl: async (url, init) => {
      const request = init as RequestInit;
      sent.push({
        url: String(url),
        method: request.method,
        headers: request.headers as Record<string, string>,
        body: String(request.body),
        redirect: request.redirect,
        signal: request.signal ?? undefined,
      });
      return respond();
    },
    ...over,
  });
  return { adapter, sent };
}

function refused(code: string) {
  return { outcome: 'unavailable', code, reason: code };
}

describe('OwnerAlertNtfyAdapter', () => {
  it('delivers plain owner alert messages over ntfy with bearer token and publisher tags', async () => {
    const { adapter, sent } = adapterWith();
    expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://ntfy.example/owner');
    expect(sent[0].method).toBe('POST');
    expect(sent[0].headers).toEqual({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'text/plain; charset=utf-8',
      'x-title': MESSAGE.title,
      tags: OWNER_ALERT_NTFY_PUBLISHER,
    });
    expect(sent[0].body).toBe(MESSAGE.body);
    expect(sent[0].signal).toBeInstanceOf(AbortSignal);
    expect(sent[0].redirect).toBe('error');

    const custom = adapterWith({ publisherId: 'custom-alerts', endpoint: 'http://127.0.0.1:2586/t' });
    expect(await custom.adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    expect(custom.sent[0].headers.tags).toBe('custom-alerts');
    expect(custom.sent[0].url).toBe('http://127.0.0.1:2586/t');
  });

  it('refuses invalid endpoints and bad configuration without reading the token file', async () => {
    // The token file is absent here: a code other than not-configured means the token read was reached.
    const missingToken = join(dir, 'absent');
    for (const endpoint of ['http://ntfy.example/owner', 'ftp://x/t', 'https://u:p@ntfy.example/t', 'nonsense', '']) {
      const { adapter, sent } = adapterWith({ endpoint, tokenFile: missingToken });
      expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual(refused('not-configured'));
      expect(sent).toHaveLength(0);
    }
    for (const over of [
      { publisherId: 'Bad Id' },
      { publisherId: '' },
      { timeoutMs: 0 },
      { timeoutMs: -1 },
      { timeoutMs: 1.5 },
      { timeoutMs: '5000' as unknown as number },
    ]) {
      const { adapter, sent } = adapterWith({ ...over, tokenFile: missingToken });
      expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual(refused('not-configured'));
      expect(sent).toHaveLength(0);
    }
    for (const tokenFileOver of [42 as unknown as string, null as unknown as string]) {
      const { adapter, sent } = adapterWith({ tokenFile: tokenFileOver });
      expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual(refused('not-configured'));
      expect(sent).toHaveLength(0);
    }
    const loopback = adapterWith({ endpoint: 'http://[::1]:2586/t' });
    expect(await loopback.adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    expect(loopback.sent[0].url).toBe('http://[::1]:2586/t');
  });

  it('reads the token file per send and returns closed codes for missing or empty tokens without leaking the token', async () => {
    const { adapter, sent } = adapterWith();
    expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    const rotated = ['rotated-', 'alert-', 'material'].join('');
    writeFileSync(tokenFile, `${rotated}\n`);
    expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    expect(sent).toHaveLength(2);
    expect(sent[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[1].headers.authorization).toBe(`Bearer ${rotated}`);

    writeFileSync(tokenFile, '  \n');
    const empty = adapterWith();
    const emptyOutcome = await empty.adapter.deliverOwnerNotification(MESSAGE);
    expect(emptyOutcome).toEqual(refused('token-empty'));
    expect(empty.sent).toHaveLength(0);
    expect(JSON.stringify(emptyOutcome)).not.toContain(dir);

    writeFileSync(tokenFile, 'two words\n');
    const spaced = adapterWith();
    expect(await spaced.adapter.deliverOwnerNotification(MESSAGE)).toEqual(refused('token-empty'));
    expect(spaced.sent).toHaveLength(0);

    for (const badTokenFile of [join(dir, 'absent'), '']) {
      const missing = adapterWith({ tokenFile: badTokenFile });
      const missingOutcome = await missing.adapter.deliverOwnerNotification(MESSAGE);
      expect(missingOutcome).toEqual(refused('token-file-unreadable'));
      expect(missing.sent).toHaveLength(0);
      expect(JSON.stringify(missingOutcome)).not.toContain(dir);
      expect(JSON.stringify([emptyOutcome, missingOutcome])).not.toContain(TOKEN);
    }
  });

  it('passes redirect error and maps timeout, non-2xx, and network errors to closed failure codes without leaking the token', async () => {
    const normal = adapterWith();
    expect(await normal.adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
    expect(normal.sent[0].redirect).toBe('error');

    for (const status of [200, 201, 204]) {
      const respond = () => new Response(status === 204 ? null : 'ok', { status });
      expect(await adapterWith({}, respond).adapter.deliverOwnerNotification(MESSAGE))
        .toEqual({ outcome: 'delivered' });
    }
    for (const status of [401, 403]) {
      const outcome = await adapterWith({}, () => new Response('no', { status })).adapter.deliverOwnerNotification(MESSAGE);
      expect(outcome).toEqual(refused('unauthorized'));
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    }
    for (const status of [500, 503]) {
      expect(await adapterWith({}, () => new Response('no', { status })).adapter.deliverOwnerNotification(MESSAGE))
        .toEqual(refused('server-error'));
    }
    for (const status of [302, 400, 404, 429]) {
      expect(await adapterWith({}, () => new Response('no', { status })).adapter.deliverOwnerNotification(MESSAGE))
        .toEqual(refused('rejected'));
    }

    for (const error of [new DOMException('expired', 'TimeoutError'), Object.assign(new Error('aborted'), { name: 'AbortError' })]) {
      const outcome = await adapterWith({ timeoutMs: 10 }, async () => { throw error; })
        .adapter.deliverOwnerNotification(MESSAGE);
      expect(outcome).toEqual(refused('timeout'));
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    }

    const networkError = new Error(`socket failed with ${TOKEN}`);
    const network = adapterWith({}, async () => { throw networkError; });
    const networkOutcome = await network.adapter.deliverOwnerNotification(MESSAGE);
    expect(networkOutcome).toEqual(refused('unreachable'));
    expect(JSON.stringify(networkOutcome)).not.toContain(TOKEN);
    expect(network.sent).toHaveLength(1);
  });

  it('refuses hostile, header-injecting, oversized, and secret-shaped messages before sending', async () => {
    // An absent token file makes any message that reaches the token read fail with a different code.
    const { adapter, sent } = adapterWith({ tokenFile: join(dir, 'absent') });
    const getter = { ...MESSAGE };
    Object.defineProperty(getter, 'title', { enumerable: true, get() { throw new Error('boom'); } });
    const reserved = (key: string): Record<string, unknown> => {
      const record: Record<string, unknown> = { ...MESSAGE };
      Object.defineProperty(record, key, { enumerable: true, value: 'x', configurable: true });
      return record;
    };
    const sparse = new Array<string>(1);
    const hostile: unknown[] = [
      null,
      undefined,
      1,
      true,
      'text',
      Symbol('s'),
      5n,
      [],
      { length: 1, 0: 'x' },
      sparse,
      { title: 'only title' },
      { title: 1, body: 'body' },
      { ...MESSAGE, extra: 'x' },
      reserved('__proto__'),
      reserved('constructor'),
      reserved('prototype'),
      getter,
      new Proxy({ ...MESSAGE }, {}),
      { length: 1e9 },
      { ...MESSAGE, title: 'x'.repeat(1e5) },
      { title: '', body: 'body' },
      { title: 'title', body: '' },
      { title: 'Title\r\nX-Injected: 1', body: 'body' },
      { title: 'Title\nX-Injected: 1', body: 'body' },
      { title: 'Title\x00', body: 'body' },
      { title: 'Title\x7f', body: 'body' },
      { title: 'Title é', body: 'body' },
      { title: 'a'.repeat(257), body: 'body' },
      { title: 'title', body: 'b'.repeat(1025) },
      { title: 'title', body: 'before\0after' },
      { title: SECRET, body: 'body' },
      { title: 'title', body: SECRET },
    ];
    for (const value of hostile) {
      expect(await adapter.deliverOwnerNotification(value as never)).toEqual(refused('invalid-input'));
    }
    expect(sent).toHaveLength(0);
    const secretOutcome = await adapter.deliverOwnerNotification({ title: 'title', body: SECRET });
    expect(JSON.stringify(secretOutcome)).not.toContain(SECRET);
  });

  it('cancels the response body stream on 2xx ntfy answers', async () => {
    // A 2xx body whose cancel throws, rejects or never settles never changes
    // the outcome: the message was delivered, so it stays `delivered`.
    let cancels = 0;
    const respondFactory = (cancel: () => Promise<void>): (() => Response) => {
      const body = {
        cancel: (): Promise<void> => {
          cancels += 1;
          return cancel();
        },
      };
      return (): Response => ({ status: 200, body } as unknown as Response);
    };
    for (const cancel of [
      () => { throw new Error('cancel boom'); },
      () => Promise.reject(new Error('cancel rejected')),
      () => new Promise<void>(() => {}),
      async () => undefined,
    ]) {
      cancels = 0;
      const { adapter } = adapterWith({}, respondFactory(cancel));
      expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual({ outcome: 'delivered' });
      // The cancel itself is the assertion: every 2xx body is cancelled.
      expect(cancels).toBe(1);
    }
  });

  it('returns timeout against a real local http server that never responds', async () => {
    let hanging: Server | null = createServer(() => {
      // Intentionally no response: the send must hit its own timeout.
    });
    try {
      await new Promise<void>((resolve) => {
        hanging!.listen(0, '127.0.0.1', () => resolve());
      });
      const port = (hanging!.address() as { port: number }).port;
      // fetchImpl: undefined falls back to the global fetch against the real server.
      const { adapter } = adapterWith({
        endpoint: `http://127.0.0.1:${port}/t`,
        timeoutMs: 50,
        fetchImpl: undefined,
      });
      expect(await adapter.deliverOwnerNotification(MESSAGE)).toEqual(refused('timeout'));    } finally {
      const closing = hanging;
      hanging = null;
      if (closing !== null) {
        closing.closeAllConnections();
        await new Promise<void>((resolve) => {
          closing.close(() => resolve());
        });
      }
    }
  });
});
