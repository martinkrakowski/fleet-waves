import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { budgetRestingSeats, UNMEASURED_ATTEMPT_REQUESTS } from '../../../domain/seat-daily-budget.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { SeatCatalogAdapter } from '../../../infrastructure/adapters/SeatCatalogAdapter.adapter.js';
import type { PreviewSeatSelectionDependencies } from '../PreviewSeatSelectionUseCase.use-case.js';
import { PreviewSeatSelectionUseCase } from '../PreviewSeatSelectionUseCase.use-case.js';
import { SeatBarUnreadableError } from '../free-seat-eligibility.js';
import { seatBarResolver } from '../seat-bar.js';

const NOW = '2026-10-27T10:00:00.000Z';
const MIDNIGHT = '2026-10-28T00:00:00.000Z';

function attempt(seatId: string, steps: unknown, overrides: Record<string, unknown> = {}): AttemptRecord {
  return {
    seatSelection: { seatId },
    usage: { steps },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    stopReason: 'none',
    ...overrides,
  } as unknown as AttemptRecord;
}

/** The ids resting at NOW when seat `a` has `budget`. */
function restingIds(budget: number, attempts: readonly AttemptRecord[], nowIso: string = NOW): string[] {
  return [...budgetRestingSeats({ seats: [{ id: 'a', dailyRequestBudget: budget }], attempts, nowIso }).keys()];
}

describe('budgetRestingSeats', () => {
  it('rests a seat whose requests of today reach its budget until the next midnight UTC', () => {
    const seats = [{ id: 'a', dailyRequestBudget: 100 }];
    const resting = budgetRestingSeats({ seats, attempts: [attempt('a', 40), attempt('a', 60)], nowIso: NOW });
    expect([...resting]).toEqual([['a', { reason: 'cooling', until: MIDNIGHT }]]);
    expect(restingIds(100, [attempt('a', 40), attempt('a', 59)])).toEqual([]);
    expect(restingIds(100, [attempt('a', 101)])).toEqual(['a']);
  });

  it('does not count the attempts of an earlier day or of another seat', () => {
    const attempts = [
      attempt('a', 500, { createdAtIso: '2026-10-26T23:59:59.999Z' }),
      attempt('b', 500),
      attempt('a', 500, { seatSelection: null }),
      attempt('a', 99),
    ];
    expect(restingIds(100, attempts)).toEqual([]);
    const atDayStart = attempt('a', 1, { createdAtIso: '2026-10-27T00:00:00.000Z' });
    expect(restingIds(100, [...attempts, atDayStart])).toEqual(['a']);
  });

  const YESTERDAY = '2026-10-26T12:00:00.000Z';

  it.each([
    ['an unreadable creation date and an earlier update', { createdAtIso: 'broken 1', updatedAtIso: YESTERDAY }],
    ['two unreadable dates', { createdAtIso: 'broken 1', updatedAtIso: undefined }],
    ['two dates far ahead', { createdAtIso: '2030-01-01T00:00:00Z', updatedAtIso: '2030-01-01T00:00:00Z' }],
    ['a creation date far ahead and an earlier update', { createdAtIso: '2030-01-01T00:00:00Z', updatedAtIso: YESTERDAY }],
  ])('does not count an attempt with %s', (_, dates) => {
    expect(restingIds(1, [attempt('a', 100, dates)])).toEqual([]);
  });

  it.each([
    ['up to 24 hours ahead', '2026-10-28T10:00:00.000Z'],
    ['more than 24 hours ahead, updated today', '2030-01-01T00:00:00Z'],
  ])('counts an attempt created %s as today', (_, createdAtIso) => {
    expect(restingIds(100, [attempt('a', 100, { createdAtIso })])).toEqual(['a']);
  });

  it('rests no seat for an unreadable clock', () => {
    const attempts = [attempt('a', 500)];
    expect(restingIds(100, attempts, 'not-a-time')).toEqual([]);
    expect(restingIds(100, attempts)).toEqual(['a']);
  });

  it.each(['not-a-time', '', 'broken 1', '2026-10-26', '2026-02-30T10:00:00Z', undefined, null])('counts an attempt with an unreadable date as today (%s)', (createdAtIso) => {
    expect(restingIds(100, [attempt('a', 100, { createdAtIso })])).toEqual(['a']);
  });

  it.each([
    ['no usage', { usage: undefined }],
    ['a null usage', { usage: null }],
    ['no step count', { usage: { steps: null } }],
    ['a fractional step count', { usage: { steps: 1.5 } }],
    ['a negative step count', { usage: { steps: -1 } }],
    ['a textual step count', { usage: { steps: '7' } }],
  ])('counts an unmeasured attempt as sixty requests (%s)', (_, overrides) => {
    expect(UNMEASURED_ATTEMPT_REQUESTS).toBe(60);
    const attempts = [attempt('a', 0, overrides)];
    expect(restingIds(60, attempts)).toEqual(['a']);
    expect(restingIds(61, attempts)).toEqual([]);
  });

  it('counts a measured step count of zero as no requests', () => {
    expect(restingIds(1, [attempt('a', 0)])).toEqual([]);
  });
});

