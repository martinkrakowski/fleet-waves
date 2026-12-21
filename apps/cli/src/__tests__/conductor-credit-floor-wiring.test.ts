// SPEND-1B: the live conductor reads the optional real-credit floor from the operator environment.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { composeCreditFloor, parseCreditFloorUsd } from '../composition/credit.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const NOW = '2026-12-20T10:00:00.000Z';
const BASE_URL = 'https://credit-proxy.example.invalid/private-secret-canary';

interface AttentionBody {
  readonly projectId: string;
  readonly kind: string;
  readonly summary: string;
}

interface MutableCreditFloor {
  readonly minUsd: number;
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
    expect(composeCreditFloor({})).toBeUndefined();
    expect(composeCreditFloor({ FLEET_CREDIT_FLOOR_USD: '' })).toBeUndefined();
    expect(parseCreditFloorUsd(undefined)).toEqual({ state: 'absent' });
    expect(parseCreditFloorUsd('')).toEqual({ state: 'absent' });
  });

  it('builds a bounded probe for a valid positive floor and proxy URL', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { total_credits: 25, total_usage: 5 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const option = composeCreditFloor({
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

  it.each(['not-a-number', '-1', '0', '10000.01', 'NaN', 'Infinity'])(
    'fails closed for an invalid floor %s',
    (floor) => {
      const option = composeCreditFloor({
        FLEET_CREDIT_FLOOR_USD: floor,
        FLEET_REVIEW_API_BASE_URL: BASE_URL,
      });

      expect(option?.configError).toBe(true);
      expect(parseCreditFloorUsd(floor)).toEqual({ state: 'invalid' });
    },
  );

  it('fails closed when a valid floor has no key-proxy URL', () => {
    const option = composeCreditFloor({ FLEET_CREDIT_FLOOR_USD: '10' });

    expect(option).toMatchObject({ minUsd: 10, configError: true });
  });

  it('fails closed when the key-proxy URL contains credentials', () => {
    const option = composeCreditFloor({
      FLEET_CREDIT_FLOOR_USD: '10',
      FLEET_REVIEW_API_BASE_URL: ['https://operator:', 'secret', '@credit-proxy.example.invalid'].join(''),
    });

    expect(option).toMatchObject({ configError: true });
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
});
