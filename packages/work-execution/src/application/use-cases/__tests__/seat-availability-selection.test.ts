import { describe, expect, it } from 'vitest';

import { offeredSteps } from '../../../domain/seat-availability.js';
import { accountLimitedSeatIds, seatPlanFromCatalog } from '../../../domain/seat-selection.js';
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

  describe('account-limited resting', () => {
    const at = (m: number) => new Date(Date.parse(NOW) - m * 60_000).toISOString();
    const after = (m: number) => new Date(Date.parse(NOW) + m * 60_000).toISOString();
    const models: Readonly<Record<string, string>> = {
      f1: 'acme/model-1', f2: 'acme/model-2', f3: 'acme/model-3', f1b: 'acme/model-1',
      t1: 'acme/model-4', o1: 'other/model-1', p1: 'acme/model-paid', u1: 'acme/model-unknown',
    };
    const free = (id: string, extra: Record<string, unknown> = {}) => seat(id, { model: models[id], costClass: 'free', ...extra });
    const chain = ['f1', 'f2', 'f3', 'f1b', 't1', 'p1', 'o1', 'u1'].map((seatId) => ({ seatId }));
    const limitedCatalog = {
      seats: [
        free('f1'), free('f2'), free('f3'), free('f1b'), free('t1', { tool: 'agy' }),
        free('o1'), seat('p1', { model: models.p1, costClass: 'paid' }), seat('u1', { model: models.u1 }),
      ],
      chains: { implementer: chain, fix: chain, reviewer: [{ seatId: 'p1' }] },
    };
    const stopped = (seatId: string, m: number, stopReason: string) => ({
      seatSelection: { seatId, model: models[seatId] },
      stopReason,
      updatedAtIso: at(m),
    });
    const limited = (seatId: string, m: number) => stopped(seatId, m, 'rate-limited');
    const limitedBar = (attempts: unknown[], o: { restMinutes?: number; restAccountLimited?: boolean; nowIso?: string; source?: unknown } = {}) =>
      seatBarResolver({
        freeSeatBar: async () => [], seatCatalog: new SeatCatalogAdapter(o.source ?? limitedCatalog),
        attempts: { listAllAttempts: async () => attempts as never }, restMinutes: o.restMinutes ?? 60,
        restAccountLimited: o.restAccountLimited ?? true, nowIso: () => o.nowIso ?? NOW,
      });
    const limitedAnswer = (attempts: unknown[], seats: unknown[] = limitedCatalog.seats, nowIso = NOW) =>
      accountLimitedSeatIds({ attempts: attempts as never, seats: seats as never, nowIso, restMinutes: 60 });
    const limitedMap = (attempts: unknown[], seats: unknown[] = limitedCatalog.seats, nowIso = NOW) => {
      const answer = limitedAnswer(attempts, seats, nowIso);
      if (answer.outcome !== 'known') throw new Error('the account limit is unknown');
      return answer.resting;
    };
    const entries = (m: ReadonlyMap<string, string>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));

    it('rests only the refused seats while a switch is off', async () => {
      const attempts = [limited('f1', 50), limited('f2', 10)];
      expect(await limitedBar(attempts, { restAccountLimited: false })('w', 'implementer')).toEqual(['f1', 'f2']);
      expect(await limitedBar(attempts, { restMinutes: 0 })('w', 'implementer')).toEqual([]);
      expect(await limitedBar(attempts, { restMinutes: 0, restAccountLimited: false })('w', 'implementer')).toEqual([]);
    });

    it('rests no other seat after refusals that are no rate limit', async () => {
      const noLimit = [stopped('f1', 50, 'runner-refused'), stopped('f2', 10, 'runner-refused'), stopped('f3', 20, 'payment')];
      expect(await limitedBar(noLimit)('w', 'implementer')).toEqual(['f1', 'f2', 'f3']);
    });

    it('rests every free seat of a provider after two limited models', async () => {
      const attempts = [limited('f1', 50), limited('f2', 10)];
      const on = limitedBar(attempts), off = limitedBar(attempts, { restAccountLimited: false });
      for (const role of ['implementer', 'fix'] as const) {
        expect(await on('w', role)).toEqual(['f1', 'f2', 'f3', 'f1b', 't1']);
        expect(await off('w', role)).toEqual(['f1', 'f2']);
      }
      expect(await on('w', 'reviewer')).toEqual(await off('w', 'reviewer'));
      // The domain answers with the same seats: every free seat of the provider, with one end.
      expect(entries(limitedMap(attempts))).toEqual([
        ['f1', after(10)], ['f1b', after(10)], ['f2', after(10)], ['f3', after(10)], ['t1', after(10)],
      ]);
    });

    it('names the second latest end for every free seat', () => {
      const expected = (end: string) => [['f1', end], ['f1b', end], ['f2', end], ['f3', end], ['t1', end]];
      expect(entries(limitedMap([limited('f1', 50), limited('f2', 10)]))).toEqual(expected(after(10)));
      expect(entries(limitedMap([limited('f1', 50), limited('f2', 10), limited('f3', 30)]))).toEqual(expected(after(30)));
    });

    it('gives the seats again when fewer than two models rest', async () => {
      const attempts = [limited('f1', 50), limited('f2', 10)];
      expect(await limitedBar(attempts, { nowIso: after(9) })('w', 'implementer')).toEqual(['f1', 'f2', 'f3', 'f1b', 't1']);
      expect(await limitedBar(attempts, { nowIso: after(10) })('w', 'implementer')).toEqual(['f2']);
      expect(await limitedBar(attempts, { nowIso: after(60) })('w', 'implementer')).toEqual([]);
    });

    it('one limited model rests no other seat', async () => {
      const first = limited('f1', 50);
      const rows = [
        [[first], ['f1']],
        [[first, limited('f1b', 10)], ['f1', 'f1b']],
        [[first, stopped('f2', 10, 'payment')], ['f1', 'f2']],
        [[first, limited('o1', 10)], ['f1', 'o1']],
        [[first, limited('p1', 10)], ['f1', 'p1']],
      ] as const;
      for (const [attempts, expected] of rows) expect(await limitedBar([...attempts])('w', 'implementer')).toEqual([...expected]);
      expect(entries(limitedMap([first]))).toEqual([]);
    });

    it('rests the free seats of a provider whose limited models run on different tools', async () => {
      const attempts = [limited('f1', 50), limited('t1', 10)];
      expect(await limitedBar(attempts)('w', 'implementer')).toEqual(['f1', 't1', 'f2', 'f3', 'f1b']);
      expect(entries(limitedMap(attempts))).toEqual([
        ['f1', after(10)], ['f1b', after(10)], ['f2', after(10)], ['f3', after(10)], ['t1', after(10)],
      ]);
    });

    it('rests a future-stamped refusal as today with the account switch off', async () => {
      const attempts = [limited('f1', 50), { ...stopped('f2', 10, 'runner-refused'), updatedAtIso: after(1) }];
      expect(await limitedBar(attempts, { restAccountLimited: false })('w', 'implementer')).toEqual(['f1', 'f2']);
      expect(await limitedBar(attempts)('w', 'implementer')).toEqual(['f1', 'f2']);
    });

    it('counts no refusal of a model a seat no longer runs', async () => {
      // The seat 'f1' ran acme/model-1 when it refused; it runs acme/model-2 now.
      const moved = {
        seats: [
          seat('f1', { model: 'acme/model-2', costClass: 'free' }),
          seat('f2', { model: 'acme/model-2', costClass: 'free' }),
          seat('f3', { model: 'acme/model-3', costClass: 'free' }),
        ],
        chains: { implementer: chain.slice(0, 3), fix: chain.slice(0, 3), reviewer: [{ seatId: 'f1' }] },
      };
      const attempts = [
        { seatSelection: { seatId: 'f1', model: 'acme/model-1' }, stopReason: 'rate-limited', updatedAtIso: at(10) },
        { seatSelection: { seatId: 'f3', model: 'acme/model-3' }, stopReason: 'rate-limited', updatedAtIso: at(20) },
      ];
      expect(entries(limitedMap(attempts, moved.seats))).toEqual([]);
      expect(await limitedBar(attempts, { source: moved })('w', 'implementer')).toEqual(['f1', 'f3']);
    });

    it('counts no attempt without a usable time', async () => {
      const broken = (seatId: string) => ({ ...limited(seatId, 20), updatedAtIso: 'not-a-time' });
      const ahead = { ...limited('f2', 0), updatedAtIso: after(1) };
      // Dated after now: no second limited model until the clock has passed it.
      expect(entries(limitedMap([limited('f1', 50), ahead]))).toEqual([]);
      expect(await limitedBar([limited('f1', 50), ahead])('w', 'implementer')).toEqual(['f1', 'f2']);
      expect(await limitedBar([limited('f1', 50), ahead], { nowIso: after(1) })('w', 'implementer')).toEqual(['f1', 'f2', 'f3', 'f1b', 't1']);
      // Broken text: it names no end, and where it cannot make a second model the answer stays known.
      const two = [limited('f1', 50), limited('f2', 10)];
      expect(limitedMap([...two, broken('f3')])).toEqual(limitedMap(two));
      expect(entries(limitedMap([limited('f1', 50), { ...broken('f2'), stopReason: 'payment' }]))).toEqual([]);
      for (const seatId of ['f1b', 'o1', 'p1', 'u1']) {
        expect(entries(limitedMap([limited('f1', 50), broken(seatId)]))).toEqual([]);
      }
    });

    it('gives no seat when a limit without a readable time could be the second of a provider', async () => {
      const attempts = [limited('f1', 50), { ...limited('f2', 20), updatedAtIso: 'not-a-time' }];
      expect(limitedAnswer(attempts)).toEqual({ outcome: 'unknown' });
      await expect(limitedBar(attempts)('w', 'implementer')).rejects.toThrow('seat-bar-unreadable');
      expect(await limitedBar(attempts, { restAccountLimited: false })('w', 'implementer')).toEqual(['f1']);
    });

    it('counts no refusal of an attempt that ran another model than its seat', () => {
      const overridden = { ...limited('f2', 10), seatOverride: { model: 'acme/model-3' } };
      expect(entries(limitedMap([limited('f1', 50), overridden]))).toEqual([]);
      expect(entries(limitedMap([limited('f1', 50), { ...overridden, updatedAtIso: 'not-a-time' }]))).toEqual([]);
    });

    it('answers from one read of the catalogue and one of the attempts', async () => {
      const readable = new SeatCatalogAdapter(limitedCatalog);
      let catalogueReads = 0;
      let attemptReads = 0;
      const resolve = seatBarResolver({
        freeSeatBar: async () => [],
        // Only the first read works: a later one must not turn into a catalogue without seats.
        seatCatalog: { readSeatCatalog: () => (++catalogueReads === 1 ? readable.readSeatCatalog() : { outcome: 'unknown', reason: 'gone' }) },
        attempts: { listAllAttempts: async () => { attemptReads += 1; return [limited('f1', 50), limited('f2', 10)] as never; } },
        restMinutes: 60, restAccountLimited: true, nowIso: () => NOW,
      });
      expect(await resolve('w', 'implementer')).toEqual(['f1', 'f2', 'f3', 'f1b', 't1']);
      expect([catalogueReads, attemptReads]).toEqual([1, 1]);
    });

    it.each([true, false])('gives no seat when the catalogue cannot be read, with the account switch %s', async (restAccountLimited) => {
      const seatCatalogs = [
        { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'gone' }) },
        { readSeatCatalog: () => { throw new Error('gone'); } },
      ];
      for (const seatCatalog of seatCatalogs) {
        const resolve = seatBarResolver({
          freeSeatBar: async () => [], seatCatalog, attempts: { listAllAttempts: async () => [] },
          restMinutes: 60, restAccountLimited, nowIso: () => NOW,
        });
        await expect(resolve('w', 'implementer')).rejects.toThrow('seat-bar-unreadable');
      }
    });

    it('a limited provider never empties a role', async () => {
      const attempts = [limited('f1', 50), limited('f2', 10)];
      const chain3 = [{ seatId: 'f1' }, { seatId: 'f2' }, { seatId: 'f3' }];
      const allFree = {
        seats: [free('f1'), free('f2'), free('f3')],
        chains: { implementer: chain3, fix: chain3, reviewer: [{ seatId: 'f3' }] },
      };
      for (const role of ['implementer', 'fix'] as const) {
        expect(await limitedBar(attempts, { source: allFree })('w', role)).toEqual(['f1', 'f2']);
        expect(await limitedBar(attempts, { source: allFree })('w', role)).toEqual(
          await limitedBar(attempts, { source: allFree, restAccountLimited: false })('w', role),
        );
      }
      // With one paid seat in the role the rule applies: the role keeps that seat.
      const withPaid = {
        ...allFree,
        seats: [...allFree.seats, seat('p1', { model: models.p1, costClass: 'paid' })],
        chains: { ...allFree.chains, implementer: [...chain3, { seatId: 'p1' }], fix: [...chain3, { seatId: 'p1' }] },
      };
      expect(await limitedBar(attempts, { source: withPaid })('w', 'implementer')).toEqual(['f1', 'f2', 'f3']);
    });

    it('gives no seat when resting is on and the attempts cannot be read', async () => {
      const failing = seatBarResolver({
        freeSeatBar: async () => [], seatCatalog: new SeatCatalogAdapter(limitedCatalog),
        attempts: { listAllAttempts: async () => { throw new Error('store'); } },
        restMinutes: 60, restAccountLimited: true, nowIso: () => NOW,
      });
      await expect(failing('w', 'implementer')).rejects.toThrow('seat-bar-unreadable');
    });
  });
});
