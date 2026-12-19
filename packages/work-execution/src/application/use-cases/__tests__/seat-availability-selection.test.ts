import { describe, expect, it } from 'vitest';

import { offeredSteps } from '../../../domain/seat-availability.js';
import { seatPlanFromCatalog } from '../../../domain/seat-selection.js';
import { SeatCatalogAdapter } from '../../../infrastructure/adapters/SeatCatalogAdapter.adapter.js';
import { seatBarResolver } from '../seat-bar.js';

const NOW = '2026-12-01T00:00:00Z';

type Step = { seatId: string; state?: string; priority?: number; weight?: number; until?: string };

const ids = (steps: readonly Step[], seed: string | null = null, seatState: Record<string, string> = {}): string[] =>
  offeredSteps({
    steps,
    seatOf: (id) => (seatState[id] === undefined ? {} : { state: seatState[id] }),
    nowIso: NOW,
    seed,
    role: 'implementer',
  }).map((step) => step.seatId);

const seeds = Array.from({ length: 1000 }, (_, index) => `work-order-${index}`);

describe('offeredSteps', () => {
  it('leaves a chain without availability fields as written, with or without a seed', () => {
    const steps = [{ seatId: 'a' }, { seatId: 'b' }, { seatId: 'c' }];
    expect(ids(steps)).toEqual(['a', 'b', 'c']);
    expect(ids(steps, 'work-order-1')).toEqual(['a', 'b', 'c']);
  });

  it('skips an inactive step or seat until its time, and orders by priority', () => {
    expect(ids([{ seatId: 'a', state: 'inactive' }, { seatId: 'b' }])).toEqual(['b']);
    expect(ids([{ seatId: 'a', state: 'inactive', until: '2026-11-01T00:00:00Z' }, { seatId: 'b' }])).toEqual(['a', 'b']);
    expect(ids([{ seatId: 'a' }, { seatId: 'b' }], null, { a: 'inactive' })).toEqual(['b']);
    expect(ids([{ seatId: 'a', priority: 5 }, { seatId: 'b' }])).toEqual(['b', 'a']);
  });

  it('shares equal priorities by weight, the same way every time for one run', () => {
    const steps = [{ seatId: 'a', priority: 0, weight: 3 }, { seatId: 'b', priority: 0 }];
    for (const seed of seeds.slice(0, 20)) {
      expect(ids(steps, seed)).toEqual(ids(steps, seed));
    }
    const led = seeds.filter((seed) => ids(steps, seed)[0] === 'a').length;
    expect(led).toBeGreaterThan(690);
    expect(led).toBeLessThan(810);
  });

  it('gives a trial seat a small share, only at the head, and never alone', () => {
    const steps = [{ seatId: 'a' }, { seatId: 't', state: 'trial' }, { seatId: 'b' }];
    const plans = seeds.map((seed) => ids(steps, seed));
    const led = plans.filter((plan) => plan.includes('t'));
    expect(led.length).toBeGreaterThan(60);
    expect(led.length).toBeLessThan(140);
    expect(led.every((plan) => plan.join() === 't,a,b')).toBe(true);
    expect(ids(steps)).toEqual(['a', 'b']);
    expect(seeds.every((seed) => ids([{ seatId: 't', state: 'trial', weight: 100 }], seed).length === 0)).toBe(true);
  });
});

const seat = (id: string, extra: Record<string, unknown> = {}) => ({ id, tool: 'opencode', model: `model-${id}`, ...extra });
const catalog = (implementer: Step[], reviewer: Step[] = [{ seatId: 'r' }], fix?: Step[]) => ({
  seats: [seat('a'), seat('b'), seat('r')],
  chains: { implementer, reviewer, ...(fix === undefined ? {} : { fix }) },
});

describe('seatPlanFromCatalog with availability', () => {
  it('leaves turned-off seats out of the plan, through the adapter too', () => {
    const source = catalog([{ seatId: 'a', state: 'inactive' }, { seatId: 'b' }]);
    const planned = new SeatCatalogAdapter(source).readSeatPlan();
    expect('plan' in planned && planned.plan['first-pass'].map((entry) => entry.id)).toEqual(['b']);
  });

  it.each([
    ['implementer', catalog([{ seatId: 'a', state: 'inactive' }])],
    ['reviewer', catalog([{ seatId: 'a' }], [{ seatId: 'r', state: 'inactive' }])],
    ['fix', catalog([{ seatId: 'a' }], [{ seatId: 'r' }], [{ seatId: 'b', state: 'inactive' }])],
  ])('refuses a plan whose %s chain has no active seat', (role, source) => {
    expect(seatPlanFromCatalog(source, { nowIso: NOW })).toEqual({ reason: `The ${role} chain has no active seat` });
  });
});

describe('seatBarResolver', () => {
  const refused = (seatId: string) => ({
    seatSelection: { seatId },
    stopReason: 'runner-refused',
    updatedAtIso: NOW,
  });
  const bar = (source: unknown, attempts: unknown[], restMinutes: number) =>
    seatBarResolver({
      freeSeatBar: async () => ['free'],
      seatCatalog: new SeatCatalogAdapter(source),
      attempts: { listAllAttempts: async () => attempts as never },
      restMinutes,
      nowIso: () => NOW,
    });
  const source = catalog([{ seatId: 'a' }, { seatId: 'b' }], [{ seatId: 'r', state: 'inactive' }]);

  it('adds the turned-off seats of the role, and only those, to the free-seat bar', async () => {
    const resolve = bar(source, [], 0);
    expect(await resolve('w')).toEqual(['free']);
    expect(await resolve('w', 'implementer')).toEqual(['free']);
    expect(await resolve('w', 'reviewer')).toEqual(['r']);
  });

  it('rests a refused seat only when asked, and never the last one', async () => {
    expect(await bar(source, [refused('a')], 0)('w', 'implementer')).toEqual(['free']);
    expect(await bar(source, [refused('a')], 60)('w', 'implementer')).toEqual(['free', 'a']);
    expect(await bar(source, [refused('a'), refused('b')], 60)('w', 'implementer')).toEqual(['free']);
  });
});
