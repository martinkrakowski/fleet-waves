/**
 * CB17: free seats see public repositories only. A project whose profile does not say
 * `allowFreeSeats: true` never gets a seat the catalogue declares free: not on a first pass, not in
 * rotation, not in a fix round. A project that allows them still rotates through them. Every store is
 * an in-memory fake.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  AttemptRecord,
  SeatTicketRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import {
  FREE_SEATS_NOT_ALLOWED_REASON,
  freeSeatIdsFromCatalog,
  selectSeat,
} from '../../../domain/seat-selection.js';
import type { SeatPlanFromCatalogResult } from '../../../domain/seat-selection.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { SeatCatalogPort, SeatCatalogRead } from '../../ports/out/SeatCatalogPort.out-port.js';
import type { ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import { CommitSeatSelectionUseCase } from '../CommitSeatSelectionUseCase.use-case.js';
import type { CommitSeatSelectionDependencies } from '../CommitSeatSelectionUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import { freeSeatBarResolver, freeSeatsBarredFor } from '../free-seat-eligibility.js';

const NOW = '2026-12-14T10:00:00.000Z';
const PROJECT = 'project-private-1';
const WORK_ORDER_ID = 'wo-free-1';
const COMMIT_A = 'a'.repeat(40);

/** free-1, paid-1, free-2, plan-1: two free seats between two that are not. */
const CATALOG_SEATS = [
  { id: 'free-1', tool: 'opencode', model: 'model-free-1', health: 'healthy', costClass: 'free' },
  { id: 'paid-1', tool: 'opencode', model: 'model-paid-1', health: 'healthy', costClass: 'paid' },
  { id: 'free-2', tool: 'opencode', model: 'model-free-2', health: 'healthy', costClass: 'free' },
  { id: 'plan-1', tool: 'opencode', model: 'model-plan-1', health: 'healthy', costClass: 'plan-quota' },
  { id: 'review-1', tool: 'review-cli', model: 'review-x', health: 'healthy', costClass: 'paid' },
];

const MIXED_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'free-1', model: 'model-free-1', tool: 'opencode' },
    { id: 'paid-1', model: 'model-paid-1', tool: 'opencode' },
    { id: 'free-2', model: 'model-free-2', tool: 'opencode' },
    { id: 'plan-1', model: 'model-plan-1', tool: 'opencode' },
  ],
  fix: [
    { id: 'free-1', model: 'model-free-1', tool: 'opencode' },
    { id: 'paid-1', model: 'model-paid-1', tool: 'opencode' },
    { id: 'free-2', model: 'model-free-2', tool: 'opencode' },
  ],
  review: [{ id: 'review-1', model: 'review-x', tool: 'review-cli' }],
};

const ALL_FREE_PLAN = {
  ...MIXED_PLAN,
  'first-pass': [
    { id: 'free-1', model: 'model-free-1', tool: 'opencode' },
    { id: 'free-2', model: 'model-free-2', tool: 'opencode' },
  ],
  fix: [{ id: 'free-1', model: 'model-free-1', tool: 'opencode' }],
};

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT,
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  ownedPaths: [],
  policyRevision: 'policy-1',
  prerequisiteWorkOrderIds: [],
  state: 'implementing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function profile(allowFreeSeats: boolean | undefined): ProjectProfileView {
  return {
    projectId: PROJECT,
    status: 'active',
    repository: 'example/repo',
    clones: {},
    gateProcedures: [],
    revision: 1,
    ...(allowFreeSeats === undefined ? {} : { allowFreeSeats }),
  };
}

function profileRead(answer: ProjectProfileView | null | 'throws') {
  return {
    readProjectProfile: async () => {
      if (answer === 'throws') {
        throw new Error('profile store unreadable');
      }
      return answer;
    },
  };
}

