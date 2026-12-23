// BRIEFSIZE-1: the owned-file cap of one brief at work-order registration, the
// split waiver that lifts it, and the waiver's journey through the held store.
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import {
  computeRegisterWorkOrderRequestDigest,
  pureSha256Hex,
} from '../../../domain/held-work-order.js';
import type { HeldWorkOrderRequestSnapshot } from '../../../domain/held-work-order.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import {
  RegisterWorkOrderUseCase,
  type RegisterWorkOrderDependencies,
} from '../RegisterWorkOrderUseCase.use-case.js';

const T0 = '2026-12-20T10:00:00.000Z';
const T1 = '2026-12-20T11:00:00.000Z';
const T2 = '2026-12-20T12:00:00.000Z';
const T3 = '2026-12-20T13:00:00.000Z';
const WAIVER = 'The brief is one unit; splitting it would break the fixture contract.';
/** A reason carrying a control character (BEL). */
const CONTROL_REASON = 'split because\u0007of the fixture';

/** `count` distinct repo-relative owned paths. */
function paths(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `packages/p${index}/src`);
}

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-new',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: paths(2),
    policyRevision: 'rev-1',
    nowIso: T0,
    ...overrides,
  };
}

function setup(deps: Partial<RegisterWorkOrderDependencies> = {}) {
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const heldWorkOrderRepo = new HeldWorkOrderRepositoryAdapter();
  const saved: WorkOrderRecord[] = [];
  const spyRepo = {
    findWorkOrderById: (id: string) => workOrderRepo.findWorkOrderById(id),
    listWorkOrdersByProject: (projectId?: string) => workOrderRepo.listWorkOrdersByProject(projectId),
    saveWorkOrder: async (record: WorkOrderRecord) => {
      saved.push(record);
      await workOrderRepo.saveWorkOrder(record);
    },
  };
  const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: spyRepo, heldWorkOrderRepo, ...deps });
  return { useCase, workOrderRepo, heldWorkOrderRepo, saved };
}

