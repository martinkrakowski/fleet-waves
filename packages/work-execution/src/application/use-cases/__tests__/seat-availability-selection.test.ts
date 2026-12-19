import { describe, expect, it } from 'vitest';

import { offeredSteps } from '../../../domain/seat-availability.js';
import { seatPlanFromCatalog } from '../../../domain/seat-selection.js';
import { SeatCatalogAdapter } from '../../../infrastructure/adapters/SeatCatalogAdapter.adapter.js';
import { seatBarResolver, turnedOffSeatsOf } from '../seat-bar.js';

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

  it.each(['0', '2020-01-01', '2020-02-30T00:00:00Z'])(
    'keeps an inactive step inactive when until is malformed (%s)',
    (until) => {
      expect(ids([{ seatId: 'a', state: 'inactive', until }, { seatId: 'b' }])).toEqual(['b']);
    },
  );

  it('draws evenly when same-priority weights exceed 32 bits', () => {
    const steps = [
      { seatId: 'a', priority: 0, weight: 3_000_000_000 },
      { seatId: 'b', priority: 0, weight: 3_000_000_000 },
    ];
    const led = seeds.slice(0, 200).filter((seed) => ids(steps, seed)[0] === 'a').length;
    expect(led).toBeGreaterThan(70);
    expect(led).toBeLessThan(130);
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

describe('weights that are not positive numbers', () => {
  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 0])('are refused by the adapter (%s)', (weight) => {
    const source = { seats: [{ id: 'a', tool: 'opencode', model: 'm' }], chains: { implementer: [{ seatId: 'a', weight }] } };
    expect(new SeatCatalogAdapter(source).readSeatCatalog().outcome).toBe('unknown');
    expect(seatPlanFromCatalog(source, { nowIso: NOW })).toHaveProperty('reason');
  });

  it('keeps chain order in a group whose weights sum to nothing', () => {
    const steps = [{ seatId: 'a', priority: 0, weight: -1 }, { seatId: 'b', priority: 0 }, { seatId: 'c', priority: 0, weight: 0 }];
    for (const seed of seeds.slice(0, 50)) {
      expect(ids(steps, seed)).toEqual(['b', 'a', 'c']);
    }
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

describe('a catalogue with a state that is not declared', () => {
  it.each([
    ['a step', catalog([{ seatId: 'a', state: 'inactiv' }, { seatId: 'b' }])],
    ['a seat', { seats: [seat('a', { state: 'trial' })], chains: { implementer: [{ seatId: 'a' }] } }],
  ])('refuses %s with it, through the adapter and the plan builder', (_, source) => {
    expect(new SeatCatalogAdapter(source).readSeatCatalog().outcome).toBe('unknown');
    expect(seatPlanFromCatalog(source, { nowIso: NOW })).toHaveProperty('reason');
  });
});

describe('an unreadable seat catalogue', () => {
  const broken = new SeatCatalogAdapter(catalog([{ seatId: 'a', state: 'inactiv' }]));
  const absent = new SeatCatalogAdapter(undefined);
  const resolver = (seatCatalog: SeatCatalogAdapter) =>
    seatBarResolver({
      freeSeatBar: async () => [],
      seatCatalog,
      attempts: { listAllAttempts: async () => [] },
      nowIso: () => NOW,
    });

  it('is reported as unreadable and fails the bar, while no catalogue at all bars nothing', async () => {
    expect(turnedOffSeatsOf(broken, 'reviewer', NOW)).toMatchObject({ unreadable: true });
    await expect(resolver(broken)('w', 'implementer')).rejects.toThrow('seat-bar-unreadable');
    expect(await resolver(absent)('w', 'implementer')).toEqual([]);
  });

  it('carries the reason a seat was turned off', () => {
    const source = catalog([{ seatId: 'a', state: 'inactive', reason: 'quota spent' } as Step, { seatId: 'b' }]);
    expect(turnedOffSeatsOf(new SeatCatalogAdapter(source), 'implementer', NOW).reasons).toEqual(['quota spent']);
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

  it('gives no seat when resting is on and the attempts cannot be read', async () => {
    const failing = (restMinutes: number) =>
      seatBarResolver({
        freeSeatBar: async () => [],
        seatCatalog: new SeatCatalogAdapter(source),
        attempts: {
          listAllAttempts: async () => {
            throw new Error('store');
          },
        },
        restMinutes,
        nowIso: () => NOW,
      })('w', 'implementer');
    await expect(failing(60)).rejects.toThrow('seat-bar-unreadable');
    await expect(failing(0)).resolves.toEqual([]);
  });

  it('rests a refused seat only when asked, and never the last one', async () => {
    expect(await bar(source, [refused('a')], 0)('w', 'implementer')).toEqual(['free']);
    expect(await bar(source, [refused('a')], 60)('w', 'implementer')).toEqual(['free', 'a']);
    expect(await bar(source, [refused('a'), refused('b')], 60)('w', 'implementer')).toEqual(['free']);
  });
});
