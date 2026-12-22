// SPEND-1B: the live conductor reads the optional real-credit floor from the operator environment.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { buildCreditFloorOption, buildLiveConductorDriver, parseCreditFloorUsd } from '../conductor-wiring.js';

const NOW = '2026-12-20T10:00:00.000Z';
const BASE_URL = 'https://credit-proxy.example.invalid/private-secret-canary';

interface AttentionBody {
  readonly projectId: string;
  readonly kind: string;
  readonly summary: string;
}

interface MutableCreditFloor {
  attentionProjectId?: () => Promise<string | null>;
  recordAttentionItem?: (body: AttentionBody, actor: string) => Promise<unknown>;
}

interface PassInternals {
  readonly deps: { readonly creditFloor?: MutableCreditFloor };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('conductor credit-floor configuration', () => {
  it('leaves the check off when the floor is absent or empty', () => {
    expect(buildCreditFloorOption({})).toBeUndefined();
    expect(buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '' })).toBeUndefined();
  });

  it('builds a bounded probe for a valid positive floor and proxy URL', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { total_credits: 25, total_usage: 5 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const option = buildCreditFloorOption({
      FLEET_CREDIT_FLOOR_USD: '10',
      FLEET_REVIEW_API_BASE_URL: BASE_URL,
    });

    expect(option).toMatchObject({ minUsd: 10 });
    expect(option?.configError).toBeUndefined();
    await expect(option?.readCredit(1000)).resolves.toEqual({ usd: 20 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/credits`,
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });

  it.each(['not-a-number', '-1', '0', '10000.01', 'NaN', 'Infinity', ' ', '1e3', '10\n'])(
    'fails closed for an invalid floor %s',
    (floor) => {
      const option = buildCreditFloorOption({
        FLEET_CREDIT_FLOOR_USD: floor,
        FLEET_REVIEW_API_BASE_URL: BASE_URL,
      });

      expect(option?.configError).toBe(true);
      expect(parseCreditFloorUsd(floor)).toBeNull();
    },
  );

  it('fails closed when a valid floor has no key-proxy URL', () => {
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10' });

    expect(option).toMatchObject({ minUsd: 10, configError: true });
  });

  it('fails closed when the key-proxy URL contains credentials', () => {
    const option = buildCreditFloorOption({
      FLEET_CREDIT_FLOOR_USD: '10',
      FLEET_REVIEW_API_BASE_URL: ['https://operator:', 'secret', '@credit-proxy.example.invalid'].join(''),
    });

    expect(option).toMatchObject({ configError: true });
  });

  it.each(['?version=1', '#part', '?', '#'])('fails closed when the key-proxy URL carries %s', (suffix) => {
    const option = buildCreditFloorOption({
      FLEET_CREDIT_FLOOR_USD: '10',
      FLEET_REVIEW_API_BASE_URL: `https://credit-proxy.example.invalid/base${suffix}`,
    });

    expect(option).toMatchObject({ configError: true });
  });

  it.each([
    ['10.55', 10.55],
    ['10000', 10_000],
  ])('takes the floor %s as written', (raw, minUsd) => {
    expect(parseCreditFloorUsd(raw)).toBe(minUsd);
  });

  it('reads the balance through a plain http proxy, with spaces around its URL ignored', async () => {
    const fetchMock = vi.fn(async () => new Response('{"data":{"total_credits":25,"total_usage":5}}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: ' http://127.0.0.1:8080/v1 ' });

    expect(option?.configError).toBeUndefined();
    await expect(option?.readCredit(1000)).resolves.toEqual({ usd: 20 });
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8080/v1/credits', expect.anything());
  });

  it.each([
    ['another protocol', 'ftp://credit-proxy.example.invalid/v1'],
    ['a user name only', 'https://operator@credit-proxy.example.invalid/v1'],
    ['a password only', ['https://:', 'example', '@credit-proxy.example.invalid/v1'].join('')],
    ['no URL at all', 'credit-proxy'],
  ])('fails closed for a proxy setting with %s, and its reading is unavailable', async (_name, baseUrl) => {
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: baseUrl });

    expect(option).toMatchObject({ minUsd: 10, configError: true });
    await expect(option?.readCredit(1000)).resolves.toEqual({ unavailable: true });
  });

