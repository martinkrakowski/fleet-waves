// C2: an approved work order with no run after the TTL is released with a journal event and one attention item.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { deadWaitOf, expiredApprovedWorkOrders, hasDeadPrerequisite } from '../../../domain/work-order-expiry.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import { ExpireApprovedWorkOrdersUseCase } from '../ExpireApprovedWorkOrdersUseCase.use-case.js';

const CREATED = '2026-12-15T10:00:00.000Z';
const INSIDE = '2026-12-15T11:59:00.000Z';
const PAST = '2026-12-15T12:00:00.000Z';
const COMMIT = 'a'.repeat(40);

function workOrder(id: string, overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'project-a',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'repo-1',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: CREATED,
    updatedAtIso: CREATED,
    risk: 'standard',
    ...overrides,
  };
}

function runFor(workOrderId: string): LaneRunRecord {
  return {
    version: 1,
    runId: 'run-01JB000000000000000000000A',
    workOrderId,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  } as LaneRunRecord;
}

function attemptFor(workOrderId: string): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/worktree-example-1',
    baseCommit: COMMIT,
    state: 'ended',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: CREATED,
    updatedAtIso: CREATED,
  } as AttemptRecord;
}

function stores(dir?: string) {
  const options = dir === undefined ? {} : { stateDir: dir };
  return {
    workOrderRepo: new WorkOrderRepositoryAdapter(options),
    runRepo: new LaneRunRepositoryAdapter(options),
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    attemptRepo: new AttemptRepositoryAdapter(options),
    executionJournal: new ExecutionJournalAdapter(options),
  };
}

type Stores = ReturnType<typeof stores>;
type Attention = (body: unknown, actor: string) => Promise<unknown>;
const raised: Attention = async () => ({ outcome: 'raised' });

function useCase(s: Omit<Stores, 'workOrderRepo'> & { workOrderRepo: Pick<WorkOrderRepositoryAdapter, 'listWorkOrdersByProject' | 'findWorkOrderById' | 'saveWorkOrder'> }, attention: Attention, extra: Record<string, unknown> = {}) {
  return new ExpireApprovedWorkOrdersUseCase({ ...s, recordAttentionItem: attention, ttlMinutes: 120, ...extra });
}


describe('expiredApprovedWorkOrders (C2)', () => {
  it('expires only approved orders with no run at or past the TTL, and reads a bad timestamp as not expired', () => {
    const orders = [
      workOrder('wo-old'),
      workOrder('wo-fresh', { updatedAtIso: INSIDE }),
      workOrder('wo-run'),
      workOrder('wo-prepared', { state: 'prepared' }),
      workOrder('wo-bad', { updatedAtIso: 'not-a-date' }),
    ];
    const ids = expiredApprovedWorkOrders(orders, new Set(['wo-run']), PAST, 120).map((order) => order.id);
    expect(ids).toEqual(['wo-old']);
  });

  it('measures the wait from the later of the last update and the window start (halted time never counts)', () => {
    const orders = [workOrder('wo-old')];
    expect(expiredApprovedWorkOrders(orders, new Set(), PAST, 120, '2026-12-15T11:30:00.000Z')).toEqual([]);
    expect(expiredApprovedWorkOrders(orders, new Set(), '2026-12-15T13:30:00.000Z', 120, '2026-12-15T11:30:00.000Z')).toHaveLength(1);
    expect(expiredApprovedWorkOrders(orders, new Set(), PAST, 120, 'garbage')).toEqual([]);
  });
});

