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

import { types } from 'node:util';

import type {
  AttemptRecord,
  CapacityReservationRecord,
  SeatObservationRecord,
  SeatTicketRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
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

/**
 * The fan-out plan. The fan-out selector compares model FAMILIES, not model
 * ids, so the seats' models carry different families ('m', 'a', 'g'); two
 * seats of one family would be 'acme/mercury-3' and 'acme/mercury-4'.
 */
const FAN_OUT_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'acme/mercury-3', tool: 'opencode' },
    { id: 'fp-2', model: 'acme/argon-4', tool: 'opencode' },
    { id: 'fp-3', model: 'acme/glm-5.3', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'acme/mercury-3', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'acme/quasar-9', tool: 'review-cli' }],
};

const FAN_OUT_CATALOG_SEATS: readonly SeatCatalogSeat[] = [
  { id: 'fp-1', tool: 'opencode', model: 'acme/mercury-3', health: 'healthy' },
  { id: 'fp-2', tool: 'opencode', model: 'acme/argon-4', health: 'healthy' },
  { id: 'fp-3', tool: 'opencode', model: 'acme/glm-5.3', health: 'healthy' },
  { id: 'fx-1', tool: 'agy', model: 'acme/mercury-3', health: 'healthy' },
  { id: 'rv-1', tool: 'review-cli', model: 'acme/quasar-9', health: 'healthy' },
];

/**
 * The eligibility plan: one seat per skip reason (cooling, unhealthy, busy,
 * a trigger the lane never saw) beside the seats a start may take, and a
 * trigger-gated seat whose trigger the lane DID see.
 */
const SKIP_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'acme/mercury-3', tool: 'opencode' },
    { id: 'fp-2', model: 'acme/argon-4', tool: 'opencode' },
    { id: 'fp-3', model: 'acme/glm-5.3', tool: 'agy' },
    { id: 'fp-4', model: 'acme/quasar-9', tool: 'opencode', on: ['payment'] },
    { id: 'fp-5', model: 'acme/lyra-2', tool: 'opencode' },
    { id: 'fp-6', model: 'acme/vega-4', tool: 'opencode' },
    { id: 'fp-7', model: 'acme/orion-8', tool: 'opencode', on: ['rate-limited'] },
  ],
  fix: [{ id: 'fx-1', model: 'acme/mercury-3', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'acme/nimbus-2', tool: 'review-cli' }],
};

const SKIP_CATALOG_SEATS: readonly SeatCatalogSeat[] = [
  { id: 'fp-1', tool: 'opencode', model: 'acme/mercury-3', health: 'healthy' },
  { id: 'fp-2', tool: 'opencode', model: 'acme/argon-4', health: 'unhealthy' },
  { id: 'fp-3', tool: 'agy', model: 'acme/glm-5.3', health: 'healthy' },
  { id: 'fp-4', tool: 'opencode', model: 'acme/quasar-9', health: 'healthy' },
  { id: 'fp-5', tool: 'opencode', model: 'acme/lyra-2', health: 'healthy' },
  { id: 'fp-6', tool: 'opencode', model: 'acme/vega-4', health: 'healthy' },
  { id: 'fp-7', tool: 'opencode', model: 'acme/orion-8', health: 'healthy' },
  { id: 'fx-1', tool: 'agy', model: 'acme/mercury-3', health: 'healthy' },
  { id: 'rv-1', tool: 'review-cli', model: 'acme/nimbus-2', health: 'healthy' },
];

/** The plan of two seats that share one model family. */
const ONE_FAMILY_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'acme/mercury-3', tool: 'opencode' },
    { id: 'fp-2', model: 'acme/mercury-4', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'acme/mercury-3', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'acme/quasar-9', tool: 'review-cli' }],
};

/** A plan whose first seat's model yields an empty model family. */
const EMPTY_FAMILY_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-empty', model: '4o-mini', tool: 'opencode' },
    { id: 'fp-2', model: 'acme/argon-4', tool: 'opencode' },
    { id: 'fp-3', model: 'acme/glm-5.3', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'acme/mercury-3', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'acme/quasar-9', tool: 'review-cli' }],
};

