/**
 * Unit tests for SR4a2: `PreviewSeatSelectionUseCase` over the shared
 * `gatherSeatSelectionFacts`. The preview is read-only: every store here is
 * an in-memory fake whose write methods are spies, and the write test asserts
 * zero calls and byte-identical state. Rotation, cooling, busy (D6), review
 * pinning (D10 / one retry / RM2), pre-merge re-checks (PMR1), billing
 * (D17) and every typed refusal are covered. No runner, no subprocess, no
 * network, no console output.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  AttemptRecord,
  CapacityReservationRecord,
  CollectedAttemptArtifacts,
  SeatObservationRecord,
  SeatTicketRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { SeatPlanSeat } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { SeatCatalogPort, SeatCatalogRead } from '../../ports/out/SeatCatalogPort.out-port.js';
import type {
  PreviewSeatSelectionRequest,
  PreviewSeatSelectionResult,
} from '../../ports/in/PreviewSeatSelectionPort.in-port.js';
import type { SeatPlanFromCatalogResult } from '../../../domain/seat-selection.js';
import type { PreviewSeatSelectionDependencies } from '../PreviewSeatSelectionUseCase.use-case.js';
import { PreviewSeatSelectionUseCase } from '../PreviewSeatSelectionUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const EARLIER = '2026-10-27T09:59:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const COMMIT_A = 'a'.repeat(40);
const HEAD12_A = 'a'.repeat(12);
const COMMIT_B = 'b'.repeat(40);
const HEAD12_B = 'b'.repeat(12);
const PROJECT = 'project-example-1';
const WORK_ORDER_ID = 'wo-example-1';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-a', tool: 'opencode' },
    { id: 'fp-2', model: 'model-b', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-a', tool: 'agy' }],
  review: [
    { id: 'rv-1', model: 'review-x', tool: 'review-cli' },
    { id: 'rv-2', model: 'review-y', tool: 'review-cli' },
  ],
};

/**
 * A plan the value object rejects: an implementer seat without a runner tool.
 * `SeatPlan.create` refuses it, so it is a corrupt plan wherever it is read.
 */
const INVALID_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-a' }],
  fix: [{ id: 'fx-1', model: 'model-a', tool: 'agy' }],
  review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
};

/** A catalogue with one free seat: only then is the project profile read at all. */
const FREE_CATALOG_SEATS = [
  { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy', costClass: 'free' },
  { id: 'rv-1', tool: 'review-cli', model: 'review-x', health: 'healthy' },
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

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT_A,
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-example',
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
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
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** A collected attempt whose head is `headCommit`. */
function collectedAttempt(headCommit: string = COMMIT_A, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  const artifacts: CollectedAttemptArtifacts = {
    headCommit,
    commitsSinceBase: [headCommit],
    collectedArtifactPaths: [],
    notes: 'present',
  };
  return attemptFixture({ ...overrides, artifacts });
}

function reviewKey(
  step: 'brief-check' | 'code-review' | 'pre-merge',
  seatIndex: number,
  head12: string,
  retry: number | null = null,
  round = 0,
): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step,
    seatIndex,
    attemptOrdinal: null,
    head12,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

function entryMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

function journalIntent(
  mint: () => string,
  key: string,
  mintedId: string | null = null,
  recordedAtIso: string = NOW,
): LaneRunJournalEntryRecord {
  return laneRunIntentEntry(mint(), RUN_ID, key, mintedId, recordedAtIso);
}

function journalResult(
  mint: () => string,
  key: string,
  reasonCode: LaneRunResultReasonCode,
  recordedAtIso: string = NOW,
): LaneRunJournalEntryRecord {
  return laneRunResultEntry(mint(), RUN_ID, key, 'completed', reasonCode, recordedAtIso);
}

// ---------------------------------------------------------------------------
// The in-memory stores: reads serve the maps, writes are spies that record.
// ---------------------------------------------------------------------------

interface Store {
  readonly workOrders: Map<string, WorkOrderRecord>;
  readonly attempts: AttemptRecord[];
  readonly tickets: Map<string, SeatTicketRecord>;
  readonly observations: SeatObservationRecord[];
  readonly reservations: CapacityReservationRecord[];
  readonly journal: Map<string, LaneRunJournalEntryRecord[]>;
  readonly writes: {
    readonly saveWorkOrder: ReturnType<typeof vi.fn>;
    readonly saveAttempt: ReturnType<typeof vi.fn>;
    readonly saveSeatTicket: ReturnType<typeof vi.fn>;
    readonly appendSeatObservation: ReturnType<typeof vi.fn>;
    readonly appendJournalEntry: ReturnType<typeof vi.fn>;
  };
}

function makeStore(): Store {
  const writes = {
    saveWorkOrder: vi.fn(),
    saveAttempt: vi.fn(),
    saveSeatTicket: vi.fn(),
    appendSeatObservation: vi.fn(),
    appendJournalEntry: vi.fn(),
  };
  return {
    workOrders: new Map([[WORK_ORDER_ID, WORK_ORDER]]),
    attempts: [],
    tickets: new Map(),
    observations: [],
    reservations: [],
    journal: new Map(),
    writes,
  };
}

function ticketKey(projectId: string, role: string): string {
  return projectId + '/' + role;
}

function depsOf(
  store: Store,
  overrides: Partial<PreviewSeatSelectionDependencies> & {
    catalog?: { seats?: unknown; planAnswer?: () => SeatPlanFromCatalogResult };
  } = {},
): PreviewSeatSelectionDependencies {
  const catalogSeats = overrides.catalog?.seats ?? [
    { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy' },
    { id: 'fp-2', tool: 'opencode', model: 'model-b', health: 'healthy' },
    { id: 'fx-1', tool: 'agy', model: 'model-a', health: 'healthy' },
    { id: 'rv-1', tool: 'review-cli', model: 'review-x', health: 'healthy' },
    { id: 'rv-2', tool: 'review-cli', model: 'review-y', health: 'healthy' },
  ];
  const seatCatalog: SeatCatalogPort = {
    readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats: catalogSeats } }) as SeatCatalogRead,
    readSeatPlan: overrides.catalog?.planAnswer ?? (() => ({ plan: SEAT_PLAN }) as SeatPlanFromCatalogResult),
  };
  const deps = {
    seatCatalog,
    workOrderRepo: {
      findWorkOrderById: async (id: string) => store.workOrders.get(id) ?? null,
      listWorkOrdersByProject: async (projectId?: string) =>
        [...store.workOrders.values()].filter((order) => order.projectId === projectId),
      saveWorkOrder: store.writes.saveWorkOrder,
    },
    attemptRepo: {
      listAttemptsByWorkOrder: async (workOrderId: string) =>
        store.attempts.filter((attempt) => attempt.workOrderId === workOrderId),
      listAllAttempts: async () => [...store.attempts],
      saveAttempt: store.writes.saveAttempt,
    },
    seatTicketRepo: {
      findSeatTicket: async (projectId: string, role: string) =>
        store.tickets.get(ticketKey(projectId, role)) ?? null,
      listSeatTickets: async () => [...store.tickets.values()],
      saveSeatTicket: store.writes.saveSeatTicket,
    },
    seatObservationRepo: {
      listSeatObservations: async () => [...store.observations],
      appendSeatObservation: store.writes.appendSeatObservation,
    },
    executionJournal: {
      listActiveReservations: async () => [...store.reservations],
      appendJournalEntry: store.writes.appendJournalEntry,
    },
    hosts: [] as readonly { name: string; kind: 'opencode' | 'agy'; maxLanes?: number }[],
    nowIso: () => NOW,
  };
  return { ...deps, ...overrides } as unknown as PreviewSeatSelectionDependencies;
}