const catalogSeat = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  tool: 'opencode',
  model: `model-${id}`,
  ...extra,
});

describe('the budget in the seat catalogue', () => {
  it.each([1, 500, 1_000_000])('reads the budget of a seat through the catalogue (%s)', (budget) => {
    const source = { seats: [catalogSeat('a', { dailyRequestBudget: budget }), catalogSeat('b')] };
    const read = new SeatCatalogAdapter(source).readSeatCatalog();
    expect(read).toEqual({ outcome: 'ok', catalog: source });
  });

  it.each([0, -1, 1.5, 1_000_001, '500', null])(
    'answers unknown for a catalogue seat with a budget out of range (%s)',
    (budget) => {
      const source = { seats: [catalogSeat('a', { dailyRequestBudget: budget })] };
      expect(new SeatCatalogAdapter(source).readSeatCatalog().outcome).toBe('unknown');
    },
  );
});

const PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-a', tool: 'opencode' },
    { id: 'fp-2', model: 'model-b', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-a', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
};

/** A preview of the first-pass seat over in-memory reads, the catalogue read through the real adapter. */
function preview(firstSeat: Record<string, unknown>, attempts: readonly AttemptRecord[], cooldownMinutes = 0) {
  const adapter = new SeatCatalogAdapter({ seats: [catalogSeat('fp-1', firstSeat), catalogSeat('fp-2')] });
  const deps = {
    seatCatalog: {
      readSeatCatalog: () => adapter.readSeatCatalog(),
      readSeatPlan: () => ({ plan: PLAN }),
    },
    attemptRepo: { listAllAttempts: async () => [...attempts] },
    seatsPolicy: { rotate: [], cooldownMinutes },
    hosts: [],
    nowIso: () => NOW,
  } as unknown as PreviewSeatSelectionDependencies;
  return new PreviewSeatSelectionUseCase(deps).execute({ projectId: 'project-example-1', role: 'first-pass', nowIso: NOW });
}

describe('seat selection with a daily request budget', () => {
  it('previews the next seat when the first has spent its budget', async () => {
    const result = await preview({ dailyRequestBudget: 100 }, [attempt('fp-1', 100)]);
    expect(result).toMatchObject({
      outcome: 'selected',
      seatIndex: 1,
      skipped: [{ id: 'fp-1', reason: 'cooling', until: MIDNIGHT }],
    });
  });

  it('leaves a seat without a budget selectable', async () => {
    const result = await preview({}, [attempt('fp-1', 1_000_000), attempt('fp-1', null)]);
    expect(result).toMatchObject({ outcome: 'selected', seatIndex: 0, skipped: [] });
  });

  it.each([
    ['replaces a cooling that ends before the next midnight', 60, MIDNIGHT],
    ['keeps a cooling that ends after the next midnight', 1440, '2026-10-28T10:00:00.000Z'],
  ])('%s', async (_, cooldownMinutes, until) => {
    const refused = attempt('fp-1', 100, { stopReason: 'rate-limited' });
    const result = await preview({ dailyRequestBudget: 100 }, [refused], cooldownMinutes);
    expect(result).toMatchObject({ seatIndex: 1, skipped: [{ id: 'fp-1', reason: 'cooling', until }] });
  });
});