describe('ExpireApprovedWorkOrdersUseCase (C2)', () => {
  it('expires an approved order with no run: attention, journal event, work order stopped', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(raised);

    expect(await useCase(s, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-1'] });

    expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('stopped');
    const journal = await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ action: 'work-order-expired', workOrderId: 'wo-1', status: 'completed' });
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-a', kind: 'work-order-expired', subject: { kind: 'work-order', ref: 'wo-1' } }),
      'work-execution',
    );
  });

  it('leaves an order that got a run inside the window, and one not yet at the TTL', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-run'));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-fresh', { updatedAtIso: INSIDE }));
    await s.runRepo.create(runFor('wo-run'));
    const attention = vi.fn(raised);

    expect(await useCase(s, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    expect((await s.workOrderRepo.findWorkOrderById('wo-run'))?.state).toBe('approved');
    expect((await s.workOrderRepo.findWorkOrderById('wo-fresh'))?.state).toBe('approved');
    expect(attention).not.toHaveBeenCalled();
  });

  it('emits the attention item once across repeated passes', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(raised);
    const expiry = useCase(s, attention);

    await expiry.expireApprovedWorkOrders(PAST);
    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    expect(attention).toHaveBeenCalledTimes(1);
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
  });

  it('interleaving: a run, an attempt or a held reservation that appears after the candidate read stops the expiry', async () => {
    for (const appear of ['run', 'attempt', 'reservation'] as const) {
      const s = stores();
      await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
      const attention = vi.fn(raised);
      const exclusive = async <T>(work: () => Promise<T>) => {
        // A start lands between the pass's read and the critical section.
        if (appear === 'run') {
          await s.runRepo.create(runFor('wo-1'));
        } else if (appear === 'attempt') {
          await s.attemptRepo.saveAttempt(attemptFor('wo-1'));
        } else {
          await s.executionJournal.saveCapacityReservation({
            id: 'res-1', attemptId: 'attempt-9', hostId: 'host-1', hostName: 'host-1', slotIndex: 0, held: true,
            workOrderId: 'wo-1', reservedAtIso: PAST, releasedAtIso: null,
          } as never);
        }
        return { outcome: 'ran' as const, value: await work() };
      };

      expect(await useCase(s, attention, { exclusive }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
      expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('approved');
      expect(attention).not.toHaveBeenCalled();
      expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(0);
    }
  });

  it('interleaving: a revision that moves after the read is a compare-and-set miss, nothing expires', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const exclusive = async <T>(work: () => Promise<T>) => {
      await s.workOrderRepo.saveWorkOrder(workOrder('wo-1', { revision: 2, updatedAtIso: PAST }));
      return { outcome: 'ran' as const, value: await work() };
    };
    const attention = vi.fn(raised);

    expect(await useCase(s, attention, { exclusive }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('approved');
    expect(attention).not.toHaveBeenCalled();
  });

  it('halted time never counts: a pass right after a halt lifts expires nothing, a full TTL later it does', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const expiry = useCase(s, vi.fn(raised));

    expect(await expiry.expireApprovedWorkOrders(PAST, '2026-12-15T11:59:00.000Z')).toEqual({ outcome: 'completed', expired: [] });
    expect(await expiry.expireApprovedWorkOrders('2026-12-15T13:59:00.000Z', '2026-12-15T11:59:00.000Z')).toEqual({ outcome: 'completed', expired: ['wo-1'] });
  });

  it('does not expire an order waiting on a prerequisite, an owned-path overlap with live work, or a full cap', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'implementing', ownedPaths: ['src/other.ts'], updatedAtIso: PAST }));
    const attention = vi.fn(raised);
    expect(await useCase(s, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    const o = stores();
    await o.workOrderRepo.saveWorkOrder(workOrder('wo-wait'));
    await o.workOrderRepo.saveWorkOrder(workOrder('wo-live', { state: 'implementing', updatedAtIso: PAST }));
    await o.runRepo.create(runFor('wo-live'));
    expect(await useCase(o, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    const c = stores();
    await c.workOrderRepo.saveWorkOrder(workOrder('wo-cap'));
    await c.executionJournal.saveCapacityReservation({
      id: 'res-1', attemptId: 'attempt-9', hostId: 'host-1', hostName: 'host-1', slotIndex: 0, held: true,
      workOrderId: 'wo-other', reservedAtIso: PAST, releasedAtIso: null,
    } as never);
    expect(await useCase(c, attention, { maxActiveRuns: 1 }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(attention).not.toHaveBeenCalled();
    expect(await useCase(c, attention, { maxActiveRuns: 2 }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-cap'] });
  });

  it('an order waits, and does not expire, behind live work on the same files stored under the repository\'s other name', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-wait', { repository: 'https://github.com/martinkrakowski/fleet-waves.git' }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-live', {
      repository: 'https://github.com/martinkrakowski/fleet-v2.git', state: 'implementing', updatedAtIso: PAST,
    }));
    await s.runRepo.create(runFor('wo-live'));
    expect(await useCase(s, vi.fn(raised)).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
  });

  it('a lost compare-and-set leaves no attention item and no journal entry', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(raised);
    const losing = {
      ...s,
      workOrderRepo: {
        listWorkOrdersByProject: (id?: string) => s.workOrderRepo.listWorkOrdersByProject(id),
        findWorkOrderById: (id: string) => s.workOrderRepo.findWorkOrderById(id),
        saveWorkOrder: async () => { throw new Error('stale revision'); },
      },
    };

    expect(await useCase(losing, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(attention).not.toHaveBeenCalled();
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(0);
  });

  it('crash after the save: the next pass emits the missing notice once, keyed by order id', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const refusing = vi.fn(async () => ({ outcome: 'refused', code: 'store-unreadable' }));
    // The save lands, the notice cannot be recorded (as in a crash right after the save).
    expect(await useCase(s, refusing).expireApprovedWorkOrders(PAST)).toMatchObject({ outcome: 'completed' });
    const saved = await s.workOrderRepo.findWorkOrderById('wo-1');
    expect(saved).toMatchObject({ state: 'stopped', expiredAtIso: PAST });
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(0);

    const attention = vi.fn(raised);
    const expiry = useCase(s, attention);
    await expiry.expireApprovedWorkOrders(PAST);
    await expiry.expireApprovedWorkOrders(PAST);
    expect(attention).toHaveBeenCalledTimes(1);
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
  });

  it('repairs a missing notice for a release older than seven days, once per instance', async () => {
    const s = stores();
    const now = '2026-12-16T12:00:00.000Z';
    const tenDaysEarlier = new Date(Date.parse(now) - 10 * 24 * 60 * 60_000).toISOString();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-old-stop', { state: 'stopped', expiredAtIso: tenDaysEarlier, updatedAtIso: tenDaysEarlier }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-bad-stop', { state: 'stopped', expiredAtIso: 'not-a-date' }));
    const attention = vi.fn(raised);
    const expiry = useCase(s, attention);

    expect(await expiry.expireApprovedWorkOrders(now)).toEqual({ outcome: 'completed', expired: [] });
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'work-order-expired', subject: { kind: 'work-order', ref: 'wo-old-stop' } }),
      'work-execution',
    );
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-old-stop')).toHaveLength(1);
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-bad-stop')).toHaveLength(0);

    const reads = vi.spyOn(s.executionJournal, 'listJournalEntriesForAttempt');
    await expiry.expireApprovedWorkOrders(now);
    expect(reads).not.toHaveBeenCalledWith('work-order-expired-wo-old-stop');
    expect(attention).toHaveBeenCalledTimes(1);
  });

  it('a stopped order without the expiry marker never gets a notice', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-closed', { state: 'stopped' }));
    const attention = vi.fn(raised);
    await useCase(s, attention).expireApprovedWorkOrders(PAST);
    expect(attention).not.toHaveBeenCalled();
  });

  it('interleaving: a prerequisite, a live overlapping order or the cap that appears after the first read stops the expiry', async () => {
    for (const appear of ['prerequisite', 'overlap', 'cap'] as const) {
      const s = stores();
      await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
      const attention = vi.fn(raised);
      const exclusive = async <T>(work: () => Promise<T>) => {
        if (appear === 'prerequisite') {
          await s.workOrderRepo.saveWorkOrder(workOrder('wo-1', { revision: 1, prerequisiteWorkOrderIds: ['wo-missing'] }));
        } else if (appear === 'overlap') {
          await s.workOrderRepo.saveWorkOrder(workOrder('wo-live', { state: 'implementing', updatedAtIso: PAST }));
          await s.runRepo.create({ ...runFor('wo-live'), runId: 'run-01JB000000000000000000000B' });
        } else {
          await s.executionJournal.saveCapacityReservation({
            id: 'res-1', attemptId: 'attempt-9', hostId: 'host-1', hostName: 'host-1', slotIndex: 0, held: true,
            workOrderId: 'wo-other', reservedAtIso: PAST, releasedAtIso: null,
          } as never);
        }
        return { outcome: 'ran' as const, value: await work() };
      };

      expect(await useCase(s, attention, { exclusive, maxActiveRuns: 1 }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
      expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('approved');
      expect(attention).not.toHaveBeenCalled();
    }
  });

  it('releases and journals an expired order without raising an attention item when suppressExpiredAttentionItem is true', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(raised);
    const expiry = useCase(s, attention, { suppressExpiredAttentionItem: true });

    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-1'] });

    expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('stopped');
    const journal = await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      id: 'work-order-expired:wo-1',
      attemptId: 'work-order-expired-wo-1',
      action: 'work-order-expired',
      workOrderId: 'wo-1',
      status: 'completed',
    });
    expect(attention).not.toHaveBeenCalled();

    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
    expect(attention).not.toHaveBeenCalled();
  });

  it('replays crash-recovery expiry without raising an attention item when suppressExpiredAttentionItem is true', async () => {
    const s = stores();
    // A release that was saved but never journalled (as after a crash): the next pass reconciles it.
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1', { state: 'stopped', revision: 2, expiredAtIso: PAST, updatedAtIso: PAST }));
    const attention = vi.fn(raised);
    const expiry = useCase(s, attention, { suppressExpiredAttentionItem: true });

    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
    expect(attention).not.toHaveBeenCalled();

    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
    expect(attention).not.toHaveBeenCalled();
  });

  it('still raises the work-order-expired attention item when suppressExpiredAttentionItem is omitted or false', async () => {
    for (const extra of [{}, { suppressExpiredAttentionItem: false }] as const) {
      const s = stores();
      await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
      const attention = vi.fn(raised);

      expect(await useCase(s, attention, extra).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-1'] });
      expect(attention).toHaveBeenCalledTimes(1);
      expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
    }
  });

  it('refuses a malformed suppressExpiredAttentionItem dependency before any expiry work', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(raised);

    expect(() => useCase(s, attention, { suppressExpiredAttentionItem: 'true' })).toThrow(TypeError);

    expect((await s.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('approved');
    expect(attention).not.toHaveBeenCalled();
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(0);
  });

  it('is restart safe: a crash after the attention and journal steps replays without a second journal entry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'c2-'));
    try {
      const first = stores(dir);
      await first.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
      const failingSave = {
        ...first,
        workOrderRepo: {
          listWorkOrdersByProject: (id?: string) => first.workOrderRepo.listWorkOrdersByProject(id),
          findWorkOrderById: (id: string) => first.workOrderRepo.findWorkOrderById(id),
          saveWorkOrder: async () => { throw new Error('crash'); },
        },
      };
      const attention = vi.fn(raised);
      expect(await useCase(failingSave, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
      expect((await first.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('approved');

      const second = stores(dir);
      expect(await useCase(second, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-1'] });
      expect((await second.workOrderRepo.findWorkOrderById('wo-1'))?.state).toBe('stopped');
      expect(await second.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);

      const third = stores(dir);
      expect(await useCase(third, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

const LATER = '2026-12-15T10:30:00.000Z';
const DAY_LATER = '2026-12-16T10:00:00.000Z';

function capReservation(workOrderId: string) {
  return {
    id: 'res-1', attemptId: 'attempt-9', hostId: 'host-1', hostName: 'host-1', slotIndex: 0, held: true,
    workOrderId, reservedAtIso: PAST, releasedAtIso: null,
  } as never;
}

describe('dead waits (prerequisite missing or stopped without a successor)', () => {
  it('hasDeadPrerequisite: missing and stopped are dead; merged, live and re-dispatched are not', () => {
    const dep = workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'] });
    expect(hasDeadPrerequisite(dep, [dep])).toBe(true);
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'stopped' })])).toBe(true);
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'merged' })])).toBe(false);
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'implementing' })])).toBe(false);
    expect(hasDeadPrerequisite(workOrder('wo-free'), [])).toBe(false);
    const successor = workOrder('wo-pre-2', { createdAtIso: LATER });
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'stopped' }), successor])).toBe(false);
    const superseding = workOrder('wo-other', { taskId: 'task-9', supersedesWorkOrderId: 'wo-pre' });
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'stopped' }), superseding])).toBe(false);
    const otherTask = workOrder('wo-pre-3', { taskId: 'task-9', createdAtIso: LATER });
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'stopped' }), otherTask])).toBe(true);
    const otherPlan = workOrder('wo-pre-4', { createdAtIso: LATER, planRef: { projectId: 'project-a', planId: 'plan-1', laneId: 'lane-1' } });
    expect(hasDeadPrerequisite(dep, [dep, workOrder('wo-pre', { state: 'stopped' }), otherPlan])).toBe(true);
  });

  it('expires an order whose prerequisite is missing or stopped', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-missing', { prerequisiteWorkOrderIds: ['wo-gone'], ownedPaths: ['a.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-stopped', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['b.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'stopped', ownedPaths: ['c.ts'], updatedAtIso: CREATED, taskId: 'task-2' }));
    const attention = vi.fn(raised);

    const result = await useCase(s, attention).expireApprovedWorkOrders(PAST);

    expect(result).toEqual({ outcome: 'completed', expired: ['wo-missing', 'wo-stopped'] });
    expect((await s.workOrderRepo.findWorkOrderById('wo-stopped'))?.state).toBe('stopped');
  });

  it('keeps an order whose stopped prerequisite was re-dispatched under a newer work order', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['a.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'stopped', ownedPaths: ['c.ts'], updatedAtIso: CREATED }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre-2', { ownedPaths: ['d.ts'], createdAtIso: LATER, updatedAtIso: INSIDE }));

    expect(await useCase(s, vi.fn(raised)).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect((await s.workOrderRepo.findWorkOrderById('wo-dep'))?.state).toBe('approved');
  });

  it('still expires a dead wait while the cap is full or the paths overlap live work, but not a live wait', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-dead', { prerequisiteWorkOrderIds: ['wo-gone'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-live-wait', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['z.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'implementing', ownedPaths: ['y.ts'], updatedAtIso: PAST }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-other', { state: 'implementing', updatedAtIso: PAST }));
    await s.executionJournal.saveCapacityReservation(capReservation('wo-other'));

    expect(await useCase(s, vi.fn(raised), { maxActiveRuns: 1 }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: ['wo-dead'] });
    expect((await s.workOrderRepo.findWorkOrderById('wo-live-wait'))?.state).toBe('approved');
  });

  it('a prerequisite re-dispatched after the candidate read stops the expiry', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['a.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'stopped', ownedPaths: ['c.ts'], updatedAtIso: CREATED }));
    const exclusive = async <T>(work: () => Promise<T>) => {
      await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre-2', { ownedPaths: ['d.ts'], createdAtIso: LATER, updatedAtIso: PAST }));
      return { outcome: 'ran' as const, value: await work() };
    };

    expect(await useCase(s, vi.fn(raised), { exclusive }).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect((await s.workOrderRepo.findWorkOrderById('wo-dep'))?.state).toBe('approved');
  });
});

