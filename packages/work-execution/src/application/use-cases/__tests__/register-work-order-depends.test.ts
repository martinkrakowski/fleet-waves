// DEP1b: brief DEPENDS units resolve into prerequisiteWorkOrderIds at registration.
import { types } from 'node:util';

import { containsSecretShape } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import { parseBriefDepends, resolveBriefDependsWorkOrderIds } from '../../../domain/brief-answer.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

const isProxy = types.isProxy;

function order(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-proj-dep1-1',
    projectId: 'proj',
    taskId: 'task-dep1',
    laneId: 'lane-dep1',
    repository: 'https://example.com/example.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/dep1/**'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state: 'merged',
    revision: 1,
    createdAtIso: '2026-10-01T00:00:00.000Z',
    updatedAtIso: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(seed: readonly WorkOrderRecord[] = []) {
  const orders = new Map<string, WorkOrderRecord>(seed.map((record) => [record.id, record]));
  const saves: WorkOrderRecord[] = [];
  const port: WorkOrderRepositoryPort = {
    async saveWorkOrder(record) {
      saves.push(record);
      orders.set(record.id, record);
    },
    async findWorkOrderById(workOrderId) {
      return orders.get(workOrderId) ?? null;
    },
    async listWorkOrdersByProject(projectId) {
      return [...orders.values()].filter((record) => projectId === undefined || record.projectId === projectId);
    },
  };
  return { port, orders, saves };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workOrderId: 'wo-proj-new-1',
    projectId: 'proj',
    taskId: 'task-new',
    laneId: 'lane-new',
    repository: 'https://example.com/example.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/new/**'],
    policyRevision: 'pol-1',
    nowIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

function asRequest(value: unknown): RegisterWorkOrderRequest {
  return value as RegisterWorkOrderRequest;
}

function useCaseFor(port: WorkOrderRepositoryPort): RegisterWorkOrderUseCase {
  return new RegisterWorkOrderUseCase({ workOrderRepo: port, isProxy });
}

describe('parseBriefDepends', () => {
  it('maps absent depends and DEPENDS: none to an empty list', () => {
    expect(parseBriefDepends(undefined, isProxy)).toEqual({ ok: true, units: [] });
    for (const text of ['none', 'DEPENDS: none', 'depends: NONE', 'DEPENDS:', '   ']) {
      expect(parseBriefDepends(text, isProxy)).toEqual({ ok: true, units: [] });
    }
  });

  it('parses units to lowercase in order and deduplicates them', () => {
    expect(parseBriefDepends('DEPENDS: DEP1, dep2 ,DEP1, Dep3', isProxy)).toEqual({
      ok: true,
      units: ['dep1', 'dep2', 'dep3'],
    });
  });

  it('refuses malformed unit lists with invalid-depends', () => {
    const malformed = ['DEP1, ', ',DEP1', 'none, DEP1', 'DEP1, none', 'DEP 1', 'DEP1,,DEP2', '-dep1', 'dep1!'];
    for (const text of malformed) {
      expect(parseBriefDepends(text, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    }
  });

  it('refuses secret-shaped, over-long, and over-count depends text', () => {
    const secret = `DEPENDS: DEP1, ghp_${'a'.repeat(36)}`;
    expect(containsSecretShape(secret)).toBe(true);
    expect(parseBriefDepends(secret, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });

    const overLong = Array.from({ length: 1000 }, () => 'dep1').join(', ');
    expect(overLong.length).toBeGreaterThan(4096);
    expect(parseBriefDepends(overLong, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });

    const atLimit = Array.from({ length: 128 }, (_, index) => `d${index}`).join(',');
    const result = parseBriefDepends(atLimit, isProxy);
    expect(result.ok && result.units.length).toBe(128);

    const overCount = Array.from({ length: 129 }, (_, index) => `d${index}`).join(',');
    expect(parseBriefDepends(overCount, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
  });

  it('refuses non-string depends values with invalid-depends', () => {
    const values: unknown[] = [null, 5, true, false, ['dep1'], {}];
    for (const value of values) {
      expect(parseBriefDepends(value, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    }
  });

  it('refuses hostile depends values with invalid-depends without invoking a getter', () => {
    let getterCalls = 0;
    const throwingGetter = {
      get depends(): string {
        getterCalls += 1;
        throw new Error('getter ran');
      },
    };
    const sparse: unknown[] = [];
    sparse[1] = 'dep1';
    const hostile: unknown[] = [
      throwingGetter,
      new Proxy({}, {}),
      sparse,
      { length: 1_000_000_000 },
      JSON.parse('{"__proto__":{"x":1}}'),
      JSON.parse('{"constructor":{"x":1}}'),
      JSON.parse('{"prototype":{"x":1}}'),
    ];
    for (const value of hostile) {
      expect(parseBriefDepends(value, isProxy)).toEqual({ ok: false, reason: 'invalid-depends' });
    }
    expect(getterCalls).toBe(0);
  });
});

describe('resolveBriefDependsWorkOrderIds', () => {
  it('selects the most recently updated merged work order, breaking ties by id descending', () => {
    const orders = [
      order({ id: 'wo-proj-dep1-1', updatedAtIso: '2026-10-01T00:00:00.000Z' }),
      order({ id: 'wo-proj-dep1-2', updatedAtIso: '2026-10-05T00:00:00.000Z' }),
      order({ id: 'wo-proj-dep1-3', updatedAtIso: '2026-10-05T00:00:00.000Z' }),
      order({ id: 'wo-proj-dep1-4', state: 'approved', updatedAtIso: '2026-11-01T00:00:00.000Z' }),
    ];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-proj-new-1')).toEqual({
      ok: true,
      prerequisiteWorkOrderIds: ['wo-proj-dep1-3'],
    });
  });

  it('resolves a unit with merged and stopped siblings to the merged one', () => {
    const orders = [
      order({ id: 'wo-proj-dep1-1', state: 'merged', updatedAtIso: '2026-10-01T00:00:00.000Z' }),
      order({ id: 'wo-proj-dep1-2', state: 'stopped', updatedAtIso: '2026-11-01T00:00:00.000Z' }),
    ];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-proj-new-1')).toEqual({
      ok: true,
      prerequisiteWorkOrderIds: ['wo-proj-dep1-1'],
    });
  });

  it('resolves a single live work order to its id', () => {
    const orders = [order({ id: 'wo-proj-dep1-1', state: 'approved' })];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-proj-new-1')).toEqual({
      ok: true,
      prerequisiteWorkOrderIds: ['wo-proj-dep1-1'],
    });
  });

  it('never returns a stopped id for a stopped-only unit', () => {
    const orders = [order({ id: 'wo-proj-dep1-1', state: 'stopped' })];
    expect(resolveBriefDependsWorkOrderIds(['dep1'], orders, 'wo-proj-new-1')).toEqual({
      ok: false,
      reason: 'dependency-unresolvable',
      unresolvedUnit: 'dep1',
    });
  });
});

describe('RegisterWorkOrderUseCase depends', () => {
  it('maps absent depends and DEPENDS: none to an empty prerequisiteWorkOrderIds list', async () => {
    const repo = makeRepo();
    const useCase = useCaseFor(repo.port);
    const absent = await useCase.registerWorkOrder(asRequest(validRequest()));
    expect(absent.outcome).toBe('registered');
    const none = await useCase.registerWorkOrder(
      asRequest(
        validRequest({ workOrderId: 'wo-proj-new-2', ownedPaths: ['packages/new-2/**'], depends: 'DEPENDS: none' }),
      ),
    );
    expect(none.outcome).toBe('registered');
    expect(repo.saves.map((record) => record.prerequisiteWorkOrderIds)).toEqual([[], []]);
  });

  it('refuses hostile and non-string depends inputs', async () => {
    let getterCalls = 0;
    const getterRequest = {
      ...validRequest(),
      get depends(): string {
        getterCalls += 1;
        throw new Error('getter ran');
      },
    };
    const sparse: unknown[] = [];
    sparse[1] = 'wo-proj-dep1-1';
    const cases = [
      { raw: validRequest({ depends: null }), field: 'depends' },
      { raw: validRequest({ depends: 5 }), field: 'depends' },
      { raw: validRequest({ depends: true }), field: 'depends' },
      { raw: validRequest({ depends: ['DEP1'] }), field: 'depends' },
      { raw: validRequest({ depends: new Proxy({}, {}) }), field: 'depends' },
      { raw: validRequest({ depends: { length: 1_000_000_000 } }), field: 'depends' },
      { raw: validRequest({ prerequisiteWorkOrderIds: sparse }), field: 'prerequisiteWorkOrderIds' },
      { raw: validRequest({ prerequisiteWorkOrderIds: 'wo-proj-dep1-1' }), field: 'prerequisiteWorkOrderIds' },
      { raw: validRequest({ prerequisiteWorkOrderIds: [5] }), field: 'prerequisiteWorkOrderIds' },
      {
        raw: JSON.parse(
          JSON.stringify(validRequest({ depends: 'DEP1' })).replace('{', '{"__proto__":{"x":1},'),
        ),
        field: 'request',
      },
      { raw: getterRequest, field: 'request' },
    ] as const;
    const repo = makeRepo([order({ id: 'wo-proj-dep1-1', state: 'merged' })]);
    const useCase = useCaseFor(repo.port);
    for (const testCase of cases) {
      expect(await useCase.registerWorkOrder(asRequest(testCase.raw))).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
        field: testCase.field,
      });
    }
    expect(getterCalls).toBe(0);
    expect(repo.saves).toHaveLength(0);
  });

  it('refuses secret-shaped, over-long, and malformed depends strings with invalid-depends', async () => {
    const repo = makeRepo([order({ id: 'wo-proj-dep1-1', state: 'merged' })]);
    const useCase = useCaseFor(repo.port);
    const texts = [
      `DEPENDS: DEP1, ghp_${'a'.repeat(36)}`,
      Array.from({ length: 1000 }, () => 'dep1').join(', '),
      'DEP1, ',
      'none, DEP1',
    ];
    for (const depends of texts) {
      expect(
        await useCase.registerWorkOrder(asRequest(validRequest({ depends }))),
      ).toEqual({ outcome: 'refused', reason: 'invalid-depends' });
    }
    expect(repo.saves).toHaveLength(0);
  });

  it('refuses registration with dependency-unresolvable when a unit has no work orders or only stopped work orders', async () => {
    const repo = makeRepo([order({ id: 'wo-proj-dep2-1', laneId: 'lane-dep2', state: 'stopped' })]);
    const useCase = useCaseFor(repo.port);
    expect(await useCase.registerWorkOrder(asRequest(validRequest({ depends: 'DEP9' })))).toEqual({
      outcome: 'refused',
      reason: 'dependency-unresolvable',
    });
    expect(await useCase.registerWorkOrder(asRequest(validRequest({ depends: 'DEP2' })))).toEqual({
      outcome: 'refused',
      reason: 'dependency-unresolvable',
    });
    expect(repo.saves).toHaveLength(0);
  });

  it('refuses registration with ambiguous-dependency when multiple live work orders match the unit', async () => {
    const repo = makeRepo([
      order({ id: 'wo-proj-dep1-1', state: 'approved' }),
      order({ id: 'wo-proj-dep1-2', state: 'implementing' }),
    ]);
    const useCase = useCaseFor(repo.port);
    expect(await useCase.registerWorkOrder(asRequest(validRequest({ depends: 'DEP1' })))).toEqual({
      outcome: 'refused',
      reason: 'ambiguous-dependency',
    });
    expect(repo.saves).toHaveLength(0);
  });

  it('refuses registration with dependency-unresolvable on self-dependency', async () => {
    const seeded = makeRepo([order({ id: 'wo-proj-new-1', laneId: 'lane-dep1', state: 'approved' })]);
    // A store that lists the record but does not find it by id: the self-check is
    // the only guard left, so the registration must still be refused.
    const port: WorkOrderRepositoryPort = {
      ...seeded.port,
      async findWorkOrderById() {
        return null;
      },
    };
    const useCase = useCaseFor(port);
    expect(await useCase.registerWorkOrder(asRequest(validRequest({ depends: 'DEP1' })))).toEqual({
      outcome: 'refused',
      reason: 'dependency-unresolvable',
    });
    expect(seeded.saves).toHaveLength(0);
  });

  it('normalises unit case, deduplicates units, and merges resolved ids with explicit prerequisites', async () => {
    const repo = makeRepo([
      order({ id: 'wo-proj-dep1-1', laneId: 'lane-dep1', state: 'merged' }),
      order({ id: 'wo-proj-dep2-1', laneId: 'lane-dep2', state: 'merged' }),
    ]);
    const useCase = useCaseFor(repo.port);
    const result = await useCase.registerWorkOrder(
      asRequest(
        validRequest({
          prerequisiteWorkOrderIds: ['wo-proj-dep1-1'],
          depends: 'DEPENDS: DEP1, dep1, DEP2',
        }),
      ),
    );
    expect(result.outcome).toBe('registered');
    expect(repo.saves).toHaveLength(1);
    expect(repo.saves[0]!.prerequisiteWorkOrderIds).toEqual(['wo-proj-dep1-1', 'wo-proj-dep2-1']);
  });

  it('caps the deduplicated union of explicit prerequisites and resolved depends ids at MAX_PREREQUISITE_WORK_ORDER_IDS', async () => {
    // Explicit prerequisite ids must exist, so seed merged orders for them in other lanes.
    const seeded = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        order({
          id: `wo-proj-exp-${index}`,
          laneId: `lane-exp-${index}`,
          state: 'stopped',
        }),
      );
    // 127 explicit ids + 1 resolved depends id outside them = exactly 128: allowed.
    const atLimitRepo = makeRepo([...seeded(127), order({ id: 'wo-proj-dep2-1', laneId: 'lane-dep2', state: 'merged' })]);
    const atLimit = Array.from({ length: 127 }, (_, index) => `wo-proj-exp-${index}`);
    expect(new Set([...atLimit, 'wo-proj-dep2-1']).size).toBe(128);
    const okResult = await useCaseFor(atLimitRepo.port).registerWorkOrder(
      asRequest(validRequest({ prerequisiteWorkOrderIds: atLimit, depends: 'dep2' })),
    );
    expect(okResult.outcome).toBe('registered');
    expect(atLimitRepo.saves[0]!.prerequisiteWorkOrderIds).toHaveLength(128);

    // 128 explicit ids + 1 resolved depends id outside them = 129: refused.
    const overLimitRepo = makeRepo([...seeded(128), order({ id: 'wo-proj-dep2-1', laneId: 'lane-dep2', state: 'merged' })]);
    const overLimit = Array.from({ length: 128 }, (_, index) => `wo-proj-exp-${index}`);
    expect(new Set([...overLimit, 'wo-proj-dep2-1']).size).toBe(129);
    const overResult = await useCaseFor(overLimitRepo.port).registerWorkOrder(
      asRequest(validRequest({ prerequisiteWorkOrderIds: overLimit, depends: 'dep2' })),
    );
    expect(overResult).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'prerequisiteWorkOrderIds',
    });
    expect(overLimitRepo.saves).toHaveLength(0);
  });
});
