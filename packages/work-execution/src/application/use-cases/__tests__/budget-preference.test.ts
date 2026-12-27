import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { budgetRestingResolver, withinBudget } from '../budget-preference.js';

const NOW = '2026-10-27T10:00:00.000Z';

function attempt(seatId: string, steps: number): AttemptRecord {
  return {
    seatSelection: { seatId },
    usage: { steps },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    stopReason: 'none',
  } as unknown as AttemptRecord;
}

const catalogue = {
  readSeatCatalog: () => ({
    outcome: 'ok' as const,
    catalog: {
      seats: [
        { id: 'fp-1', tool: 'opencode', model: 'model-example-1', dailyRequestBudget: 100 },
        { id: 'fp-2', tool: 'opencode', model: 'model-example-2' },
      ],
    },
  }),
};

describe('budgetRestingResolver', () => {
  it('lists the seats whose requests today reached their budget', async () => {
    const resolve = budgetRestingResolver({
      seatCatalog: catalogue,
      attempts: { listAllAttempts: async () => [attempt('fp-1', 40), attempt('fp-1', 60), attempt('fp-2', 500)] },
      nowIso: () => NOW,
    });
    expect(await resolve()).toEqual(['fp-1']);
  });

  it('answers an empty list when the catalogue is absent or unreadable', async () => {
    const attempts = { listAllAttempts: async () => [attempt('fp-1', 100)] };
    const absent = budgetRestingResolver({ attempts, nowIso: () => NOW });
    const unknown = budgetRestingResolver({
      seatCatalog: { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'unreadable' }) },
      attempts,
      nowIso: () => NOW,
    });
    const throwing = budgetRestingResolver({
      seatCatalog: {
        readSeatCatalog: () => {
          throw new Error('example catalogue read failure');
        },
      },
      attempts,
      nowIso: () => NOW,
    });
    expect(await absent()).toEqual([]);
    expect(await unknown()).toEqual([]);
    expect(await throwing()).toEqual([]);
  });

  it('answers an empty list when the attempt store cannot be read', async () => {
    const resolve = budgetRestingResolver({
      seatCatalog: catalogue,
      attempts: {
        listAllAttempts: async () => {
          throw new Error('example attempt read failure');
        },
      },
      nowIso: () => NOW,
    });
    expect(await resolve()).toEqual([]);
  });
});

describe('withinBudget', () => {
  const candidates = [{ id: 'fp-1' }, { id: 'fp-2' }];

  it('adds resting seats while another candidate is outside the union', () => {
    expect(withinBudget(['fp-1'], ['fp-2'], [{ id: 'fp-1' }, { id: 'fp-2' }, { id: 'fp-3' }])).toEqual([
      'fp-1',
      'fp-2',
    ]);
  });

  it('returns the hard bar alone when every candidate is barred or resting', () => {
    expect(withinBudget(['fp-1'], ['fp-2'], candidates)).toEqual(['fp-1']);
  });

  it('returns the hard bar alone when nothing rests', () => {
    expect(withinBudget(['fp-1'], [], candidates)).toEqual(['fp-1']);
  });
});