describe('long-wait attention (waitAttentionHours)', () => {
  async function waiting() {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-wait', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['a.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'implementing', ownedPaths: ['c.ts'], updatedAtIso: DAY_LATER }));
    return s;
  }

  it('raises one attention item per order past the hours and releases nothing; not before', async () => {
    const s = await waiting();
    const attention = vi.fn(raised);
    const expiry = useCase(s, attention, { waitAttentionHours: 24 });

    expect(await expiry.expireApprovedWorkOrders('2026-12-16T09:59:00.000Z')).toEqual({ outcome: 'completed', expired: [] });
    expect(attention).not.toHaveBeenCalled();

    expect(await expiry.expireApprovedWorkOrders(DAY_LATER)).toEqual({ outcome: 'completed', expired: [] });
    await expiry.expireApprovedWorkOrders('2026-12-16T11:00:00.000Z');
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'work-order-waiting', subject: { kind: 'work-order', ref: 'wo-wait' } }),
      'work-execution',
    );
    expect((await s.workOrderRepo.findWorkOrderById('wo-wait'))?.state).toBe('approved');
  });

  it('dedupes per order across instances sharing a set, and retries after a refused notice', async () => {
    const s = await waiting();
    const waitNoticed = new Set<string>();
    const refused = vi.fn(async () => ({ outcome: 'refused' }));
    await useCase(s, refused, { waitNoticed }).expireApprovedWorkOrders(DAY_LATER);
    await useCase(s, refused, { waitNoticed }).expireApprovedWorkOrders(DAY_LATER);
    expect(refused).toHaveBeenCalledTimes(2);

    const attention = vi.fn(raised);
    await useCase(s, attention, { waitNoticed }).expireApprovedWorkOrders(DAY_LATER);
    await useCase(s, attention, { waitNoticed }).expireApprovedWorkOrders(DAY_LATER);
    expect(attention).toHaveBeenCalledTimes(1);
  });

  it('halted hours do not count, and an order with a run is not noticed', async () => {
    const s = await waiting();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-run', { ownedPaths: ['r.ts'] }));
    await s.runRepo.create(runFor('wo-run'));
    const attention = vi.fn(raised);

    await useCase(s, attention, { waitAttentionHours: 24 }).expireApprovedWorkOrders(DAY_LATER, '2026-12-16T05:00:00.000Z');
    expect(attention).not.toHaveBeenCalled();

    await useCase(s, attention, { waitAttentionHours: 24 }).expireApprovedWorkOrders(DAY_LATER);
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention.mock.calls[0]?.[0]).toMatchObject({ workOrderId: 'wo-wait' });
  });
});

