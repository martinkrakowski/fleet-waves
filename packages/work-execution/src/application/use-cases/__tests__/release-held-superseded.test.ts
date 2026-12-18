// A held record is not released when its lane has moved on since the hold: the lane merged an order after the hold, or has a newer order.
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const HELD_AT = '2026-11-07T10:00:00.000Z';
const NOW = '2026-11-07T12:00:00.000Z';
const BEFORE = '2026-11-07T09:00:00.000Z';
const AFTER = '2026-11-07T11:00:00.000Z';

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-b',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src'],
    policyRevision: 'rev-1',
    nowIso: HELD_AT,
    ...overrides,
  };
}

function stored(id: string, overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'proj-1',
    taskId: `task-${id}`,
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: [`packages/${id}/src`],
    policyRevision: 'rev-1',
    prerequisiteWorkOrderIds: [],
    state: 'merged',
    revision: 1,
    createdAtIso: BEFORE,
    updatedAtIso: BEFORE,
    ...overrides,
  };
}

async function setup() {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const inner = new HeldWorkOrderRepositoryAdapter();
  const failures = { list: false };
  const entries: string[] = [];
  const spyRepo = {
    findWorkOrderById: (id: string) => workOrderRepo.findWorkOrderById(id),
    listWorkOrdersByProject: async (projectId?: string) => {
      if (failures.list) throw new Error('boom');
      return workOrderRepo.listWorkOrdersByProject(projectId);
    },
    saveWorkOrder: (record: WorkOrderRecord) => workOrderRepo.saveWorkOrder(record),
  };
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo: spyRepo,
    heldWorkOrderRepo: inner,
    recordHeldRelease: async (entry) => {
      entries.push(entry.workOrderId);
    },
  });
  // wo-a blocks wo-b (same paths); wo-b is held at HELD_AT, then wo-a ends.
  await workOrderRepo.saveWorkOrder(stored('wo-a', { state: 'approved', ownedPaths: ['packages/a/src'], laneId: 'lane-other' }));
  expect(await useCase.registerWorkOrder(request())).toMatchObject({ outcome: 'refused', held: true });
  const end = async (state: WorkOrderRecord['state'] = 'merged') => {
    const current = (await workOrderRepo.findWorkOrderById('wo-a'))!;
    await workOrderRepo.saveWorkOrder({ ...current, state, revision: current.revision + 1 });
  };
  return { useCase, workOrderRepo, inner, entries, failures, end };
}

async function heldStill(inner: HeldWorkOrderRepositoryAdapter): Promise<boolean> {
  return (await inner.findByWorkOrderId('wo-b')).outcome === 'found';
}

describe('releaseHeldWorkOrders: a lane that has moved on', () => {
  it('releases as before when nothing on the lane changed since the hold', async () => {
    const s = await setup();
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
    expect(s.entries).toEqual(['wo-b']);
  });

  it('keeps the record held and reports it when an order of the same lane merged after the hold', async () => {
    const s = await setup();
    await s.workOrderRepo.saveWorkOrder(stored('wo-m', { createdAtIso: BEFORE, updatedAtIso: AFTER }));
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({
      outcome: 'completed',
      released: [],
      reheld: [],
      superseded: ['wo-b'],
    });
    expect(s.entries).toEqual([]);
    expect(await s.workOrderRepo.findWorkOrderById('wo-b')).toBeNull();
    expect(await heldStill(s.inner)).toBe(true);
  });

  it('keeps the record held and reports it when the lane has a newer order, whatever its state', async () => {
    for (const state of ['approved', 'stopped'] as const) {
      const s = await setup();
      await s.workOrderRepo.saveWorkOrder(stored('wo-n', { state, createdAtIso: AFTER, updatedAtIso: AFTER, ownedPaths: ['packages/n/src'] }));
      await s.end();
      expect(await s.useCase.releaseHeldWorkOrders(NOW)).toMatchObject({ released: [], superseded: ['wo-b'] });
      expect(await s.workOrderRepo.findWorkOrderById('wo-b')).toBeNull();
      expect(await heldStill(s.inner)).toBe(true);
    }
  });

  it('is not moved by an order merged before the hold, an equal time, or another lane', async () => {
    const s = await setup();
    await s.workOrderRepo.saveWorkOrder(stored('wo-old', { createdAtIso: BEFORE, updatedAtIso: BEFORE }));
    await s.workOrderRepo.saveWorkOrder(stored('wo-eq', { state: 'approved', createdAtIso: HELD_AT, updatedAtIso: HELD_AT }));
    await s.workOrderRepo.saveWorkOrder(stored('wo-lane', { laneId: 'lane-2', createdAtIso: AFTER, updatedAtIso: AFTER }));
    await s.workOrderRepo.saveWorkOrder(stored('wo-proj', { projectId: 'proj-2', createdAtIso: AFTER, updatedAtIso: AFTER }));
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
  });

  it('leaves the record held, reporting nothing, when a lane order has an unreadable time or the order list cannot be read', async () => {
    const s = await setup();
    await s.workOrderRepo.saveWorkOrder(stored('wo-bad', { createdAtIso: 'not a time', updatedAtIso: 'x' }));
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(await s.workOrderRepo.findWorkOrderById('wo-b')).toBeNull();
    const t = await setup();
    await t.end();
    t.failures.list = true;
    expect(await t.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(t.entries).toEqual([]);
    expect(await heldStill(t.inner)).toBe(true);
  });

  it('judges every record of one pass against the orders as they stood when the pass read them', async () => {
    const s = await setup();
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-d', taskId: 'task-d', ownedPaths: ['packages/d/src'] }))).toMatchObject({ outcome: 'registered' });
    // wo-d registered at HELD_AT; a second held record on the lane, released in the same pass as wo-b, is not superseded by it.
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
  });
});