describe('seat selection skips ineligible seats (domain)', () => {
  const plan = SeatPlan.create(MIXED_PLAN).value!;

  it('a first-pass cursor walk never lands on a barred seat', () => {
    const picked = selectSeat({ plan, role: 'first-pass', history: [], ineligibleSeatIds: ['free-1', 'free-2'] });
    expect(picked).toMatchObject({ ok: true, seatIndex: 1 });
  });

  it('rotation never lands on a barred seat for any ticket', () => {
    const landed = new Set<string>();
    for (let ticket = 0; ticket < 12; ticket += 1) {
      const picked = selectSeat({
        plan,
        role: 'first-pass',
        history: [],
        rotationStart: ticket,
        ineligibleSeatIds: ['free-1', 'free-2'],
      });
      expect(picked.ok).toBe(true);
      if (picked.ok) {
        landed.add(picked.seat.id);
      }
    }
    expect([...landed].sort()).toEqual(['paid-1', 'plan-1']);
  });

  it('a fix round never lands on a barred seat', () => {
    const picked = selectSeat({ plan, role: 'fix', history: [], ineligibleSeatIds: ['free-1', 'free-2'] });
    expect(picked).toMatchObject({ ok: true, seat: { id: 'paid-1' } });
  });

  it('with nothing barred the free seats still rotate', () => {
    const landed = new Set<string>();
    for (let ticket = 0; ticket < 4; ticket += 1) {
      const picked = selectSeat({ plan, role: 'first-pass', history: [], rotationStart: ticket });
      if (picked.ok) {
        landed.add(picked.seat.id);
      }
    }
    expect([...landed].sort()).toEqual(['free-1', 'free-2', 'paid-1', 'plan-1']);
  });

  it('a chain made only of barred seats is the fixed reason, never the seats text', () => {
    const allFree = SeatPlan.create(ALL_FREE_PLAN).value!;
    expect(
      selectSeat({ plan: allFree, role: 'first-pass', history: [], ineligibleSeatIds: ['free-1', 'free-2'] }),
    ).toEqual({ ok: false, reason: FREE_SEATS_NOT_ALLOWED_REASON });
    expect(
      selectSeat({
        plan: allFree,
        role: 'first-pass',
        history: [],
        rotationStart: 3,
        ineligibleSeatIds: ['free-1', 'free-2'],
      }),
    ).toEqual({ ok: false, reason: FREE_SEATS_NOT_ALLOWED_REASON });
  });

  it('reads the free seats of a catalogue; a seat with no declared cost class is not free', () => {
    expect(freeSeatIdsFromCatalog({ seats: CATALOG_SEATS })).toEqual(['free-1', 'free-2']);
    expect(freeSeatIdsFromCatalog({ seats: [{ id: 'v1', tool: 'opencode', model: 'm' }] })).toEqual([]);
    expect(freeSeatIdsFromCatalog(null)).toEqual([]);
    expect(freeSeatIdsFromCatalog({ seats: 'not-a-list' })).toEqual([]);
  });
});

describe('freeSeatsBarredFor', () => {
  const free = ['free-1', 'free-2'];

  it.each([
    ['allowFreeSeats true', profileRead(profile(true)), []],
    ['allowFreeSeats false', profileRead(profile(false)), free],
    ['a profile that never declared it', profileRead(profile(undefined)), free],
    ['an unknown project', profileRead(null), free],
  ])('%s', async (_name, reader, expected) => {
    expect(await freeSeatsBarredFor({ profileRead: reader, projectId: PROJECT, freeSeatIds: free })).toEqual({
      ok: true,
      ineligibleSeatIds: expected,
    });
  });

  it('an unwired profile read bars the free seats; an unreadable one is a refusal; no free seats reads nothing', async () => {
    expect(await freeSeatsBarredFor({ profileRead: undefined, projectId: PROJECT, freeSeatIds: free })).toEqual({
      ok: true,
      ineligibleSeatIds: free,
    });
    expect(await freeSeatsBarredFor({ profileRead: profileRead('throws'), projectId: PROJECT, freeSeatIds: free })).toEqual({
      ok: false,
    });
    expect(await freeSeatsBarredFor({ profileRead: profileRead('throws'), projectId: PROJECT, freeSeatIds: [] })).toEqual({
      ok: true,
      ineligibleSeatIds: [],
    });
  });
});

