import { describe, expect, it, vi } from 'vitest';

import type { SeatHealthLoadResult } from '../../ports/out/SeatHealthStorePort.out-port.js';
import { SeatCatalogAdapter } from '../../../infrastructure/adapters/SeatCatalogAdapter.adapter.js';
import { seatBarResolver } from '../seat-bar.js';

const NOW = '2026-12-01T00:00:00Z';
const HOSTS = ['host-a', 'host-b'];

const seat = (id: string, provider: string, extra: Record<string, unknown> = {}) => ({
  id,
  tool: 'opencode',
  model: `${provider}/model-${id}`,
  ...extra,
});

const CATALOG = {
  seats: [seat('a', 'acme'), seat('b', 'other'), seat('c', 'third'), seat('g', 'acme', { tool: 'agy' }), seat('r', 'acme')],
  chains: {
    implementer: [{ seatId: 'a' }, { seatId: 'b' }, { seatId: 'g' }],
    fix: [{ seatId: 'c' }, { seatId: 'a' }],
    reviewer: [{ seatId: 'r' }, { seatId: 'b' }],
  },
};

const onEveryHost = (provider: string, tool = 'opencode') => HOSTS.map((host) => `${provider}|${tool}@${host}`);

const marked = (...keys: string[]): SeatHealthLoadResult => ({
  outcome: 'ok',
  state: {
    version: 1,
    revision: 1,
    marks: keys.map((key) => ({ key, markedAtIso: NOW, code: 'provider-billing', lastProbeAtIso: null })),
    cleared: [],
  },
});

const refusedAttempt = (seatId: string) => ({
  seatSelection: { seatId },
  stopReason: 'runner-refused',
  updatedAtIso: NOW,
});

interface Setup {
  readonly load?: () => Promise<SeatHealthLoadResult>;
  readonly hosts?: readonly string[];
  readonly enabled?: boolean;
  readonly source?: unknown;
  readonly free?: readonly string[];
  readonly refused?: readonly string[];
  readonly withoutHealth?: boolean;
}

function barOf(setup: Setup) {
  const health = {
    enabled: setup.enabled ?? true,
    load: setup.load ?? (async () => marked()),
    hosts: setup.hosts ?? HOSTS,
  };
  return seatBarResolver({
    freeSeatBar: async () => setup.free ?? [],
    seatCatalog: new SeatCatalogAdapter(setup.source ?? CATALOG),
    attempts: { listAllAttempts: async () => (setup.refused ?? []).map(refusedAttempt) as never },
    restMinutes: setup.refused === undefined ? 0 : 60,
    nowIso: () => NOW,
    ...(setup.withoutHealth === true ? {} : { health }),
  });
}

describe('seatBarResolver with marked seat keys', () => {
  it('bars a seat whose key is marked on every host', async () => {
    const bar = barOf({ load: async () => marked(...onEveryHost('acme')), free: ['free'] });
    expect(await bar('w', 'implementer')).toEqual(['free', 'a']);
    expect(await bar('w', 'fix')).toEqual(['free', 'a']);
    // A role with no fix chain is judged on the implementer chain.
    const withoutFix = { ...CATALOG, chains: { implementer: CATALOG.chains.implementer, reviewer: CATALOG.chains.reviewer } };
    expect(await barOf({ load: async () => marked(...onEveryHost('other')), source: withoutFix })('w', 'fix')).toEqual(['b']);
  });

  it('keeps a seat marked on only some hosts', async () => {
    const some = marked('acme|opencode@host-a', ...onEveryHost('other'));
    expect(await barOf({ load: async () => some })('w', 'implementer')).toEqual(['b']);
    // The key of another tool of the same provider is another credential.
    expect(await barOf({ load: async () => marked(...onEveryHost('acme', 'agy')) })('w', 'implementer')).toEqual(['g']);
  });

  it('ignores the marks when they would leave the role without a seat', async () => {
    const both = marked(...onEveryHost('acme'), ...onEveryHost('third'));
    expect(await barOf({ load: async () => both })('w', 'fix')).toEqual([]);
    expect(await barOf({ load: async () => both })('w', 'implementer')).toEqual(['a']);
    // Together with a barred seat, and together with a resting one: only the marks are dropped.
    const acme = async () => marked(...onEveryHost('acme'));
    expect(await barOf({ load: acme, free: ['c'] })('w', 'fix')).toEqual(['c']);
    expect(await barOf({ load: acme, refused: ['c'] })('w', 'fix')).toEqual(['c']);
    // Resting alone would empty the role and is ignored; the marks may not bar a seat then either.
    expect(await barOf({ load: acme, refused: ['a', 'c'] })('w', 'fix')).toEqual([]);
  });

  it('adds the marked seats to the resting ones', async () => {
    const bar = barOf({ load: async () => marked(...onEveryHost('acme')), refused: ['b'] });
    expect(await bar('w', 'implementer')).toEqual(['b', 'a']);
  });

  it('skips nothing when the store is unreadable or throws', async () => {
    const loads: (() => Promise<SeatHealthLoadResult>)[] = [
      async () => ({ outcome: 'unreadable' }),
      async () => ({ outcome: 'unknown-version' }),
      async () => Promise.reject(new Error('store')),
      () => {
        throw new Error('store');
      },
    ];
    for (const load of loads) {
      expect(await barOf({ load, free: ['free'] })('w', 'implementer')).toEqual(['free']);
      expect(await barOf({ load, refused: ['b'] })('w', 'implementer')).toEqual(['b']);
    }
  });

  it('skips nothing without a lane-runner host', async () => {
    const load = async () => marked(...onEveryHost('acme'));
    expect(await barOf({ load, hosts: [] })('w', 'implementer')).toEqual([]);
  });

  it('never judges a review seat', async () => {
    const load = vi.fn(async () => marked(...onEveryHost('acme')));
    const bar = barOf({ load, free: ['free'] });
    expect(await bar('w', 'reviewer')).toEqual([]);
    expect(await bar('w')).toEqual(['free']);
    expect(load).not.toHaveBeenCalled();
  });

  it('skips nothing while the switch is off', async () => {
    const load = vi.fn(async () => marked(...onEveryHost('acme')));
    expect(await barOf({ load, enabled: false, free: ['free'] })('w', 'implementer')).toEqual(['free']);
    expect(await barOf({ load, enabled: false, refused: ['b'] })('w', 'fix')).toEqual(['b']);
    expect(load).not.toHaveBeenCalled();
  });

  it('changes nothing without the health dependency', async () => {
    const setups: Setup[] = [{}, { free: ['free'] }, { refused: ['b'] }, { refused: ['a', 'b', 'g'] }, { free: ['a', 'b', 'g'] }];
    const expected = [[], ['free'], ['b'], [], ['a', 'b', 'g']];
    for (const [index, setup] of setups.entries()) {
      expect(await barOf({ ...setup, withoutHealth: true })('w', 'implementer')).toEqual(expected[index]);
      expect(await barOf({ ...setup, enabled: false })('w', 'implementer')).toEqual(expected[index]);
    }
  });
});
