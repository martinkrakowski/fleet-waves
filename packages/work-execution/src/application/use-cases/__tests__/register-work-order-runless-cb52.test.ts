// CB52: a new registration supersedes a run-less approved order of the same lane only when the order
// is idle (no run, attempt or reservation, no unmerged prerequisite), at least 10 minutes old by the
// injected clock; the superseded order is stopped. A live order keeps blocking.
import { describe, expect, it } from 'vitest';

import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const T0 = Date.parse('2026-12-17T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const minutes = (n: number): number => n * 60_000;

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'dc8-1217a',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-dc8',
    planProjectId: 'proj-1',
    planId: 'plan-a',
    planLaneId: 'lane-dc8',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src/x.ts'],
    policyRevision: 'rev-1',
    nowIso: iso(T0),
    ...overrides,
  };
}

interface Options {
  runs?: readonly string[] | 'throw';
  attempts?: readonly string[];
  reservations?: readonly string[];
}

function setup(options: Options = {}) {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  let now = T0;
  const runRepo = {
    list: async () => {
      if (options.runs === 'throw') throw new Error('boom');
      return (options.runs ?? []).map((workOrderId) => ({ workOrderId })) as never;
    },
  };
  const attemptRepo = {
    listAttemptsByWorkOrder: async (id: string) => (options.attempts ?? []).filter((a) => a === id).map((a) => ({ id: a })) as never,
  };
  const executionJournal = {
    listJournalEntriesForAttempt: async () => [],
    listActiveReservations: async () => (options.reservations ?? []).map((workOrderId) => ({ workOrderId, held: true })) as never,
  };
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo,
    runRepo,
    attemptRepo,
    executionJournal,
    clock: () => now,
  });
  return { workOrderRepo, useCase, advance: (ms: number) => void (now += ms) };
}

describe('RegisterWorkOrderUseCase supersede of run-less approved orders (CB52)', () => {
  it('supersedes an idle same-lane order at least 10 minutes old and stops it', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request());
    s.advance(minutes(10));
    const again = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }));
    expect(again).toMatchObject({ outcome: 'registered' });
    const old = await s.workOrderRepo.findWorkOrderById('dc8-1217a');
    // A stopped (terminal) order cannot be started.
    expect(old).toMatchObject({ state: 'stopped', revision: 2 });
  });

  it.each([
    ['a different plan with the same lane id', { planId: 'plan-b' }],
    ['a different task', { taskId: 'task-2' }],
    ['no plan ref on the new registration', { planProjectId: undefined, planId: undefined, planLaneId: undefined }],
  ] as const)('does not supersede across %s', async (_name, overrides) => {
    const s = setup();
    await s.useCase.registerWorkOrder(request());
    s.advance(minutes(60));
    const other = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b', ...overrides }));
    expect(other).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
    expect(await s.workOrderRepo.findWorkOrderById('dc8-1217a')).toMatchObject({ state: 'approved' });
  });

  it('does not supersede an order recorded without a plan ref', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request({ planProjectId: undefined, planId: undefined, planLaneId: undefined }));
    s.advance(minutes(60));
    const other = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }));
    expect(other).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap' });
  });

  it('keeps blocking an order under 10 minutes old', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request());
    s.advance(minutes(9));
    const again = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }));
    expect(again).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
    expect(await s.workOrderRepo.findWorkOrderById('dc8-1217a')).toMatchObject({ state: 'approved' });
  });

  it('never releases by age alone: another lane keeps blocking however old', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request());
    s.advance(minutes(24 * 60));
    const other = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc9-1217a', laneId: 'lane-dc9', planLaneId: 'lane-dc9' }));
    expect(other).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
  });

  it('does not match lanes by a shared id prefix (fix-login vs fix-logout)', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request({ workOrderId: 'fix-login', laneId: 'fix-login', planLaneId: 'fix-login' }));
    s.advance(minutes(60));
    const other = await s.useCase.registerWorkOrder(request({ workOrderId: 'fix-logout', laneId: 'fix-logout', planLaneId: 'fix-logout' }));
    expect(other).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'fix-login' });
    expect(await s.workOrderRepo.findWorkOrderById('fix-login')).toMatchObject({ state: 'approved' });
  });

  it('keeps blocking an order waiting on an unmerged prerequisite', async () => {
    const s = setup();
    await s.useCase.registerWorkOrder(request({ workOrderId: 'pre-1', laneId: 'lane-pre', ownedPaths: ['packages/z'] }));
    await s.useCase.registerWorkOrder(request({ prerequisiteWorkOrderIds: ['pre-1'] }));
    s.advance(minutes(60));
    const again = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }));
    expect(again).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
  });

  it.each([
    ['a run', { runs: ['dc8-1217a'] }],
    ['a start attempt', { attempts: ['dc8-1217a'] }],
    ['a held reservation', { reservations: ['dc8-1217a'] }],
    ['an unreadable run store', { runs: 'throw' as const }],
  ] as const)('keeps blocking an order with %s', async (_name, options) => {
    const s = setup(options as Options);
    await s.useCase.registerWorkOrder(request());
    s.advance(minutes(60));
    const again = await s.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }));
    expect(again).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', blockerId: 'dc8-1217a' });
    expect(await s.workOrderRepo.findWorkOrderById('dc8-1217a')).toMatchObject({ state: 'approved' });
  });

  it('fails closed on a future or unreadable timestamp and ignores request.nowIso', async () => {
    const future = setup();
    await future.useCase.registerWorkOrder(request({ nowIso: iso(T0 + minutes(120)) }));
    future.advance(minutes(60));
    expect(await future.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }))).toMatchObject({ outcome: 'refused' });

    const bad = setup();
    await bad.useCase.registerWorkOrder(request({ nowIso: 'not-a-time' as string }));
    bad.advance(minutes(60));
    expect(await bad.useCase.registerWorkOrder(request({ workOrderId: 'dc8-1217b' }))).toMatchObject({ outcome: 'refused' });

    // A far-future request.nowIso on the new registration does not age the old order.
    const claimed = setup();
    await claimed.useCase.registerWorkOrder(request());
    const result = await claimed.useCase.registerWorkOrder(
      request({ workOrderId: 'dc8-1217b', nowIso: iso(T0 + minutes(24 * 60)) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap' });
  });
});