describe('freeSeatBarResolver', () => {
  const seatCatalog = { readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats: CATALOG_SEATS } }) as SeatCatalogRead };
  const workOrderRepo = { findWorkOrderById: async (id: string) => (id === WORK_ORDER_ID ? WORK_ORDER : null) };

  it('bars the free seats unless the project allows them, and bars them when anything cannot be read', async () => {
    const bar = (reader: Parameters<typeof freeSeatBarResolver>[0]['profileRead']) =>
      freeSeatBarResolver({ workOrderRepo, profileRead: reader, seatCatalog });
    expect(await bar(profileRead(profile(true)))(WORK_ORDER_ID)).toEqual([]);
    expect(await bar(profileRead(profile(false)))(WORK_ORDER_ID)).toEqual(['free-1', 'free-2']);
    expect(await bar(profileRead('throws'))(WORK_ORDER_ID)).toEqual(['free-1', 'free-2']);
    expect(await bar(profileRead(profile(true)))('wo-missing')).toEqual(['free-1', 'free-2']);
    expect(await bar(undefined)(WORK_ORDER_ID)).toEqual(['free-1', 'free-2']);
  });

  it('declares nothing barred when the catalogue has no free seat', async () => {
    const paidOnly = {
      readSeatCatalog: () =>
        ({ outcome: 'ok', catalog: { seats: CATALOG_SEATS.filter((seat) => seat.costClass !== 'free') } }) as SeatCatalogRead,
    };
    const resolver = freeSeatBarResolver({ workOrderRepo, profileRead: profileRead(profile(false)), seatCatalog: paidOnly });
    expect(await resolver(WORK_ORDER_ID)).toEqual([]);
  });
});

