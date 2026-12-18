// CB52: an approved work order with no run stops holding its owned paths when a new registration
// of the same unit supersedes it, or once it is older than the grace. A live order still blocks.
import { describe, expect, it } from 'vitest';

import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const T0 = '2026-12-17T00:00:00.000Z';
const hoursLater = (hours: number): string => new Date(Date.parse(T0) + hours * 3_600_000).toISOString();

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'dc8-1217a',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src/x.ts'],
    policyRevision: 'rev-1',
    nowIso: T0,
    ...overrides,
  };
}

function setup(runWorkOrderIds: readonly string[] | 'throw', extra: { runlessApprovedGraceMinutes?: number } = {}) {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const runRepo = {
    list: async () => {
      if (runWorkOrderIds === 'throw') throw new Error('boom');
      return runWorkOrderIds.map((workOrderId) => ({ workOrderId })) as never;
    },
  };
  return { workOrderRepo, useCase: new RegisterWorkOrderUseCase({ workOrderRepo, runRepo, ...extra }) };
}

describe('RegisterWorkOrderUseCase run-less approved orders (CB52)', () => {
  it('lets a new registration of the same unit supersede its own run-less approved order', async () => {
    const { useCase } = setup([]);
    expect(await useCase.registerWorkOrder(request())).toMatchObject({ outcome: 'registered' });
    const again = await useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b', nowIso: hoursLater(1) }));
    expect(again).toMatchObject({ outcome: 'registered' });
  });

  it('does not let a different unit take the paths of a fresh run-less order', async () => {
    const { useCase } = setup([]);
    await useCase.registerWorkOrder(request());
    const other = await useCase.registerWorkOrder(request({ workOrderId: 'dc9-1217a', nowIso: hoursLater(1) }));
    expect(other).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
  });

  it('stops counting a run-less approved order older than the grace (default 6h)', async () => {
    const { useCase } = setup([]);
    await useCase.registerWorkOrder(request());
    const justInside = await useCase.registerWorkOrder(request({ workOrderId: 'dc9-1217a', nowIso: hoursLater(5.9) }));
    expect(justInside).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap' });
    const past = await useCase.registerWorkOrder(request({ workOrderId: 'dc12-1217a', nowIso: hoursLater(6) }));
    expect(past).toMatchObject({ outcome: 'registered' });
  });

  it('honours a configured grace', async () => {
    const { useCase } = setup([], { runlessApprovedGraceMinutes: 30 });
    await useCase.registerWorkOrder(request());
    const result = await useCase.registerWorkOrder(request({ workOrderId: 'dc9-1217a', nowIso: hoursLater(1) }));
    expect(result).toMatchObject({ outcome: 'registered' });
  });

  it('keeps blocking when a run names the order, even same unit and past the grace', async () => {
    const { useCase } = setup(['dc8-1217a']);
    await useCase.registerWorkOrder(request());
    const sameUnit = await useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b', nowIso: hoursLater(12) }));
    expect(sameUnit).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
  });

  it('fails closed when the runs cannot be read', async () => {
    const { useCase } = setup('throw');
    await useCase.registerWorkOrder(request());
    const result = await useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b', nowIso: hoursLater(12) }));
    expect(result).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap' });
  });
});
