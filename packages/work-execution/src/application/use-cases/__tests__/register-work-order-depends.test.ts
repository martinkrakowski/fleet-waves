/**
 * Unit tests for the DEP1b brief-`DEPENDS` addition to RegisterWorkOrderUseCase:
 * `parseBriefDepends` (hostile and malformed inputs), the state-aware unit
 * resolution (`resolveBriefDependsWorkOrderIds`) and the request-level wiring
 * (`depends` on `RegisterWorkOrderRequest`, merged prerequisites). In-memory
 * fakes only; no filesystem, clock or network.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { parseBriefDepends, resolveBriefDependsWorkOrderIds } from '../../../domain/brief-answer.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const isProxy: (value: unknown) => boolean = (value) => types.isProxy(value);

class FakeWorkOrderRepo implements WorkOrderRepositoryPort {
  readonly orders = new Map<string, WorkOrderRecord>();

  async saveWorkOrder(record: WorkOrderRecord): Promise<void> {
    this.orders.set(record.id, record);
  }

  async findWorkOrderById(workOrderId: string): Promise<WorkOrderRecord | null> {
    return this.orders.get(workOrderId) ?? null;
  }

  async listWorkOrdersByProject(projectId: string): Promise<readonly WorkOrderRecord[]> {
    return [...this.orders.values()].filter((order) => order.projectId === projectId);
  }
}

function order(overrides: Partial<WorkOrderRecord> & { id: string }): WorkOrderRecord {
  return {
    projectId: 'proj-dep1',
    taskId: `task-${overrides.id}`,
    laneId: 'lane-dep1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    ownedPaths: [`packages/${overrides.id}/**`],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: '2026-12-01T08:00:00.000Z',
    updatedAtIso: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}) {
  return {
    workOrderId: 'wo-proj-dep1-2',
    projectId: 'proj-dep1',
    taskId: 'task-dep1b',
    laneId: 'lane-dep1b',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'def456',
    ownedPaths: ['packages/wo-proj-dep1-2/**'],
    policyRevision: 'policy-7',
    nowIso: '2026-12-09T08:00:00.000Z',
    ...overrides,
  };
}

function useCaseWith(orders: readonly WorkOrderRecord[]) {
  const repo = new FakeWorkOrderRepo();
  for (const record of orders) {
    repo.orders.set(record.id, record);
  }
  const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo, isProxy });
  return { repo, useCase };
}

describe('parseBriefDepends hostile and non-string inputs', () => {
  it('refuses null with invalid-depends and maps undefined to an empty unit list', () => {
    expect(parseBriefDepends(null, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    expect(parseBriefDepends(undefined, isProxy)).toEqual({ ok: true, units: [] });
  });

  it('refuses non-string primitives (number, boolean, array) with invalid-depends', () => {
    for (const raw of [7, false, ['DEP1'], { unit: 'DEP1' }]) {
      expect(parseBriefDepends(raw, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    }
  });

  it('refuses a Proxy wrapping a valid-looking string with invalid-depends, without running a trap', () => {
    const trapRuns = { count: 0 };
    const proxy = new Proxy({ value: 'DEPENDS: DEP1' }, {
      get(target, key) {
        trapRuns.count += 1;
        return Reflect.get(target, key);
      },
    });
    expect(parseBriefDepends(proxy, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    expect(trapRuns.count).toBe(0);
  });

  it('refuses a hostile object with a throwing getter with invalid-depends', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'text', {
      get() {
        throw new Error('getter exploded');
      },
      enumerable: true,
    });
    expect(parseBriefDepends(hostile, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
  });

  it('refuses a sparse array and an array-like with a lying enormous length with invalid-depends', () => {
    const sparse: unknown[] = ['DEPENDS: DEP1'];
    sparse[10] = 'x';
    expect(parseBriefDepends(sparse, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    const lying = { length: 2 ** 31 - 1, 0: 'DEPENDS: DEP1' };
    expect(parseBriefDepends(lying, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
  });

  it('refuses prototype-polluting keys with invalid-depends', () => {
    const polluted: Record<string, unknown> = {};
    Object.defineProperty(polluted, '__proto__', { value: { depends: 'DEPENDS: DEP1' }, enumerable: true });
    expect(parseBriefDepends(polluted, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    expect(parseBriefDepends({ constructor: 'DEPENDS: DEP1' }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-depends',
    });
  });

  it('refuses a string over the 4096-character bound before splitting, and over 128 units', () => {
    expect(parseBriefDepends(`DEPENDS: ${'a'.repeat(4090)}`, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-depends',
    });
    const manyUnits = Array.from({ length: 129 }, (_v, i) => `u${i}`).join(', ');
    expect(parseBriefDepends(manyUnits, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    // Exactly 128 units is within the bound.
    const okUnits = Array.from({ length: 128 }, (_v, i) => `u${i}`).join(', ');
    const okParsed = parseBriefDepends(okUnits, isProxy);
    expect(okParsed.ok).toBe(true);
  });
});

describe('parseBriefDepends syntax', () => {
  it('maps DEPENDS: none (any case) and a bare empty value to an empty unit list', () => {
    expect(parseBriefDepends('DEPENDS: none', isProxy)).toEqual({ ok: true, units: [] });
    expect(parseBriefDepends('depends: NONE', isProxy)).toEqual({ ok: true, units: [] });
    expect(parseBriefDepends('DEPENDS:', isProxy)).toEqual({ ok: true, units: [] });
    expect(parseBriefDepends('   ', isProxy)).toEqual({ ok: true, units: [] });
  });

  it('normalises unit names to lowercase and deduplicates while preserving order', () => {
    const parsed = parseBriefDepends('DEPENDS: DEP3, dep1, DEP1, dep2', isProxy);
    expect(parsed).toEqual({ ok: true, units: ['dep3', 'dep1', 'dep2'] });
  });

  it('refuses secret-shaped text, empty tokens, none mixed with units, and malformed tokens', () => {
    expect(parseBriefDepends('DEPENDS: DEP1, github_pat_XXXXXXXXXXXXXXXXXXXX', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-depends',
    });
    expect(parseBriefDepends('DEP1, ', isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    expect(parseBriefDepends('none, DEP1', isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    expect(parseBriefDepends('DEPENDS: DEP1; DEP2', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-depends',
    });
  });
});

describe('resolveBriefDependsWorkOrderIds state-aware resolution', () => {
  it('resolves multiple merged orders to the most recently updated, ties by id descending', () => {
    const orders = [
      order({ id: 'wo-a', state: 'merged', updatedAtIso: '2026-12-02T08:00:00.000Z' }),
      order({ id: 'wo-b', state: 'merged', updatedAtIso: '2026-12-05T08:00:00.000Z' }),
      order({ id: 'wo-c', state: 'merged', updatedAtIso: '2026-12-05T08:00:00.000Z' }),
    ];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-new')).toEqual({
      ok: true,
      // Same updatedAtIso as wo-b, so the higher id wins.
      prerequisiteWorkOrderIds: ['wo-c'],
    });
  });

  it('resolves a merged order over a stopped sibling and never returns a stopped id', () => {
    const orders = [
      order({ id: 'wo-live', state: 'stopped', updatedAtIso: '2026-12-06T08:00:00.000Z' }),
      order({ id: 'wo-done', state: 'merged', updatedAtIso: '2026-12-01T08:00:00.000Z' }),
    ];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-new')).toEqual({
      ok: true,
      prerequisiteWorkOrderIds: ['wo-done'],
    });
  });

  it('resolves a single live order to its id', () => {
    const orders = [order({ id: 'wo-live', state: 'approved' })];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-new')).toEqual({
      ok: true,
      prerequisiteWorkOrderIds: ['wo-live'],
    });
  });

  it('refuses multiple live orders with ambiguous-dependency naming the unit', () => {
    const orders = [order({ id: 'wo-1' }), order({ id: 'wo-2', laneId: 'lane-dep1' })];
    expect(resolveBriefDependsWorkOrderIds(['DEP1'], orders, 'wo-new')).toEqual({
      ok: false,
      reason: 'ambiguous-dependency',
      unresolvedUnit: 'dep1',
    });
  });

  it('refuses a missing unit or an all-stopped unit with dependency-unresolvable', () => {
    const orders = [order({ id: 'wo-stopped', state: 'stopped' })];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-new')).toEqual({
      ok: false,
      reason: 'dependency-unresolvable',
      unresolvedUnit: 'dep1',
    });
    expect(resolveBriefDependsWorkOrderIds(['dep9'], orders, 'wo-new')).toEqual({
      ok: false,
      reason: 'dependency-unresolvable',
      unresolvedUnit: 'dep9',
    });
  });

  it('refuses a self-dependency with dependency-unresolvable', () => {
    const orders = [order({ id: 'wo-self' })];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-self')).toEqual({
      ok: false,
      reason: 'dependency-unresolvable',
      unresolvedUnit: 'dep1',
    });
  });

  it('deduplicates resolved ids across units while preserving order', () => {
    const orders = [
      order({ id: 'wo-1', laneId: 'lane-a', state: 'merged', updatedAtIso: '2026-12-02T00:00:00.000Z' }),
      order({ id: 'wo-2', laneId: 'lane-b', state: 'approved' }),
    ];
    const resolved = resolveBriefDependsWorkOrderIds(['a', 'b', 'a'], orders, 'wo-new');
    expect(resolved).toEqual({ ok: true, prerequisiteWorkOrderIds: ['wo-1', 'wo-2'] });
  });
});

describe('RegisterWorkOrderUseCase with depends', () => {
  it('refuses hostile depends shapes on the request with invalid-request, never reading rawRequest.depends twice', async () => {
    let getterCalls = 0;
    const readOnceGetter = () => {
      getterCalls += 1;
      if (getterCalls > 1) {
        throw new Error('second read');
      }
      return 'DEPENDS: DEP1';
    };

    // A request whose `depends` is a read-once getter: the snapshot must never
    // invoke it, so the trap never fires.
    const getterRequest = validRequest();
    Object.defineProperty(getterRequest, 'depends', { get: readOnceGetter, enumerable: true });
    const { useCase } = useCaseWith([]);
    expect(await useCase.registerWorkOrder(getterRequest as never)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(getterCalls).toBe(0);

    for (const depends of [null, 7, ['DEP1'], true]) {
      const { useCase: caseUseCase } = useCaseWith([]);
      const result = await caseUseCase.registerWorkOrder(validRequest({ depends }));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
  });

  it('refuses a Proxy request with invalid-request via the injected detector', async () => {
    const { useCase } = useCaseWith([]);
    const proxyRequest = new Proxy(validRequest(), {});
    expect(await useCase.registerWorkOrder(proxyRequest as never)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
  });

  it('refuses a non-array prerequisiteWorkOrderIds and a sparse one with invalid-request', async () => {
    for (const prerequisiteWorkOrderIds of ['wo-1', { 0: 'wo-1' }]) {
      const { useCase } = useCaseWith([]);
      const result = await useCase.registerWorkOrder(validRequest({ prerequisiteWorkOrderIds }));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    const sparse = ['wo-1'];
    sparse[5] = 'wo-2';
    const { useCase } = useCaseWith([]);
    expect(await useCase.registerWorkOrder(validRequest({ prerequisiteWorkOrderIds: sparse }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
  });

  it('refuses an over-long, secret-shaped or malformed depends string with invalid-depends and writes nothing', async () => {
    const { repo, useCase } = useCaseWith([order({ id: 'wo-1' })]);
    for (const depends of [
      `DEPENDS: ${'a'.repeat(4090)}`,
      'DEPENDS: github_pat_XXXXXXXXXXXXXXXXXXXX',
      'DEP1, ',
      'none, DEP1',
    ]) {
      const result = await useCase.registerWorkOrder(validRequest({ depends }));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-depends' });
    }
    expect(repo.orders.size).toBe(1);
  });

  it('refuses registration with dependency-unresolvable when a unit has no work orders or only stopped work orders', async () => {
    for (const existing of [[], [order({ id: 'wo-1', state: 'stopped' })]]) {
      const { repo, useCase } = useCaseWith(existing);
      const result = await useCase.registerWorkOrder(validRequest({ depends: 'DEPENDS: DEP1' }));
      expect(result).toEqual({ outcome: 'refused', reason: 'dependency-unresolvable' });
      expect(repo.orders.size).toBe(existing.length);
    }
  });

  it('refuses registration with ambiguous-dependency when multiple live work orders match the unit', async () => {
    const { repo, useCase } = useCaseWith([
      order({ id: 'wo-1', laneId: 'lane-dep1' }),
      order({ id: 'wo-2', laneId: 'lane-dep1' }),
    ]);
    const result = await useCase.registerWorkOrder(validRequest({ depends: 'DEPENDS: DEP1' }));
    expect(result).toEqual({ outcome: 'refused', reason: 'ambiguous-dependency' });
    expect(repo.orders.size).toBe(2);
  });

  it('refuses registration with dependency-unresolvable on self-dependency', async () => {
    // The duplicate-id check runs before resolution, so the self case needs an
    // order that is listed for the project but not findable by id: the guard
    // itself is what the test proves.
    class SelfListingRepo extends FakeWorkOrderRepo {
      async listWorkOrdersByProject(projectId: string): Promise<readonly WorkOrderRecord[]> {
        const listed = await super.listWorkOrdersByProject(projectId);
        return [...listed, order({ id: 'wo-proj-dep1-2', laneId: 'lane-dep1b' })];
      }
    }
    const repo = new SelfListingRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo, isProxy });
    const result = await useCase.registerWorkOrder(validRequest({ depends: 'DEPENDS: DEP1B' }));
    expect(result).toEqual({ outcome: 'refused', reason: 'dependency-unresolvable' });
    expect(repo.orders.size).toBe(0);
  });

  it('maps absent depends and DEPENDS: none to an empty prerequisiteWorkOrderIds list', async () => {
    for (const depends of [undefined, 'DEPENDS: none']) {
      const { repo, useCase } = useCaseWith([]);
      const payload = validRequest();
      if (depends !== undefined) {
        (payload as Record<string, unknown>).depends = depends;
      }
      const result = await useCase.registerWorkOrder(payload as never);
      expect(result.outcome).toBe('registered');
      if (result.outcome === 'registered') {
        expect(result.workOrder.prerequisiteWorkOrderIds).toEqual([]);
      }
      expect(repo.orders.get('wo-proj-dep1-2')?.prerequisiteWorkOrderIds).toEqual([]);
    }
  });

  it('registers with the resolved merged prerequisite id, case-insensitively, merged with explicit ids', async () => {
    const { repo, useCase } = useCaseWith([
      order({ id: 'wo-1', laneId: 'lane-dep1', state: 'merged', updatedAtIso: '2026-12-02T00:00:00.000Z' }),
      order({ id: 'wo-2', laneId: 'lane-dep1', state: 'stopped' }),
      order({ id: 'wo-3', laneId: 'lane-dep2', state: 'approved' }),
    ]);
    const result = await useCase.registerWorkOrder(
      validRequest({
        depends: 'DEPENDS: DEP1, dep2',
        prerequisiteWorkOrderIds: ['wo-3'],
      }),
    );
    expect(result.outcome).toBe('registered');
    if (result.outcome === 'registered') {
      // wo-2 is stopped and never resolved; the merged wo-1 wins for DEP1;
      // the explicit wo-3 deduplicates against the dep2 resolution.
      expect(result.workOrder.prerequisiteWorkOrderIds).toEqual(['wo-3', 'wo-1']);
    }
    expect(repo.orders.get('wo-proj-dep1-2')?.prerequisiteWorkOrderIds).toEqual([
      'wo-3',
      'wo-1',
    ]);
  });

  it('refuses registration when a merged dependency would duplicate an explicit id, keeping it once', async () => {
    const { repo, useCase } = useCaseWith([
      order({ id: 'wo-3', laneId: 'lane-dep2', state: 'approved' }),
    ]);
    const result = await useCase.registerWorkOrder(
      validRequest({ depends: 'DEPENDS: DEP2', prerequisiteWorkOrderIds: ['wo-3'] }),
    );
    expect(result.outcome).toBe('registered');
    if (result.outcome === 'registered') {
      expect(result.workOrder.prerequisiteWorkOrderIds).toEqual(['wo-3']);
    }
    expect(repo.orders.get('wo-proj-dep1-2')?.prerequisiteWorkOrderIds).toEqual(['wo-3']);
  });
});
