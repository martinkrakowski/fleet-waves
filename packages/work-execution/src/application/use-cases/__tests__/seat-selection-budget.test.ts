/**
 * The provider budget check of a first-pass seat selection: commit and preview
 * over in-memory fakes, with a fake `SpendBudgetPort`.
 */

import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, SeatTicketRecord } from '../../../domain/execution-records.js';
import type { ProviderBudgetDecision } from '../../../domain/spend-ledger.js';
import type { SeatCatalogPort, SeatCatalogRead } from '../../ports/out/SeatCatalogPort.out-port.js';
import type { SpendBudgetCheckInput, SpendBudgetPort } from '../../ports/out/SpendBudgetPort.out-port.js';
import type { SeatPlanFromCatalogResult } from '../../../domain/seat-selection.js';
import {
  CommitSeatSelectionUseCase,
  type CommitSeatSelectionDependencies,
} from '../CommitSeatSelectionUseCase.use-case.js';
import { PreviewSeatSelectionUseCase } from '../PreviewSeatSelectionUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const PROJECT = 'project-example-1';

const PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'alpha/model-a', tool: 'opencode' },
    { id: 'fp-2', model: 'beta/model-b', tool: 'opencode' },
    { id: 'fp-3', model: 'alpha/model-c', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'alpha/model-a', tool: 'opencode' }],
  review: [{ id: 'rv-1', model: 'gamma/model-r', tool: 'review-cli' }],
};

/** A catalogue seat that the catalogue's own plan does not list. */
const EXTRA_SEAT = { id: 'ex-1', model: 'delta/model-d', tool: 'opencode' };

/** A request plan led by the extra seat. */
const REQUEST_PLAN = { ...PLAN, 'first-pass': [EXTRA_SEAT, ...PLAN['first-pass']] };

const SEATS = [...PLAN['first-pass'], ...PLAN.fix, ...PLAN.review, EXTRA_SEAT].map((seat) => ({ ...seat, health: 'healthy' }));

const SPENT: ProviderBudgetDecision = { allowed: false, reason: 'budget-exhausted' };
const OPEN: ProviderBudgetDecision = { allowed: true };

/** A budget port answering per provider, recording each question. */
function budgetOf(answers: Record<string, unknown>) {
  const checkProvider = vi.fn(
    async (input: SpendBudgetCheckInput) => (answers[input.provider] ?? OPEN) as ProviderBudgetDecision,
  );
  const port: SpendBudgetPort = { checkProvider };
  return { port, asked: () => checkProvider.mock.calls.map(([input]) => input.provider), checkProvider };
}

/** A rate-limited turn on the first seat, which cools it. */
const COOLING_ATTEMPT = {
  id: 'attempt-fp-1',
  workOrderId: 'wo-example-1',
  kind: 'initial',
  state: 'collected',
  runner: null,
  stopReason: 'rate-limited',
  seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'alpha/model-a', tool: 'opencode' },
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as AttemptRecord;

function setup(
  options: { spendBudget?: SpendBudgetPort; attempts?: AttemptRecord[]; unhealthy?: readonly string[] } = {},
) {
  const tickets = new Map<string, SeatTicketRecord>();
  const unhealthy = options.unhealthy ?? [];
  const seats = SEATS.map((seat) => (unhealthy.includes(seat.id) ? { ...seat, health: 'unhealthy' } : seat));
  const deps = {
    seatCatalog: {
      readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats } }) as unknown as SeatCatalogRead,
      readSeatPlan: () => ({ plan: PLAN }) as unknown as SeatPlanFromCatalogResult,
    } as SeatCatalogPort,
    workOrderRepo: { findWorkOrderById: async () => null, listWorkOrdersByProject: async () => [] },
    attemptRepo: {
      listAttemptsByWorkOrder: async () => [],
      listAllAttempts: async () => options.attempts ?? [],
    },
    seatTicketRepo: {
      findSeatTicket: async (projectId: string, role: string) => tickets.get(projectId + '/' + role) ?? null,
      saveSeatTicket: async (record: SeatTicketRecord) => {
        tickets.set(record.projectId + '/' + record.role, record);
        return 'saved' as const;
      },
    },
    seatObservationRepo: { listSeatObservations: async () => [] },
    seatsPolicy: { rotate: ['first-pass'], cooldownMinutes: 60, observationCooldownMinutes: 0 },
    nowIso: () => NOW,
    ...(options.spendBudget !== undefined ? { spendBudget: options.spendBudget } : {}),
  } as unknown as CommitSeatSelectionDependencies;
  const commit = (role = 'first-pass', seatPlan?: unknown) =>
    new CommitSeatSelectionUseCase(deps).commitSeatSelection({
      projectId: PROJECT,
      role,
      ...(seatPlan !== undefined ? { seatPlan } : {}),
    } as never);
  const preview = (role = 'first-pass') =>
    new PreviewSeatSelectionUseCase(deps).execute({ projectId: PROJECT, role });
  return { tickets, commit, preview };
}