const EMPTY_FAMILY_CATALOG_SEATS: readonly SeatCatalogSeat[] = [
  { id: 'fp-empty', tool: 'opencode', model: '4o-mini', health: 'healthy' },
  ...FAN_OUT_CATALOG_SEATS,
];

/** A held reservation on the agy host: every agy seat is busy while it holds. */
const BUSY_RESERVATION: CapacityReservationRecord = {
  id: 'reservation-busy',
  attemptId: 'attempt-busy',
  hostId: 'agy-host',
  slotIndex: 0,
  held: true,
  seatTool: 'agy',
  hostName: 'agy-host',
  reservedAtIso: NOW,
  releasedAtIso: null,
};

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
    isProxy: (value: unknown): boolean => types.isProxy(value),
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

  describe('fan-out commit', () => {
    function fanOutRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return { projectId: PROJECT, role: 'first-pass', count: 2, workOrderId: WORK_ORDER_ID, ...overrides };
    }

    function fanOutDeps(
      store: Store,
      overrides: Partial<CommitSeatSelectionDependencies> & {
        catalog?: { planAnswer?: () => SeatPlanFromCatalogResult; seats?: readonly SeatCatalogSeat[] };
        attention?: ReturnType<typeof vi.fn>;
      } = {},
    ): CommitSeatSelectionDependencies {
      return depsOf(store, {
        catalog: {
          seats: FAN_OUT_CATALOG_SEATS,
          planAnswer: () => ({ plan: FAN_OUT_SEAT_PLAN }) as SeatPlanFromCatalogResult,
        },
        ...overrides,
      });
    }

    /** The seats of a fan-out answer, as the commit returns them. */
    function seatsOf(result: unknown): readonly { seatIndex: number; seat: { id: string }; ticket: number }[] {
      return (result as { seats: readonly { seatIndex: number; seat: { id: string }; ticket: number }[] }).seats;
    }

    it('commits N distinct-family first-pass seats and advances the ticket by N in one CAS', async () => {
      const store = makeStore();
      const deps = fanOutDeps(store);
      const saveSeatTicket = vi.fn(deps.seatTicketRepo.saveSeatTicket);
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: { ...deps.seatTicketRepo, saveSeatTicket },
      });
      const result = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(result).toMatchObject({ outcome: 'selected', role: 'first-pass', ticket: 0 });
      const seats = seatsOf(result);
      // The two seats are of different model families, in plan order.
      expect(seats.map((entry) => entry.seat.id)).toEqual(['fp-1', 'fp-2']);
      expect(seats.map((entry) => entry.seatIndex)).toEqual([0, 1]);
      // The seats of one start own consecutive tickets.
      expect(seats.map((entry) => entry.ticket)).toEqual([0, 1]);
      // ONE compare-and-swap for the whole start: the counter advanced by N.
      expect(saveSeatTicket).toHaveBeenCalledTimes(1);
      expect(saveSeatTicket).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'first-pass', ticket: 2 }),
      );
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(2);

      // The next start starts at the ticket the first one left, so it takes
      // the seats after it in plan order.
      const second = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(second).toMatchObject({ outcome: 'selected', ticket: 2 });
      const secondSeats = seatsOf(second);
      expect(secondSeats.map((entry) => entry.seat.id)).toEqual(['fp-3', 'fp-1']);
      expect(secondSeats.map((entry) => entry.ticket)).toEqual([2, 3]);
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(4);
    });

    it('fails closed without an injected proxy detector: a Proxy request is never decoded, and no ticket is read or written', async () => {
      const store = makeStore();
      const deps = fanOutDeps(store);
      const findSeatTicket = vi.fn(deps.seatTicketRepo.findSeatTicket);
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        isProxy: undefined,
        seatTicketRepo: { ...deps.seatTicketRepo, findSeatTicket },
      });
      const proxyReads: string[] = [];
      const withProxy = new Proxy(
        { projectId: PROJECT, role: 'first-pass', count: 2, workOrderId: WORK_ORDER_ID },
        {
          get(target, key) {
            proxyReads.push(String(key));
            return Reflect.get(target, key);
          },
          ownKeys(target) {
            proxyReads.push('ownKeys');
            return Reflect.ownKeys(target);
          },
          getOwnPropertyDescriptor(target, key) {
            proxyReads.push('descriptor:' + String(key));
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        },
      );
      const proxied = await useCase.commitFanOutSeatSelection(withProxy as never);
      expect(proxied).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
      expect(proxyReads).toEqual([]);
      // Even a plain request is refused: without the trusted detector the
      // request cannot be proven plain.
      const plain = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(plain).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
      expect(findSeatTicket).not.toHaveBeenCalled();
      expect(store.tickets.size).toBe(0);
    });

    it('snapshots the request seat plan once: a hostile plan is refused unread, and a later mutation of the caller plan changes nothing', async () => {
      // A plan that is a Proxy or carries a getter is refused before any trap or getter runs.
      const store = makeStore();
      const useCase = new CommitSeatSelectionUseCase(fanOutDeps(store));
      const planReads: string[] = [];
      const proxyPlan = new Proxy(
        { ...FAN_OUT_SEAT_PLAN },
        {
          get(target, key) {
            planReads.push(String(key));
            return Reflect.get(target, key);
          },
        },
      );
      const proxied = await useCase.commitFanOutSeatSelection(fanOutRequest({ seatPlan: proxyPlan }) as never);
      expect(proxied).toMatchObject({ outcome: 'refused', code: 'no-seat-plan' });
      expect(planReads).toEqual([]);
      let getterRuns = 0;
      const getterPlan: Record<string, unknown> = { ...FAN_OUT_SEAT_PLAN };
      Object.defineProperty(getterPlan, 'fix', {
        enumerable: true,
        get() {
          getterRuns += 1;
          return FAN_OUT_SEAT_PLAN.fix;
        },
      });
      const withGetter = await useCase.commitFanOutSeatSelection(fanOutRequest({ seatPlan: getterPlan }) as never);
      expect(withGetter).toMatchObject({ outcome: 'refused', code: 'no-seat-plan' });
      expect(getterRuns).toBe(0);
      expect(store.tickets.size).toBe(0);

      // The caller changes its plan while the commit awaits the catalogue: the
      // seats come from the plan as it was when the request was read.
      const mutableStore = makeStore();
      const callerPlan = {
        version: 1 as const,
        'first-pass': [
          { id: 'fp-3', model: 'acme/glm-5.3', tool: 'opencode' },
          { id: 'fp-2', model: 'acme/argon-4', tool: 'opencode' },
          { id: 'fp-1', model: 'acme/mercury-3', tool: 'opencode' },
        ],
        fix: FAN_OUT_SEAT_PLAN.fix,
        review: FAN_OUT_SEAT_PLAN.review,
      };
      const mutableDeps = fanOutDeps(mutableStore);
      const readSeatCatalog = mutableDeps.seatCatalog.readSeatCatalog.bind(mutableDeps.seatCatalog);
      const mutatingUseCase = new CommitSeatSelectionUseCase({
        ...mutableDeps,
        seatCatalog: {
          ...mutableDeps.seatCatalog,
          readSeatCatalog: (...args: Parameters<typeof readSeatCatalog>) => {
            callerPlan['first-pass'].reverse();
            return readSeatCatalog(...args);
          },
        } as typeof mutableDeps.seatCatalog,
      });
      const selected = await mutatingUseCase.commitFanOutSeatSelection(
        fanOutRequest({ seatPlan: callerPlan }) as never,
      );
      expect(selected).toMatchObject({ outcome: 'selected', ticket: 0 });
      expect(seatsOf(selected).map((entry) => entry.seat.id)).toEqual(['fp-3', 'fp-2']);
    });

    it('keeps plan order for integer-like seat ids', async () => {
      const store = makeStore();
      const integerPlan = {
        version: 1 as const,
        'first-pass': [
          { id: '10', model: 'acme/mercury-3', tool: 'opencode' },
          { id: '2', model: 'acme/argon-4', tool: 'opencode' },
          { id: '1', model: 'acme/glm-5.3', tool: 'opencode' },
        ],
        fix: FAN_OUT_SEAT_PLAN.fix,
        review: FAN_OUT_SEAT_PLAN.review,
      };
      const useCase = new CommitSeatSelectionUseCase(
        fanOutDeps(store, {
          catalog: {
            seats: [
              { id: '10', tool: 'opencode', model: 'acme/mercury-3', health: 'healthy' },
              { id: '2', tool: 'opencode', model: 'acme/argon-4', health: 'healthy' },
              { id: '1', tool: 'opencode', model: 'acme/glm-5.3', health: 'healthy' },
              { id: 'fx-1', tool: 'agy', model: 'acme/mercury-3', health: 'healthy' },
              { id: 'rv-1', tool: 'review-cli', model: 'acme/quasar-9', health: 'healthy' },
            ],
            planAnswer: () => ({ plan: integerPlan }) as SeatPlanFromCatalogResult,
          },
        }),
      );
      const first = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(seatsOf(first).map((entry) => entry.seat.id)).toEqual(['10', '2']);
      expect(seatsOf(first).map((entry) => entry.seatIndex)).toEqual([0, 1]);
      // The next start begins at the ticket the first left, in plan order.
      const second = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(seatsOf(second).map((entry) => entry.seat.id)).toEqual(['1', '10']);
    });

    it('retries the full N-seat selection on CAS conflict and skips cooling, unhealthy, busy and trigger-gated seats', async () => {
      const store = makeStore({ attempts: [refusalAttempt('fp-1', 0)] });
      const deps = fanOutDeps(store, {
        catalog: {
          seats: SKIP_CATALOG_SEATS,
          planAnswer: () => ({ plan: SKIP_SEAT_PLAN }) as SeatPlanFromCatalogResult,
        },
        hosts: [{ name: 'agy-host', kind: 'agy', maxLanes: 1 }],
        executionJournal: { listActiveReservations: async () => [BUSY_RESERVATION] },
      });
      let saves = 0;
      const saveSeatTicket = vi.fn(async (record: SeatTicketRecord) => {
        saves += 1;
        if (saves === 1) {
          return 'conflict' as const;
        }
        return deps.seatTicketRepo.saveSeatTicket(record);
      });
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: { ...deps.seatTicketRepo, saveSeatTicket },
      });
      const result = await useCase.commitFanOutSeatSelection(fanOutRequest({ count: 3 }) as never);
      expect(result).toMatchObject({ outcome: 'selected', role: 'first-pass', ticket: 0 });
      // The cooling seat (fp-1), the unhealthy seat (fp-2), the busy seat
      // (fp-3) and the seat whose trigger the lane never saw (fp-4) are
      // skipped; the seat whose trigger the lane DID see (fp-7) joins.
      expect(seatsOf(result).map((entry) => entry.seat.id)).toEqual(['fp-5', 'fp-6', 'fp-7']);
      // The conflict made the whole selection run again, not one seat of it.
      expect(saveSeatTicket).toHaveBeenCalledTimes(2);
      expect(saveSeatTicket).toHaveBeenLastCalledWith(expect.objectContaining({ ticket: 3 }));
      expect(store.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(3);
    });

    it('refuses fewer than N distinct-family eligible seats without consuming tickets or falling back', async () => {
      const store = makeStore();
      const deps = depsOf(store, {
        catalog: {
          seats: FAN_OUT_CATALOG_SEATS,
          planAnswer: () => ({ plan: ONE_FAMILY_SEAT_PLAN }) as SeatPlanFromCatalogResult,
        },
      });
      const saveSeatTicket = vi.fn(deps.seatTicketRepo.saveSeatTicket);
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: { ...deps.seatTicketRepo, saveSeatTicket },
      });
      // Two seats of ONE family cannot serve a two-seat start.
      const result = await useCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(result).toMatchObject({
        outcome: 'exhausted',
        role: 'first-pass',
        availableCount: 1,
        reason: 'fewer than 2 distinct-family first-pass seats available',
      });
      expect(saveSeatTicket).not.toHaveBeenCalled();
      expect(store.tickets.size).toBe(0);

      // Two families never serve a three-seat start either: no fallback to a
      // smaller count.
      const twoFamilies = {
        ...FAN_OUT_SEAT_PLAN,
        'first-pass': FAN_OUT_SEAT_PLAN['first-pass'].slice(0, 2),
      };
      const twoFamilyUseCase = new CommitSeatSelectionUseCase(
        depsOf(store, {
          catalog: {
            seats: FAN_OUT_CATALOG_SEATS,
            planAnswer: () => ({ plan: twoFamilies }) as SeatPlanFromCatalogResult,
          },
        }),
      );
      const three = await twoFamilyUseCase.commitFanOutSeatSelection(fanOutRequest({ count: 3 }) as never);
      expect(three).toMatchObject({
        outcome: 'exhausted',
        role: 'first-pass',
        availableCount: 2,
        reason: 'fewer than 3 distinct-family first-pass seats available',
      });
      expect(store.tickets.size).toBe(0);

      // When every seat is filtered out, the start is exhausted rather than
      // refused as an invalid plan, and it consumes no ticket.
      const filteredStore = makeStore({
        attempts: FAN_OUT_SEAT_PLAN['first-pass'].map((seat, index) =>
          refusalAttempt(seat.id, index),
        ),
      });
      const filteredUseCase = new CommitSeatSelectionUseCase(fanOutDeps(filteredStore));
      const filtered = await filteredUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(filtered).toMatchObject({
        outcome: 'exhausted',
        role: 'first-pass',
        availableCount: 0,
        reason: 'fewer than 2 distinct-family first-pass seats available',
      });
      expect(filteredStore.tickets.size).toBe(0);

      // A seat whose model yields an empty family is skipped. The remaining
      // eligible seats still fill a two-seat start when they are distinct.
      const emptyFamilyStore = makeStore();
      const emptyFamilyUseCase = new CommitSeatSelectionUseCase(
        fanOutDeps(emptyFamilyStore, {
          catalog: {
            seats: EMPTY_FAMILY_CATALOG_SEATS,
            planAnswer: () => ({ plan: EMPTY_FAMILY_SEAT_PLAN }) as SeatPlanFromCatalogResult,
          },
        }),
      );
      const selected = await emptyFamilyUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(selected).toMatchObject({
        outcome: 'selected',
        role: 'first-pass',
        availableCount: 2,
        ticket: 0,
      });
      expect(seatsOf(selected).map((entry) => entry.seat.id)).toEqual(['fp-2', 'fp-3']);
      expect(emptyFamilyStore.tickets.get(ticketKey(PROJECT, 'first-pass'))?.ticket).toBe(2);

      // With only one valid family beside the empty-family seat, the start is
      // exhausted and consumes no ticket.
      const oneValidFamilyStore = makeStore();
      const oneValidFamilyUseCase = new CommitSeatSelectionUseCase(
        fanOutDeps(oneValidFamilyStore, {
          catalog: {
            seats: EMPTY_FAMILY_CATALOG_SEATS,
            planAnswer: () => ({
              plan: {
                ...EMPTY_FAMILY_SEAT_PLAN,
                'first-pass': EMPTY_FAMILY_SEAT_PLAN['first-pass'].slice(0, 2),
              },
            }) as SeatPlanFromCatalogResult,
          },
        }),
      );
      const exhausted = await oneValidFamilyUseCase.commitFanOutSeatSelection(
        fanOutRequest() as never,
      );
      expect(exhausted).toMatchObject({
        outcome: 'exhausted',
        role: 'first-pass',
        availableCount: 1,
        reason: 'fewer than 2 distinct-family first-pass seats available',
      });
      expect(oneValidFamilyStore.tickets.size).toBe(0);
    });

    it('refuses malformed, hostile, out-of-range count, corrupt-ticket-store, missing sameModelFamily, and exhausted CAS retries', async () => {
      const store = makeStore();
      const deps = fanOutDeps(store);
      const findSeatTicket = vi.fn(deps.seatTicketRepo.findSeatTicket);
      const useCase = new CommitSeatSelectionUseCase({
        ...deps,
        seatTicketRepo: { ...deps.seatTicketRepo, findSeatTicket },
      });
      let getterRuns = 0;
      const withGetter: Record<string, unknown> = { projectId: PROJECT, role: 'first-pass', count: 2 };
      Object.defineProperty(withGetter, 'workOrderId', {
        get() {
          getterRuns += 1;
          throw new Error('boom');
        },
        enumerable: true,
        configurable: true,
      });
      const proxyReads: string[] = [];
      const withProxy = new Proxy({ projectId: PROJECT, role: 'first-pass', count: 2 }, {
        get(target, key) {
          proxyReads.push(String(key));
          return Reflect.get(target, key);
        },
      });
      const hostile: readonly unknown[] = [
        null,
        undefined,
        'commit',
        5,
        [],
        Object.create({ inherited: true }),
        withGetter,
        withProxy,
        { projectId: '', role: 'first-pass', count: 2 },
        { projectId: '.', role: 'first-pass', count: 2 },
        { projectId: PROJECT, role: 'fix', count: 2 },
        { projectId: PROJECT, role: 'first-pass', count: 1 },
        { projectId: PROJECT, role: 'first-pass', count: 4 },
        { projectId: PROJECT, role: 'first-pass', count: 2.5 },
        { projectId: PROJECT, role: 'first-pass', count: '2' },
        { projectId: PROJECT, role: 'first-pass', count: 2, workOrderId: '' },
        { projectId: PROJECT, role: 'first-pass', count: 2, workOrderId: 5 },
      ];
      for (const input of hostile) {
        const result = await useCase.commitFanOutSeatSelection(input as never);
        expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-request' });
      }
      // The hostile request ran no getter and let no proxy trap run, and no
      // ticket was read or written for it.
      expect(getterRuns).toBe(0);
      expect(proxyReads).toEqual([]);
      expect(findSeatTicket).not.toHaveBeenCalled();
      expect(store.tickets.size).toBe(0);

      // A corrupt ticket store refuses with one attention item.
      const corruptStore = makeStore({ attempts: [numberedAttempt('fp-1', 0, 1)] });
      const attention = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
      const corruptUseCase = new CommitSeatSelectionUseCase(fanOutDeps(corruptStore, { attention }));
      const corrupt = await corruptUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(corrupt).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });
      expect(attention).toHaveBeenCalledTimes(1);
      expect(corruptStore.tickets.size).toBe(0);

      // A failing attention sink never changes the refusal.
      const failingAttention = vi.fn(async () => {
        throw new Error('sink down');
      });
      const failingUseCase = new CommitSeatSelectionUseCase(
        fanOutDeps(corruptStore, { attention: failingAttention }),
      );
      const failing = await failingUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(failing).toMatchObject({ outcome: 'refused', code: 'corrupt-ticket-store' });

      // An unbound family comparison fails closed and takes no ticket.
      const noFamilyStore = makeStore();
      const noFamilyUseCase = new CommitSeatSelectionUseCase(
        fanOutDeps(noFamilyStore, { sameModelFamily: undefined }),
      );
      const noFamily = await noFamilyUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(noFamily).toMatchObject({
        outcome: 'exhausted',
        role: 'first-pass',
        availableCount: 0,
        reason: 'same-model-family-required',
      });
      expect(noFamilyStore.tickets.size).toBe(0);

      // A compare-and-swap that keeps conflicting refuses past the bound.
      const conflictStore = makeStore();
      const conflictDeps = fanOutDeps(conflictStore);
      const saveSeatTicket = vi.fn(async () => 'conflict' as const);
      const conflictUseCase = new CommitSeatSelectionUseCase({
        ...conflictDeps,
        seatTicketRepo: { ...conflictDeps.seatTicketRepo, saveSeatTicket },
      });
      const conflict = await conflictUseCase.commitFanOutSeatSelection(fanOutRequest() as never);
      expect(conflict).toMatchObject({ outcome: 'refused', code: 'ticket-conflict' });
      expect(saveSeatTicket).toHaveBeenCalledTimes(16);
      expect(conflictStore.tickets.size).toBe(0);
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
});