describe('CommitSeatSelectionUseCase and free seats', () => {
  function makeCommit(options: {
    readonly plan: unknown;
    readonly profile: CommitSeatSelectionDependencies['profileRead'];
    readonly attempts?: AttemptRecord[];
    readonly rotate?: readonly ('first-pass' | 'fix')[];
  }) {
    const tickets = new Map<string, SeatTicketRecord>();
    const deps = {
      seatCatalog: {
        readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats: CATALOG_SEATS } }) as SeatCatalogRead,
        readSeatPlan: () => ({ plan: options.plan }) as SeatPlanFromCatalogResult,
      } as SeatCatalogPort,
      workOrderRepo: {
        findWorkOrderById: async (id: string) => (id === WORK_ORDER_ID ? WORK_ORDER : null),
        listWorkOrdersByProject: async () => [WORK_ORDER],
        saveWorkOrder: vi.fn(),
      },
      attemptRepo: {
        listAttemptsByWorkOrder: async () => options.attempts ?? [],
        listAllAttempts: async () => options.attempts ?? [],
        saveAttempt: vi.fn(),
      },
      seatTicketRepo: {
        findSeatTicket: async (projectId: string, role: string) => tickets.get(projectId + '/' + role) ?? null,
        listSeatTickets: async () => [...tickets.values()],
        saveSeatTicket: vi.fn(async (record: SeatTicketRecord) => {
          tickets.set(record.projectId + '/' + record.role, record);
          return 'saved' as const;
        }),
      },
      seatObservationRepo: { listSeatObservations: async () => [], appendSeatObservation: vi.fn() },
      nowIso: () => NOW,
      seatsPolicy: { rotate: options.rotate ?? ['first-pass'], cooldownMinutes: 60, observationCooldownMinutes: 0 },
      ...(options.profile !== undefined ? { profileRead: options.profile } : {}),
    };
    const useCase = new CommitSeatSelectionUseCase(deps as unknown as CommitSeatSelectionDependencies);
    savedTickets.set(useCase, deps.seatTicketRepo.saveSeatTicket);
    return useCase;
  }

  const savedTickets = new WeakMap<object, ReturnType<typeof vi.fn>>();
  const ticketsOf = (useCase: object): number => savedTickets.get(useCase)!.mock.calls.length;

  async function pickSeats(useCase: CommitSeatSelectionUseCase, role: 'first-pass' | 'fix', count: number) {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const result = await useCase.commitSeatSelection({ projectId: PROJECT, role, workOrderId: WORK_ORDER_ID } as never);
      if (result.outcome !== 'selected') {
        throw new Error('not selected: ' + JSON.stringify(result));
      }
      ids.push(result.seat.id);
    }
    return ids;
  }

  it.each([
    ['allowFreeSeats false', profileRead(profile(false))],
    ['a profile with no declaration', profileRead(profile(undefined))],
    ['no profile read wired', undefined],
  ])('a private project (%s) never gets a free seat in first-pass rotation', async (_name, reader) => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: reader });
    const ids = await pickSeats(useCase, 'first-pass', 8);
    expect(new Set(ids)).toEqual(new Set(['paid-1', 'plan-1']));
  });

  it('a private project never gets a free seat on a fixed (rotation off) first pass', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead(profile(false)), rotate: [] });
    expect(await pickSeats(useCase, 'first-pass', 1)).toEqual(['paid-1']);
  });

  it('a private project never gets a free seat in a fix round', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead(profile(false)), rotate: ['fix'] });
    const ids = await pickSeats(useCase, 'fix', 6);
    expect(new Set(ids)).toEqual(new Set(['paid-1']));
  });

  it('a public project that allows free seats still rotates through them', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead(profile(true)) });
    const ids = await pickSeats(useCase, 'first-pass', 4);
    expect(new Set(ids)).toEqual(new Set(['free-1', 'paid-1', 'free-2', 'plan-1']));
  });

  it('an all-free chain for a private project is refused with the fixed reason', async () => {
    const useCase = makeCommit({ plan: ALL_FREE_PLAN, profile: profileRead(profile(false)) });
    const result = await useCase.commitSeatSelection({
      projectId: PROJECT,
      role: 'first-pass',
      workOrderId: WORK_ORDER_ID,
    } as never);
    expect(result).toMatchObject({ outcome: 'refused', code: 'free-seats-not-allowed', reason: FREE_SEATS_NOT_ALLOWED_REASON });
  });

  it('a refused start takes no rotation ticket: an all-free chain for a private project refuses before the swap (CB17)', async () => {
    const useCase = makeCommit({ plan: ALL_FREE_PLAN, profile: profileRead(profile(false)) });
    const result = await useCase.commitSeatSelection({
      projectId: PROJECT,
      role: 'first-pass',
      workOrderId: WORK_ORDER_ID,
    } as never);
    expect(result).toMatchObject({ outcome: 'refused', code: 'free-seats-not-allowed' });
    expect(ticketsOf(useCase)).toBe(0);
  });

  it('a request seat plan must name catalogue seats: an invented seat or a free model under a paid id is refused', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead(profile(false)) });
    const invented = {
      ...MIXED_PLAN,
      'first-pass': [{ id: 'mine', model: 'model-free-1', tool: 'opencode' }],
    };
    const disguised = {
      ...MIXED_PLAN,
      'first-pass': [{ id: 'paid-1', model: 'model-free-1', tool: 'opencode' }],
    };
    for (const seatPlan of [invented, disguised]) {
      const result = await useCase.commitSeatSelection({
        projectId: PROJECT,
        role: 'first-pass',
        workOrderId: WORK_ORDER_ID,
        seatPlan,
      } as never);
      expect(result).toMatchObject({ outcome: 'refused', code: 'no-seat-plan' });
    }
    expect(ticketsOf(useCase)).toBe(0);
  });

  it('an unreadable profile refuses the selection', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead('throws') });
    const result = await useCase.commitSeatSelection({
      projectId: PROJECT,
      role: 'first-pass',
      workOrderId: WORK_ORDER_ID,
    } as never);
    expect(result.outcome).toBe('refused');
  });

  it('a review selection is not affected by the project flag', async () => {
    const useCase = makeCommit({ plan: MIXED_PLAN, profile: profileRead(profile(false)) });
    const result = await useCase.commitSeatSelection({
      projectId: PROJECT,
      role: 'review',
      kind: 'code-review',
      workOrderId: WORK_ORDER_ID,
    } as never);
    expect(result.outcome === 'selected' || result.outcome === 'exhausted').toBe(true);
  });
});

