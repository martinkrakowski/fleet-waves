/**
 * DX2 tests for the ntfy adapter: a bland message under the sentinel publisher id, the token read
 * per send and never leaked, the endpoint rule, and typed refusals for every failure.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DOCTOR_NTFY_PUBLISHER, DoctorNtfyAdapter } from '../DoctorNtfyAdapter.adapter.js';

const TOKEN = 'fixture-not-a-token';
const NOTIFICATION = { projectId: 'fleet-v2', invariantId: 'INV3' as const, action: 'DA-resume' as const, escalated: false };

let dir: string;
let tokenFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ntfy-'));
  tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function adapterWith(
  over: Record<string, unknown> = {},
  respond: () => Response | Promise<Response> = () => new Response('ok', { status: 200 }),
) {
  const sent: Sent[] = [];
  const adapter = new DoctorNtfyAdapter({
    endpoint: 'https://ntfy.example/fleet',
    tokenFile,
    fetchImpl: async (url, init) => {
      const request = init as RequestInit;
      sent.push({ url: String(url), headers: request.headers as Record<string, string>, body: String(request.body) });
      return respond();
    },
    ...over,
  });
  return { adapter, sent };
}

describe('DoctorNtfyAdapter', () => {
  it('sends one bland message under the sentinel publisher id with the bearer token', async () => {
    const { adapter, sent } = adapterWith();
    expect(await adapter.notify(NOTIFICATION)).toEqual({ outcome: 'sent' });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://ntfy.example/fleet');
    expect(sent[0].headers['x-title']).toBe(DOCTOR_NTFY_PUBLISHER);
    expect(sent[0].headers.tags).toBe('fleet-v2-sentinel');
    expect(sent[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[0].body).toBe('Lane Doctor: a sentinel check needs attention');
    expect(sent[0].body).not.toMatch(/INV3|fleet-v2|DA-resume/);
  });

  it('sends the same fixed line for an escalation', async () => {
    const { adapter, sent } = adapterWith();
    await adapter.notify({ ...NOTIFICATION, action: 'none', escalated: true });
    expect(sent[0].body).toBe('Lane Doctor: a sentinel check needs attention');
  });

  it('reads the token file again on every send', async () => {
    const { adapter, sent } = adapterWith();
    await adapter.notify(NOTIFICATION);
    writeFileSync(tokenFile, 'fixture-rotated-not-a-token\n');
    await adapter.notify(NOTIFICATION);
    expect(sent[1].headers.authorization).toBe('Bearer fixture-rotated-not-a-token');
  });

  it('refuses transport errors, non-2xx responses and timeouts without throwing', async () => {
    const failing = adapterWith({}, () => new Response('no', { status: 500 }));
    expect(await failing.adapter.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'transport-failed' });
    const throwing = new DoctorNtfyAdapter({ endpoint: 'https://ntfy.example/x', tokenFile, fetchImpl: async () => { throw new Error('boom'); } });
    expect(await throwing.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'transport-failed' });
    const timeout = new DoctorNtfyAdapter({
      endpoint: 'https://ntfy.example/x',
      tokenFile,
      fetchImpl: async () => { throw new DOMException('t', 'TimeoutError'); },
    });
    expect(await timeout.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'timeout' });
  });

  it('refuses a missing, unreadable or empty token file without leaking the token or the path', async () => {
    writeFileSync(tokenFile, '  \n');
    expect(await adapterWith().adapter.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'token-empty' });
    const missing = adapterWith({ tokenFile: join(dir, 'absent') });
    const out = await missing.adapter.notify(NOTIFICATION);
    expect(out).toEqual({ outcome: 'refused', reasonCode: 'token-file-unreadable' });
    expect(JSON.stringify(out)).not.toContain(dir);
    expect(missing.sent).toHaveLength(0);
  });

  it('never puts the token in a refusal', async () => {
    const out = await adapterWith({}, () => new Response('no', { status: 403 })).adapter.notify(NOTIFICATION);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('accepts https anywhere and http only to loopback, and refuses the rest as not-configured', async () => {
    for (const endpoint of ['https://ntfy.example/t', 'http://127.0.0.1:2586/t', 'http://[::1]:2586/t']) {
      expect(await adapterWith({ endpoint }).adapter.notify(NOTIFICATION)).toEqual({ outcome: 'sent' });
    }
    for (const endpoint of ['http://ntfy.example/t', 'ftp://x/t', 'https://u:p@ntfy.example/t', 'nonsense', '']) {
      const { adapter, sent } = adapterWith({ endpoint });
      expect(await adapter.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'not-configured' });
      expect(sent).toHaveLength(0);
    }
    expect(await adapterWith({ publisherId: 'Bad Id' }).adapter.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'not-configured' });
  });

  it('refuses null, undefined, wrong primitives, wrong fields and a secret-shaped project id', async () => {
    const { adapter, sent } = adapterWith();
    const bad: unknown[] = [
      null,
      undefined,
      1,
      true,
      'x',
      Symbol('s'),
      5n,
      [],
      { ...NOTIFICATION, invariantId: 'INV99' },
      { ...NOTIFICATION, action: 'rm -rf' },
      { ...NOTIFICATION, escalated: 'yes' },
      { ...NOTIFICATION, projectId: `sk-${'a1B2c3D4'.repeat(4)}` },
      { ...NOTIFICATION, extra: 1 },
    ];
    for (const value of bad) {
      expect(await adapter.notify(value as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    }
    expect(sent).toHaveLength(0);
  });

  it('refuses a throwing getter, a Proxy, an array-like, an enormous length and polluting keys', async () => {
    const { adapter, sent } = adapterWith();
    const getter: Record<string, unknown> = { ...NOTIFICATION };
    Object.defineProperty(getter, 'projectId', { enumerable: true, get() { throw new Error('boom'); } });
    const polluted: Record<string, unknown> = { ...NOTIFICATION };
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: {}, configurable: true });
    for (const value of [getter, new Proxy({ ...NOTIFICATION }, {}), { length: 2, 0: 'a' }, { length: 1e9 }, polluted, { ...NOTIFICATION, projectId: 'x'.repeat(1e5) }]) {
      expect(await adapter.notify(value as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    }
    expect(sent).toHaveLength(0);
  });

  it('refuses timeoutMs above 60000 before reading the token file', async () => {
    // The token file is absent: a `token-file-unreadable` refusal would prove
    // the token read was reached, and a fetch call would prove the send was.
    const missingToken = join(dir, 'absent');
    for (const timeoutMs of [60_001, 1_000_000, Number.MAX_SAFE_INTEGER]) {
      const { adapter, sent } = adapterWith({ timeoutMs, tokenFile: missingToken });
      expect(await adapter.notify(NOTIFICATION)).toEqual({ outcome: 'refused', reasonCode: 'not-configured' });
      expect(sent).toHaveLength(0);
    }
    // Exactly the cap is still accepted (the send goes through).
    expect(await adapterWith({ timeoutMs: 60_000 }).adapter.notify(NOTIFICATION)).toEqual({ outcome: 'sent' });
  });

  it('cancels the response body stream on 2xx ntfy answers', async () => {
    // A body whose cancel throws, rejects or never settles never changes the
    // outcome: the message was delivered, so the answer stays `sent`.
    interface MadeBody {
      gets: () => number;
      body: unknown;
    }
    const bodyWith = (cancel: () => Promise<void>): MadeBody => {
      let cancelled = 0;
      return {
        gets: () => cancelled,
        body: {
          cancel: (): Promise<void> => {
            cancelled += 1;
            return cancel();
          },
        },
      };
    };
    const respondFactory = (made: MadeBody) => (): Response =>
      ({ status: 200, body: made.body } as unknown as Response);
    for (const cancel of [
      () => { throw new Error('cancel boom'); },
      () => Promise.reject(new Error('cancel rejected')),
      () => new Promise<void>(() => {}),
      async () => undefined,
    ]) {
      const made = bodyWith(cancel);
      const { adapter } = adapterWith({}, respondFactory(made));
      expect(await adapter.notify(NOTIFICATION)).toEqual({ outcome: 'sent' });
      // The cancel itself is the assertion: every 2xx body is cancelled.
      expect(made.gets()).toBe(1);
    }
  });
});
