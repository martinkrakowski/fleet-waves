import { describe, expect, it } from 'vitest';

import { call, MAX_CANARY_ANSWER_BYTES, textField, type CallSpec, type CanaryResponse } from '../release-canary-answer.js';

import { envelope, json } from './release-canary-api.fixtures.js';

const SPEC: CallSpec<string> = {
  method: 'GET',
  path: '/v1/thing',
  timeoutMs: 1000,
  outcome: 'found',
  allowNotFound: false,
  pick: (result) => textField(result, 'name'),
};
const GOOD = { outcome: 'found', name: 'a' };
const UNREADABLE = { ok: false, reason: 'unreadable' };

function send(answer: () => CanaryResponse, spec: Partial<CallSpec<string>> = {}) {
  const sent: { url: string; init: Record<string, unknown> }[] = [];
  const ctx = {
    baseUrl: 'http://127.0.0.1:1',
    token: 'token-1',
    fetch: (url: string, init: object) => {
      sent.push({ url, init: init as Record<string, unknown> });
      return Promise.resolve(answer());
    },
  };
  return Object.assign(call(ctx, { ...SPEC, ...spec }), { sent });
}

const text = (body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => () =>
  new Response(body, { status: 200, headers });

describe('release canary API answer', () => {
  it('sends the token, a body only when there is one, and asks for no redirect to be followed', async () => {
    const plain = send(() => envelope(GOOD));
    expect(await plain).toEqual({ ok: true, value: 'a' });
    expect(plain.sent[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { authorization: 'Bearer token-1' } });
    expect(plain.sent[0]?.init).not.toHaveProperty('body');
    const posted = send(() => envelope(GOOD), { method: 'POST', body: { x: 1 } });
    await posted;
    expect(posted.sent[0]?.init).toMatchObject({ method: 'POST', body: '{"x":1}' });
  });

  it('takes a value only from the right status, code and outcome', async () => {
    expect(await send(() => envelope(GOOD, 'OTHER'))).toEqual({ ok: false, reason: 'refused' });
    expect(await send(() => envelope({ outcome: 'rejected' }))).toEqual({ ok: false, reason: 'refused' });
    expect(await send(() => new Response('x', { status: 302 }))).toEqual({ ok: false, reason: 'refused' });
    expect(await send(() => new Response('x', { status: 500 }))).toEqual({ ok: false, reason: 'error' });
    const gone = () => json({ operationId: 'o', code: 'NOT_FOUND', result: null }, 404);
    expect(await send(gone)).toEqual({ ok: false, reason: 'refused' });
    expect(await send(gone, { allowNotFound: true })).toEqual({ ok: true, value: null });
    expect(await send(() => envelope({ outcome: 'not-found' }), { allowNotFound: true })).toEqual({ ok: true, value: null });
  });

  it('reads an answer that is too large or does not parse as unreadable', async () => {
    expect(await send(() => envelope({ ...GOOD, padding: 'x'.repeat(MAX_CANARY_ANSWER_BYTES) }))).toEqual(UNREADABLE);
    for (const body of ['{ not json', 'null', '[]']) expect(await send(text(body))).toEqual(UNREADABLE);
    for (const body of [{ code: 'OK', result: GOOD }, { operationId: 'o', code: 'OK' }, { operationId: 'o', code: 5, result: null }]) {
      expect(await send(() => json(body))).toEqual(UNREADABLE);
    }
    expect(await send(() => json({ operationId: 'o', code: 'OK', result: 'text' }))).toEqual(UNREADABLE);
    expect(await send(() => envelope({ outcome: 'found' }))).toEqual(UNREADABLE);
  });

  it('reads text that is not UTF-8 as unreadable, also where a lenient decoder would give a readable answer', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ operationId: 'o', code: 'OK', result: { ...GOOD, name: '#' } }));
    bytes[bytes.indexOf('#'.charCodeAt(0))] = 0xff;
    expect(await send(text(bytes))).toEqual(UNREADABLE);
  });

  it('refuses a readable answer on its declared size alone', async () => {
    const good = JSON.stringify({ operationId: 'o', code: 'OK', result: GOOD });
    expect(await send(text(good))).toEqual({ ok: true, value: 'a' });
    expect(await send(text(good, { 'content-length': String(MAX_CANARY_ANSWER_BYTES + 1) }))).toEqual(UNREADABLE);
  });

  it('stops reading at the limit and gives up a body that it does not read', async () => {
    let pulled = 0;
    let cancelled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled += 1;
        },
      });
    expect(await send(() => new Response(stream(), { status: 200 }))).toEqual(UNREADABLE);
    expect(pulled).toBeLessThan(MAX_CANARY_ANSWER_BYTES + 4 * 64 * 1024);
    expect(await send(() => new Response(stream(), { status: 500 }))).toEqual({ ok: false, reason: 'error' });
    const headers = { 'content-length': String(MAX_CANARY_ANSWER_BYTES + 1) };
    expect(await send(() => new Response(stream(), { status: 200, headers }))).toEqual(UNREADABLE);
    expect(cancelled).toBe(3);
  });

  it('reads an answer of many keys, many items and a long text that is within the byte limit', async () => {
    const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`k${String(index)}`, 0]));
    const extra = { wide, many: Array(100_000).fill(0), long: 'x'.repeat(200_000) };
    expect(await send(() => envelope({ ...GOOD, extra }))).toEqual({ ok: true, value: 'a' });
  });

  it('reads a reserved key anywhere in an answer as unreadable', async () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const body = `{"operationId":"o","code":"OK","result":{"outcome":"found","name":"a","list":[{"${name}":{}}]}}`;
      expect(await send(text(body))).toEqual(UNREADABLE);
    }
  });
});
