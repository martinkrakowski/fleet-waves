// ListWorkOrdersUseCase tests — the read-only work order list use case.
/**
 * Covers ordering (updatedAtIso newest first, id ascending), the exactly-nine
 * field view, resolved risk, project and state filtering, limit normalisation
 * with total and truncated, the unconfigured named error, malformed query
 * rejection, hostile request and store answers refused without running caller
 * code, unknown rather than empty on a bad store, and no stored text echoed.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { ListWorkOrdersUseCase } from '../ListWorkOrdersUseCase.use-case.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  ListWorkOrdersRequest,
  ListWorkOrdersResult,
} from '../../ports/in/ListWorkOrdersPort.in-port.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';

const BASE_COMMIT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-a',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/repo',
    baseCommit: BASE_COMMIT,
    ownedPaths: [],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: '2026-10-01T08:00:00.000Z',
    updatedAtIso: '2026-10-01T08:00:00.000Z',
    ...overrides,
  };
}

/** In-memory repository whose answer or failure the tests configure. */
class StubWorkOrderRepository implements WorkOrderRepositoryPort {
  listCalls = 0;
  lastProjectIdArg: unknown = Symbol('unset');

  constructor(
    private readonly answer: unknown,
    private readonly failure: (() => unknown) | null = null,
  ) {}

  async saveWorkOrder(): Promise<void> {
    throw new Error('unexpected save');
  }

  async findWorkOrderById(): Promise<WorkOrderRecord | null> {
    throw new Error('unexpected find');
  }

  async listWorkOrdersByProject(projectId?: string): Promise<readonly WorkOrderRecord[]> {
    this.listCalls += 1;
    this.lastProjectIdArg = projectId;
    if (this.failure !== null) {
      throw this.failure();
    }
    return this.answer as readonly WorkOrderRecord[];
  }
}

function makeUseCase(options: {
  answer?: unknown;
  failure?: () => unknown;
  isProxy?: (value: unknown) => boolean;
} = {}) {
  const repo = new StubWorkOrderRepository(options.answer ?? [], options.failure ?? null);
  const useCase = new ListWorkOrdersUseCase({
    workOrderRepo: repo,
    isProxy: options.isProxy ?? ((value: unknown) => types.isProxy(value)),
  });
  return { useCase, repo };
}

function expectListed(result: ListWorkOrdersResult): Extract<ListWorkOrdersResult, { outcome: 'listed' }> {
  expect(result.outcome).toBe('listed');
  if (result.outcome !== 'listed') {
    throw new Error('expected a listed result');
  }
  return result;
}

function expectRejected(result: ListWorkOrdersResult): Extract<ListWorkOrdersResult, { outcome: 'rejected' }> {
  expect(result.outcome).toBe('rejected');
  if (result.outcome !== 'rejected') {
    throw new Error('expected a rejected result');
  }
  return result;
}

function expectUnknown(result: ListWorkOrdersResult): void {
  expect(result).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
}