describe('PrepareFixAttemptUseCase and free seats', () => {
  const planJson = SeatPlan.create(MIXED_PLAN).value!.toJSON();
  const allFreeJson = SeatPlan.create(ALL_FREE_PLAN).value!.toJSON();
  const fpSelection = {
    role: 'first-pass',
    seatIndex: 3,
    seatId: 'plan-1',
    model: 'model-plan-1',
    tool: 'opencode',
    variant: null,
    agent: null,
  } as const;

  function prior(seatPlan: unknown, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return {
      id: 'attempt-1',
      workOrderId: WORK_ORDER_ID,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/lanes/attempt-1',
      baseCommit: 'abc123',
      state: 'collected',
      outcome: 'done',
      briefDigest: 'digest-1',
      briefPackagePath: '.lane/brief.md',
      sessionId: 'session-1',
      completionReceipt: null,
      artifacts: null,
      stopReason: 'gate-failed',
      seatPlan,
      seatSelection: fpSelection,
      createdAtIso: '2026-12-14T08:00:00.000Z',
      updatedAtIso: '2026-12-14T08:00:00.000Z',
      ...overrides,
    } as AttemptRecord;
  }

  async function prepare(seatPlan: unknown, bar: readonly string[] | undefined, extra: Record<string, unknown> = {}) {
    const attempts = new Map<string, AttemptRecord>([['attempt-1', prior(seatPlan)]]);
    const attemptRepo = {
      async saveAttempt(record: AttemptRecord) {
        attempts.set(record.id, record);
      },
      async findAttemptById(id: string) {
        return attempts.get(id) ?? null;
      },
      async listAttemptsByWorkOrder(id: string) {
        return [...attempts.values()].filter((attempt) => attempt.workOrderId === id);
      },
      async listAllAttempts() {
        return [...attempts.values()];
      },
    };
    const useCase = new PrepareFixAttemptUseCase({
      attemptRepo,
      ...(bar !== undefined ? { freeSeatBar: async () => bar } : {}),
    });
    return useCase.prepareFixAttempt({
      fixAttemptId: 'attempt-fix-1',
      workOrderId: WORK_ORDER_ID,
      priorAttemptId: 'attempt-1',
      worktreePath: '/lanes/attempt-1',
      baseCommit: 'abc123',
      numberedFixes: ['1. Address the review finding'],
      nowIso: '2026-12-14T10:00:00.000Z',
      ...extra,
    });
  }

  it('a private project skips the free fix seat and takes the next one', async () => {
    const result = await prepare(planJson, ['free-1', 'free-2']);
    expect(result.outcome).toBe('prepared');
    expect(result.outcome === 'prepared' && result.attempt.seatSelection?.seatId).toBe('paid-1');
  });

  it('a public project keeps the first fix seat, free or not', async () => {
    const result = await prepare(planJson, []);
    expect(result.outcome === 'prepared' && result.attempt.seatSelection?.seatId).toBe('free-1');
  });

  it('an all-free fix chain for a private project is refused with the fixed reason', async () => {
    const result = await prepare(allFreeJson, ['free-1', 'free-2']);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'No fix seat available: ' + FREE_SEATS_NOT_ALLOWED_REASON,
    });
  });

  it('an escalation round on a free seat is refused for a private project and allowed for a public one', async () => {
    const refused = await prepare(planJson, ['free-1', 'free-2'], { escalationSeatId: 'free-2' });
    expect(refused).toEqual({
      outcome: 'refused',
      reason: 'No fix seat available: ' + FREE_SEATS_NOT_ALLOWED_REASON,
    });
    const allowed = await prepare(planJson, [], { escalationSeatId: 'free-2' });
    expect(allowed.outcome).toBe('prepared');
  });
});
