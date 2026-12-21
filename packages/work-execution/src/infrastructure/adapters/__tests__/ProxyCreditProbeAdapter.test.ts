/**
 * The provider credit probe over the host-side key proxy (SPEND-1B).
 *
 * The adapter is the platform's only credit transport: it reads one bounded
 * `GET <baseUrl>/credits`, never sends a credential and never returns the
 * endpoint. Every failure is `unavailable`, never zero.
 */
import { describe, expect, it } from 'vitest';

import {
  PROXY_CREDIT_BODY_MAX_BYTES,
  ProxyCreditProbeAdapter,
  resolveCreditProxyBaseUrl,
} from '../ProxyCreditProbeAdapter.adapter.js';

const BASE_URL = 'https://credit-proxy.example.invalid/base';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('resolveCreditProxyBaseUrl', () => {
  it('accepts an http(s) endpoint without credentials', () => {
    expect(resolveCreditProxyBaseUrl(BASE_URL)).toBe(BASE_URL);
    expect(resolveCreditProxyBaseUrl('  http://127.0.0.1:8080  ')).toBe('http://127.0.0.1:8080');
  });

  it('refuses an absent, blank, malformed or non-http endpoint', () => {
    expect(resolveCreditProxyBaseUrl(undefined)).toBeUndefined();
    expect(resolveCreditProxyBaseUrl('')).toBeUndefined();
    expect(resolveCreditProxyBaseUrl('   ')).toBeUndefined();
    expect(resolveCreditProxyBaseUrl('not a url')).toBeUndefined();
    expect(resolveCreditProxyBaseUrl('ftp://credit-proxy.example.invalid')).toBeUndefined();
  });

  it('refuses an endpoint that embeds credentials', () => {
    expect(resolveCreditProxyBaseUrl('https://operator:secret@credit-proxy.example.invalid')).toBeUndefined();
  });
});

describe('ProxyCreditProbeAdapter', () => {
  it('reads the remaining balance through the proxy', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const probe = new ProxyCreditProbeAdapter({
      baseUrl: `${BASE_URL}/`,
      fetchImpl: (async (url: string, init: RequestInit | undefined) => {
        calls.push({ url, init });
        return jsonResponse({ data: { total_credits: 25, total_usage: 5 } });
      }) as unknown as typeof fetch,
    });

    await expect(probe.readCredit(1000)).resolves.toEqual({ usd: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE_URL}/credits`);
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.redirect).toBe('error');
  });

  it('answers unavailable for a refused, malformed or oversized answer', async () => {
    const refused = new ProxyCreditProbeAdapter({
      baseUrl: BASE_URL,
      fetchImpl: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    });
    const malformed = new ProxyCreditProbeAdapter({
      baseUrl: BASE_URL,
      fetchImpl: (async () => new Response('not json')) as unknown as typeof fetch,
    });
    const oversized = new ProxyCreditProbeAdapter({
      baseUrl: BASE_URL,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: { total_credits: 1, total_usage: 0, pad: 'x'.repeat(PROXY_CREDIT_BODY_MAX_BYTES) } }))) as unknown as typeof fetch,
    });

    await expect(refused.readCredit(1000)).resolves.toEqual({ unavailable: true });
    await expect(malformed.readCredit(1000)).resolves.toEqual({ unavailable: true });
    await expect(oversized.readCredit(1000)).resolves.toEqual({ unavailable: true });
  });

  it('answers unavailable when the transport throws, and never throws itself', async () => {
    const probe = new ProxyCreditProbeAdapter({
      baseUrl: BASE_URL,
      fetchImpl: (async () => {
        throw new Error('connection refused');
      }) as unknown as typeof fetch,
    });

    await expect(probe.readCredit(1000)).resolves.toEqual({ unavailable: true });
  });

  it('never returns the endpoint or a credential', async () => {
    const probe = new ProxyCreditProbeAdapter({
      baseUrl: BASE_URL,
      fetchImpl: (async () => jsonResponse({ data: { total_credits: 25, total_usage: 5 } })) as unknown as typeof fetch,
    });

    const reading = await probe.readCredit(1000);

    expect(JSON.stringify(reading)).not.toContain('credit-proxy.example.invalid');
  });
});