describe('RegisterWorkOrderUseCase owned-path cap (BRIEFSIZE-1)', () => {
  it('registers a work order that owns exactly six files without a split waiver', async () => {
    const { useCase, saved } = setup();
    const result = await useCase.registerWorkOrder(request({ ownedPaths: paths(6) }));
    expect(result.outcome).toBe('registered');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.ownedPaths).toHaveLength(6);
  });

  it('refuses a work order that owns seven files without a split waiver and writes nothing', async () => {
    const { useCase, saved, heldWorkOrderRepo } = setup();
    const result = await useCase.registerWorkOrder(request({ ownedPaths: paths(7) }));
    expect(result).toEqual({ outcome: 'refused', reason: 'owned-paths-exceed-cap' });
    expect(saved).toEqual([]);
    expect(await heldWorkOrderRepo.listHeldWorkOrders()).toEqual({ outcome: 'ok', records: [] });
  });

  it('registers a work order that owns seven files when a valid split waiver is given', async () => {
    const { useCase, saved } = setup();
    const result = await useCase.registerWorkOrder(
      request({ ownedPaths: paths(7), splitWaiver: WAIVER }),
    );
    expect(result.outcome).toBe('registered');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.ownedPaths).toHaveLength(7);
  });

  it('registers a unit over a lower tier budget with a warning, and without one when a reason is given', async () => {
    const { useCase } = setup({ unitSize: { tier2: { maxOwnedFiles: 3 } } });
    const WARNING = '4 owned files, over the budget of 3 (installation); cut the unit smaller, or keep it and say why';
    const owned = (unit: string, count: number) => paths(count).map((path) => `${path}/${unit}`);
    expect(await useCase.registerWorkOrder(request({ workOrderId: 'wo-1', ownedPaths: owned('a', 4), risk: 'high' }))).toMatchObject({
      outcome: 'registered', sizeWarnings: [WARNING],
    });
    const quiet = [
      request({ workOrderId: 'wo-2', ownedPaths: owned('b', 3), risk: 'high' }),
      request({ workOrderId: 'wo-3', ownedPaths: owned('c', 4), risk: 'standard' }),
      request({ workOrderId: 'wo-4', ownedPaths: owned('d', 4), risk: 'high', splitWaiver: WAIVER }),
    ];
    for (const each of quiet) {
      const result = await useCase.registerWorkOrder(each);
      expect(result.outcome).toBe('registered');
      expect(result).not.toHaveProperty('sizeWarnings');
    }
  });

  it('lifts the cap to a higher tier budget', async () => {
    const { useCase } = setup({ unitSize: { tier2: { maxOwnedFiles: 8 } } });
    expect((await useCase.registerWorkOrder(request({ ownedPaths: paths(8) }))).outcome).toBe('registered');
    expect(await useCase.registerWorkOrder(request({ workOrderId: 'wo-9', ownedPaths: paths(9) }))).toEqual({
      outcome: 'refused', reason: 'owned-paths-exceed-cap',
    });
  });

  it('keeps the trimmed split waiver reason with a held registration', async () => {
    const { useCase, heldWorkOrderRepo } = setup();
    await useCase.registerWorkOrder(
      request({ workOrderId: 'wo-a', ownedPaths: ['packages/a/src'], nowIso: T0 }),
    );
    const held = await useCase.registerWorkOrder(
      request({
        workOrderId: 'wo-b',
        ownedPaths: ['packages/a/src', ...paths(6)],
        splitWaiver: `  ${WAIVER}  `,
        nowIso: T1,
      }),
    );
    expect(held).toMatchObject({ outcome: 'refused', held: true });
    const stored = await heldWorkOrderRepo.findByWorkOrderId('wo-b');
    expect(stored.outcome === 'found' && stored.record.request?.splitWaiver).toBe(WAIVER);
  });

  it('refuses a blank split waiver with invalid-request and the field splitWaiver', async () => {
    const { useCase, saved } = setup();
    for (const value of ['', '   ', '\t\n']) {
      const result = await useCase.registerWorkOrder(
        request({ ownedPaths: paths(7), splitWaiver: value }),
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'splitWaiver' });
    }
    expect(JSON.stringify(await useCase.registerWorkOrder(request({ ownedPaths: paths(7), splitWaiver: '   ' })))).not.toContain('   ');
    expect(saved).toEqual([]);
  });

  it('refuses a control-character split waiver with invalid-request and the field splitWaiver', async () => {
    const { useCase, saved } = setup();
    const result = await useCase.registerWorkOrder(
      request({ ownedPaths: paths(7), splitWaiver: CONTROL_REASON }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'splitWaiver' });
    expect(JSON.stringify(result)).not.toContain(CONTROL_REASON);
    expect(saved).toEqual([]);
  });

  it('refuses an over-512-code-unit split waiver with invalid-request and the field splitWaiver', async () => {
    const { useCase, saved } = setup();
    const value = 'r'.repeat(513);
    const result = await useCase.registerWorkOrder(
      request({ ownedPaths: paths(7), splitWaiver: value }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'splitWaiver' });
    expect(JSON.stringify(result)).not.toContain(value);
    expect(saved).toEqual([]);
  });

  it('accepts a split waiver of exactly 512 code units', async () => {
    const { useCase } = setup();
    const value = 'r'.repeat(512);
    const result = await useCase.registerWorkOrder(
      request({ ownedPaths: paths(7), splitWaiver: value }),
    );
    expect(result.outcome).toBe('registered');
  });

  it('refuses a secret-shaped split waiver with invalid-request and the field splitWaiver', async () => {
    const { useCase, saved } = setup();
    const secret = ['ghp', '_', 'x'.repeat(36)].join('');
    const result = await useCase.registerWorkOrder(
      request({ ownedPaths: paths(7), splitWaiver: `token ${secret}` }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'splitWaiver' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(saved).toEqual([]);
  });

  it('refuses a split waiver that is not a string with invalid-request and the field splitWaiver', async () => {
    const { useCase, saved } = setup();
    for (const value of [null, 42, true, {}, ['a'], { length: 2, 0: 'a' }]) {
      const result = await useCase.registerWorkOrder(
        request({ ownedPaths: paths(7), splitWaiver: value as never }),
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'splitWaiver' });
    }
    expect(saved).toEqual([]);
  });

  it('refuses a throwing split waiver getter as invalid-request with the field request, without calling it', async () => {
    const { useCase, saved } = setup();
    let calls = 0;
    const hostile = { ...request({ ownedPaths: paths(7) }) };
    Object.defineProperty(hostile, 'splitWaiver', {
      enumerable: true,
      get() {
        calls += 1;
        throw new Error('hostile getter');
      },
    });
    const result = await useCase.registerWorkOrder(hostile as never);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'request' });
    expect(calls).toBe(0);
    expect(saved).toEqual([]);
  });

  it('refuses a request with a prototype-polluting key as invalid-request with the field request', async () => {
    const { useCase, saved } = setup();
    const hostile = { ...request({ ownedPaths: paths(7) }) };
    Object.defineProperty(hostile, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const result = await useCase.registerWorkOrder(hostile as never);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'request' });
    expect(saved).toEqual([]);
  });

  it('refuses a replay of a held oversized registration that carries no split waiver', async () => {
    const state = setup({ recordHeldRelease: async () => {} });
    await state.useCase.registerWorkOrder(
      request({ workOrderId: 'wo-a', ownedPaths: ['packages/a/src'], nowIso: T0 }),
    );
    const held = await state.useCase.registerWorkOrder(
      request({
        workOrderId: 'wo-b',
        ownedPaths: ['packages/a/src', ...paths(6)],
        splitWaiver: WAIVER,
        nowIso: T1,
      }),
    );
    expect(held).toMatchObject({ outcome: 'refused', held: true });

    const replay = await state.useCase.registerWorkOrder(
      request({
        workOrderId: 'wo-b',
        ownedPaths: ['packages/a/src', ...paths(6)],
        nowIso: T2,
      }),
    );
    expect(replay).toEqual({ outcome: 'refused', reason: 'owned-paths-exceed-cap' });
  });

  it('keeps the split waiver with a held registration and replays it once the blocker is released', async () => {
    const state = setup({ recordHeldRelease: async () => {} });
    await state.useCase.registerWorkOrder(
      request({ workOrderId: 'wo-a', ownedPaths: ['packages/a/src'], nowIso: T0 }),
    );
    const held = await state.useCase.registerWorkOrder(
      request({
        workOrderId: 'wo-b',
        ownedPaths: ['packages/a/src', ...paths(6)],
        splitWaiver: WAIVER,
        nowIso: T1,
      }),
    );
    expect(held).toMatchObject({ outcome: 'refused', reason: 'active-work-order-overlap', held: true });

    const stored = await state.heldWorkOrderRepo.findByWorkOrderId('wo-b');
    expect(stored.outcome === 'found' && stored.record.request?.splitWaiver).toBe(WAIVER);

    const blocker = await state.workOrderRepo.findWorkOrderById('wo-a');
    await state.workOrderRepo.saveWorkOrder({
      ...blocker!,
      state: 'stopped',
      revision: blocker!.revision + 1,
      updatedAtIso: T2,
    });

    const released = await state.useCase.releaseHeldWorkOrders(T3);
    expect(released).toMatchObject({ outcome: 'completed', released: ['wo-b'] });
    const registered = await state.workOrderRepo.findWorkOrderById('wo-b');
    expect(registered?.ownedPaths).toHaveLength(7);
    expect(await state.heldWorkOrderRepo.findByWorkOrderId('wo-b')).toEqual({ outcome: 'not-found' });
  });
});

