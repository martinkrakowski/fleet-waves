// P2E: registering a work order whose latest run is parked with no C8 park label is refused.
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { HeldWorkOrderRecord } from '../../../domain/held-work-order.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunParkLabelKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import type { HeldWorkOrderRepositoryPort } from '../../ports/out/HeldWorkOrderRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { RegisterWorkOrderUseCase, type RegisterWorkOrderDependencies } from '../RegisterWorkOrderUseCase.use-case.js';

const NOW = '2026-12-17T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const OLDER_RUN_ID = 'run-01JB0000000000000000000001';
const NEWER_RUN_ID = 'run-01JB0000000000000000000099';
const ULID = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-unit-2',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src'],
    policyRevision: 'rev-1',
    nowIso: NOW,
    ...overrides,
  };
}

function run(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    runId: RUN_ID,
    workOrderId: 'wo-unit-1',
    prNumber: null,
    parked: {
      reason: 'halted',
      qualifier: null,
      parkedFrom: 'fixing',
      questionId: null,
    },
    ...overrides,
  } as LaneRunRecord;
}

function parkedEntries(label: string | null, targetRunId: string = RUN_ID): LaneRunJournalEntryRecord[] {
  const entries: LaneRunJournalEntryRecord[] = [laneRunConductEntry(ULID(1), targetRunId, 'parked', NOW)];
  if (label !== null) {
    const key = laneRunParkLabelKey(targetRunId, ULID(2));
    if (!key.ok) throw new Error('fixture key');
    entries.push(
      laneRunIntentEntry(ULID(3), targetRunId, key.key, null, NOW),
      laneRunResultEntry(ULID(4), targetRunId, key.key, 'completed', 'park-labelled', NOW, label),
    );
  }
  return entries;
}

function createMemoryWorkOrderRepo(saved: WorkOrderRecord[]): WorkOrderRepositoryPort {
  const orders = new Map<string, WorkOrderRecord>();
  return {
    findWorkOrderById: async (id: string) => orders.get(id) ?? null,
    listWorkOrdersByProject: async (projectId?: string) =>
      [...orders.values()].filter((order) => projectId === undefined || order.projectId === projectId),
    saveWorkOrder: async (record: WorkOrderRecord) => {
      saved.push(record);
      orders.set(record.id, record);
    },
  };
}

function createMemoryHeldWorkOrderRepo(): HeldWorkOrderRepositoryPort {
  const held = new Map<string, HeldWorkOrderRecord>();
  return {
    listHeldWorkOrders: async () => ({
      outcome: 'ok',
      records: [...held.values()],
      skippedCorruptCount: 0,
    }),
    findByWorkOrderId: async (workOrderId: string) => {
      const record = held.get(workOrderId);
      return record ? { outcome: 'found', record } : { outcome: 'not-found' };
    },
    findByIntentId: async (intentId: string) => {
      const record = [...held.values()].find((entry) => entry.intentId === intentId);
      return record ? { outcome: 'found', record } : { outcome: 'not-found' };
    },
    recordHoldIntent: async () => ({ outcome: 'refused', reason: 'store-unavailable' }),
    completeHoldIntent: async () => ({ outcome: 'refused', reason: 'intent-not-found' }),
    deleteHeldWorkOrder: async () => ({ outcome: 'not-found' }),
  };
}

function setup(deps: Partial<RegisterWorkOrderDependencies> = {}) {
  const saved: WorkOrderRecord[] = [];
  const workOrderRepo = createMemoryWorkOrderRepo(saved);
  // The earlier work order of the same unit: the new id differs, so only the unit identity links them.
  for (const id of ['wo-unit-1', 'wo-other-1']) {
    void workOrderRepo.saveWorkOrder({ id, projectId: 'proj-1', state: 'stopped' } as WorkOrderRecord);
  }
  saved.length = 0;
  const heldWorkOrderRepo = createMemoryHeldWorkOrderRepo();
  const useCase = new RegisterWorkOrderUseCase({ workOrderRepo, heldWorkOrderRepo, ...deps });
  return { useCase, saved, heldWorkOrderRepo };
}