describe('ListWorkOrdersUseCase', () => {
  it('lists newest first then by id, applies the limit and reports total and truncated', async () => {
    // Stored out of order; wo-b and wo-a share an update time.
    const records = [
      makeWorkOrder({ id: 'wo-c', updatedAtIso: '2026-10-03T08:00:00.000Z' }),
      makeWorkOrder({ id: 'wo-a', updatedAtIso: '2026-10-02T08:00:00.000Z' }),
      makeWorkOrder({ id: 'wo-b', updatedAtIso: '2026-10-02T08:00:00.000Z' }),
      makeWorkOrder({ id: 'wo-e', updatedAtIso: '2026-10-05T08:00:00.000Z' }),
      makeWorkOrder({ id: 'wo-d', updatedAtIso: '2026-10-04T08:00:00.000Z' }),
    ];
    const { useCase } = makeUseCase({ answer: records });

    const cut = expectListed(await useCase.listWorkOrders({ limit: 2 }));
    expect(cut.workOrders.map((view) => view.id)).toEqual(['wo-e', 'wo-d']);
    expect(cut.total).toBe(5);
    expect(cut.truncated).toBe(true);

    const whole = expectListed(await useCase.listWorkOrders({ limit: 5 }));
    expect(whole.workOrders.map((view) => view.id)).toEqual([
      'wo-e',
      'wo-d',
      'wo-c',
      'wo-a',
      'wo-b',
    ]);
    expect(whole.total).toBe(5);
    expect(whole.truncated).toBe(false);
  });

  it('orders ids by code unit, not by locale', async () => {
    const records = [makeWorkOrder({ id: 'wo-a' }), makeWorkOrder({ id: 'wo-B' })];
    const { useCase } = makeUseCase({ answer: records });

    const listed = expectListed(await useCase.listWorkOrders({}));
    expect(listed.workOrders.map((view) => view.id)).toEqual(['wo-B', 'wo-a']);
  });

  it.each([
    [{}, ['wo-1', 'wo-2', 'wo-3'], 3],
    [{ limit: 1 }, ['wo-1'], 3],
    [{ projectId: 'proj-a' }, ['wo-1', 'wo-2'], 2],
    [{ state: 'approved' }, ['wo-1', 'wo-3'], 2],
    [{ projectId: 'proj-a', limit: 1 }, ['wo-1'], 2],
    [{ state: 'approved', limit: 1 }, ['wo-1'], 2],
    [{ projectId: 'proj-a', state: 'merged' }, ['wo-2'], 1],
    [{ projectId: 'proj-a', state: 'approved', limit: '5' }, ['wo-1'], 1],
  ])('execute lists with the filters %j', async (input, ids, total) => {
    const records = [
      makeWorkOrder({ id: 'wo-1', projectId: 'proj-a', state: 'approved' }),
      makeWorkOrder({ id: 'wo-2', projectId: 'proj-a', state: 'merged' }),
      makeWorkOrder({ id: 'wo-3', projectId: 'proj-b', state: 'approved' }),
    ];
    const { useCase } = makeUseCase({ answer: records });

    const listed = expectListed(await useCase.execute(input));
    expect(listed.workOrders.map((view) => view.id)).toEqual(ids);
    expect(listed.total).toBe(total);
  });

  it('returns exactly the nine listed fields', async () => {
    const record = makeWorkOrder({
      repository: 'acme/secret-repo',
      baseCommit: BASE_COMMIT,
      ownedPaths: ['packages/work-execution/src/application/use-cases/Deep.ts'],
      policyRevision: 'policy-9',
    });
    const { useCase } = makeUseCase({ answer: [record] });

    const listed = expectListed(await useCase.listWorkOrders({}));
    expect(listed.workOrders.length).toBe(1);
    const entry = listed.workOrders[0] as unknown as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(
      [
        'createdAtIso',
        'id',
        'laneId',
        'projectId',
        'revision',
        'risk',
        'state',
        'taskId',
        'updatedAtIso',
      ].sort(),
    );
    expect(entry).toEqual({
      id: 'wo-1',
      projectId: 'proj-a',
      taskId: 'task-1',
      laneId: 'lane-1',
      state: 'approved',
      revision: 1,
      risk: 'high',
      createdAtIso: '2026-10-01T08:00:00.000Z',
      updatedAtIso: '2026-10-01T08:00:00.000Z',
    });
  });

  it('reads an absent or unknown risk as high', async () => {
    const records = [
      makeWorkOrder({ id: 'wo-absent' }),
      makeWorkOrder({ id: 'wo-unknown', risk: 'ultra' as WorkOrderRecord['risk'] }),
      makeWorkOrder({ id: 'wo-standard', risk: 'standard' }),
    ];
    const { useCase } = makeUseCase({ answer: records });

    const listed = expectListed(await useCase.listWorkOrders({}));
    expect(listed.workOrders.map((view) => [view.id, view.risk])).toEqual([
      ['wo-absent', 'high'],
      ['wo-standard', 'standard'],
      ['wo-unknown', 'high'],
    ]);
  });

  it('lists only the asked project and state', async () => {
    const records = [
      makeWorkOrder({ id: 'wo-1', projectId: 'proj-a', state: 'approved' }),
      makeWorkOrder({ id: 'wo-2', projectId: 'proj-a', state: 'merged' }),
      makeWorkOrder({ id: 'wo-3', projectId: 'proj-b', state: 'approved' }),
      makeWorkOrder({ id: 'wo-4', projectId: 'proj-b', state: 'stopped' }),
    ];
    const { useCase, repo } = makeUseCase({ answer: records });

    const listed = expectListed(
      await useCase.listWorkOrders({ projectId: 'proj-a', state: 'approved' }),
    );
    expect(listed.workOrders.map((view) => view.id)).toEqual(['wo-1']);
    expect(listed.total).toBe(1);
    expect(listed.truncated).toBe(false);
    // The narrowing is also passed to the repository, not only applied here.
    expect(repo.listCalls).toBe(1);
    expect(repo.lastProjectIdArg).toBe('proj-a');
  });

  it('throws the named error when unconfigured', async () => {
    const useCase = new ListWorkOrdersUseCase();
    await expect(useCase.execute({})).rejects.toThrow('Not implemented: ListWorkOrdersUseCase');
    await expect(useCase.listWorkOrders({})).rejects.toThrow('Not implemented: ListWorkOrdersUseCase');
  });

  it('rejects a malformed query', async () => {
    const { useCase } = makeUseCase({ answer: [] });

    expect(
      expectRejected(await useCase.listWorkOrders({ projectId: 'not/a/project' })).reason,
    ).toBe('invalid-project');
    expect(expectRejected(await useCase.listWorkOrders({ state: 'vapour' as never })).reason).toBe(
      'invalid-state',
    );
    expect(expectRejected(await useCase.listWorkOrders({ limit: 0 })).reason).toBe('invalid-limit');
    expect(expectRejected(await useCase.listWorkOrders({ limit: 501 })).reason).toBe('invalid-limit');
    expect(expectRejected(await useCase.listWorkOrders({ limit: 'abc' as never })).reason).toBe(
      'invalid-limit',
    );
    // A digit-string limit in range is accepted.
    const listed = expectListed(await useCase.listWorkOrders({ limit: '7' }));
    expect(listed.workOrders).toEqual([]);
  });

  it('reports unknown rather than empty', async () => {
    const minimal = makeWorkOrder();
    const badId = makeWorkOrder({ id: '' });
    const longId = makeWorkOrder({ id: 'w'.repeat(257) });
    const badCreated = makeWorkOrder({ createdAtIso: 'yesterday' });
    const malformedState = makeWorkOrder({ state: 'vapour' as WorkOrderRecord['state'] });
    const badRevision = makeWorkOrder({ revision: -1 });
    const badTime = makeWorkOrder({ updatedAtIso: '2026-10-32T08:00:00.000Z' });

    const throwing = makeUseCase({ answer: [], failure: () => new Error('store down') });
    expectUnknown(await throwing.useCase.listWorkOrders({}));

    const nonArray = makeUseCase({ answer: { length: 0 } });
    expectUnknown(await nonArray.useCase.listWorkOrders({}));

    const overCap = makeUseCase({ answer: new Array(10001).fill(minimal) });
    expectUnknown(await overCap.useCase.listWorkOrders({}));

    for (const bad of [badId, longId, badCreated, malformedState, badRevision, badTime]) {
      const store = makeUseCase({ answer: [makeWorkOrder(), bad] });
      expectUnknown(await store.useCase.listWorkOrders({}));
    }
  });

  it('refuses a hostile request without running caller code', async () => {
    const { useCase } = makeUseCase({ answer: [] });

    let getterRuns = 0;
    const requestWithGetter = { get limit(): number { getterRuns += 1; return 5; } };
    let trapRuns = 0;
    const requestProxy = new Proxy({ limit: 5 }, {
      get(target, key) { trapRuns += 1; return Reflect.get(target as object, key); },
    });
    const holey = [makeWorkOrder()];
    delete (holey as Record<number, unknown>)[0];

    const hostile: unknown[] = [
      null,
      undefined,
      42,
      'nope',
      true,
      [],
      holey,
      new Array(2_000_000),
      { limit: 5, extra: 'key' },
      JSON.parse('{"__proto__": {"x": 1}}'),
      JSON.parse('{"constructor": {"x": 1}}'),
      JSON.parse('{"prototype": {"x": 1}}'),
      requestWithGetter,
      requestProxy,
    ];

    for (const value of hostile) {
      expectRejected(await useCase.execute(value));
      expectRejected(await useCase.listWorkOrders(value as ListWorkOrdersRequest));
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
    expect(({} as Record<string, unknown>).x).toBeUndefined();

    // A detector that throws rejects every request rather than throwing.
    const throwingDetector = makeUseCase({
      answer: [],
      isProxy: () => {
        throw new Error('detector');
      },
    });
    expectRejected(await throwingDetector.useCase.execute({ limit: 5 }));
    expectRejected(await throwingDetector.useCase.listWorkOrders({ limit: 5 }));
  });

  it('refuses a hostile store answer without running its code', async () => {
    const minimal = makeWorkOrder();

    // The engine itself reads `then` while the async repository method's
    // return value is assimilated; that is not a read of store data, so every
    // other trapped key is a failure.
    let answerTraps = 0;
    const answerProxy = new Proxy([minimal], {
      get(target, key) {
        if (key !== 'then') { answerTraps += 1; }
        return Reflect.get(target as object, key);
      },
    });
    const answerStore = makeUseCase({ answer: answerProxy });
    expectUnknown(await answerStore.useCase.listWorkOrders({}));
    expect(answerTraps).toBe(0);

    let recordTraps = 0;
    const recordProxy = new Proxy(makeWorkOrder(), {
      get(target, key) { recordTraps += 1; return Reflect.get(target as object, key); },
    });
    const recordStore = makeUseCase({ answer: [recordProxy] });
    expectUnknown(await recordStore.useCase.listWorkOrders({}));
    expect(recordTraps).toBe(0);

    let detectorCalls = 0;
    const throwingOnAnswer = makeUseCase({
      answer: [minimal],
      isProxy: (value: unknown) => {
        if (Array.isArray(value)) { detectorCalls += 1; throw new Error('detector'); }
        return types.isProxy(value);
      },
    });
    expectUnknown(await throwingOnAnswer.useCase.listWorkOrders({}));
    expect(detectorCalls).toBe(1);

    const arrayLike = { length: 1, 0: minimal };
    const arrayLikeStore = makeUseCase({ answer: arrayLike });
    expectUnknown(await arrayLikeStore.useCase.listWorkOrders({}));

    const sparse = new Array(3);
    sparse[0] = minimal;
    sparse[2] = minimal;
    const sparseStore = makeUseCase({ answer: sparse });
    expectUnknown(await sparseStore.useCase.listWorkOrders({}));

    let accessorRuns = 0;
    const withAccessor = makeWorkOrder();
    Object.defineProperty(withAccessor, 'id', {
      get() { accessorRuns += 1; return 'wo-1'; },
      enumerable: true,
      configurable: true,
    });
    const accessorStore = makeUseCase({ answer: [withAccessor] });
    expectUnknown(await accessorStore.useCase.listWorkOrders({}));
    expect(accessorRuns).toBe(0);
  });

  it('echoes no stored text', async () => {
    const canary = 'canary-repository-text-4c9f0d';
    const record = makeWorkOrder({
      repository: canary,
      baseCommit: canary,
      ownedPaths: [canary],
      pullRequestTitle: canary,
    });
    const { useCase } = makeUseCase({ answer: [record] });

    const listed = expectListed(await useCase.listWorkOrders({}));
    expect(JSON.stringify(listed)).not.toContain(canary);

    const rejected = expectRejected(await useCase.listWorkOrders({ state: 'vapour' as never }));
    expect(JSON.stringify(rejected)).not.toContain(canary);
  });
});
