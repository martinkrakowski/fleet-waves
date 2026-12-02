/**
 * DX2 tests for the ntfy adapter: a bland message under the sentinel publisher id, the token read
 * per send and never leaked, the endpoint rule, and typed refusals for every failure.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DOCTOR_NTFY_PUBLISHER, DoctorNtfyAdapter } from '../DoctorNtfyAdapter.adapter.js';

const TOKEN = 'tk_0123456789abcdef0123456789abcdef';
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
    writeFileSync(tokenFile, 'tk_rotated_0123456789abcdef012345\n');
    await adapter.notify(NOTIFICATION);
    expect(sent[1].headers.authorization).toBe('Bearer tk_rotated_0123456789abcdef012345');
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
});