describe('dead-wait grace and successors', () => {
  it('counts the TTL from the prerequisite stop, so a dependent is not released on the first pass after it', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['a.ts'] }));
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-pre', { state: 'stopped', ownedPaths: ['c.ts'], updatedAtIso: '2026-12-15T11:30:00.000Z', taskId: 'task-2' }));
    const expiry = useCase(s, vi.fn(raised));

    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(await expiry.expireApprovedWorkOrders('2026-12-15T13:30:00.000Z')).toEqual({ outcome: 'completed', expired: ['wo-dep'] });
  });

  it('a non-terminal order of the same plan, lane and task is a successor whatever its timestamp', () => {
    const dep = workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'], taskId: 'task-d' });
    const pre = workOrder('wo-pre', { state: 'stopped', createdAtIso: LATER });
    const skewed = workOrder('wo-pre-2', { createdAtIso: CREATED });
    expect(hasDeadPrerequisite(dep, [dep, pre, skewed])).toBe(false);
    expect(hasDeadPrerequisite(dep, [dep, pre, { ...skewed, state: 'stopped' }])).toBe(true);
  });
});

describe('dead waits follow stopped successors', () => {
  const EARLY = '2026-12-15T09:00:00.000Z';
  const STOP = '2026-12-15T11:30:00.000Z';
  const BAD = 'not-a-date';
  const dep = workOrder('wo-dep', { prerequisiteWorkOrderIds: ['wo-pre'], ownedPaths: ['a.ts'], taskId: 'task-d' });
  const stopped = (id: string, overrides: Partial<WorkOrderRecord> = {}) =>
    workOrder(id, { state: 'stopped', ownedPaths: [`${id}.ts`], ...overrides });
  const link = (id: string, supersedes: string, overrides: Partial<WorkOrderRecord> = {}) =>
    stopped(id, { taskId: `task-${id}`, supersedesWorkOrderId: supersedes, ...overrides });

  async function release(orders: readonly WorkOrderRecord[], nowIso: string) {
    const s = stores();
    for (const order of orders) {
      await s.workOrderRepo.saveWorkOrder(order);
    }
    return useCase(s, vi.fn(raised)).expireApprovedWorkOrders(nowIso);
  }

  it('releases a dependent when the prerequisite and every successor are stopped', async () => {
    const orders = [dep, stopped('wo-pre'), stopped('wo-pre-2', { createdAtIso: LATER }), link('wo-pre-3', 'wo-pre')];

    expect(await release(orders, PAST)).toEqual({ outcome: 'completed', expired: ['wo-dep'] });
  });

  it('keeps a dependent while a live or merged successor exists', () => {
    const pre = stopped('wo-pre');
    const live = workOrder('wo-live', { state: 'implementing' });
    const merged = workOrder('wo-merged', { state: 'merged', createdAtIso: LATER });
    const older = workOrder('wo-older', { state: 'merged', createdAtIso: EARLY });

    expect(hasDeadPrerequisite(dep, [dep, pre, live])).toBe(false);
    expect(hasDeadPrerequisite(dep, [dep, pre, merged])).toBe(false);
    expect(hasDeadPrerequisite(dep, [dep, pre, older])).toBe(true);
  });

  it('follows a chain of superseding orders and ends on a cycle', { timeout: 2000 }, () => {
    const chain = [dep, stopped('wo-pre'), link('wo-b', 'wo-pre'), link('wo-c', 'wo-b')];
    const live = link('wo-d', 'wo-c', { state: 'implementing' });
    const looped = [dep, stopped('wo-pre', { supersedesWorkOrderId: 'wo-c' }), link('wo-b', 'wo-pre'), link('wo-c', 'wo-b')];
    // A walk that never ends would read the store without limit; fail it instead of hanging.
    let reads = 0;
    looped[Symbol.iterator] = function* bounded(this: WorkOrderRecord[]) {
      reads += 1;
      if (reads > 50) {
        throw new Error('unbounded walk');
      }
      for (let index = 0; index < this.length; index += 1) {
        yield this[index] as WorkOrderRecord;
      }
      return undefined;
    };

    expect(hasDeadPrerequisite(dep, chain)).toBe(true);
    expect(hasDeadPrerequisite(dep, looped)).toBe(true);
    expect(hasDeadPrerequisite(dep, [...chain, live])).toBe(false);
  });

  it('counts the time to live from the latest stop in the chain', async () => {
    const orders = [
      dep,
      stopped('wo-pre'),
      stopped('wo-pre-2', { createdAtIso: LATER, updatedAtIso: CREATED }),
      link('wo-next', 'wo-pre-2', { updatedAtIso: STOP }),
    ];

    expect(deadWaitOf(dep, orders)).toEqual({ dead: true, stoppedAtIso: STOP });
    expect(await release(orders, PAST)).toEqual({ outcome: 'completed', expired: [] });
    expect(await release(orders, '2026-12-15T13:30:00.000Z')).toEqual({ outcome: 'completed', expired: ['wo-dep'] });
  });

  it('never releases on an unreadable stop time wherever it stands', async () => {
    const two = { ...dep, prerequisiteWorkOrderIds: ['wo-pre', 'wo-other-pre'] };
    const other = (updatedAtIso: string) => stopped('wo-other-pre', { taskId: 'task-o', updatedAtIso });
    const next = (id: string, updatedAtIso: string) => link(id, 'wo-pre', { updatedAtIso });
    const cases = (time: string): Record<string, readonly WorkOrderRecord[]> => ({
      firstPrerequisite: [two, stopped('wo-pre', { updatedAtIso: time }), other(STOP)],
      lastPrerequisite: [two, stopped('wo-pre', { updatedAtIso: STOP }), other(time)],
      firstSuccessor: [dep, stopped('wo-pre'), next('wo-a', time), next('wo-b', STOP)],
      lastSuccessor: [dep, stopped('wo-pre'), next('wo-a', STOP), next('wo-b', time)],
      ownTimeBeforeSuccessor: [dep, stopped('wo-pre', { updatedAtIso: time }), next('wo-a', STOP)],
    });

    for (const [name, orders] of Object.entries(cases(BAD))) {
      const [dependent] = orders as [WorkOrderRecord];
      expect(deadWaitOf(dependent, orders), name).toEqual({ dead: true, stoppedAtIso: BAD });
      expect(await release(orders, DAY_LATER), name).toEqual({ outcome: 'completed', expired: [] });
    }
    for (const [name, orders] of Object.entries(cases(CREATED))) {
      expect(await release(orders, DAY_LATER), name).toEqual({ outcome: 'completed', expired: ['wo-dep'] });
    }
    const absent = [dep, stopped('wo-pre', { updatedAtIso: undefined as never })];
    expect(expiredApprovedWorkOrders([dep], new Set(), DAY_LATER, 120, deadWaitOf(dep, absent).stoppedAtIso)).toEqual([]);
  });

  it('follows the chain through a stopped retry of the same lane and task', () => {
    const orders = [dep, stopped('wo-pre'), stopped('wo-pre-2', { createdAtIso: LATER })];
    const takeover = workOrder('wo-take', { state: 'implementing', taskId: 'task-9', supersedesWorkOrderId: 'wo-pre-2' });
    const unrelated = workOrder('wo-else', { state: 'implementing', taskId: 'task-9' });

    expect(hasDeadPrerequisite(dep, [...orders, takeover])).toBe(false);
    expect(hasDeadPrerequisite(dep, [dep, stopped('wo-pre'), unrelated])).toBe(true);
  });
});
