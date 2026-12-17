// P2E: registering a work order whose latest run is parked with no C8 park label is refused.
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunParkLabelKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import { RegisterWorkOrderUseCase, type RegisterWorkOrderDependencies } from '../RegisterWorkOrderUseCase.use-case.js';

const NOW = '2026-12-17T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const ULID = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-new',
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
    workOrderId: 'wo-new',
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

function parkedEntries(label: string | null): LaneRunJournalEntryRecord[] {
  const entries: LaneRunJournalEntryRecord[] = [laneRunConductEntry(ULID(1), RUN_ID, 'parked', NOW)];
  if (label !== null) {
    const key = laneRunParkLabelKey(RUN_ID, ULID(2));
    if (!key.ok) throw new Error('fixture key');
    entries.push(
      laneRunIntentEntry(ULID(3), RUN_ID, key.key, null, NOW),
      laneRunResultEntry(ULID(4), RUN_ID, key.key, 'completed', 'park-labelled', NOW, label),
    );
  }
  return entries;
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
  return { useCase, saved, heldWorkOrderRepo };
}

function wired(runs: readonly LaneRunRecord[], entries: readonly LaneRunJournalEntryRecord[] | 'throw' | 'not-array') {
  return {
    runRepo: { list: async () => runs },
    runJournal: {
      listForRun: async () => {
        if (entries === 'throw') throw new Error('unreadable');
        if (entries === 'not-array') return {} as never;
        return entries;
      },
    },
  } as Partial<RegisterWorkOrderDependencies>;
}

describe('RegisterWorkOrderUseCase unlabelled park redispatch', () => {
  it('returns unlabelled-park-redispatch and writes no work order when the parked run has no label', async () => {
    const { useCase, saved, heldWorkOrderRepo } = setup(wired([run()], parkedEntries(null)));
    const result = await useCase.registerWorkOrder(request());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-new',
      runId: RUN_ID,
    });
    expect(saved).toEqual([]);
    expect((await heldWorkOrderRepo.findByWorkOrderId('wo-new')).outcome).not.toBe('found');
  });

  it('the refusal carries the work order id and the run id', async () => {
    const other = 'run-01JB0000000000000000000099';
    const { useCase } = setup(wired([run({ runId: other, workOrderId: 'wo-new' })], parkedEntries(null)));
    const result = await useCase.registerWorkOrder(request());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-new',
      runId: other,
    });
    expect(Object.keys(result).sort()).toEqual(['outcome', 'reason', 'runId', 'workOrderId']);
  });

  it('registers a work order when the parked run carries a C8 park label', async () => {
    const { useCase, saved } = setup(wired([run()], parkedEntries('true-blocker')));
    const result = await useCase.registerWorkOrder(request());
    expect(result.outcome).toBe('registered');
    expect(saved.map((record) => record.id)).toEqual(['wo-new']);
  });

  it('registers a work order when the unit has no parked run', async () => {
    const notParked = setup(wired([run({ parked: null })], parkedEntries(null)));
    expect((await notParked.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const noRun = setup(wired([], parkedEntries(null)));
    expect((await noRun.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const otherUnit = setup(wired([run({ workOrderId: 'wo-other' })], parkedEntries(null)));
    expect((await otherUnit.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('does not check when no run repository is wired', async () => {
    const neither = setup();
    expect((await neither.useCase.registerWorkOrder(request())).outcome).toBe('registered');
    const journalOnly = setup({ runJournal: { listForRun: async () => parkedEntries(null) } });
    expect((await journalOnly.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('refuses a parked latest run when a run repository is wired without a run journal', async () => {
    const { useCase, saved } = setup({ runRepo: { list: async () => [run()] } });
    expect(await useCase.registerWorkOrder(request())).toEqual({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      workOrderId: 'wo-new',
      runId: RUN_ID,
    });
    expect(saved).toEqual([]);
    const notParked = setup({ runRepo: { list: async () => [run({ parked: null })] } });
    expect((await notParked.useCase.registerWorkOrder(request())).outcome).toBe('registered');
  });

  it('refuses when the label is unknown or the run journal is unreadable', async () => {
    for (const entries of [parkedEntries('made-up'), 'throw', 'not-array'] as const) {
      const { useCase, saved } = setup(wired([run()], entries));
      expect(await useCase.registerWorkOrder(request())).toMatchObject({
        outcome: 'refused',
        reason: 'unlabelled-park-redispatch',
      });
      expect(saved).toEqual([]);
    }
  });
});