/** The default request: the project's first-pass seat, right now. */
function previewRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { projectId: PROJECT, role: 'first-pass', nowIso: NOW, ...overrides };
}

function snapshotOf(store: Store): string {
  return JSON.stringify({
    workOrders: [...store.workOrders.entries()],
    attempts: store.attempts,
    tickets: [...store.tickets.entries()],
    observations: store.observations,
    reservations: store.reservations,
    journal: [...store.journal.entries()],
  });
}

/** The write counters of a store: the preview must leave every one of them at zero. */
function expectNoWrites(store: Store): void {
  expect(store.writes.saveWorkOrder).not.toHaveBeenCalled();
  expect(store.writes.saveAttempt).not.toHaveBeenCalled();
  expect(store.writes.saveSeatTicket).not.toHaveBeenCalled();
  expect(store.writes.appendSeatObservation).not.toHaveBeenCalled();
  expect(store.writes.appendJournalEntry).not.toHaveBeenCalled();
}

/** A refusal with the exact preview result shape, including no unexpected fields. */
function expectRefusedPreview(
  result: PreviewSeatSelectionResult,
  reason: string,
  input: PreviewSeatSelectionRequest,
): void {
  expect(result).toEqual({
    outcome: 'refused',
    reason,
    asOfIso: NOW,
    input,
    seat: null,
    fallbackChain: [],
    skipped: [],
    ticket: null,
    busyUnknown: false,
    startingSeatLine: null,
  });
}

