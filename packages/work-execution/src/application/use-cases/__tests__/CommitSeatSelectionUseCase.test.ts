/**
 * Unit tests for SR5a: `CommitSeatSelectionUseCase` over the shared
 * `gatherSeatSelectionFacts`. Every store here is an in-memory fake whose
 * CAS implements the real optimistic-concurrency policy (a stored record
 * wins on a revision >= the incoming one or a higher ticket). Rotation,
 * cooling, exhaustion, the corrupt-ticket-store refusal with its one
 * attention item, the crash orderings and every typed refusal are covered.
 * No runner, no subprocess, no network, no console output.
 */

import { describe, expect, it, vi } from 'vitest';


import type {
  AttemptRecord,
  CapacityReservationRecord,
  SeatObservationRecord,
  SeatTicketRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { StopReasonValue } from '../../../domain/value-objects/StopReason.vo.js';
import type { SeatCatalogPort, SeatCatalogRead } from '../../ports/out/SeatCatalogPort.out-port.js';
import type { SeatCatalogSeat, SeatPlanFromCatalogResult } from '../../../domain/seat-selection.js';
import type {
  CommitSeatSelectionDependencies,
  SeatsPolicySnapshot,
} from '../CommitSeatSelectionUseCase.use-case.js';
import { CommitSeatSelectionUseCase } from '../CommitSeatSelectionUseCase.use-case.js';
import { CommitSeatSelectionUseCase as PackageRootUseCase } from '@fleet/work-execution';

const NOW = '2026-10-27T10:00:00.000Z';
const PROJECT = 'project-example-1';
const WORK_ORDER_ID = 'wo-example-1';
const COMMIT_A = 'a'.repeat(40);

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-a', tool: 'opencode' },
    { id: 'fp-2', model: 'model-b', tool: 'opencode' },
    { id: 'fp-3', model: 'model-c', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-a', tool: 'agy' }],
  review: [
    { id: 'rv-1', model: 'review-x', tool: 'review-cli' },
    { id: 'rv-2', model: 'review-y', tool: 'review-cli' },
  ],
};

const CATALOG_SEATS = [
  { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy' },
  { id: 'fp-2', tool: 'opencode', model: 'model-b', health: 'healthy' },
  { id: 'fp-3', tool: 'opencode', model: 'model-c', health: 'healthy' },
  { id: 'fx-1', tool: 'agy', model: 'model-a', health: 'healthy' },
  { id: 'rv-1', tool: 'review-cli', model: 'review-x', health: 'healthy' },
  { id: 'rv-2', tool: 'review-cli', model: 'review-y', health: 'healthy' },
];

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT,
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const ROTATION_ON: SeatsPolicySnapshot = {
  rotate: ['first-pass'],
  cooldownMinutes: 60,
  observationCooldownMinutes: 0,
};

/** A rate-limited turn stopped on a seat; the refusal cools that seat. */
function refusalAttempt(seatId: string, seatIndex: number, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-' + seatId,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/wt',
    baseCommit: COMMIT_A,
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    stopReason: 'rate-limited',
    seatSelection: {
      role: 'first-pass',
      seatIndex,
      seatId,
      model: 'model-x',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** A ticket-numbered refusal attempt: the selection carried ticket. */
function numberedAttempt(seatId: string, seatIndex: number, ticket: number): AttemptRecord {
  const attempt = refusalAttempt(seatId, seatIndex);
  const selection = attempt.seatSelection;
  if (selection === null || selection === undefined) {
    throw new Error('fixture: the refusal attempt carries a seat selection');
  }
  return { ...attempt, seatSelection: { ...selection, ticket } };
}

/**
 * An attempt that used a seat without refusing it (`none` is neither a
 * refusal class nor a trigger): it cools nothing but holds the lane's seat
 * history entry the selector's cursor advances past.
 */
function usedSeatAttempt(seatId: string, seatIndex: number): AttemptRecord {
  const attempt = refusalAttempt(seatId, seatIndex);
  const selection = attempt.seatSelection;
  if (selection === null || selection === undefined) {
    throw new Error('fixture: the used-seat attempt carries a seat selection');
  }
  return {
    ...attempt,
    id: 'used-' + seatId,
    stopReason: 'none',
    seatSelection: { ...selection, model: 'model-a' },
  };
}

function ticketKey(projectId: string, role: string): string {
  return projectId + '/' + role;
}

interface Store {
  readonly orders: Map<string, WorkOrderRecord>;
  readonly attempts: AttemptRecord[];
  readonly tickets: Map<string, SeatTicketRecord>;
  readonly observations: SeatObservationRecord[];
  readonly reservations: CapacityReservationRecord[];
}

function makeStore(overrides: Partial<Store> = {}): Store {
  return {
    orders: new Map([[WORK_ORDER_ID, WORK_ORDER]]),
    attempts: [],
    tickets: new Map(),
    observations: [],
    reservations: [],
    ...overrides,
  };
}

function depsOf(
  store: Store,
  overrides: Partial<CommitSeatSelectionDependencies> & {
    catalog?: { planAnswer?: () => SeatPlanFromCatalogResult; seats?: readonly SeatCatalogSeat[] };
    attention?: ReturnType<typeof vi.fn>;
  } = {},
): CommitSeatSelectionDependencies {
  const attention = overrides.attention ?? vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
  const deps = {
    seatCatalog: {
      readSeatCatalog: () =>
        ({ outcome: 'ok', catalog: { seats: overrides.catalog?.seats ?? CATALOG_SEATS } }) as SeatCatalogRead,
      readSeatPlan:
        overrides.catalog?.planAnswer ?? (() => ({ plan: SEAT_PLAN }) as SeatPlanFromCatalogResult),
    } as SeatCatalogPort,
    workOrderRepo: {
      findWorkOrderById: async (id: string) => store.orders.get(id) ?? null,
      listWorkOrdersByProject: async (projectId: string) =>
        [...store.orders.values()].filter((order) => order.projectId === projectId),
      saveWorkOrder: vi.fn(),
    },
    attemptRepo: {
      listAttemptsByWorkOrder: async (workOrderId: string) =>
        store.attempts.filter((attempt) => attempt.workOrderId === workOrderId),
      listAllAttempts: async () => [...store.attempts],
      saveAttempt: vi.fn(),
    },
    seatTicketRepo: {
      findSeatTicket: async (projectId: string, role: string) =>
        store.tickets.get(ticketKey(projectId, role)) ?? null,
      listSeatTickets: async () => [...store.tickets.values()],
      saveSeatTicket: vi.fn(async (record: SeatTicketRecord) => {
        const key = ticketKey(record.projectId, record.role);
        const stored = store.tickets.get(key);
        if (
          stored !== undefined &&
          (stored.revision >= record.revision || stored.ticket > record.ticket)
        ) {
          return 'conflict' as const;
        }
        store.tickets.set(key, record);
        return 'saved' as const;
      }),
    },
    seatObservationRepo: {
      listSeatObservations: async () => [...store.observations],
      appendSeatObservation: vi.fn(),
    },
    hosts: [] as readonly { name: string; kind: 'opencode' | 'agy'; maxLanes?: number }[],
    nowIso: () => NOW,
    seatsPolicy: ROTATION_ON,
    sameModelFamily: (left: string, right: string): boolean =>
      left.trim().toLowerCase() === right.trim().toLowerCase(),
    // The trusted Proxy detector the composition root injects in production.
    recordAttentionItem: attention,
  };
  return { ...deps, ...overrides } as unknown as CommitSeatSelectionDependencies;
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { projectId: PROJECT, role: 'first-pass', workOrderId: WORK_ORDER_ID, ...overrides };
}

type Picked = { ticket: number; seatIndex: number };

function pickedOf(results: readonly unknown[]): Picked[] {
  return results as Picked[];
}

describe('CommitSeatSelectionUseCase', () => {
  it('is the package root export', () => {
    expect(typeof PackageRootUseCase).toBe('function');
  });

  describe('request validation', () => {
    it.each([
      ['null', null],
      ['a string', 'commit'],
      ['a number', 5],
      ['an array', []],
      ['an empty projectId', { projectId: '', role: 'first-pass' }],
      ['a dot projectId', { projectId: '.', role: 'first-pass' }],
      ['an unknown role', { projectId: PROJECT, role: 'reviewer' }],
      ['a fractional round', { projectId: PROJECT, role: 'fix', round: 1.5 }],
      ['a kind on an implementer role', { projectId: PROJECT, role: 'fix', kind: 'code-review' }],
    ])('%s is the refused invalid-request answer, never a throw', async (_name, input) => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const result = await useCase.commitSeatSelection(input as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
      expect(store.tickets.size).toBe(0);
    });
  });

  describe('rotation', () => {
    it('two concurrent commits with rotate first-pass get distinct tickets 0 and 1 and different seats', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const results = await Promise.all([
        useCase.commitSeatSelection(request() as never),
        useCase.commitSeatSelection(request() as never),
      ]);
      const picked = pickedOf(results);
      for (const result of picked) {
        expect(result).toEqual(expect.objectContaining({ outcome: 'selected' }));
      }
      expect(picked.map((result) => result.ticket).sort()).toEqual([0, 1]);
      expect(new Set(picked.map((result) => result.seatIndex)).size).toBe(2);
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(2);
    });

    it('a seat turned down before its ticket leaves the counter, and the next commit gets the same seat', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const offered: number[] = [];
      const answers = [async () => false, async () => Promise.reject(new Error('down')), async () => true];
      const results = [];
      for (const answer of answers) {
        results.push(await useCase.commitSeatSelection(request() as never, (seat) => {
          offered.push(seat.seatIndex);
          return answer();
        }));
      }
      expect(results).toMatchObject([
        { outcome: 'refused', code: 'seat-declined' },
        { outcome: 'refused', code: 'seat-declined' },
        { outcome: 'selected', ticket: 0, seatIndex: 0 },
      ]);
      expect(offered).toEqual([0, 0, 0]);
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(1);
    });

    it('two commits that check their seat at once own distinct tickets, each for the seat it checked last', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const checked: number[][] = [[], []];
      const results = await Promise.all(checked.map((seen) =>
        useCase.commitSeatSelection(request() as never, async (seat) => {
          seen.push(seat.ticket);
          await new Promise((resolve) => setTimeout(resolve, 5));
          return true;
        })));
      const picked = pickedOf(results);
      expect(picked.map((result) => result.ticket).sort()).toEqual([0, 1]);
      expect(checked.map((seen) => seen.at(-1))).toEqual(picked.map((result) => result.ticket));
      expect(checked.flat().sort()).toEqual([0, 0, 1]);
    });

    it('[A, B, C] with A cooling: two parallel commits both land on B and take distinct tickets', async () => {
      const store = makeStore({ attempts: [refusalAttempt('fp-1', 0)] });
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const results = await Promise.all([
        useCase.commitSeatSelection(request() as never),
        useCase.commitSeatSelection(request() as never),
      ]);
      const picked = pickedOf(results);
      // The lane's history holds seat 0 (A's refusal attempt), so the cursor
      // sits at seat 1 for both commits — the same facts the preview reads.
      // The rotation ticket still guarantees distinct tickets, not distinct
      // seats, once the role has history.
      for (const result of picked) {
        expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1 });
      }
      expect(picked.map((result) => result.ticket).sort()).toEqual([0, 1]);
    });

    it('[A, B] with A cooling: two parallel commits both land on B and take tickets t and t + 1', async () => {
      const twoSeatPlan = { ...SEAT_PLAN, 'first-pass': SEAT_PLAN['first-pass'].slice(0, 2) };
      const store = makeStore({ attempts: [refusalAttempt('fp-1', 0)] });
      const useCase = new CommitSeatSelectionUseCase(
        depsOf(store, {
          catalog: { planAnswer: () => ({ plan: twoSeatPlan }) as SeatPlanFromCatalogResult },
        }),
      );
      const results = await Promise.all([
        useCase.commitSeatSelection(request() as never),
        useCase.commitSeatSelection(request() as never),
      ]);
      const picked = pickedOf(results);
      for (const result of picked) {
        expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1 });
      }
      expect(new Set(picked.map((result) => result.seatIndex)).size).toBe(1);
      expect(picked.map((result) => result.ticket).sort()).toEqual([0, 1]);
    });


    it('all seats unavailable: returns exhausted, consumes ticket t, no ticket reused on next call', async () => {
      const store = makeStore({
        attempts: [refusalAttempt('fp-1', 0), refusalAttempt('fp-2', 1), refusalAttempt('fp-3', 2)],
      });
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const first = await useCase.commitSeatSelection(request() as never);
      expect(first).toMatchObject({ outcome: 'exhausted', ticket: 0, availableCount: 0 });
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(1);
      const second = await useCase.commitSeatSelection(request() as never);
      expect(second).toMatchObject({ outcome: 'exhausted', ticket: 1, availableCount: 0 });
    });

    it('rotation off for the role: commits still record the ticket and the lane history advances past the seat the lane used', async () => {
      const store = makeStore({ attempts: [usedSeatAttempt('fp-1', 0)] });
      const useCase = new CommitSeatSelectionUseCase(
        depsOf(store, {
          seatsPolicy: { rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 0 },
        }),
      );
      const first = await useCase.commitSeatSelection(request() as never);
      expect(first).toMatchObject({
        outcome: 'selected',
        ticket: 0,
        seatIndex: 1,
        seat: { id: 'fp-2' },
      });
      const second = await useCase.commitSeatSelection(request() as never);
      expect(second).toMatchObject({ outcome: 'selected', ticket: 1, seatIndex: 1 });
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(2);
    });
  });

  describe('corrupt ticket store', () => {
    it('a project attempt whose ticket reached the stored counter refuses with corrupt-ticket-store, one attention item, counter untouched', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const store = makeStore({ attempts: [numberedAttempt('fp-1', 0, 1)] });
      const useCase = new CommitSeatSelectionUseCase(depsOf(store, { attention }));
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
      expect(attention).toHaveBeenCalledTimes(1);
      expect(attention.mock.calls[0]?.[0]).toMatchObject({
        projectId: PROJECT,
        kind: 'corrupt-ticket-store',
      });
      expect(store.tickets.size).toBe(0);
    });

    it('an attempt belonging to a different project does not trigger the refusal', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const foreign = { ...numberedAttempt('fp-1', 0, 9), id: 'attempt-other', workOrderId: 'wo-other' };
      const store = makeStore({ attempts: [foreign] });
      const useCase = new CommitSeatSelectionUseCase(depsOf(store, { attention }));
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'selected', ticket: 0 });
      expect(attention).not.toHaveBeenCalled();
    });

  describe('ticket ordering across repeated commits', () => {
    it('repeated commits consume distinct tickets; when refusal attempts make every seat unavailable by hand, the next commit is exhausted on the following ticket and the consumed one is never rewound', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const first = await useCase.commitSeatSelection(request() as never);
      expect(first).toMatchObject({ outcome: 'selected', ticket: 0 });
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(1);
      // No placement runs in this test: refusal attempts are pushed into the
      // store by hand, so every seat becomes unavailable and the next commit
      // is exhausted — on the following ticket, never a rewind of the
      // consumed one.
      store.attempts.push(
        refusalAttempt('fp-1', 0),
        refusalAttempt('fp-2', 1),
        refusalAttempt('fp-3', 2),
      );
      const second = await useCase.commitSeatSelection(request() as never);
      expect(second).toMatchObject({ outcome: 'exhausted', ticket: 1, availableCount: 0 });
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(2);
    });
  });

  describe('typed refusals', () => {
    it('a review request with an unknown kind is refused invalid-request and consumes no ticket', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(depsOf(store));
      const result = await useCase.commitSeatSelection(
        request({ role: 'review', kind: 'bogus' }) as never,
      );
      expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
      expect(store.tickets.size).toBe(0);
    });

    it('an absent catalog is refused with no-seat-plan', async () => {
      const store = makeStore();
      const deps = depsOf(store);
      const useCase = new CommitSeatSelectionUseCase({ ...deps, seatCatalog: undefined } as never);
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'no-seat-plan' });
      expect(store.tickets.size).toBe(0);
    });

    it('an invalid seat plan is refused with no-seat-plan and consumes no ticket', async () => {
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(
        depsOf(store, {
          catalog: { planAnswer: () => ({ reason: 'no chain' }) as SeatPlanFromCatalogResult },
        }),
      );
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'no-seat-plan' });
      expect(store.tickets.size).toBe(0);
    });

    it('a rejecting ticket repo refuses with corrupt-ticket-store and an attention item', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const store = makeStore();
      const deps = depsOf(store, { attention });
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: {
          ...deps.seatTicketRepo,
          findSeatTicket: vi.fn(async () => {
            throw new Error('quarantine');
          }),
        },
      } as never);
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
      expect(attention).toHaveBeenCalledTimes(1);
    });

    it('a rejecting work-order repo refuses with corrupt-ticket-store and an attention item', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const store = makeStore();
      const deps = depsOf(store, { attention });
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        workOrderRepo: {
          ...deps.workOrderRepo,
          listWorkOrdersByProject: vi.fn(async () => {
            throw new Error('quarantine');
          }),
        },
      } as never);
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
      expect(attention).toHaveBeenCalledTimes(1);
    });

    it('a rejecting attempt repo refuses with corrupt-ticket-store and an attention item', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const store = makeStore();
      const deps = depsOf(store, { attention });
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        attemptRepo: {
          ...deps.attemptRepo,
          listAllAttempts: vi.fn(async () => {
            throw new Error('quarantine');
          }),
        },
      } as never);
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
      expect(attention).toHaveBeenCalledTimes(1);
    });

    it('an always-conflicting CAS stub refuses with ticket-conflict past the retry bound', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const store = makeStore();
      const deps = depsOf(store, { attention });
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: {
          ...deps.seatTicketRepo,
          saveSeatTicket: vi.fn(async () => 'conflict' as const),
        },
      } as never);
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'ticket-conflict' });
      expect(attention).not.toHaveBeenCalled();
    });

    it('a failed attention raise never changes the refusal', async () => {
      const attention = vi.fn(async (_body: unknown, _actor: string) => {
        throw new Error('sink down');
      });
      const store = makeStore({ attempts: [numberedAttempt('fp-1', 0, 1)] });
      const useCase = new CommitSeatSelectionUseCase(depsOf(store, { attention }));
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
    });

    it('an unwired use case answers invalid-request, never a throw', async () => {
      const useCase = new CommitSeatSelectionUseCase();
      const result = await useCase.commitSeatSelection(request() as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
    });
  });
});

  describe('the rest of a limited provider', () => {
    type Seat = { id: string; model: string; tool: string; on?: StopReasonValue[] };
    const RULE_ABSENT = { rotate: ['first-pass'], cooldownMinutes: 60, observationCooldownMinutes: 0 };
    const RULE_ON = { ...RULE_ABSENT, restRefusedSeats: true, restAccountLimitedSeats: true };
    const FREE: Seat[] = [1, 2, 3].map((n) => ({ id: 'free-' + n, model: 'acme/model-' + n, tool: 'opencode' }));
    const PAID: Seat = { id: 'paid', model: 'acme/model-paid', tool: 'opencode' };
    const planOf = (seats: Seat[]) => ({ version: 1 as const, 'first-pass': seats, fix: seats, review: SEAT_PLAN.review });

    /** Two free models were limited 50 and 10 minutes ago, in another lane; `extra` are this lane's attempts. */
    function commit(seats: Seat[], seatsPolicy: unknown, input: Record<string, unknown> = {}, extra: AttemptRecord[] = []) {
      const limited = ['09:10', '09:50'].map((time, index) => {
        const { id: seatId, model, tool } = FREE[index]!;
        const seatSelection = { role: 'first-pass' as const, seatIndex: index, seatId, model, tool, variant: null, agent: null };
        return refusalAttempt(seatId, index, { workOrderId: 'wo-other', seatSelection, updatedAtIso: '2026-10-27T' + time + ':00.000Z' });
      });
      const catalogSeats = [...FREE.map((seat) => ({ ...seat, costClass: 'free' })), { ...PAID, costClass: 'paid' }];
      const deps = depsOf(makeStore({ attempts: [...limited, ...extra] }), {
        catalog: {
          seats: catalogSeats.map((seat) => ({ ...seat, health: 'healthy' })) as SeatCatalogSeat[],
          planAnswer: () => ({ plan: planOf(seats) }) as SeatPlanFromCatalogResult,
        },
        seatsPolicy: seatsPolicy as SeatsPolicySnapshot,
        profileRead: { readProjectProfile: async () => ({ projectId: PROJECT, status: 'active', allowFreeSeats: true }) as never },
      });
      return new CommitSeatSelectionUseCase(deps).commitSeatSelection(request(input) as never);
    }

    it('the committed seat is none of its free seats, and with a setting off as before', async () => {
      const absent = await commit([...FREE, PAID], RULE_ABSENT);
      expect(absent).toMatchObject({ outcome: 'selected', seat: { id: 'free-3' } });
      for (const off of [{ restRefusedSeats: false }, { restAccountLimitedSeats: false }]) {
        expect(await commit([...FREE, PAID], { ...RULE_ON, ...off })).toEqual(absent);
      }
      expect(await commit([...FREE, PAID], RULE_ON)).toMatchObject({ outcome: 'selected', seat: { id: 'paid' } });
    });

    it('a seat plan given with the request keeps a seat when the limit would empty it', async () => {
      const kept = await commit([...FREE, PAID], RULE_ON, { seatPlan: planOf(FREE) });
      expect(kept).toMatchObject({ outcome: 'selected', seat: { id: 'free-3' } });
      expect(kept).toEqual(await commit([...FREE, PAID], RULE_ABSENT, { seatPlan: planOf(FREE) }));
      // With a paid seat in the plan of the request the same limit does rest the free ones.
      const rested = await commit([...FREE, PAID], RULE_ON, { seatPlan: planOf([...FREE, PAID]) });
      expect(rested).toMatchObject({ outcome: 'selected', seat: { id: 'paid' } });
    });

    // A guard: it also holds without the rule. The commit never counts a fallback as an available seat.
    it('the committed seat stays a free seat when only a triggered fallback would be left', async () => {
      const seats = [...FREE, { ...PAID, on: ['timeout' as const] }];
      const timedOut = { ...usedSeatAttempt('free-1', 0), stopReason: 'timeout' as const, updatedAtIso: '2026-10-27T07:00:00.000Z' };
      const kept = await commit(seats, RULE_ON, {}, [timedOut]);
      expect(kept).toMatchObject({ outcome: 'selected', seat: { id: 'free-3' } });
      expect(kept).toEqual(await commit(seats, RULE_ABSENT, {}, [timedOut]));
    });
  });
});
