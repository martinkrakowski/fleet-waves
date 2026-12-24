/** Closing a work order when the run store holds many runs. */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { CloseWorkOrderUseCase } from '../CloseWorkOrderUseCase.use-case.js';

const NOW = '2026-10-31T00:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const WORK_ORDER_ID = 'wo-example-1';
const MAX_ROWS = 20_000;
/** One row of about 16,000 values: 124 of them stay under the total bound, 126 pass it. */
const WIDE = Array.from({ length: 4 }, () => new Array<number>(4000).fill(0));

const workOrder: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example',
  repository: 'repo-example',
  baseCommit: COMMIT,
  ownedPaths: ['src/example.ts'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
  risk: 'standard',
};

function runAt(index: number): LaneRunRecord {
  return {
    version: 1,
    runId: `run-01JB${String(index).padStart(22, '0')}`,
    workOrderId: `wo-other-${index}`,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 1,
    attemptIds: [`attempt-${index}-a`, `attempt-${index}-b`],
    prNumber: index + 1,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 4,
    runPolicyRevision: 'policy-example-1',
    branchName: `fleet/run-${index}`,
    baseBranch: 'main',
    provenance: 'started',
    fixRoundLimit: 2,
    fanOut: 'off',
    schemaVersion: 1,
    reviewTransportRetry: null,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  } as LaneRunRecord;
}

const runsOf = (count: number): LaneRunRecord[] => Array.from({ length: count }, (_, index) => runAt(index));

async function closeWith(runs: unknown): Promise<unknown> {
  const useCase = new CloseWorkOrderUseCase({
    workOrderRepo: {
      async saveWorkOrder() {},
      async findWorkOrderById() {
        return workOrder;
      },
    },
    attemptRepo: { listAttemptsByWorkOrder: async () => [] },
    runRepo: { list: async () => runs as readonly LaneRunRecord[] },
    runJournal: { listForRun: async () => [] },
    executionJournal: { listActiveReservations: async () => [] },
    now: () => NOW,
    isProxy: types.isProxy,
  });
  return useCase.execute({ workOrderId: WORK_ORDER_ID, state: 'stopped', nowIso: NOW });
}

const UNREADABLE = { outcome: 'refused', reason: 'pr-unverifiable' };

describe('CloseWorkOrderUseCase with a large run store', () => {
  it('closes a work order in a store with two thousand runs', async () => {
    expect(await closeWith(runsOf(2000))).toMatchObject({ outcome: 'closed' });
  });

  it('a list over the limit is unreadable', async () => {
    const holed = runsOf(3);
    delete holed[1];
    const shared = runAt(0);
    expect(await closeWith(new Array(MAX_ROWS).fill(shared))).toMatchObject({ outcome: 'closed' });
    expect(await closeWith(new Array(MAX_ROWS + 1).fill(shared))).toMatchObject(UNREADABLE);
    expect(await closeWith(new Proxy(runsOf(1), {}))).toMatchObject(UNREADABLE);
    expect(await closeWith({ length: 0 })).toMatchObject(UNREADABLE);
    expect(await closeWith(holed)).toMatchObject(UNREADABLE);
  });

  it('a list with more values in total than the bound is unreadable', async () => {
    const wide = { ...runAt(0), padding: WIDE };
    expect(await closeWith(new Array(124).fill(wide))).toMatchObject({ outcome: 'closed' });
    expect(await closeWith(new Array(126).fill(wide))).toMatchObject(UNREADABLE);
  }, 120_000);

  it('one bad row makes the list unreadable', async () => {
    const overWide = { ...runAt(1), padding: [...WIDE, ...WIDE] };
    for (const bad of [{ ...runAt(1), runId: 7 }, overWide, new Proxy(runAt(1), {})]) {
      expect(await closeWith([runAt(0), bad, runAt(2)])).toMatchObject(UNREADABLE);
    }
    let reads = 0;
    const getterRow = runsOf(3);
    Object.defineProperty(getterRow, 1, {
      enumerable: true,
      get: () => {
        reads += 1;
        return runAt(1);
      },
    });
    expect(await closeWith(getterRow)).toMatchObject(UNREADABLE);
    expect(reads).toBe(0);
  });
});
