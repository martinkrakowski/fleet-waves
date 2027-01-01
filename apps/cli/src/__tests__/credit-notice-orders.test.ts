// Every order in which a close and a raise of a credit notice can answer, over the real notice store.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const PROJECT = 'project-credit-floor';
const LIMIT_MS = 5_000;

type Answer = 'in time' | 'late' | 'late after its list' | 'with an error' | 'never';
type Landing = 'before the new alert' | 'after the new alert' | 'after the next pass';
interface Floor {
  attentionProjectId: () => Promise<string | null>;
  recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The live pass with a floor of 10 and a warning level of 15; its next close and raise answer as told. */
function conductor() {
  vi.useFakeTimers({ now: new Date('2026-12-20T10:00:00.000Z') });
  vi.stubEnv('FLEET_CREDIT_FLOOR_USD', '10');
  vi.stubEnv('FLEET_CREDIT_WARN_USD', '15');
  vi.stubEnv('FLEET_REVIEW_API_BASE_URL', 'https://credit-proxy.example.invalid');
  let usd = 0;
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: { total_credits: usd, total_usage: 0 } })));
  const runtime = createFleetCliRuntime();
  const { listAttentionItems, clearAttentionItem } = runtime.coordination;
  const list = listAttentionItems.listAttentionItems.bind(listAttentionItems);
  const clear = clearAttentionItem.clearAttentionItem.bind(clearAttentionItem);
  const answers: { close: Answer; raise: Answer } = { close: 'in time', raise: 'in time' };
  const waiting: { close: (() => void)[]; raise: (() => void)[] } = { close: [], raise: [] };
  const held = async <T>(call: 'close' | 'raise', work: () => Promise<T>): Promise<T> => {
    const answer = answers[call];
    answers[call] = 'in time';
    if (answer === 'with an error') throw new Error('store busy');
    if (answer === 'never') return await new Promise<T>(() => undefined);
    if (answer !== 'in time') await new Promise<void>((resolve) => waiting[call].push(resolve));
    return await work();
  };
  // "late" holds the list of a close, "late after its list" the write that follows it; a raise reads and writes late.
  vi.spyOn(listAttentionItems, 'listAttentionItems').mockImplementation((query) =>
    answers.close === 'late' ? held('close', () => list(query)) : list(query),
  );
  vi.spyOn(clearAttentionItem, 'clearAttentionItem').mockImplementation((...args) => held('close', () => clear(...args)));
  const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  const floor = (driver.pass as unknown as { readonly deps: { readonly creditFloor: Floor } }).deps.creditFloor;
  const record = floor.recordAttentionItem;
  floor.attentionProjectId = async () => PROJECT;
  floor.recordAttentionItem = (body, actor) => held('raise', () => record(body, actor));
  return {
    answers,
    /** One pass; the clock runs until it ends, so every call that hangs reaches its limit. */
    pass: async (balance: number) => {
      usd = balance;
      let done = false;
      const running = driver.pass.runPass({ holderId: 'driver-1', nowIso: new Date().toISOString() }).finally(() => { done = true; });
      for (let i = 0; i < 8 && !done; i += 1) await vi.advanceTimersByTimeAsync(LIMIT_MS);
      await running;
    },
    land: async (call: 'close' | 'raise') => {
      for (const answer of waiting[call].splice(0)) answer();
      await vi.advanceTimersByTimeAsync(1);
    },
    lift: async () => { await runtime.conductor.halt.set({ halted: false, nowIso: new Date().toISOString() }); },
    open: async () => (await list({ state: 'open', projectId: PROJECT })).items.map(({ item }) => item),
  };
}

const CLOSES: readonly Answer[] = ['in time', 'late', 'late after its list', 'with an error', 'never'];
const RAISES: readonly Answer[] = ['in time', 'late', 'with an error', 'never'];
const LANDINGS: readonly Landing[] = ['before the new alert', 'after the new alert', 'after the next pass'];
const ORDERS = CLOSES.flatMap((close) => RAISES.flatMap((raise) => LANDINGS.map((landing) => ({ close, raise, landing }))));

describe.each([
  { kind: 'credit-floor-halted', low: 5 },
  { kind: 'credit-warning-low', low: 12 },
])('alert, settled, alert again: $kind', ({ kind, low }) => {
  it.each(ORDERS)('stays open with the close $close, the raise $raise, landing $landing', async ({ close, raise, landing }) => {
    const c = conductor();
    await c.pass(low);
    expect((await c.open()).map((item) => item.kind)).toEqual([kind]);

    await c.lift();
    c.answers.close = close;
    await c.pass(20);
    if (landing === 'before the new alert') await c.land('close');
    c.answers.raise = raise;
    await c.pass(low - 1);
    const landAll = async () => { await c.land('close'); await c.land('raise'); };
    if (landing !== 'after the next pass') await landAll();
    await c.pass(low - 1);
    await landAll();
    await c.pass(low - 1);
    const open = await c.open();
    expect(open.map((item) => item.kind)).toEqual([kind]);
    // A halt says its own amount; a warning that stayed open keeps the text it was raised with.
    if (kind === 'credit-floor-halted') expect(open[0]?.summary).toContain(`$${(low - 1).toFixed(2)}`);

    // No flood: further passes raise nothing. Then the good balance closes it for good.
    for (let i = 0; i < 3; i += 1) await c.pass(low - 1);
    expect(await c.open()).toEqual(open);
    await c.lift();
    await c.pass(20);
    await c.pass(20);
    expect(await c.open()).toEqual([]);
  });

  it('closes a notice whose late raise landed after a good balance', async () => {
    const c = conductor();
    c.answers.raise = 'late';
    await c.pass(low);
    await c.lift();
    await c.pass(20);
    await c.land('raise');
    expect((await c.open()).map((item) => item.kind)).toEqual([kind]);
    await c.pass(20);
    expect(await c.open()).toEqual([]);
  });
});
