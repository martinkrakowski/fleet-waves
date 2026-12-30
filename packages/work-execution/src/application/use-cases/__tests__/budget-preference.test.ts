import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import {
  budgetRestingResolver,
  DEFAULT_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS,
  MAX_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS,
  withinBudget,
} from '../budget-preference.js';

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

function deferredAttempts() {
  let resolve!: (attempts: AttemptRecord[]) => void;
  let reject!: (reason: Error) => void;
  return {
    listAllAttempts: () =>
      new Promise<AttemptRecord[]>((done, fail) => {
        resolve = done;
        reject = fail;
      }),
    resolve: (attempts: AttemptRecord[]) => resolve(attempts),
    reject: (reason: Error) => reject(reason),
  };
}

async function expectDeadline(timeoutMs: number | undefined, deadlineMs: number): Promise<void> {
  const nowIso = vi.fn(() => NOW);
  const settled = vi.fn();
  const result = budgetRestingResolver({
    seatCatalog: catalogue,
    attempts: { listAllAttempts: () => new Promise<AttemptRecord[]>(() => undefined) },
    nowIso,
    timeoutMs,
  })();
  void result.then(settled);
  await vi.advanceTimersByTimeAsync(deadlineMs - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual([]);
  expect(settled).toHaveBeenCalledTimes(1);
  expect(nowIso).not.toHaveBeenCalled();
}

describe('budgetRestingResolver', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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

  it('answers an empty list when the attempt lookup exceeds the deadline', async () => {
    vi.useFakeTimers();
    const pending = deferredAttempts();
    const resolve = budgetRestingResolver({
      seatCatalog: catalogue,
      attempts: pending,
      nowIso: () => NOW,
      timeoutMs: 5_000,
    });
    const inTime = resolve();
    await vi.advanceTimersByTimeAsync(4_999);
    pending.resolve([attempt('fp-1', 100)]);
    expect(await inTime).toEqual(['fp-1']);
    expect(vi.getTimerCount()).toBe(0);
    await expectDeadline(5_000, 5_000);
  });

  it('clears the lookup deadline timer when the attempt lookup finishes in time', async () => {
    vi.useFakeTimers();
    const onTime = budgetRestingResolver({
      seatCatalog: catalogue,
      attempts: { listAllAttempts: async () => [attempt('fp-1', 100)] },
      nowIso: () => NOW,
      timeoutMs: 5_000,
    });
    expect(await onTime()).toEqual(['fp-1']);
    expect(vi.getTimerCount()).toBe(0);

    const failing = budgetRestingResolver({
      seatCatalog: catalogue,
      attempts: {
        listAllAttempts: async () => {
          throw new Error('example attempt read failure');
        },
      },
      nowIso: () => NOW,
      timeoutMs: 5_000,
    });
    expect(await failing()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('swallows a late attempt lookup rejection after the deadline without an unhandled rejection', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = deferredAttempts();
      const resolve = budgetRestingResolver({
        seatCatalog: catalogue,
        attempts: pending,
        nowIso: () => NOW,
        timeoutMs: 5_000,
      });
      const result = resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await result).toEqual([]);
      pending.reject(new Error('late attempt read failure'));
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('falls back to the default deadline for non-positive or non-finite timeout values and clamps oversized ones', async () => {
    vi.useFakeTimers();
    for (const timeoutMs of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const onTime = budgetRestingResolver({
        seatCatalog: catalogue,
        attempts: {
          listAllAttempts: () =>
            new Promise<AttemptRecord[]>((done) => {
              setTimeout(() => done([attempt('fp-1', 100)]), 100);
            }),
        },
        nowIso: () => NOW,
        timeoutMs,
      });
      const lookup = onTime();
      await vi.advanceTimersByTimeAsync(100);
      expect(await lookup).toEqual(['fp-1']);
      await expectDeadline(timeoutMs, DEFAULT_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS);
    }
    await expectDeadline(
      MAX_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS + 1,
      MAX_BUDGET_ATTEMPT_LOOKUP_TIMEOUT_MS,
    );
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