  it('keeps the proxy URL and its secret path out of the attention output', async () => {
    vi.stubEnv('FLEET_CREDIT_FLOOR_USD', '10');
    vi.stubEnv('FLEET_REVIEW_API_BASE_URL', BASE_URL);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ data: { total_credits: 5, total_usage: 0 } }), { status: 200 }),
      ),
    );
    const runtime = createFleetCliRuntime();
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    const creditFloor = (driver.pass as unknown as PassInternals).deps.creditFloor;
    let attention: AttentionBody | undefined;
    expect(creditFloor).toBeDefined();
    if (creditFloor === undefined) {
      throw new Error('the live conductor must wire the configured credit floor');
    }
    creditFloor.attentionProjectId = async () => 'project-credit-floor';
    creditFloor.recordAttentionItem = async (body) => {
      attention = body;
    };

    const result = await driver.pass.runPass({ holderId: 'driver-credit-floor-wiring', nowIso: NOW });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(attention?.kind).toBe('credit-floor-halted');
    expect(attention?.summary).toContain('$5.00');
    expect(attention?.summary).not.toContain(BASE_URL);
    expect(attention?.summary).not.toContain('private-secret-canary');
  });

  it.each([
    ['an error status', async () => new Response('{}', { status: 503 })],
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
    ['a body without the totals', async () => new Response('{"data":{}}', { status: 200 })],
    ['totals that are not numbers', async () => new Response('{"data":{"total_credits":"25","total_usage":"5"}}', { status: 200 })],
    ['a failed connection', async () => Promise.reject(new Error('connect refused'))],
  ])('reads %s as unavailable, never as a balance', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(answer));
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: BASE_URL });

    await expect(option?.readCredit(1000)).resolves.toEqual({ unavailable: true });
  });

  it('reads usage above the credits as a negative balance', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"data":{"total_credits":5,"total_usage":8}}', { status: 200 })));
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: BASE_URL });

    await expect(option?.readCredit(1000)).resolves.toEqual({ usd: -3 });
  });

  it('waits for an answer that comes within the time limit it was given', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return new Response('{"data":{"total_credits":25,"total_usage":5}}', { status: 200 });
    }));
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: BASE_URL });

    await expect(option?.readCredit(5000)).resolves.toEqual({ usd: 20 });
  });

  it('gives up on a proxy that never answers at the deadline', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    const option = buildCreditFloorOption({ FLEET_CREDIT_FLOOR_USD: '10', FLEET_REVIEW_API_BASE_URL: BASE_URL });

    await expect(option?.readCredit(20)).resolves.toEqual({ unavailable: true });
  });

  it('keeps one stored notice from the third unusable reading on, across driver restarts', async () => {
    vi.stubEnv('FLEET_CREDIT_FLOOR_USD', '10');
    vi.stubEnv('FLEET_REVIEW_API_BASE_URL', BASE_URL);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    const stateDir = mkdtempSync(join(tmpdir(), 'credit-floor-'));
    onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
    const runtime = createFleetCliRuntime();
    const raises: unknown[] = [];
    // Each pass runs in a newly built driver: only the state directory carries the count.
    const restartAndRunPass = async (): Promise<unknown> => {
      const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
      const creditFloor = (driver.pass as unknown as PassInternals).deps.creditFloor;
      if (creditFloor === undefined) {
        throw new Error('the live conductor must wire the configured credit floor');
      }
      creditFloor.attentionProjectId = async () => 'project-credit-floor';
      const wired = creditFloor.recordAttentionItem;
      creditFloor.recordAttentionItem = async (body, actor) => {
        raises.push(await wired?.(body, actor));
      };
      return driver.pass.runPass({ holderId: 'driver-credit-floor-wiring', nowIso: NOW });
    };

    expect(await restartAndRunPass()).toMatchObject({ halted: false });
    expect(await restartAndRunPass()).toMatchObject({ halted: false });
    expect(raises).toEqual([]);
    expect(await restartAndRunPass()).toMatchObject({ halted: true });
    expect(await restartAndRunPass()).toMatchObject({ halted: true });

    expect(raises).toMatchObject([
      { outcome: 'raised', item: { kind: 'credit-floor-unreadable', state: 'open' } },
      { outcome: 'refreshed', item: { raisedCount: 2 } },
    ]);
    expect(await runtime.conductor.halt.read()).toMatchObject({ state: 'clear' });
  });
});
