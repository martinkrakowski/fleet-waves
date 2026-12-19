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

async function setup(options: { readonly reverseStore?: boolean; readonly blockerLane?: string; readonly extraHeld?: () => unknown[] } = {}) {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const inner = new HeldWorkOrderRepositoryAdapter();
  const failures = { list: false };
  const calls = { list: 0 };
  const entries: string[] = [];
  const listed: string[] = [];
  // The held store listing, in store order or reversed, remembering the order the pass was handed.
  const heldRepo = {
    listHeldWorkOrders: async () => {
      const result = await inner.listHeldWorkOrders();
      if (result.outcome !== 'ok') return result;
      const all = [...result.records, ...(options.extraHeld?.() ?? [])] as typeof result.records;
      const records = options.reverseStore === true ? [...all].reverse() : all;
      listed.splice(0, listed.length, ...records.map((r) => r.workOrderId));
      return { ...result, records };
    },
    findByWorkOrderId: (id: string) => inner.findByWorkOrderId(id),
    findByIntentId: (id: string) => inner.findByIntentId(id),
    recordHoldIntent: (r: Parameters<typeof inner.recordHoldIntent>[0]) => inner.recordHoldIntent(r),
    completeHoldIntent: (i: Parameters<typeof inner.completeHoldIntent>[0]) => inner.completeHoldIntent(i),
    deleteHeldWorkOrder: (id: string, digest: string) => inner.deleteHeldWorkOrder(id, digest),
    updateHeldBlocker: (i: Parameters<NonNullable<typeof inner.updateHeldBlocker>>[0]) => inner.updateHeldBlocker!(i),
  };
  const spyRepo = {
    findWorkOrderById: (id: string) => workOrderRepo.findWorkOrderById(id),
    listWorkOrdersByProject: async (projectId?: string) => {
      calls.list += 1;
      if (failures.list) throw new Error('boom');
      return workOrderRepo.listWorkOrdersByProject(projectId);
    },
    saveWorkOrder: (record: WorkOrderRecord) => workOrderRepo.saveWorkOrder(record),
  };
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo: spyRepo,
    heldWorkOrderRepo: heldRepo,
    recordHeldRelease: async (entry) => {
      entries.push(entry.workOrderId);
    },
  });
  // wo-a blocks wo-b (same paths); wo-b is held at HELD_AT, then wo-a ends.
  await workOrderRepo.saveWorkOrder(stored('wo-a', { state: 'approved', ownedPaths: ['packages/a/src'], laneId: options.blockerLane ?? 'lane-other' }));
  expect(await useCase.registerWorkOrder(request())).toMatchObject({ outcome: 'refused', held: true });
  const end = async (state: WorkOrderRecord['state'] = 'merged', updatedAtIso: string = BEFORE) => {
    const current = (await workOrderRepo.findWorkOrderById('wo-a'))!;
    await workOrderRepo.saveWorkOrder({ ...current, state, updatedAtIso, revision: current.revision + 1 });
  };
  return { useCase, workOrderRepo, inner, entries, failures, calls, listed, end };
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

  it('keeps a record held, as intended, when the blocker on its OWN lane merged after the hold: the lane\'s work merged, so the request is superseded', async () => {
    const s = await setup({ blockerLane: 'lane-1' });
    await s.end('merged', AFTER);
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [], superseded: ['wo-b'] });
    expect(await s.workOrderRepo.findWorkOrderById('wo-b')).toBeNull();
    expect(await heldStill(s.inner)).toBe(true);
  });

  it('never lets a malformed held record of the same lane and a later time keep a valid one held', async () => {
    let real: Record<string, unknown> | null = null;
    const s = await setup({
      extraHeld: () => (real === null ? [] : [{ ...real, workOrderId: 'wo-zbad', heldAtIso: AFTER, requestDigest: 'not-a-digest' }, { ...real, workOrderId: 'wo-zbad2', heldAtIso: AFTER, request: { ...(real.request as object), ownedPaths: 'nope' } }]),
    });
    real = (await s.inner.findByWorkOrderId('wo-b') as unknown as { record: Record<string, unknown> }).record;
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toMatchObject({ released: ['wo-b'] });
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

  it('supersedes an older held request of the lane by a later held one, so only the latest is released', async () => {
    const s = await setup();
    // A later held request of the same lane, blocked by the same order (held at AFTER).
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-a2', taskId: 'task-2', nowIso: AFTER }))).toMatchObject({ held: true });
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({
      outcome: 'completed',
      released: ['wo-a2'],
      reheld: [],
      superseded: ['wo-b'],
    });
    expect(await s.workOrderRepo.findWorkOrderById('wo-b')).toBeNull();
    expect((await s.workOrderRepo.findWorkOrderById('wo-a2'))?.state).toBe('approved');
    expect(await heldStill(s.inner)).toBe(true);
  });

  it('picks one of two requests held at the same instant, the later work order id, whatever the store order', async () => {
    const seen: string[][] = [];
    for (const reverseStore of [false, true]) {
      const s = await setup({ reverseStore });
      // setup() holds wo-b; hold wo-c at the same instant (ids are only compared as strings to break the tie).
      expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-c', taskId: 'task-c' }))).toMatchObject({ held: true });
      await s.end();
      expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-c'], reheld: [], superseded: ['wo-b'] });
      seen.push([...s.listed]);
    }
    // The pass really was handed the two records in opposite orders.
    expect(seen).toEqual([['wo-b', 'wo-c'], ['wo-c', 'wo-b']]);
  });

  it('spends no forge read on a superseded record: only the later record\'s blocker is read', async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter();
    const inner = new HeldWorkOrderRepositoryAdapter();
    const prs = new Map<number, { state: 'open' | 'merged'; files: string[] }>([
      [41, { state: 'open', files: ['packages/a/src/x.ts'] }],
      [42, { state: 'open', files: ['packages/b/src/y.ts'] }],
    ]);
    const reads: number[] = [];
    const forgeRead = {
      isConfigured: () => true,
      readPullRequest: async (read: { ref: unknown }) => {
        const number = (read.ref as { number: number }).number;
        reads.push(number);
        return { outcome: 'found', pullRequest: { number, state: prs.get(number)!.state } } as never;
      },
      listOpenPullRequestsByBase: async () => ({
        outcome: 'listed',
        pullRequests: [...prs.entries()].filter(([, pr]) => pr.state === 'open').map(([number]) => ({ number, headSha: 'f'.repeat(40), baseRef: 'main' })),
      }),
      readPullRequestChangedFiles: async (read: { pullRequestNumber: number }) => ({ outcome: 'found', files: prs.get(read.pullRequestNumber)?.files ?? [] }),
    } as never;
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo, heldWorkOrderRepo: inner, forgeRead, recordHeldRelease: async () => undefined });
    expect(await useCase.registerWorkOrder(request({ ownedPaths: ['packages/a/src'] }))).toMatchObject({ held: true, blockerId: '41' });
    expect(await useCase.registerWorkOrder(request({ workOrderId: 'wo-b2', taskId: 'task-2', nowIso: AFTER, ownedPaths: ['packages/b/src'] }))).toMatchObject({ held: true, blockerId: '42' });
    prs.get(41)!.state = 'merged';
    prs.get(42)!.state = 'merged';
    reads.length = 0;
    expect(await useCase.releaseHeldWorkOrders(NOW)).toMatchObject({ released: ['wo-b2'], superseded: ['wo-b'] });
    expect(reads).toEqual([42]);
  });

  it('keeps the request held, without a report, when an order of the project has no readable lane', async () => {
    const s = await setup();
    await s.workOrderRepo.saveWorkOrder(stored('wo-nolane', { laneId: undefined as never }));
    await s.workOrderRepo.saveWorkOrder(stored('wo-otherproject', { projectId: 'proj-2', laneId: undefined as never }));
    await s.end();
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(await heldStill(s.inner)).toBe(true);
  });

  it('does not retry a failed order-list read for every record of the pass', async () => {
    const s = await setup();
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-e', taskId: 'task-e', laneId: 'lane-e', ownedPaths: ['packages/e/src'] }))).toMatchObject({ outcome: 'registered' });
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-f', taskId: 'task-f', laneId: 'lane-f', ownedPaths: ['packages/e/src'] }))).toMatchObject({ held: true });
    await s.end();
    s.failures.list = true;
    s.calls.list = 0;
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(s.calls.list).toBe(1);
  });

  it('reads the project orders once per pass, not once per record', async () => {
    const s = await setup();
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-e', taskId: 'task-e', laneId: 'lane-e', ownedPaths: ['packages/e/src'] }))).toMatchObject({ outcome: 'registered' });
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-f', taskId: 'task-f', laneId: 'lane-f', ownedPaths: ['packages/e/src'] }))).toMatchObject({ held: true });
    expect(await s.useCase.registerWorkOrder(request({ workOrderId: 'wo-g', taskId: 'task-g', laneId: 'lane-g', ownedPaths: ['packages/e/src'] }))).toMatchObject({ held: true });
    s.calls.list = 0;
    // Three held records, none released (blockers active): the supersession read of the pass happens once.
    expect(await s.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(s.calls.list).toBe(1);
  });
});