describe('computeRegisterWorkOrderRequestDigest split waiver (BRIEFSIZE-1)', () => {
  const baseSnapshot = (): HeldWorkOrderRequestSnapshot => ({
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src', 'packages/b/src'],
    policyRevision: 'rev-1',
    risk: 'high',
    baseBranch: 'main',
    prerequisiteWorkOrderIds: [],
  });

  it('gives two requests that differ only by their split waiver different digests', () => {
    const workOrderId = 'wo-new';
    const a = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), splitWaiver: 'Waiver A' },
      null,
    );
    const b = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), splitWaiver: 'Waiver B' },
      null,
    );
    expect(a).not.toBe(b);
  });

  it('gives a request with a split waiver a digest different from the same request without one', () => {
    const workOrderId = 'wo-new';
    const without = computeRegisterWorkOrderRequestDigest(workOrderId, baseSnapshot(), null);
    const withWaiver = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), splitWaiver: 'Waiver A' },
      null,
    );
    expect(withWaiver).not.toBe(without);
  });

  it('keeps the v1 digest of a request without a title and without a split waiver', () => {
    const workOrderId = 'wo-new';
    const snapshot = baseSnapshot();
    const expected = pureSha256Hex(
      JSON.stringify([
        'register-work-order-request/v1',
        workOrderId,
        snapshot.projectId,
        snapshot.taskId,
        snapshot.laneId,
        snapshot.repository,
        snapshot.baseCommit,
        [...snapshot.ownedPaths],
        snapshot.policyRevision,
        snapshot.risk,
        snapshot.baseBranch,
        [...snapshot.prerequisiteWorkOrderIds],
        null,
        null,
        null,
      ]),
    );
    expect(computeRegisterWorkOrderRequestDigest(workOrderId, snapshot, null)).toBe(expected);
  });

  it('never reuses one digest for a request with a title and a request with a waiver', () => {
    const workOrderId = 'wo-new';
    const titled = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), pullRequestTitle: 'Add feature X' },
      null,
    );
    const waived = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), splitWaiver: 'Waiver A' },
      null,
    );
    const both = computeRegisterWorkOrderRequestDigest(
      workOrderId,
      { ...baseSnapshot(), pullRequestTitle: 'Add feature X', splitWaiver: 'Waiver A' },
      null,
    );
    expect(titled).not.toBe(waived);
    expect(both).not.toBe(titled);
    expect(both).not.toBe(waived);
  });
});
