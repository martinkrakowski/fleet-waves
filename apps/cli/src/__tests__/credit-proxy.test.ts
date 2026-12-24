import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { LoadResult } from '@fleet/installation';

import { creditTransportFrom } from '../credit-proxy.js';
import { composeSentinelRun } from '../sentinel.js';

const NOW = '2026-12-20T10:00:00.000Z';
const HOST = 'credit-proxy.example.invalid';
const BASE = `https://${HOST}/private-path-canary`;

/** A counted stand-in for the global `fetch`; no request leaves the process. */
function stubFetch() {
  const fetchMock = vi.fn(
    async (_url: string) => new Response('{"data":{"total_credits":25,"total_usage":5}}', { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function sentinelCredit(baseUrl: string) {
  const stateDir = mkdtempSync(join(tmpdir(), 'credit-proxy-'));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const run = composeSentinelRun({
    stateDir,
    now: () => NOW,
    env: {
      FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service',
      FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(),
      FLEET_SENTINEL_WORKTREE_LIMIT: '10',
      FLEET_REVIEW_API_BASE_URL: baseUrl,
    },
    loadInstallation: () => ({ status: 'absent' }) as unknown as LoadResult,
  });
  const answer = await run({ nowIso: NOW, deadlineMs: 20_000 });
  return { answer, credit: answer.results?.find((result) => result.id === 'INV4') };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the credit proxy address', () => {
  describe.each([
    ['a user name', `https://operator@${HOST}/v1`],
    ['a password', ['https://:', 'example', `@${HOST}/v1`].join('')],
    ['a query', `${BASE}?version=1`],
    ['an empty query', `${BASE}?`],
    ['a fragment', `${BASE}#part`],
    ['another protocol', `ftp://${HOST}/v1`],
    ['no URL at all', 'credit-proxy'],
  ])('set to an address with %s', (_name, baseUrl) => {
    it('the sentinel sends no credit request to a refused address', async () => {
      const fetchMock = stubFetch();

      const { answer, credit } = await sentinelCredit(baseUrl);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(credit?.verdict).toBe('unknown');
      expect(JSON.stringify(answer)).not.toContain(baseUrl);
    });
  });

  describe.each([
    ['an https address', BASE, `${BASE}/credits`],
    ['a plain http address with spaces around it', ' http://127.0.0.1:8080/v1 ', 'http://127.0.0.1:8080/v1/credits'],
  ])('set to %s', (_name, baseUrl, requested) => {
    it('the sentinel reads the credit from an accepted address', async () => {
      const fetchMock = stubFetch();

      const { answer, credit } = await sentinelCredit(baseUrl);

      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([requested]);
      expect(credit).toMatchObject({ verdict: 'ok', evidence: expect.arrayContaining(['usd=20']) });
      expect(JSON.stringify(answer)).not.toContain(baseUrl.trim());
    });
  });

  it('a blank address gives no transport', () => {
    expect(creditTransportFrom({})).toBeUndefined();
    expect(creditTransportFrom({ FLEET_REVIEW_API_BASE_URL: '' })).toBeUndefined();
    expect(creditTransportFrom({ FLEET_REVIEW_API_BASE_URL: ' \t\n ' })).toBeUndefined();
  });

  it('gives a transport that requests the trimmed address', async () => {
    const fetchMock = stubFetch();
    const transport = creditTransportFrom({ FLEET_REVIEW_API_BASE_URL: `  ${BASE}\n` });

    await expect(transport?.(1000)).resolves.toBe(20);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${BASE}/credits`]);
  });
});