describe('PreviewSeatSelectionUseCase', () => {
  describe('request validation', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a string', 'preview'],
      ['a number', 5],
      ['an array', []],
      ['an unknown key', { projectId: PROJECT, role: 'first-pass', extra: true }],
      ['an empty projectId', { projectId: '', role: 'first-pass' }],
      ['a dot projectId', { projectId: '.', role: 'first-pass' }],
      ['a dot-dot projectId', { projectId: '..', role: 'first-pass' }],
      ['an unknown role', { projectId: PROJECT, role: 'reviewer' }],
      ['a negative round', { projectId: PROJECT, role: 'review', round: -1 }],
      ['a fractional round', { projectId: PROJECT, role: 'review', round: 1.5 }],
      ['an unknown kind', { projectId: PROJECT, role: 'review', kind: 'peer' }],
      ['a kind on an implementer role', { projectId: PROJECT, role: 'first-pass', kind: 'code-review' }],
      ['an unparseable nowIso', { projectId: PROJECT, role: 'first-pass', nowIso: 'not-a-time' }],
    ])('%s is the refused invalid-request answer, never a throw', async (_name, input) => {
      const useCase = new PreviewSeatSelectionUseCase(depsOf(makeStore()));
      const result = await useCase.execute(input);
      expect(result).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
    });

    it('an unwired use case answers not-wired for a valid request and invalid-request otherwise', async () => {
      const useCase = new PreviewSeatSelectionUseCase();
      const unwired = await useCase.execute(previewRequest());
      expect(unwired).toMatchObject({ outcome: 'refused', reason: 'not-wired' });
      const garbage = await useCase.execute('nope');
      expect(garbage).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
    });
  });

  describe('catalogue and work order refusals', () => {
    it('an absent catalogue is refused with the port reason', async () => {
      const store = makeStore();
      const deps = depsOf(store, {
        catalog: {
          planAnswer: () => ({ plan: SEAT_PLAN }),
        },
        seatCatalog: {
          readSeatCatalog: () => ({ outcome: 'absent', reason: 'no catalogue' }),
          readSeatPlan: () => ({ plan: SEAT_PLAN }),
        },
      });
      await expect(new PreviewSeatSelectionUseCase(deps).execute(previewRequest())).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'no catalogue',
      });
    });

    it('an unreadable catalogue and an unbuildable plan are refused, never guessed', async () => {
      const store = makeStore();
      const unreadable = new PreviewSeatSelectionUseCase(
        depsOf(store, {
          seatCatalog: {
            readSeatCatalog: () => ({ outcome: 'unknown', reason: 'unreadable catalogue' }),
            readSeatPlan: () => ({ plan: SEAT_PLAN }),
          },
        }),
      );
      await expect(unreadable.execute(previewRequest())).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'unreadable catalogue',
      });

      const unbuildable = new PreviewSeatSelectionUseCase(
        depsOf(store, {
          catalog: { planAnswer: () => ({ reason: 'The installation has no implementer chain to build a seat plan from' }) },
        }),
      );
      await expect(unbuildable.execute(previewRequest())).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'The installation has no implementer chain to build a seat plan from',
      });
    });

    it('an unknown work order, and one of another project, are refused work-order-not-found', async () => {
      const store = makeStore();
      const other = { ...WORK_ORDER, id: 'wo-other-1', projectId: 'project-other-1' };
      store.workOrders.set('wo-other-1', other);
      const useCase = new PreviewSeatSelectionUseCase(depsOf(store));
      await expect(
        useCase.execute(previewRequest({ workOrderId: 'wo-missing' })),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'work-order-not-found' });
      await expect(
        useCase.execute(previewRequest({ workOrderId: 'wo-other-1' })),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'work-order-not-found' });
    });

    it.each([
      ['findWorkOrderById', (deps: PreviewSeatSelectionDependencies) => {
        deps.workOrderRepo!.findWorkOrderById = async () => {
          throw new Error('unreadable');
        };
      }],
      ['listWorkOrdersByProject', (deps: PreviewSeatSelectionDependencies) => {
        deps.workOrderRepo!.listWorkOrdersByProject = async () => {
          throw new Error('unreadable');
        };
      }],
      ['listAttemptsByWorkOrder', (deps: PreviewSeatSelectionDependencies) => {
        deps.attemptRepo!.listAttemptsByWorkOrder = async () => {
          throw new Error('unreadable');
        };
      }],
      ['listAllAttempts', (deps: PreviewSeatSelectionDependencies) => {
        deps.attemptRepo!.listAllAttempts = async () => {
          throw new Error('unreadable');
        };
      }],
      ['findSeatTicket', (deps: PreviewSeatSelectionDependencies) => {
        deps.seatTicketRepo!.findSeatTicket = async () => {
          throw new Error('unreadable');
        };
      }],
      ['listSeatObservations', (deps: PreviewSeatSelectionDependencies) => {
        deps.seatObservationRepo!.listSeatObservations = async () => {
          throw new Error('unreadable');
        };
      }],
    ])('a %s read that throws is refused store-unreadable', async (_name, breakStore) => {
      const store = makeStore();
      store.attempts.push(collectedAttempt());
      const deps = depsOf(store);
      breakStore(deps);
      await expect(
        new PreviewSeatSelectionUseCase(deps).execute(previewRequest({ workOrderId: WORK_ORDER_ID })),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'store-unreadable' });
    });

    it('a preview without a seat catalogue dependency is refused seat-catalog-not-wired', async () => {
      const store = makeStore();
      const deps = depsOf(store);
      delete (deps as { seatCatalog?: unknown }).seatCatalog;
      const result = await new PreviewSeatSelectionUseCase(deps).execute(previewRequest());
      expectRefusedPreview(result, 'seat-catalog-not-wired', {
        projectId: PROJECT,
        role: 'first-pass',
        nowIso: NOW,
      });
      expectNoWrites(store);
    });

    it('an invalid frozen or catalogue plan is refused seat-plan-invalid', async () => {
      // The value object itself rejects the fixture: nothing stubs the factory.
      expect(SeatPlan.create(INVALID_SEAT_PLAN).success).toBe(false);

      // The lane attempt's frozen plan.
      const frozen = makeStore();
      frozen.attempts.push(attemptFixture({ seatPlan: INVALID_SEAT_PLAN }));
      const frozenResult = await new PreviewSeatSelectionUseCase(depsOf(frozen)).execute(
        previewRequest({ workOrderId: WORK_ORDER_ID }),
      );
      expectRefusedPreview(frozenResult, 'seat-plan-invalid', {
        projectId: PROJECT,
        role: 'first-pass',
        workOrderId: WORK_ORDER_ID,
        nowIso: NOW,
      });
      expectNoWrites(frozen);

      // The catalogue's own plan.
      const catalog = makeStore();
      const catalogResult = await new PreviewSeatSelectionUseCase(
        depsOf(catalog, { catalog: { planAnswer: () => ({ plan: INVALID_SEAT_PLAN }) } }),
      ).execute(previewRequest());
      expectRefusedPreview(catalogResult, 'seat-plan-invalid', {
        projectId: PROJECT,
        role: 'first-pass',
        nowIso: NOW,
      });
      expectNoWrites(catalog);
    });
  });

  describe('unreadable inputs and wiring gaps', () => {
    it('a request whose field getter throws is refused invalid-request, never a throw', async () => {
      const input = {
        get projectId(): string {
          throw new Error('hostile');
        },
        role: 'first-pass',
      };
      await expect(new PreviewSeatSelectionUseCase(depsOf(makeStore())).execute(input)).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    });

    it('an unreadable lane-run journal is refused store-unreadable, not answered from an empty journal', async () => {
      const store = makeStore();
      store.attempts.push(collectedAttempt());
      const deps = depsOf(store, {
        laneRunJournal: {
          listForRun: async () => {
            throw new Error('unreadable');
          },
        },
        runId: RUN_ID,
      });
      await expect(
        new PreviewSeatSelectionUseCase(deps).execute(previewRequest({ workOrderId: WORK_ORDER_ID })),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'store-unreadable' });
    });

    it('rotation enabled for the role with no ticket repository is refused store-unreadable', async () => {
      const deps = depsOf(makeStore(), { seatsPolicy: { rotate: ['first-pass'], cooldownMinutes: 0 } });
      delete (deps as { seatTicketRepo?: unknown }).seatTicketRepo;
      await expect(new PreviewSeatSelectionUseCase(deps).execute(previewRequest())).resolves.toMatchObject({
        outcome: 'refused',
        reason: 'store-unreadable',
      });
    });

    it('an unreadable project profile is refused project-profile-unreadable and a review role never reads it', async () => {
      const store = makeStore();
      const profileReads: string[] = [];
      const useCase = new PreviewSeatSelectionUseCase(
        depsOf(store, {
          catalog: { seats: FREE_CATALOG_SEATS },
          sameModelFamily: (left, right) => left === right,
          profileRead: {
            readProjectProfile: async (projectId: string) => {
              profileReads.push(projectId);
              throw new Error('profile store unreadable');
            },
          },
        }),
      );
      const result = await useCase.execute(previewRequest());
      expectRefusedPreview(result, 'project-profile-unreadable', {
        projectId: PROJECT,
        role: 'first-pass',
        nowIso: NOW,
      });
      expect(profileReads).toEqual([PROJECT]);

      // The branch is on the role: a review preview never reads the profile.
      await expect(
        useCase.execute(previewRequest({ role: 'review', kind: 'code-review' })),
      ).resolves.toMatchObject({ outcome: 'selected' });
      expect(profileReads).toEqual([PROJECT]);
      expectNoWrites(store);
    });

    it('a refused preview writes nothing', async () => {
      const store = makeStore();
      store.attempts.push(attemptFixture({ seatPlan: INVALID_SEAT_PLAN }));
      const before = snapshotOf(store);

      const withoutCatalog = depsOf(store);
      delete (withoutCatalog as { seatCatalog?: unknown }).seatCatalog;
      const withoutCatalogResult = await new PreviewSeatSelectionUseCase(withoutCatalog).execute(previewRequest());
      expectRefusedPreview(withoutCatalogResult, 'seat-catalog-not-wired', {
        projectId: PROJECT,
        role: 'first-pass',
        nowIso: NOW,
      });

      const invalidPlanResult = await new PreviewSeatSelectionUseCase(depsOf(store)).execute(
        previewRequest({ workOrderId: WORK_ORDER_ID }),
      );
      expectRefusedPreview(invalidPlanResult, 'seat-plan-invalid', {
        projectId: PROJECT,
        role: 'first-pass',
        workOrderId: WORK_ORDER_ID,
        nowIso: NOW,
      });

      const unreadableProfileResult = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          catalog: { seats: FREE_CATALOG_SEATS },
          profileRead: {
            readProjectProfile: async () => {
              throw new Error('profile store unreadable');
            },
          },
        }),
      ).execute(previewRequest());
      expectRefusedPreview(unreadableProfileResult, 'project-profile-unreadable', {
        projectId: PROJECT,
        role: 'first-pass',
        nowIso: NOW,
      });

      expectNoWrites(store);
      expect(snapshotOf(store)).toBe(before);
    });
  });

  describe('implementer selection, rotation and cooling', () => {
    it('selects the first in-rotation seat over the catalogue plan and names the starting seat line', async () => {
      const store = makeStore();
      const result = await new PreviewSeatSelectionUseCase(depsOf(store)).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'selected',
        seatIndex: 0,
        startingSeatLine: 'Starting seat: fp-1 (model-a on opencode)',
        fallbackChain: [expect.objectContaining({ id: 'fp-2' })],
        skipped: [],
        ticket: null,
        busyUnknown: false,
        asOfIso: NOW,
      });
      expect(result.outcome === 'selected' && result.seat).toEqual({
        id: 'fp-1',
        model: 'model-a',
        tool: 'opencode',
        variant: null,
        agent: null,
        billing: 'metered',
      });
    });

    it('a rotating role starts at the stored ticket when the lane has no earlier attempt', async () => {
      const store = makeStore();
      store.tickets.set(ticketKey(PROJECT, 'first-pass'), {
        version: 1,
        projectId: PROJECT,
        role: 'first-pass',
        ticket: 3,
        revision: 4,
        updatedAtIso: EARLIER,
      });
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatsPolicy: { rotate: ['first-pass'], cooldownMinutes: 0 } }),
      ).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'selected',
        seatIndex: 1,
        ticket: { read: 3, revision: 4, advisory: true },
      });
    });

    it('a role outside the rotation never applies the ticket', async () => {
      const store = makeStore();
      store.tickets.set(ticketKey(PROJECT, 'first-pass'), {
        version: 1,
        projectId: PROJECT,
        role: 'first-pass',
        ticket: 3,
        revision: 4,
        updatedAtIso: EARLIER,
      });
      const result = await new PreviewSeatSelectionUseCase(depsOf(store)).execute(previewRequest());
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 0, ticket: { read: 3, revision: 4, advisory: true } });
    });

    it('an unhealthy catalogue seat is skipped with its reason and never selected', async () => {
      const store = makeStore();
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          catalog: {
            seats: [
              { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy' },
              { id: 'fp-2', tool: 'opencode', model: 'model-b', health: 'unhealthy' },
            ],
          },
        }),
      ).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'selected',
        seatIndex: 0,
        skipped: [{ id: 'fp-2', reason: 'unhealthy' }],
      });
    });

    it('a model refusal cools the seat across lanes under cooldownMinutes', async () => {
      const store = makeStore();
      store.attempts.push(
        attemptFixture({
          id: 'attempt-cooling',
          stopReason: 'rate-limited',
          updatedAtIso: EARLIER,
        }),
      );
      const cooling = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatsPolicy: { cooldownMinutes: 60 } }),
      ).execute(previewRequest());
      expect(cooling).toMatchObject({
        outcome: 'selected',
        seatIndex: 1,
        skipped: [{ id: 'fp-1', reason: 'cooling', until: '2026-10-27T10:59:00.000Z' }],
      });

      const off = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatsPolicy: { cooldownMinutes: 0 } }),
      ).execute(previewRequest());
      expect(off).toMatchObject({ outcome: 'selected', seatIndex: 0, skipped: [] });
    });

    it('an opted-in observation cools its seat once, named cooling-observed with the observation id', async () => {
      const store = makeStore();
      store.observations.push({
        version: 1,
        observationId: 'obs-1',
        seatId: 'fp-1',
        outcome: 'rate-limited',
        observedAtIso: EARLIER,
        subject: { attemptId: 'attempt-example-1' },
        via: 'cli',
      });
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatsPolicy: { cooldownMinutes: 0, observationCooldownMinutes: 30 } }),
      ).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'selected',
        seatIndex: 1,
        skipped: [{ id: 'fp-1', reason: 'cooling-observed', observationId: 'obs-1' }],
      });
    });

    it('the lane plan wins over the catalogue plan and history advances the seat', async () => {
      const store = makeStore();
      store.attempts.push(collectedAttempt(COMMIT_A, { seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-a', tool: 'opencode', variant: null, agent: null } }));
      const result = await new PreviewSeatSelectionUseCase(depsOf(store)).execute(
        previewRequest({ workOrderId: WORK_ORDER_ID }),
      );
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1 });
      expect(result.outcome === 'selected' && result.seat.id).toBe('fp-2');
    });
  });

  describe('busy capacity (D6)', () => {
    it('a seat whose every host is at maxLanes is busy and skipped, never waited for', async () => {
      const store = makeStore();
      store.reservations.push({
        schemaVersion: 1,
        id: 'res-1',
        attemptId: 'attempt-example-1',
        hostId: 'h1',
        slotIndex: 0,
        held: true,
        seatTool: 'opencode',
        hostName: 'h1',
        hostKind: 'opencode',
        reservedAtIso: EARLIER,
        releasedAtIso: null,
      });
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { hosts: [{ name: 'h1', kind: 'opencode', maxLanes: 1 }] }),
      ).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'exhausted',
        busyUnknown: false,
        skipped: [
          { id: 'fp-1', reason: 'busy' },
          { id: 'fp-2', reason: 'busy' },
        ],
      });
    });

    it('a seat below maxLanes is not busy', async () => {
      const store = makeStore();
      store.reservations.push({
        schemaVersion: 1,
        id: 'res-1',
        attemptId: 'attempt-example-1',
        hostId: 'h1',
        slotIndex: 0,
        held: true,
        seatTool: 'opencode',
        hostName: 'h1',
        hostKind: 'opencode',
        reservedAtIso: EARLIER,
        releasedAtIso: null,
      });
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { hosts: [{ name: 'h1', kind: 'opencode', maxLanes: 2 }] }),
      ).execute(previewRequest());
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 0, busyUnknown: false });
    });

    it('absent hosts, an unreadable journal or an undeclared maxLanes leave busy unknown', async () => {
      const store = makeStore();
      const noHosts = new PreviewSeatSelectionUseCase(depsOf(store, { hosts: undefined }));
      await expect(noHosts.execute(previewRequest())).resolves.toMatchObject({
        outcome: 'selected',
        busyUnknown: true,
      });

      const unreadable = depsOf(store, { hosts: undefined });
      unreadable.executionJournal!.listActiveReservations = async () => {
        throw new Error('unreadable');
      };
      await expect(
        new PreviewSeatSelectionUseCase(unreadable).execute(previewRequest()),
      ).resolves.toMatchObject({ outcome: 'selected', busyUnknown: true });

      const undeclared = new PreviewSeatSelectionUseCase(
        depsOf(store, { hosts: [{ name: 'h1', kind: 'opencode' }] }),
      );
      await expect(undeclared.execute(previewRequest())).resolves.toMatchObject({
        outcome: 'selected',
        seatIndex: 0,
        busyUnknown: true,
      });
    });

    it('a tool no host runs is never busy and never unknown', async () => {
      const store = makeStore();
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { hosts: [{ name: 'h1', kind: 'opencode', maxLanes: 1 }] }),
      ).execute(previewRequest({ role: 'review' }));
      // The review preview needs the family comparison; the busy facts stay definite.
      expect(result).toMatchObject({ outcome: 'refused', reason: 'same-model-family-required' });
      const wired = new PreviewSeatSelectionUseCase(
        depsOf(store, {
          hosts: [{ name: 'h1', kind: 'opencode', maxLanes: 1 }],
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review' }));
      await expect(wired).resolves.toMatchObject({ outcome: 'selected', seatIndex: 0, busyUnknown: false });
    });
  });

  describe('the corrupt ticket store (§3.5.3)', () => {
    it('an attempt whose recorded ticket is at or above the stored counter is refused, never rewound', async () => {
      const store = makeStore();
      store.attempts.push(
        collectedAttempt(COMMIT_A, {
          seatSelection: {
            role: 'first-pass',
            seatIndex: 0,
            seatId: 'fp-1',
            model: 'model-a',
            tool: 'opencode',
            variant: null,
            agent: null,
            ticket: 5,
          },
        }),
      );
      store.tickets.set(ticketKey(PROJECT, 'first-pass'), {
        version: 1,
        projectId: PROJECT,
        role: 'first-pass',
        ticket: 4,
        revision: 5,
        updatedAtIso: EARLIER,
      });
      const attention = { raise: vi.fn(async () => 'raised') };
      const result = await new PreviewSeatSelectionUseCase(depsOf(store, { attentionPort: attention })).execute(
        previewRequest({ workOrderId: WORK_ORDER_ID }),
      );
      expect(result).toMatchObject({ outcome: 'refused', reason: 'corrupt-ticket-store' });
      expect(attention.raise).toHaveBeenCalledTimes(1);
      expect(attention.raise).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'seat-ticket-corrupt',
          projectId: PROJECT,
          role: 'first-pass',
          storedTicket: 4,
        }),
      );
    });

    it('a stored counter below an attempt ticket, a null counter under a held ticket, and a healthy counter', async () => {
      const store = makeStore();
      store.attempts.push(
        collectedAttempt(COMMIT_A, {
          seatSelection: {
            role: 'first-pass',
            seatIndex: 0,
            seatId: 'fp-1',
            model: 'model-a',
            tool: 'opencode',
            variant: null,
            agent: null,
            ticket: 0,
          },
        }),
      );
      const noCounter = new PreviewSeatSelectionUseCase(depsOf(store));
      await expect(
        noCounter.execute(previewRequest({ workOrderId: WORK_ORDER_ID })),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'corrupt-ticket-store' });

      store.tickets.set(ticketKey(PROJECT, 'first-pass'), {
        version: 1,
        projectId: PROJECT,
        role: 'first-pass',
        ticket: 1,
        revision: 2,
        updatedAtIso: EARLIER,
      });
      const healthy = new PreviewSeatSelectionUseCase(depsOf(store));
      await expect(
        healthy.execute(previewRequest({ workOrderId: WORK_ORDER_ID })),
      ).resolves.toMatchObject({ outcome: 'selected', ticket: { read: 1, revision: 2, advisory: true } });
    });

    it('attempts of other projects never corrupt the ticket store', async () => {
      const store = makeStore();
      store.attempts.push(
        attemptFixture({
          id: 'attempt-other-project',
          workOrderId: 'wo-other-1',
          seatSelection: {
            role: 'first-pass',
            seatIndex: 0,
            seatId: 'fp-1',
            model: 'model-a',
            tool: 'opencode',
            variant: null,
            agent: null,
            ticket: 9,
          },
        }),
      );
      store.workOrders.set('wo-other-1', { ...WORK_ORDER, id: 'wo-other-1', projectId: 'project-other-1' });
      const result = await new PreviewSeatSelectionUseCase(depsOf(store)).execute(
        previewRequest({ workOrderId: WORK_ORDER_ID }),
      );
      expect(result).toMatchObject({ outcome: 'selected' });
    });
  });

  describe('review preview (D10, the one retry, RM2)', () => {
    function reviewStore(): Store {
      const store = makeStore();
      store.attempts.push(collectedAttempt(COMMIT_B));
      return store;
    }

    it('fails closed without the family comparison when nothing pins', async () => {
      const store = reviewStore();
      await expect(
        new PreviewSeatSelectionUseCase(depsOf(store)).execute(
          previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 0 }),
        ),
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'same-model-family-required' });
    });

    it('a recorded fail pins its seat on any head, and an unavailable pin is exhausted, never another seat', async () => {
      const store = reviewStore();
      const mint = entryMinter();
      const failedKey = reviewKey('code-review', 0, HEAD12_A);
      store.journal.set(RUN_ID, [
        journalIntent(mint, failedKey),
        journalResult(mint, failedKey, 'review-failed'),
      ]);
      const deps = depsOf(store, { laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] }, runId: RUN_ID, sameModelFamily: (left, right) => left === right });
      await expect(
        new PreviewSeatSelectionUseCase(deps).execute(
          previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 1 }),
        ),
      ).resolves.toMatchObject({
        outcome: 'pinned',
        pinReason: 'recorded-fail',
        seatIndex: 0,
        startingSeatLine: null,
      });

      // An unhealthy pinned seat is exhausted with the pin's reason, and the
      // selection never switches to the healthy seat.
      const unhealthy = new PreviewSeatSelectionUseCase(
        depsOf(store, {
          catalog: {
            seats: [
              { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy' },
              { id: 'fp-2', tool: 'opencode', model: 'model-b', health: 'healthy' },
              { id: 'fx-1', tool: 'agy', model: 'model-a', health: 'healthy' },
              { id: 'rv-1', tool: 'review-cli', model: 'review-x', health: 'unhealthy' },
              { id: 'rv-2', tool: 'review-cli', model: 'review-y', health: 'healthy' },
            ],
          },
          laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
          runId: RUN_ID,
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 1 }));
      await expect(unhealthy).resolves.toMatchObject({
        outcome: 'exhausted',
        reason: 'pinned-seat-unavailable',
        pinReason: 'recorded-fail',
        seat: null,
      });
    });

    it('a D10 pin on an RM2-exhausted seat yields to normal selection', async () => {
      const store = reviewStore();
      const mint = entryMinter();
      const failedKey = reviewKey('code-review', 0, HEAD12_B);
      const unknownKey0 = reviewKey('code-review', 0, HEAD12_B, 1);
      const unknownKey0Retry2 = reviewKey('code-review', 0, HEAD12_B, 2);
      store.journal.set(RUN_ID, [
        journalIntent(mint, failedKey),
        journalResult(mint, failedKey, 'review-failed'),
        journalIntent(mint, unknownKey0),
        journalResult(mint, unknownKey0, 'review-unknown'),
        journalIntent(mint, unknownKey0Retry2),
        journalResult(mint, unknownKey0Retry2, 'review-unknown'),
      ]);
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
          runId: RUN_ID,
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 2 }));
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 1 });
      expect(result.outcome === 'selected' && result.seat.id).toBe('rv-2');
    });

    it('a no-receipt with retries 0 pins the seat once; after the retry selection resumes', async () => {
      const store = reviewStore();
      const mint = entryMinter();
      const noReceiptKey = reviewKey('code-review', 0, HEAD12_B);
      store.journal.set(RUN_ID, [
        journalIntent(mint, noReceiptKey),
        journalResult(mint, noReceiptKey, 'review-no-receipt'),
      ]);
      const deps = depsOf(store, {
        laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
        runId: RUN_ID,
        sameModelFamily: (left, right) => left === right,
      });
      await expect(
        new PreviewSeatSelectionUseCase(deps).execute(
          previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 1 }),
        ),
      ).resolves.toMatchObject({ outcome: 'pinned', pinReason: 'retry-once', seatIndex: 0 });

      // A second (retry) intent of the generation: retries >= 1, no pin.
      const retryKey = reviewKey('code-review', 0, HEAD12_B, 1);
      store.journal.set(RUN_ID, [
        journalIntent(mint, noReceiptKey),
        journalResult(mint, noReceiptKey, 'review-no-receipt'),
        journalIntent(mint, retryKey),
        journalResult(mint, retryKey, 'review-no-receipt'),
      ]);
      await expect(
        new PreviewSeatSelectionUseCase(deps).execute(
          previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 1 }),
        ),
      ).resolves.toMatchObject({ outcome: 'selected', seatIndex: 1 });
    });

    it('a receipt carrying a failed verdict pins the seat its reviewer model names', async () => {
      const store = reviewStore();
      const reviewRequest = {
        findLatestReceiptOfKind: async () =>
          ({
            outcome: 'found',
            receipt: {
              receiptId: 'rcpt-1',
              requestId: 'req-1',
              kind: 'code-review',
              reviewerModel: 'review-y',
              candidateHeadSha: COMMIT_B,
              verdict: 'failed',
              findings: [{ findingId: 'finding-1', severity: 'major', summary: 'A finding.', filePath: null, line: null }],
            },
          }) as const,
      };
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { reviewRequest, sameModelFamily: (left, right) => left === right }),
      ).execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 0 }));
      expect(result).toMatchObject({
        outcome: 'pinned',
        pinReason: 'recorded-fail',
        seatIndex: 1,
      });
      expect(result.outcome === 'pinned' && result.seat.id).toBe('rv-2');
    });

    /** The preview over one stored code review by the second review seat, at the collected head. */
    async function previewOverReceipt(
      receipt: { verdict: 'passed' | 'failed'; severity: 'major' | 'minor'; clearedByScope?: true },
      journal?: readonly LaneRunJournalEntryRecord[],
    ): Promise<PreviewSeatSelectionResult> {
      const { severity, ...rest } = receipt;
      const reviewRequest = {
        findLatestReceiptOfKind: async () =>
          ({
            outcome: 'found',
            receipt: {
              receiptId: 'rcpt-1',
              requestId: 'req-1',
              kind: 'code-review',
              reviewerModel: 'review-y',
              candidateHeadSha: COMMIT_B,
              findings: [{ findingId: 'finding-1', severity, summary: 'A finding.', filePath: null, line: null }],
              ...rest,
            },
          }) as const,
      };
      const run = journal === undefined ? {} : { laneRunJournal: { listForRun: async () => [...journal] }, runId: RUN_ID };
      return new PreviewSeatSelectionUseCase(
        depsOf(reviewStore(), { reviewRequest, sameModelFamily: (left, right) => left === right, ...run }),
      ).execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 0 }));
    }

    it('a failed receipt with minors only pins no seat', async () => {
      await expect(previewOverReceipt({ verdict: 'failed', severity: 'minor' })).resolves.toMatchObject({
        outcome: 'selected',
        seatIndex: 0,
      });
    });

    it('a failed receipt that its step passed by its scope pins no seat', async () => {
      const mint = entryMinter();
      const key = reviewKey('code-review', 1, HEAD12_B, null, 1);
      const receipt = { verdict: 'failed', severity: 'major', clearedByScope: true } as const;
      const passed = [journalIntent(mint, key, 'req-1'), journalResult(mint, key, 'review-passed')];
      await expect(previewOverReceipt(receipt, passed)).resolves.toMatchObject({ outcome: 'selected' });
      // Without the step's journal the scope mark alone lifts nothing.
      await expect(previewOverReceipt(receipt)).resolves.toMatchObject({ outcome: 'pinned', seatIndex: 1 });
      // Another step's request does not lift it either.
      const other = [journalIntent(mint, key, 'req-2'), journalResult(mint, key, 'review-passed')];
      await expect(previewOverReceipt(receipt, other)).resolves.toMatchObject({ outcome: 'pinned', seatIndex: 1 });
    });

    it('a passed receipt with a major pins the seat of its reviewer', async () => {
      await expect(previewOverReceipt({ verdict: 'passed', severity: 'major' })).resolves.toMatchObject({
        outcome: 'pinned',
        pinReason: 'recorded-fail',
        seatIndex: 1,
      });
    });

    it('missing head receipts degrade to normal selection without a pin', async () => {
      const store = makeStore();
      // No artifacts: no head, so no receipt read and no pin — normal selection.
      store.attempts.push(attemptFixture({ seatPlan: SEAT_PLAN }));
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { sameModelFamily: (left, right) => left === right }),
      ).execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 0 }));
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 0 });
    });
  });

  describe('pre-merge preview (PMR1)', () => {
    it('selects over the review seats and reads the pre-merge ticket role', async () => {
      const store = makeStore();
      store.attempts.push(collectedAttempt(COMMIT_B));
      store.tickets.set(ticketKey(PROJECT, 'pre-merge'), {
        version: 1,
        projectId: PROJECT,
        role: 'pre-merge',
        ticket: 2,
        revision: 3,
        updatedAtIso: EARLIER,
      });
      const findSeatTicket = vi.fn(async (projectId: string, role: string) =>
        store.tickets.get(ticketKey(projectId, role)) ?? null,
      );
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatTicketRepo: { findSeatTicket } as never, sameModelFamily: (left, right) => left === right }),
      ).execute(previewRequest({ role: 'review', kind: 'pre-merge', workOrderId: WORK_ORDER_ID }));
      expect(result).toMatchObject({ outcome: 'selected', seatIndex: 0, startingSeatLine: null });
      expect(findSeatTicket).toHaveBeenCalledWith(PROJECT, 'pre-merge');
    });

    it('a same-family review seat is never drawn, and a stale pre-merge pin yields', async () => {
      const store = makeStore();
      // The fix round added an implementer whose model is the review seat's family.
      store.attempts.push(collectedAttempt(COMMIT_B));
      store.attempts.push(
        attemptFixture({
          id: 'attempt-fix-1',
          kind: 'fix',
          fixNumber: 1,
          priorAttemptId: 'attempt-example-1',
          runner: null,
          seatSelection: {
            role: 'fix',
            seatIndex: 0,
            seatId: 'fx-1',
            model: 'review-x',
            tool: 'agy',
            variant: null,
            agent: null,
          },
        }),
      );
      const mint = entryMinter();
      const preMergeKey = reviewKey('pre-merge', 0, HEAD12_A);
      store.journal.set(RUN_ID, [
        journalIntent(mint, preMergeKey),
        journalResult(mint, preMergeKey, 'review-failed'),
      ]);
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
          runId: RUN_ID,
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review', kind: 'pre-merge', workOrderId: WORK_ORDER_ID }));
      expect(result).toMatchObject({
        outcome: 'exhausted',
        reason: 'pinned-seat-family-conflict',
        pinReason: 'recorded-fail',
        seat: null,
      });
    });

    it('a pre-merge pin whose seat is still independent stays pinned', async () => {
      const store = makeStore();
      store.attempts.push(collectedAttempt(COMMIT_B));
      const mint = entryMinter();
      const preMergeKey = reviewKey('pre-merge', 1, HEAD12_A);
      store.journal.set(RUN_ID, [
        journalIntent(mint, preMergeKey),
        journalResult(mint, preMergeKey, 'review-failed'),
      ]);
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
          runId: RUN_ID,
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review', kind: 'pre-merge', workOrderId: WORK_ORDER_ID }));
      expect(result).toMatchObject({ outcome: 'pinned', pinReason: 'recorded-fail', seatIndex: 1 });
      expect(result.outcome === 'pinned' && result.seat.id).toBe('rv-2');
    });
  });

  describe('billing (§3.5.8, D17)', () => {
    it('a plan-quota runner seat that bills metered reads billing mismatch with both values', async () => {
      const store = makeStore();
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatCostClasses: new Map([['fp-1', 'plan-quota']]) }),
      ).execute(previewRequest());
      expect(result.outcome === 'selected' && result.seat.billingMismatch).toEqual({
        costClass: 'plan-quota',
        billing: 'metered',
      });
      // A seat the owner priced nothing for carries no mismatch at all.
      expect(result.outcome === 'selected' && 'billingMismatch' in result.fallbackChain[0]!).toBe(false);
      expect(result.outcome === 'selected' && 'costClass' in result.fallbackChain[0]!).toBe(false);
    });

    it('a paid agy seat disagrees with its plan billing; a paid review-cli seat does not', async () => {
      const store = makeStore();
      // The agy fix seat bills plan, so a paid cost class disagrees (D17).
      const fix = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatCostClasses: new Map([['fx-1', 'paid']]) }),
      ).execute(previewRequest({ role: 'fix' }));
      expect(fix.outcome === 'selected' && fix.seat).toEqual(
        expect.objectContaining({ id: 'fx-1', billing: 'plan', billingMismatch: { costClass: 'paid', billing: 'plan' } }),
      );

      // The review seat rv-1 bills unknown (no runner), so a paid cost class
      // is not a mismatch: `billing` decides what a figure means, and there is
      // no figure here.
      const review = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          seatCostClasses: new Map([['rv-1', 'paid']]),
          sameModelFamily: (left, right) => left === right,
        }),
      ).execute(previewRequest({ role: 'review', kind: 'pre-merge', workOrderId: WORK_ORDER_ID }));
      expect(review.outcome === 'selected' && review.seat).toEqual(
        expect.objectContaining({ id: 'rv-1', billing: 'unknown' }),
      );
      expect(review.outcome === 'selected' && 'billingMismatch' in review.seat).toBe(false);
    });

    it('an agreeing cost class carries no mismatch', async () => {
      const store = makeStore();
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, { seatCostClasses: new Map([['fp-1', 'paid']]) }),
      ).execute(previewRequest());
      expect(result.outcome === 'selected' && 'billingMismatch' in result.seat).toBe(false);
    });
  });

  describe('an exhausted plan', () => {
    it('every skipped seat gets one entry and no ineligible seat is ever chosen', async () => {
      const store = makeStore();
      store.attempts.push(
        attemptFixture({ id: 'attempt-cooling-1', stopReason: 'rate-limited', updatedAtIso: EARLIER }),
      );
      const result = await new PreviewSeatSelectionUseCase(
        depsOf(store, {
          seatsPolicy: { cooldownMinutes: 60 },
          catalog: {
            seats: [
              { id: 'fp-1', tool: 'opencode', model: 'model-a', health: 'healthy' },
              { id: 'fp-2', tool: 'opencode', model: 'model-b', health: 'unhealthy' },
            ],
          },
        }),
      ).execute(previewRequest());
      expect(result).toMatchObject({
        outcome: 'exhausted',
        seat: null,
        skipped: [
          { id: 'fp-1', reason: 'cooling' },
          { id: 'fp-2', reason: 'unhealthy' },
        ],
      });
      expect(result.outcome === 'exhausted' && result.reason).toContain('exhausted');
    });
  });

  describe('the preview writes nothing', () => {
    it('both use cases leave every store byte-identical with zero write calls', async () => {
      const store = makeStore();
      store.attempts.push(collectedAttempt(COMMIT_B));
      const mint = entryMinter();
      const failedKey = reviewKey('code-review', 0, HEAD12_A);
      store.journal.set(RUN_ID, [
        journalIntent(mint, failedKey),
        journalResult(mint, failedKey, 'review-failed'),
      ]);
      store.tickets.set(ticketKey(PROJECT, 'first-pass'), {
        version: 1,
        projectId: PROJECT,
        role: 'first-pass',
        ticket: 1,
        revision: 2,
        updatedAtIso: EARLIER,
      });
      store.observations.push({
        version: 1,
        observationId: 'obs-1',
        seatId: 'fp-2',
        outcome: 'timeout',
        observedAtIso: EARLIER,
        subject: { attemptId: 'attempt-example-1' },
        via: 'cli',
      });
      store.reservations.push({
        schemaVersion: 1,
        id: 'res-1',
        attemptId: 'attempt-example-1',
        hostId: 'h1',
        slotIndex: 0,
        held: true,
        seatTool: 'opencode',
        hostName: 'h1',
        hostKind: 'opencode',
        reservedAtIso: EARLIER,
        releasedAtIso: null,
      });
      const before = snapshotOf(store);
      const deps = depsOf(store, {
        hosts: [{ name: 'h1', kind: 'opencode', maxLanes: 4 }],
        laneRunJournal: { listForRun: async (id) => store.journal.get(id) ?? [] },
        runId: RUN_ID,
        sameModelFamily: (left, right) => left === right,
        seatsPolicy: { rotate: ['first-pass'], cooldownMinutes: 60, observationCooldownMinutes: 30 },
        seatCostClasses: new Map([['fp-1', 'plan-quota']]),
      });
      const useCase = new PreviewSeatSelectionUseCase(deps);
      await useCase.execute(previewRequest({ workOrderId: WORK_ORDER_ID }));
      await useCase.execute(previewRequest({ role: 'review', kind: 'code-review', workOrderId: WORK_ORDER_ID, round: 1 }));
      await useCase.execute(previewRequest({ role: 'review', kind: 'pre-merge', workOrderId: WORK_ORDER_ID }));
      expectNoWrites(store);
      expect(snapshotOf(store)).toBe(before);
    });
  });

  describe('the rest of a limited provider', () => {
    type Seat = SeatPlanSeat & { readonly tool: string };
    type Overrides = Partial<PreviewSeatSelectionDependencies>;
    const ROLES = ['first-pass', 'fix'] as const;
    const RULE_ON = { cooldownMinutes: 60, restRefusedSeats: true, restAccountLimitedSeats: true };
    const RULE_ABSENT = { cooldownMinutes: 60 };
    const FREE: Seat[] = [1, 2, 3].map((n) => ({ id: 'free-' + n, model: 'acme/model-' + n, tool: 'opencode' }));
    const PAID: Seat = { id: 'paid', model: 'acme/model-paid', tool: 'opencode' };
    const OTHER: Seat = { id: 'other', model: 'other/model-paid', tool: 'agy' };
    const planOf = (seats: Seat[]) => ({ version: 1 as const, 'first-pass': seats, fix: seats, review: SEAT_PLAN.review });

    function boundTo(seat: Seat, seatIndex: number, overrides: Partial<AttemptRecord>): AttemptRecord {
      const seatSelection = { role: 'first-pass' as const, seatIndex, seatId: seat.id, model: seat.model, tool: seat.tool, variant: null, agent: null };
      return attemptFixture({ id: 'attempt-' + seat.id, seatSelection, ...overrides });
    }

    /** Two free models were limited 50 and 10 minutes ago, in another lane. */
    function limitedStore(...laneAttempts: AttemptRecord[]): Store {
      const store = makeStore();
      const limited = { workOrderId: 'wo-other', stopReason: 'rate-limited' as const };
      store.attempts.push(
        boundTo(FREE[0]!, 0, { ...limited, updatedAtIso: '2026-10-27T09:10:00.000Z' }),
        boundTo(FREE[1]!, 1, { ...limited, updatedAtIso: '2026-10-27T09:50:00.000Z' }),
        ...laneAttempts,
      );
      return store;
    }

    function preview(
      store: Store,
      seats: Seat[],
      seatsPolicy: unknown,
      overrides: Overrides = {},
      input: Record<string, unknown> = {},
    ): Promise<PreviewSeatSelectionResult> {
      const catalogSeats = [...FREE.map((seat) => ({ ...seat, costClass: 'free' })), { ...PAID, costClass: 'paid' }, { ...OTHER, costClass: 'paid' }];
      const deps = depsOf(store, {
        catalog: {
          seats: catalogSeats.map((seat) => ({ ...seat, health: 'healthy' })),
          planAnswer: () => ({ plan: planOf(seats) }) as SeatPlanFromCatalogResult,
        },
        seatsPolicy,
        profileRead: { readProjectProfile: async () => ({ projectId: PROJECT, status: 'active', allowFreeSeats: true }) as never },
        ...overrides,
      });
      return new PreviewSeatSelectionUseCase(deps).execute(previewRequest(input));
    }

    it.each(ROLES)('the preview names the end for every free seat of a limited provider (%s)', async (role) => {
      const result = await preview(limitedStore(), [...FREE, PAID], RULE_ON, {}, { role });
      expect(result).toMatchObject({ outcome: 'selected', seat: { id: 'paid' } });
      expect(result.skipped.map(({ id, reason, until }) => [id, reason, until])).toEqual([
        ['free-1', 'cooling', '2026-10-27T10:10:00.000Z'],
        ['free-2', 'cooling', '2026-10-27T10:50:00.000Z'],
        ['free-3', 'cooling', '2026-10-27T10:10:00.000Z'],
      ]);

      const later = await preview(limitedStore(), [...FREE, PAID], RULE_ON, {}, { role, nowIso: '2026-10-27T10:10:00.000Z' });
      expect(later.skipped.map((entry) => entry.id)).toEqual(['free-2']);
    });

    it.each(ROLES)('the preview shows only the refused seats while a setting is off (%s)', async (role) => {
      const absent = await preview(limitedStore(), [...FREE, PAID], RULE_ABSENT, {}, { role });
      expect(absent.skipped.map((entry) => entry.id)).toEqual(['free-1', 'free-2']);
      for (const off of [{ restRefusedSeats: false }, { restAccountLimitedSeats: false }, { restAccountLimitedSeats: 'true' }]) {
        expect(await preview(limitedStore(), [...FREE, PAID], { ...RULE_ON, ...off }, {}, { role })).toEqual(absent);
      }
      expect(await preview(limitedStore(), [...FREE, PAID], RULE_ON, {}, { role })).not.toEqual(absent);
    });

    // A guard: it also holds without the rule, and turns red when the rule may empty a role.
    it.each(ROLES)('the preview keeps a seat when the limit would empty the role (%s)', async (role) => {
      const kept = await preview(limitedStore(), FREE, RULE_ON, {}, { role });
      expect(kept).toMatchObject({ outcome: 'selected', seat: { id: 'free-3' } });
      expect(kept).toEqual(await preview(limitedStore(), FREE, RULE_ABSENT, {}, { role }));
    });

    const inLane = { workOrderId: WORK_ORDER_ID };
    const laneOf = (last: Seat, stopReason: AttemptRecord['stopReason']): AttemptRecord =>
      boundTo(last, 3, { stopReason, seatPlan: planOf([...FREE, last]), runner: null, updatedAtIso: '2026-10-27T07:00:00.000Z' });
    const fallback: Seat = { ...OTHER, on: ['rate-limited'] };
    const fullHost: Overrides = { hosts: [{ name: 'host-example', kind: 'agy', maxLanes: 1 }] };
    const spent: Overrides = {
      spendBudget: {
        checkProvider: async ({ provider }: { provider: string }) =>
          provider === 'other' ? { allowed: false, reason: 'budget-exhausted' } : { allowed: true },
      } as never,
    };
    // Guards as above: in each case the only seat beside the free ones cannot be chosen.
    it.each<[string, Seat, () => Store, Overrides, Record<string, unknown>]>([
      ['made no progress in the lane', OTHER, () => limitedStore(laneOf(OTHER, 'no-commit')), {}, inLane],
      ['runs a model refused in the lane', OTHER, () => limitedStore(laneOf(OTHER, 'rate-limited')), {}, inLane],
      ['is busy', OTHER, () => {
        const store = limitedStore();
        store.reservations.push({ held: true, hostName: 'host-example' } as CapacityReservationRecord);
        return store;
      }, fullHost, {}],
      ['has no budget left', OTHER, () => limitedStore(), spent, {}],
      ['is a fallback that waits for its trigger', fallback, () => limitedStore(), {}, {}],
    ])('the preview keeps the last free seat when the other seat %s', async (_why, last, storeOf, overrides, input) => {
      const kept = await preview(storeOf(), [...FREE, last], RULE_ON, overrides, input);
      expect(kept).toMatchObject({ outcome: 'selected', seat: { id: 'free-3' } });
      expect(kept).toEqual(await preview(storeOf(), [...FREE, last], RULE_ABSENT, overrides, input));
    });

    it('without an attempt store the preview is refused only while the rest applies', async () => {
      const unwired: Overrides = { attemptRepo: undefined };
      const refused = { outcome: 'refused', reason: 'store-unreadable' };
      expect(await preview(limitedStore(), [...FREE, PAID], RULE_ON, unwired)).toMatchObject(refused);
      expect(await preview(limitedStore(), [...FREE, PAID], RULE_ABSENT, unwired)).toMatchObject({ outcome: 'selected' });
    });
  });
});