/** The attempts the file-backed repository reads from an `attempts.json` holding `records`. */
async function storedAttempts(records: readonly unknown[]): Promise<readonly AttemptRecord[]> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seat-budget-test-'));
  try {
    await fs.writeFile(path.join(stateDir, 'attempts.json'), JSON.stringify(records), 'utf8');
    return await new AttemptRepositoryAdapter({ stateDir }).listAllAttempts();
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

describe('a daily request budget over stored attempts', () => {
  const stored = (id: string, fields: Record<string, unknown>) => ({
    id,
    workOrderId: 'wo-example-1',
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'fp-1',
      model: 'model-a',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    updatedAtIso: NOW,
    ...fields,
  });
  // Three records with a broken date or usage count 60 each, the measured one 20.
  const records = [
    stored('attempt-1', { createdAtIso: 5, usage: 'broken' }),
    stored('attempt-2', { createdAtIso: 'broken 1', usage: { steps: '7' } }),
    stored('attempt-3', {}),
    stored('attempt-4', { createdAtIso: NOW, usage: { steps: 20 } }),
  ];

  it.each([
    ['rests the seat at the sum of the stored requests', 200, 1],
    ['keeps the seat one request above that sum', 201, 0],
  ])('%s', async (_, budget, seatIndex) => {
    const result = await preview({ dailyRequestBudget: budget }, await storedAttempts(records));
    expect(result).toMatchObject({ outcome: 'selected', seatIndex });
  });
});

/** The bar over seats `a` and `b`, both in every chain, with a budget of 100 on each seat named in `budgeted`. */
function bar(budgeted: readonly string[], attempts: () => Promise<AttemptRecord[]>, restMinutes = 0) {
  const chain = [{ seatId: 'a' }, { seatId: 'b' }];
  const seats = ['a', 'b'].map((id) => catalogSeat(id, budgeted.includes(id) ? { dailyRequestBudget: 100 } : {}));
  return seatBarResolver({
    freeSeatBar: async () => [],
    seatCatalog: new SeatCatalogAdapter({ seats, chains: { implementer: chain, fix: chain, reviewer: chain } }),
    attempts: { listAllAttempts: attempts },
    restMinutes,
    nowIso: () => NOW,
  });
}

describe('the seat bar with a daily request budget', () => {
  it.each(['implementer', 'fix', 'reviewer'] as const)('bars a seat whose budget is spent (%s)', async (role) => {
    await expect(bar(['a'], async () => [attempt('a', 100)])('wo', role)).resolves.toEqual(['a']);
  });

  it('gives the seats of a role whose every seat has spent its budget', async () => {
    const attempts = async () => [attempt('a', 100), attempt('b', 100)];
    await expect(bar(['a', 'b'], attempts)('wo', 'fix')).resolves.toEqual([]);
  });

  it('keeps a cooling seat barred when the other seat has spent its budget', async () => {
    const attempts = async () => [attempt('a', 1, { stopReason: 'rate-limited' }), attempt('b', 100)];
    await expect(bar(['b'], attempts, 60)('wo', 'fix')).resolves.toEqual(['a']);
  });

  it('reads no attempts when nothing rests a seat', async () => {
    const attempts = async (): Promise<AttemptRecord[]> => {
      throw new Error('read');
    };
    await expect(bar([], attempts)('wo', 'fix')).resolves.toEqual([]);
  });

  it('gives no seat when a budget is declared and the attempts cannot be read', async () => {
    const attempts = async (): Promise<AttemptRecord[]> => {
      throw new Error('read');
    };
    await expect(bar(['a'], attempts)('wo', 'fix')).rejects.toThrow(SeatBarUnreadableError);
  });
});
