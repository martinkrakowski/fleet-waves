// C2: an approved work order with no run after the TTL is released with a journal event and one attention item.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { expiredApprovedWorkOrders } from '../../../domain/work-order-expiry.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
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

function stores(dir?: string) {
  const options = dir === undefined ? {} : { stateDir: dir };
  return {
    workOrderRepo: new WorkOrderRepositoryAdapter(options),
    runRepo: new LaneRunRepositoryAdapter(options),
    executionJournal: new ExecutionJournalAdapter(options),
  };
}

function useCase(s: Pick<ReturnType<typeof stores>, 'runRepo' | 'executionJournal'> & { workOrderRepo: Pick<WorkOrderRepositoryAdapter, 'listWorkOrdersByProject' | 'saveWorkOrder'> }, attention: (body: unknown, actor: string) => Promise<unknown>, ttlMinutes = 120) {
  return new ExpireApprovedWorkOrdersUseCase({ ...s, recordAttentionItem: attention, ttlMinutes });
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
});

describe('ExpireApprovedWorkOrdersUseCase (C2)', () => {
  it('expires an approved order with no run: journal event, one attention item, work order stopped', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(async () => ({ outcome: 'raised' }));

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
    const attention = vi.fn(async () => ({ outcome: 'raised' }));

    expect(await useCase(s, attention).expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    expect((await s.workOrderRepo.findWorkOrderById('wo-run'))?.state).toBe('approved');
    expect((await s.workOrderRepo.findWorkOrderById('wo-fresh'))?.state).toBe('approved');
    expect(attention).not.toHaveBeenCalled();
  });

  it('emits the attention item once across repeated passes', async () => {
    const s = stores();
    await s.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
    const attention = vi.fn(async () => ({ outcome: 'raised' }));
    const expiry = useCase(s, attention);

    await expiry.expireApprovedWorkOrders(PAST);
    expect(await expiry.expireApprovedWorkOrders(PAST)).toEqual({ outcome: 'completed', expired: [] });

    expect(attention).toHaveBeenCalledTimes(1);
    expect(await s.executionJournal.listJournalEntriesForAttempt('work-order-expired-wo-1')).toHaveLength(1);
  });

  it('is restart safe: a crash after the journal and attention steps replays without a second journal entry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'c2-'));
    try {
      const first = stores(dir);
      await first.workOrderRepo.saveWorkOrder(workOrder('wo-1'));
      const failingSave = {
        ...first,
        workOrderRepo: { ...first.workOrderRepo, listWorkOrdersByProject: (id?: string) => first.workOrderRepo.listWorkOrdersByProject(id), saveWorkOrder: async () => { throw new Error('crash'); } },
      };
      const attention = vi.fn(async () => ({ outcome: 'raised' }));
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