describe('seat selection and the provider budget', () => {
  it('commit skips a first-pass seat whose provider budget is spent', async () => {
    const budget = budgetOf({ alpha: SPENT });
    const result = await setup({ spendBudget: budget.port }).commit();
    expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1, seat: { id: 'fp-2' } });
    expect(budget.checkProvider).toHaveBeenCalledWith({ provider: 'alpha', nowIso: NOW });
  });

  it.each([
    ['null', null],
    ['a string', 'allowed'],
    ['an empty object', {}],
    ['a text flag', { allowed: 'true' }],
    ['a refusal with an unknown reason', { allowed: false, reason: 'other' }],
    ['a thrown check', new Error('unreadable')],
  ])('an unreadable budget answer skips the seat as budget-unknown: %s', async (_name, answer) => {
    const port: SpendBudgetPort = {
      checkProvider: async ({ provider }) => {
        if (provider !== 'alpha') {
          return OPEN;
        }
        if (answer instanceof Error) {
          throw answer;
        }
        return answer as ProviderBudgetDecision;
      },
    };
    const selection = setup({ spendBudget: port });
    const preview = await selection.preview();
    expect(preview.skipped).toEqual([
      { id: 'fp-1', reason: 'budget-unknown' },
      { id: 'fp-3', reason: 'budget-unknown' },
    ]);
    await expect(selection.commit()).resolves.toMatchObject({ outcome: 'selected', seat: { id: 'fp-2' } });
  });

  it('commit skips an over-budget seat that only the request plan puts first', async () => {
    const budget = budgetOf({ delta: SPENT });
    const result = await setup({ spendBudget: budget.port }).commit('first-pass', REQUEST_PLAN);
    expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1, seat: { id: 'fp-1' } });
    expect(budget.asked()).toEqual(['alpha', 'beta', 'delta']);
  });

  it('all seats over budget is exhausted', async () => {
    const budget = budgetOf({ alpha: SPENT, beta: SPENT });
    const selection = setup({ spendBudget: budget.port });
    await expect(selection.commit()).resolves.toMatchObject({ outcome: 'exhausted', ticket: 0, availableCount: 0 });
    expect(selection.tickets.get(PROJECT + '/first-pass')?.ticket).toBe(1);
  });

  it('a fix selection does not ask the budget', async () => {
    const budget = budgetOf({ alpha: SPENT });
    const result = await setup({ spendBudget: budget.port }).commit('fix');
    expect(result).toMatchObject({ outcome: 'selected', seat: { id: 'fx-1' } });
    expect(budget.asked()).toEqual([]);
  });

  it('asks once for two seats of one provider', async () => {
    const budget = budgetOf({});
    await setup({ spendBudget: budget.port }).preview();
    expect(budget.asked()).toEqual(['alpha', 'beta']);
  });

  it('a cooling seat keeps its reason when its provider is over budget', async () => {
    const budget = budgetOf({ alpha: SPENT });
    const result = await setup({ spendBudget: budget.port, attempts: [COOLING_ATTEMPT] }).preview();
    expect(result.skipped).toEqual([
      expect.objectContaining({ id: 'fp-1', reason: 'cooling' }),
      { id: 'fp-3', reason: 'budget-exhausted' },
    ]);
  });

  it('an unhealthy seat does not ask the budget of its provider', async () => {
    const budget = budgetOf({});
    const result = await setup({ spendBudget: budget.port, unhealthy: ['fp-2'] }).preview();
    expect(budget.asked()).toEqual(['alpha']);
    expect(result.skipped).toEqual([{ id: 'fp-2', reason: 'unhealthy' }]);
  });

  it('a preview lists an over-budget seat as skipped with budget-exhausted', async () => {
    const budget = budgetOf({ beta: SPENT });
    const result = await setup({ spendBudget: budget.port }).preview();
    expect(result.skipped).toEqual([{ id: 'fp-2', reason: 'budget-exhausted' }]);
    expect(result).toMatchObject({ outcome: 'selected', seat: { id: 'fp-1' } });
  });
});