function wired(
  runs: readonly unknown[] | 'throw' | 'not-array',
  entries: readonly unknown[] | 'throw' | 'not-array',
): Partial<RegisterWorkOrderDependencies> {
  return {
    runRepo: {
      list: async () => {
        if (runs === 'throw') throw new Error('unreadable');
        if (runs === 'not-array') return {} as never;
        return runs as readonly LaneRunRecord[];
      },
    },
    runJournal: {
      listForRun: async () => {
        if (entries === 'throw') throw new Error('unreadable');
        if (entries === 'not-array') return {} as never;
        return entries as readonly LaneRunJournalEntryRecord[];
      },
    },
  };
}

describe('RegisterWorkOrderUseCase unlabelled park redispatch', () => {
  it('returns unlabelled-park-redispatch and writes no work order when the parked run has no label', async () => {
    const { useCase, saved, heldWorkOrderRepo } = setup(wired([run()], parkedEntries(null)));
    const result = await useCase.registerWorkOrder(request());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-unit-2',
      runId: RUN_ID,
    });
    expect(saved).toEqual([]);
    expect((await heldWorkOrderRepo.findByWorkOrderId('wo-unit-2')).outcome).not.toBe('found');
  });

  it('the refusal carries the work order id and the run id', async () => {
    const { useCase } = setup(wired([run({ runId: NEWER_RUN_ID })], parkedEntries(null, NEWER_RUN_ID)));
    const result = await useCase.registerWorkOrder(request());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-unit-2',
      runId: NEWER_RUN_ID,
    });
    expect(Object.keys(result).sort()).toEqual(['outcome', 'reason', 'runId', 'workOrderId']);
  });

  it('registers a work order when the parked run carries a C8 park label', async () => {
    const { useCase, saved } = setup(wired([run()], parkedEntries('true-blocker')));
    const result = await useCase.registerWorkOrder(request());
    expect(result.outcome).toBe('registered');
    expect(saved.map((record) => record.id)).toEqual(['wo-unit-2']);
  });

  it('registers a work order when the unit has no parked run', async () => {
    const notParked = setup(wired([run({ parked: null })], parkedEntries(null)));
    expect((await notParked.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const noRun = setup(wired([], parkedEntries(null)));
    expect((await noRun.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const otherUnit = setup(wired([run({ workOrderId: 'wo-other-1' })], parkedEntries(null)));
    expect((await otherUnit.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('selects the highest runId as latest when multiple runs exist', async () => {
    const olderParkedNewerLive = setup(
      wired(
        [run({ runId: OLDER_RUN_ID }), run({ runId: NEWER_RUN_ID, parked: null })],
        parkedEntries(null, OLDER_RUN_ID),
      ),
    );
    expect((await olderParkedNewerLive.useCase.registerWorkOrder(request())).outcome).toBe('registered');

    const olderLiveNewerParked = setup(
      wired(
        [run({ runId: NEWER_RUN_ID }), run({ runId: OLDER_RUN_ID, parked: null })],
        parkedEntries('true-blocker', OLDER_RUN_ID),
      ),
    );
    expect(await olderLiveNewerParked.useCase.registerWorkOrder(request())).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-unit-2',
      runId: NEWER_RUN_ID,
    });
  });

  it('does not check when no run repository is wired', async () => {
    const neither = setup();
    expect((await neither.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const journalOnly = setup({ runJournal: { listForRun: async () => parkedEntries(null) } });
    expect((await journalOnly.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const repoOnly = setup({ runRepo: { list: async () => [run()] } });
    expect((await repoOnly.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('does not read the run repository when the unit has no earlier work orders', async () => {
    const { useCase, saved } = setup(wired('throw', parkedEntries('true-blocker')));
    expect((await useCase.registerWorkOrder(request({ workOrderId: 'wo-fresh-1' }))).outcome).toBe('registered');
    expect(saved.map((record) => record.id)).toEqual(['wo-fresh-1']);
  });

  it('refuses a new work order id for the unit of an earlier unlabelled parked run, and allows it when labelled', async () => {
    const refused = setup(wired([run()], parkedEntries(null)));
    expect(await refused.useCase.registerWorkOrder(request({ workOrderId: 'wo-unit-3' }))).toMatchObject({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-unit-3',
      runId: RUN_ID,
    });
    expect(refused.saved.map((record) => record.id)).toEqual([]);
    const viaSupersede = setup(wired([run()], parkedEntries(null)));
    expect(
      await viaSupersede.useCase.registerWorkOrder(request({ workOrderId: 'wo-b-1', supersedesWorkOrderId: 'wo-unit-1' })),
    ).toMatchObject({ outcome: 'refused', reason: 'unlabelled-park-redispatch' });
    const labelled = setup(wired([run()], parkedEntries('true-blocker')));
    expect((await labelled.useCase.registerWorkOrder(request({ workOrderId: 'wo-unit-3' }))).outcome).toBe('registered');
  });

  it('does not treat the automatic seat-park labels as a release, but still honours an operator label on a capped park', async () => {
    for (const code of ['seat-park-review', 'seat-park-second', 'seat-park-cap-review', 'seat-park-cap-second']) {
      const { useCase, saved } = setup(wired([run()], parkedEntries(code)));
      expect(await useCase.registerWorkOrder(request())).toMatchObject({
        outcome: 'refused',
        reason: 'unlabelled-park-redispatch',
        runId: RUN_ID,
      });
      expect(saved).toEqual([]);
    }
    // The operator's own label on the same park releases it.
    const key = laneRunParkLabelKey(RUN_ID, ULID(7));
    if (!key.ok) throw new Error('fixture key');
    const relabelled = [
      ...parkedEntries('seat-park-cap-review'),
      laneRunIntentEntry(ULID(8), RUN_ID, key.key, null, NOW),
      laneRunResultEntry(ULID(9), RUN_ID, key.key, 'completed', 'park-labelled-by-operator', NOW, 'true-blocker'),
    ];
    const released = setup(wired([run()], relabelled));
    expect((await released.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('refuses when the label is unknown or the run journal is unreadable', async () => {
    for (const entries of [parkedEntries('made-up'), 'throw', 'not-array', [null]] as const) {
      const { useCase, saved } = setup(wired([run()], entries));
      expect(await useCase.registerWorkOrder(request())).toMatchObject({
        outcome: 'refused',
        reason: 'unlabelled-park-redispatch',
      });
      expect(saved).toEqual([]);
    }
  });

  it('returns store-unavailable when runRepo.list throws, returns a non-array, or has a non-object parked sentinel', async () => {
    for (const runs of ['throw', 'not-array', [run({ parked: 'yes' as never })], [run({ parked: true as never })]] as const) {
      const { useCase, saved } = setup(wired(runs, parkedEntries('true-blocker')));
      expect(await useCase.registerWorkOrder(request())).toEqual({
        outcome: 'refused',
        reason: 'store-unavailable',
      });
      expect(saved).toEqual([]);
    }
  });

  it('returns store-unavailable for a hostile getter or a throwing descriptor trap, and registers past a Proxy whose get trap is never read', async () => {
    let getterCalled = false;
    const withGetter = Object.defineProperty({ workOrderId: 'wo-unit-1', parked: null }, 'runId', {
      enumerable: true,
      get() {
        getterCalled = true;
        return RUN_ID;
      },
    });
    const getterCase = setup(wired([withGetter], parkedEntries('true-blocker')));
    expect(await getterCase.useCase.registerWorkOrder(request())).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(getterCalled).toBe(false);
    expect(getterCase.saved).toEqual([]);

    const lyingProxy = new Proxy(run(), {
      get() {
        throw new Error('get trap should not run');
      },
    });
    const proxyCase = setup(wired([lyingProxy], parkedEntries('true-blocker')));
    expect((await proxyCase.useCase.registerWorkOrder(request())).outcome).toBe('registered');

    const throwingTrapProxy = new Proxy(run(), {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor trap boom');
      },
    });
    const trapCase = setup(wired([throwingTrapProxy], parkedEntries('true-blocker')));
    expect(await trapCase.useCase.registerWorkOrder(request())).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
  });
});
