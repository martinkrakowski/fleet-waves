// The held release judges its records against one read of the work-order store, read again directly before each registration and after it.
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const HELD_AT = '2026-11-07T10:00:00.000Z';
const NOW = '2026-11-07T12:00:00.000Z';
const BEFORE = '2026-11-07T09:00:00.000Z';

function blocker(id: string, path: string): WorkOrderRecord {
  return {
    id,
    projectId: 'proj-1',
    taskId: `task-${id}`,
    laneId: `lane-${id}`,
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: [path],
    policyRevision: 'rev-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: BEFORE,
    updatedAtIso: BEFORE,
  };
}

function setup() {
  const orders = new WorkOrderRepositoryAdapter();
  const held = new HeldWorkOrderRepositoryAdapter();
  const reads = { count: 0, failing: false };
  const hooks: { afterSave?: (id: string) => Promise<void>; onHeldLookup?: (id: string) => Promise<void> } = {};
  const cleared: string[] = [];
  const counted = async <T>(read: () => Promise<T>): Promise<T> => {
    reads.count += 1;
    if (reads.failing) throw new Error('unreadable');
    return read();
  };
  const findHeld = held.findByWorkOrderId.bind(held);
  held.findByWorkOrderId = async (id) => {
    await hooks.onHeldLookup?.(id);
    return findHeld(id);
  };
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo: {
      findWorkOrderById: (id) => counted(() => orders.findWorkOrderById(id)),
      listWorkOrdersByProject: (projectId) => counted(() => orders.listWorkOrdersByProject(projectId)),
      saveWorkOrder: async (record) => {
        await orders.saveWorkOrder(record);
        await hooks.afterSave?.(record.id);
      },
    },
    heldWorkOrderRepo: held,
    recordHeldRelease: async (entry) => {
      cleared.push(entry.workOrderId);
    },
  });
  const hold = async (id: string, path: string) => {
    const result = await useCase.registerWorkOrder({
      workOrderId: id,
      projectId: 'proj-1',
      taskId: `task-${id}`,
      laneId: `lane-${id}`,
      repository: 'acme/fleet',
      baseCommit: '1111111111111111111111111111111111111111',
      ownedPaths: [path],
      policyRevision: 'rev-1',
      nowIso: HELD_AT,
    });
    expect(result).toMatchObject({ outcome: 'refused', held: true });
  };
  const end = async (id: string) => {
    const current = (await orders.findWorkOrderById(id))!;
    await orders.saveWorkOrder({ ...current, state: 'merged', revision: current.revision + 1 });
  };
  const release = async () => {
    reads.count = 0;
    return useCase.releaseHeldWorkOrders(NOW);
  };
  return { orders, held, reads, hooks, cleared, hold, end, release };
}

describe('releaseHeldWorkOrders: reads of the work-order store', () => {
  it('reads the store once for many held records whose blocker is still active', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    for (let i = 0; i < 60; i += 1) await s.hold(`wo-h${i}`, 'packages/p/src');
    expect(await s.release()).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(s.reads.count).toBe(1);
  });

  it('releases only the first of two held records that want the same paths, and holds the second on it', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    await s.hold('wo-a', 'packages/p/src');
    await s.hold('wo-b', 'packages/p/src');
    await s.end('wo-p');
    expect(await s.release()).toEqual({ outcome: 'completed', released: ['wo-a'], reheld: ['wo-b'] });
    expect(await s.held.findByWorkOrderId('wo-b')).toMatchObject({ outcome: 'found', record: { blockerId: 'wo-a' } });
  });

  it('judges the records after a registration against the store as the registration left it', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    await s.orders.saveWorkOrder(blocker('wo-q', 'packages/q/src'));
    await s.hold('wo-a', 'packages/p/src');
    await s.hold('wo-b', 'packages/q/src');
    await s.end('wo-p');
    s.hooks.afterSave = async (id) => {
      if (id === 'wo-a') await s.end('wo-q');
    };
    expect(await s.release()).toEqual({ outcome: 'completed', released: ['wo-a', 'wo-b'], reheld: [] });
  });

  it('reads the store again directly before a registration, so an order registered meanwhile is cleared and not registered twice', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    await s.hold('wo-a', 'packages/p/src');
    await s.end('wo-p');
    s.hooks.onHeldLookup = async (id) => {
      s.hooks.onHeldLookup = undefined;
      await s.orders.saveWorkOrder({ ...blocker(id, 'packages/other/src'), taskId: 'task-elsewhere' });
    };
    expect(await s.release()).toEqual({ outcome: 'completed', released: ['wo-a'], reheld: [] });
    expect(s.cleared).toEqual(['wo-a']);
    expect(await s.held.findByWorkOrderId('wo-a')).toEqual({ outcome: 'not-found' });
    expect(await s.orders.findWorkOrderById('wo-a')).toMatchObject({ taskId: 'task-elsewhere', revision: 1 });
  });

  it('releases nothing from an unreadable store, and does not read it again for every record', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    for (const id of ['wo-a', 'wo-b', 'wo-c']) await s.hold(id, 'packages/p/src');
    await s.end('wo-p');
    s.reads.failing = true;
    expect(await s.release()).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(s.reads.count).toBe(1);
    expect(s.cleared).toEqual([]);
    for (const id of ['wo-a', 'wo-b', 'wo-c']) {
      expect(await s.orders.findWorkOrderById(id)).toBeNull();
      expect(await s.held.findByWorkOrderId(id)).toMatchObject({ outcome: 'found' });
    }
  });

  it('keeps a releasable record held when the read directly before its registration fails', async () => {
    const s = setup();
    await s.orders.saveWorkOrder(blocker('wo-p', 'packages/p/src'));
    await s.hold('wo-a', 'packages/p/src');
    await s.end('wo-p');
    s.hooks.onHeldLookup = async () => {
      s.reads.failing = true;
    };
    expect(await s.release()).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(await s.orders.findWorkOrderById('wo-a')).toBeNull();
    expect(await s.held.findByWorkOrderId('wo-a')).toMatchObject({ outcome: 'found' });
  });
});
