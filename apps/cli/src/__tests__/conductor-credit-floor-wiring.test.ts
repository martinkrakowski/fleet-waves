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
  resolveAttentionItems?: () => Promise<void>;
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

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['25', 25],
    ['12.5', 12.5],
    ['-3', Number.NaN],
    ['$25', Number.NaN],
    [' ', Number.NaN],
  ])('reads the warning setting %j as the level %s and keeps the floor valid', (raw, warnUsd) => {
    const option = buildCreditFloorOption({
      FLEET_CREDIT_FLOOR_USD: '10',
      FLEET_REVIEW_API_BASE_URL: BASE_URL,
      FLEET_CREDIT_WARN_USD: raw,
    });
    expect(option?.warnUsd).toBe(warnUsd);
    expect(option).toMatchObject({ minUsd: 10 });
    expect(option?.configError).toBeUndefined();
  });

  it('keeps one stored low-balance notice while the balance stays low, and closes it at the level', async () => {
    vi.stubEnv('FLEET_CREDIT_WARN_USD', '15');
    const { runtime, pass, openKinds } = driverWithBalance();
    const lowNotice = async () =>
      (await runtime.coordination.listAttentionItems.listAttentionItems({})).items.map(({ item }) => item);
    await expect(pass(12)).resolves.toMatchObject({ halted: false });
    await pass(11);
    expect(await lowNotice()).toMatchObject([{ kind: 'credit-warning-low', state: 'open', raisedCount: 1 }]);
    await pass(15);
    expect(await openKinds()).toEqual([]);
  });

  it('closes a low-balance notice left behind when the warning is switched off', async () => {
    vi.stubEnv('FLEET_CREDIT_WARN_USD', '15');
    const { runtime, pass, openKinds } = driverWithBalance();
    await pass(12);
    expect(await openKinds()).toEqual(['credit-warning-low']);

    vi.stubEnv('FLEET_CREDIT_WARN_USD', '');
    const restarted = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    (restarted.pass as unknown as PassInternals).deps.creditFloor!.attentionProjectId = async () => 'project-credit-floor';
    await restarted.pass.runPass({ holderId: 'driver-credit-floor-wiring', nowIso: NOW });
    expect(await openKinds()).toEqual([]);
  });

  it.each([
    ['1', '', 'new-model-work'],
    ['1', '15', 'new-model-work'],
    ['', '', 'all'],
    ['', '15', 'all'],
  ])('with the new-work setting %j and the warning %j a pass below the floor halts %s', async (newWorkOnly, warnUsd, scope) => {
    vi.stubEnv('FLEET_CREDIT_FLOOR_NEW_WORK_ONLY', newWorkOnly);
    vi.stubEnv('FLEET_CREDIT_WARN_USD', warnUsd);
    const { runtime, pass, openKinds } = driverWithBalance();
    await expect(pass(12)).resolves.toMatchObject({ halted: false });
    expect(await openKinds()).toEqual(warnUsd === '' ? [] : ['credit-warning-low']);

    await expect(pass(5)).resolves.toMatchObject({ halted: true });
    const { halt } = runtime.conductor;
    const state = await halt.read();
    expect(state.state).toBe('halted');
    expect(await halt.haltScope(state)).toBe(scope);
  });

  /** The live driver with the floor on, and the balance its next pass reads (null: unreadable). */
  function driverWithBalance() {
    vi.stubEnv('FLEET_CREDIT_FLOOR_USD', '10');
    vi.stubEnv('FLEET_REVIEW_API_BASE_URL', BASE_URL);
    let usd: number | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        usd === null
          ? new Response('{}', { status: 503 })
          : new Response(JSON.stringify({ data: { total_credits: usd, total_usage: 0 } }), { status: 200 }),
      ),
    );
    const runtime = createFleetCliRuntime();
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    const creditFloor = (driver.pass as unknown as PassInternals).deps.creditFloor!;
    creditFloor.attentionProjectId = async () => 'project-credit-floor';
    return {
      runtime,
      driver,
      creditFloor,
      pass: (next: number | null) => {
        usd = next;
        return driver.pass.runPass({ holderId: 'driver-credit-floor-wiring', nowIso: NOW });
      },
      openKinds: async () =>
        (await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open' })).items.map(({ item }) => item.kind),
    };
  }

  it('resolves the credit notices, and no other, on the first good balance', async () => {
    const { runtime, pass, openKinds } = driverWithBalance();
    await runtime.conductor.recordAttentionItem(
      {
        projectId: 'project-credit-floor',
        kind: 'another-notice',
        subject: { kind: 'project', ref: 'project-credit-floor' },
        workOrderId: null,
        summary: 'Something else.',
      },
      'fleet-v2-conductor',
    );
    await pass(null);
    await pass(null);
    await pass(null);
    expect((await openKinds()).sort()).toEqual(['another-notice', 'credit-floor-unreadable']);

    await expect(pass(20)).resolves.toMatchObject({ halted: false });
    expect(await openKinds()).toEqual(['another-notice']);

    await pass(5);
    await runtime.conductor.halt.set({ halted: false, nowIso: NOW });
    expect((await openKinds()).sort()).toEqual(['another-notice', 'credit-floor-halted']);
    await pass(20);
    expect(await openKinds()).toEqual(['another-notice']);
  });

  it('resolves credit-floor notices of the attention project only', async () => {
    const { runtime, creditFloor, pass } = driverWithBalance();
    const openItems = async () =>
      (await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open' })).items.map(
        ({ item }) => `${item.projectId} ${item.kind}`,
      );
    await runtime.conductor.recordAttentionItem(
      {
        projectId: 'project-other',
        kind: 'credit-floor-halted',
        subject: { kind: 'project', ref: 'project-other' },
        workOrderId: null,
        summary: 'Another project has little credit left.',
      },
      'fleet-v2-conductor',
    );
    await pass(5);
    await runtime.conductor.halt.set({ halted: false, nowIso: NOW });
    const both = ['project-credit-floor credit-floor-halted', 'project-other credit-floor-halted'];
    expect((await openItems()).sort()).toEqual(both);

    // Without a known project nothing is closed, and the next good balance tries again.
    const unknownProject = [
      async () => null,
      async () => {
        throw new Error('example project lookup failure');
      },
    ];
    for (const attentionProjectId of unknownProject) {
      creditFloor.attentionProjectId = attentionProjectId;
      await expect(creditFloor.resolveAttentionItems!()).rejects.toThrow('a credit-floor notice was not resolved');
      await expect(pass(20)).resolves.toMatchObject({ halted: false });
      expect((await openItems()).sort()).toEqual(both);
    }

    creditFloor.attentionProjectId = async () => 'project-credit-floor';
    await expect(pass(20)).resolves.toMatchObject({ halted: false });
    expect(await openItems()).toEqual(['project-other credit-floor-halted']);
  });

  it('refuses a start during a credit block only', async () => {
    const { driver, pass } = driverWithBalance();
    const start = driver.start as unknown as { readonly deps: { readonly halt: { read(): Promise<{ state: string }> } } };
    const { halt } = (driver.pass as unknown as { readonly deps: { readonly halt: { noteCreditBlock(blocked: boolean, nowIso: string): Promise<void> } } }).deps;

    await pass(20);
    expect(await start.deps.halt.read()).toMatchObject({ state: 'clear' });
    // The start reads the real clock, so the block is noted at it too.
    await halt.noteCreditBlock(true, new Date().toISOString());
    expect(await start.deps.halt.read()).toMatchObject({ state: 'halted' });
    await pass(20);
    expect(await start.deps.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('does not count blocked time towards the limit of an approved order', async () => {
    const { runtime, driver } = driverWithBalance();
    const { expireApprovedWorkOrders } = (
      driver.pass as unknown as { readonly deps: { expireApprovedWorkOrders(nowIso: string): Promise<{ readonly expired: readonly string[] }> } }
    ).deps;
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-credit-1',
      projectId: 'project-credit-floor',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'example/repo',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['src'],
      policyRevision: 'policy-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await runtime.conductor.halt.noteCreditBlock(true, '2026-12-20T12:30:00.000Z');
    await runtime.conductor.halt.noteCreditBlock(false, '2026-12-20T12:31:00.000Z');

    expect(await expireApprovedWorkOrders('2026-12-20T12:40:00.000Z')).toMatchObject({ expired: [] });
    expect(await expireApprovedWorkOrders('2026-12-20T14:31:00.000Z')).toMatchObject({ expired: ['wo-credit-1'] });
  });
});
