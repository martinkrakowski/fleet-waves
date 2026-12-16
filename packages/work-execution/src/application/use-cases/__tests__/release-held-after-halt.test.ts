// CB37: an order held on a blocker is registered again by the first conductor pass that is not halted.
import { describe, expect, it } from 'vitest';

import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const NOW_ISO = '2026-12-15T23:00:00.000Z';

function request(overrides: Partial<RegisterWorkOrderRequest>): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-successor',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src'],
    policyRevision: 'rev-1',
    nowIso: NOW_ISO,
    ...overrides,
  };
}

async function setup() {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const held = new HeldWorkOrderRepositoryAdapter();
  const journal: string[] = [];
  const register = new RegisterWorkOrderUseCase({
    workOrderRepo,
    heldWorkOrderRepo: held,
    recordHeldRelease: async (entry) => {
      journal.push(entry.workOrderId);
    },
  });
  expect(await register.registerWorkOrder(request({ workOrderId: 'wo-blocker' }))).toMatchObject({ outcome: 'registered' });
  expect(await register.registerWorkOrder(request({}))).toMatchObject({ outcome: 'refused', held: true });
  const blocker = (await workOrderRepo.findWorkOrderById('wo-blocker'))!;
  const halt = new ConductorHaltAdapter();
  const pass = () =>
    new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: new LaneRunRepositoryAdapter(),
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }) },
      now: () => NOW_ISO,
      releaseHeldWorkOrders: (nowIso) => register.releaseHeldWorkOrders(nowIso),
    }).runPass({ holderId: 'driver-example-1', nowIso: NOW_ISO });
  const finishBlocker = async () => workOrderRepo.saveWorkOrder({ ...blocker, state: 'merged', revision: blocker.revision + 1 });
  return { workOrderRepo, held, journal, halt, pass, finishBlocker };
}

describe('held work-order release across a halt (CB37)', () => {
  it('is not registered while the conductor is still halted, whatever the blocker', async () => {
    const s = await setup();
    await s.finishBlocker();
    await s.halt.set({ halted: true, nowIso: NOW_ISO });

    expect(await s.pass()).toMatchObject({ outcome: 'completed', halted: true });
    expect(await s.pass()).toMatchObject({ outcome: 'completed', halted: true });

    expect(await s.workOrderRepo.findWorkOrderById('wo-successor')).toBeNull();
    expect((await s.held.findByWorkOrderId('wo-successor')).outcome).toBe('found');
    expect(s.journal).toEqual([]);
  });

  it('is registered approved by the first pass after the halt clears, journalled first and deleted from the held store', async () => {
    const s = await setup();
    await s.halt.set({ halted: true, nowIso: NOW_ISO });
    await s.finishBlocker();
    expect(await s.pass()).toMatchObject({ halted: true });
    expect(await s.workOrderRepo.findWorkOrderById('wo-successor')).toBeNull();

    await s.halt.set({ halted: false, nowIso: NOW_ISO });
    expect(await s.pass()).toMatchObject({ outcome: 'completed', halted: false });

    expect(await s.workOrderRepo.findWorkOrderById('wo-successor')).toMatchObject({ state: 'approved' });
    expect((await s.held.findByWorkOrderId('wo-successor')).outcome).toBe('not-found');
    expect(s.journal).toEqual(['wo-successor']);
  });

  it('stays held after the halt clears while its blocker is still active, and is registered once the blocker ends', async () => {
    const s = await setup();
    await s.halt.set({ halted: true, nowIso: NOW_ISO });
    expect(await s.pass()).toMatchObject({ halted: true });
    await s.halt.set({ halted: false, nowIso: NOW_ISO });
    expect(await s.pass()).toMatchObject({ halted: false });
    expect(await s.workOrderRepo.findWorkOrderById('wo-successor')).toBeNull();

    await s.finishBlocker();
    expect(await s.pass()).toMatchObject({ halted: false });
    expect(await s.workOrderRepo.findWorkOrderById('wo-successor')).toMatchObject({ state: 'approved' });
  });
});
