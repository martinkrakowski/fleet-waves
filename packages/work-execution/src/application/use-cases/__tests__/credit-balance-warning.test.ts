import { describe, expect, it } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { creditFloorUnusableCount } from '../../../infrastructure/adapters/CreditFloorUnusableCount.helper.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { RunConductorPassUseCase, type RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

type CreditFloor = NonNullable<RunConductorPassDependencies['creditFloor']>;
type Reading = Awaited<ReturnType<CreditFloor['readCredit']>>;

const NOW = '2026-12-20T10:00:00.000Z';
const LOW = 'credit-warning-low';
const INVALID = 'credit-warning-config-invalid';

/** A conductor with a floor of 15 and the given warning level; the notices live outside the process. */
function conductor(warnUsd?: number) {
  const open = new Set<string>();
  const raised: { kind: string; summary: string }[] = [];
  const store = { failing: false, project: 'project-1' as string | null, answer: 'raised', reads: 0, lookups: 0 };
  const halt = new ConductorHaltAdapter();
  let reading: Reading = { usd: 0 };
  const creditFloor: CreditFloor = {
    minUsd: 15,
    readCredit: async () => {
      store.reads += 1;
      return reading;
    },
    unusableReadings: creditFloorUnusableCount(),
    setHalt: halt,
    recordAttentionItem: async ({ kind, summary }) => {
      if (store.failing) throw new Error('store failed');
      if (store.answer !== 'refused') {
        raised.push({ kind, summary });
        open.add(kind);
      }
      return { outcome: store.answer };
    },
    attentionProjectId: async () => store.project,
    ...(warnUsd === undefined
      ? {}
      : {
          warning: {
            warnUsd,
            hasOpenNotice: async (_projectId, kind) => {
              store.lookups += 1;
              return open.has(kind);
            },
            closeNotices: async (_projectId, kinds) => {
              store.lookups += 1;
              if (store.failing) throw new Error('store failed');
              for (const kind of kinds) open.delete(kind);
            },
          },
        }),
  };
  const newProcess = () =>
    new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: new LaneRunRepositoryAdapter(),
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
      now: () => NOW,
      creditFloor,
    });
  let current = newProcess();
  return {
    open,
    raised,
    store,
    halt,
    restart: () => {
      current = newProcess();
    },
    pass: async (usd: number | null) => {
      reading = usd === null ? { unavailable: true } : { usd };
      const result = await current.runPass({ holderId: 'driver-1', nowIso: NOW });
      return result.outcome === 'completed' ? result.halted : result.outcome;
    },
  };
}

describe('the credit balance warning', () => {
  it('raises nothing without a warning level', async () => {
    const c = conductor();
    expect(await c.pass(15.5)).toBe(false);
    expect(c.raised).toEqual([]);
  });

  it('raises one notice below the level, halts nothing, and reads the balance once per pass', async () => {
    const c = conductor(25);
    expect(await c.pass(24.99)).toBe(false);
    expect(await c.pass(20)).toBe(false);
    expect(await c.pass(15)).toBe(false);
    expect(c.raised).toHaveLength(1);
    expect(c.raised[0]?.kind).toBe(LOW);
    expect(c.raised[0]?.summary).toContain('$24.99');
    expect(c.raised[0]?.summary).toContain('$25.00');
    expect(c.raised[0]?.summary).toContain('$15.00');
    expect(c.store.reads).toBe(3);
    expect(await c.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('does not repeat the notice in a new process while the balance stays low', async () => {
    const c = conductor(25);
    await c.pass(20);
    c.restart();
    await c.pass(19);
    expect(c.raised).toHaveLength(1);
    expect([...c.open]).toEqual([LOW]);
  });

  it('asks the notice store only when the balance crosses the level', async () => {
    const c = conductor(25);
    await c.pass(20);
    const afterLow = c.store.lookups;
    await c.pass(19);
    expect(c.store.lookups).toBe(afterLow);
    await c.pass(30);
    const afterGood = c.store.lookups;
    expect(afterGood).toBeGreaterThan(afterLow);
    await c.pass(29);
    expect(c.store.lookups).toBe(afterGood);
  });

  it('closes the notice at the level, also in a new process, and raises again on the next low balance', async () => {
    const c = conductor(25);
    await c.pass(20);
    c.restart();
    await c.pass(25);
    expect([...c.open]).toEqual([]);
    await c.pass(24);
    expect(c.raised.map(({ kind }) => kind)).toEqual([LOW, LOW]);
  });

  it('takes an unreadable balance neither for a low nor for a good one', async () => {
    const c = conductor(25);
    for (let i = 0; i < 4; i += 1) await c.pass(null);
    expect(c.raised.map(({ kind }) => kind)).not.toContain(LOW);
    await c.pass(20);
    expect([...c.open]).toContain(LOW);
    for (let i = 0; i < 4; i += 1) await c.pass(null);
    expect([...c.open]).toContain(LOW);
  });

  it('leaves a balance below the floor to the halt', async () => {
    const c = conductor(25);
    expect(await c.pass(14.98)).toBe(true);
    expect(c.raised.map(({ kind }) => kind)).toEqual(['credit-floor-halted']);
  });

  it.each([15, 10, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 10_001])(
    'reports the level %s once as a configuration error, halts nothing and closes no low notice',
    async (level) => {
      const c = conductor(level);
      c.open.add(LOW);
      expect(await c.pass(20)).toBe(false);
      expect(await c.pass(100)).toBe(false);
      expect(c.raised.map(({ kind }) => kind)).toEqual([INVALID]);
      expect([...c.open]).toEqual([LOW, INVALID]);
      expect(await c.halt.read()).toMatchObject({ state: 'clear' });
    },
  );

  it('closes the configuration notice once the level is valid', async () => {
    const c = conductor(25);
    c.open.add(INVALID);
    await c.pass(20);
    expect([...c.open]).toEqual([LOW]);
  });

  it('goes on with the pass when the notice cannot be raised or closed, and tries again', async () => {
    const c = conductor(25);
    c.store.failing = true;
    expect(await c.pass(20)).toBe(false);
    c.store.failing = false;
    c.store.answer = 'refused';
    await c.pass(20);
    c.store.answer = 'raised';
    c.store.project = null;
    await c.pass(20);
    expect(c.raised).toEqual([]);
    c.store.project = 'project-1';
    await c.pass(20);
    expect([...c.open]).toEqual([LOW]);
    c.store.failing = true;
    expect(await c.pass(30)).toBe(false);
    expect([...c.open]).toEqual([LOW]);
    c.store.failing = false;
    await c.pass(30);
    expect([...c.open]).toEqual([]);
  });
});
