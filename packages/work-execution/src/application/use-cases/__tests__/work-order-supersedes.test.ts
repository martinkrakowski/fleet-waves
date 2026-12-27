// WO-1: lineage — a work order can record the terminal work order it supersedes.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunParkLabelKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { WorkOrder } from '../../../domain/entities/WorkOrder.js';
import type {
  RequestLaneRunStopRequest,
  RequestLaneRunStopResult,
} from '../../ports/in/RequestLaneRunStopPort.in-port.js';
import type { ForgeReadPort } from '../../ports/out/ForgeReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { RegisterWorkOrderUseCase, type RegisterWorkOrderDependencies } from '../RegisterWorkOrderUseCase.use-case.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';

const tempStateDirs: string[] = [];

afterEach(() => {
  for (const dir of tempStateDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkOrderRepo(): WorkOrderRepositoryPort & { orders: Map<string, WorkOrderRecord> } {
  const orders = new Map<string, WorkOrderRecord>();
  return {
    orders,
    async saveWorkOrder(record) {
      orders.set(record.id, record);
    },
    async findWorkOrderById(workOrderId) {
      return orders.get(workOrderId) ?? null;
    },
    async listWorkOrdersByProject(projectId) {
      return [...orders.values()].filter((order) => order.projectId === projectId);
    },
  };
}

function validWorkOrderRequest(
  overrides: Partial<Parameters<RegisterWorkOrderUseCase['registerWorkOrder']>[0]> = {},
) {
  return {
    workOrderId: 'wo-sup-b',
    projectId: 'example-project',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'https://example.com/example.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/example/**'],
    policyRevision: 'pol-1',
    nowIso: '2026-10-31T08:00:00.000Z',
    ...overrides,
  };
}

function storedRecord(id: string, state: WorkOrderRecord['state']): WorkOrderRecord {
  return {
    id,
    projectId: 'example-project',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'https://example.com/example.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/example/**'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: '2026-10-31T08:00:00.000Z',
    updatedAtIso: '2026-10-31T08:00:00.000Z',
  };
}

async function registerTerminal(
  useCase: RegisterWorkOrderUseCase,
  repo: WorkOrderRepositoryPort,
  id: string,
  state: 'stopped' | 'merged' = 'stopped',
): Promise<void> {
  // Terminal work orders release their paths, so a successor may own the same paths.
  const registered = await useCase.registerWorkOrder(validWorkOrderRequest({ workOrderId: id }));
  expect(registered.outcome).toBe('registered');
  const record = (registered as { workOrder: WorkOrderRecord }).workOrder;
  await repo.saveWorkOrder({ ...record, state, revision: record.revision + 1 });
}

describe('work order supersedes (WO-1)', () => {
  it.each([
    ['not a string', 1 as never],
    ['not a string', null as never],
    ['blank', '   ' as never],
  ])('refuses a %s supersedesWorkOrderId', async (_label, bad) => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const result = await useCase.registerWorkOrder(
      validWorkOrderRequest({ supersedesWorkOrderId: bad }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'supersedesWorkOrderId must be a non-empty string',
    });
    expect(repo.orders.size).toBe(0);
  });

  it('refuses a work order superseding itself', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const result = await useCase.registerWorkOrder(
      validWorkOrderRequest({ workOrderId: 'wo-sup-self', supersedesWorkOrderId: 'wo-sup-self' }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'A work order cannot supersede itself',
    });
    expect(repo.orders.size).toBe(0);
  });

  it('refuses a missing superseded work order', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const result = await useCase.registerWorkOrder(
      validWorkOrderRequest({ supersedesWorkOrderId: 'wo-sup-missing' }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'Superseded work order not found: wo-sup-missing',
    });
    expect(repo.orders.size).toBe(0);
  });

  it('refuses a superseded work order in another project', async () => {
    const repo = makeWorkOrderRepo();
    repo.orders.set('wo-sup-other', {
      ...storedRecord('wo-sup-other', 'stopped'),
      projectId: 'other-project',
    });
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const result = await useCase.registerWorkOrder(
      validWorkOrderRequest({ supersedesWorkOrderId: 'wo-sup-other' }),
    );
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'Superseded work order is in another project: wo-sup-other',
    });
    expect(repo.orders.size).toBe(1);
  });

  it.each(['approved', 'implementing'] as const)(
    'refuses a non-terminal superseded work order (%s)',
    async (state) => {
      const repo = makeWorkOrderRepo();
      repo.orders.set('wo-sup-active', storedRecord('wo-sup-active', state as never));
      const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
      const result = await useCase.registerWorkOrder(
        validWorkOrderRequest({ supersedesWorkOrderId: 'wo-sup-active' }),
      );
      expect(result).toEqual({
        outcome: 'rejected',
        reason: `Superseded work order is not terminal: wo-sup-active (${state})`,
      });
      expect(repo.orders.size).toBe(1);
    },
  );

  it('refuses a work order naming a parent already superseded by another', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    await registerTerminal(useCase, repo, 'wo-sup-parent');
    const first = await useCase.registerWorkOrder(
      validWorkOrderRequest({ supersedesWorkOrderId: 'wo-sup-parent' }),
    );
    expect(first.outcome).toBe('registered');
    const second = await useCase.registerWorkOrder(
      validWorkOrderRequest({
        workOrderId: 'wo-sup-second',
        supersedesWorkOrderId: 'wo-sup-parent',
        // distinct paths: only the lineage guard can refuse this, not path overlap
        ownedPaths: ['packages/example-other/**'],
      }),
    );
    expect(second).toEqual({
      outcome: 'rejected',
      reason: 'Work order wo-sup-parent is already superseded by wo-sup-b',
    });
    expect(repo.orders.size).toBe(2);
  });

  it('supersedes a stopped and a merged work order and stores the trimmed id', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    await registerTerminal(useCase, repo, 'wo-sup-stopped', 'stopped');
    await registerTerminal(useCase, repo, 'wo-sup-merged', 'merged');

    const stopped = await useCase.registerWorkOrder(
      validWorkOrderRequest({
        workOrderId: 'wo-sup-successor-1',
        supersedesWorkOrderId: ' wo-sup-stopped ',
      }),
    );
    expect(stopped.outcome).toBe('registered');
    if (stopped.outcome !== 'registered') throw new Error('unreachable');
    expect(stopped.workOrder.supersedesWorkOrderId).toBe('wo-sup-stopped');
    const merged = await useCase.registerWorkOrder(
      validWorkOrderRequest({
        workOrderId: 'wo-sup-successor-2',
        ownedPaths: ['packages/example-two/**'],
        supersedesWorkOrderId: 'wo-sup-merged',
      }),
    );
    expect(merged.outcome).toBe('registered');
    if (merged.outcome !== 'registered') throw new Error('unreachable');
    expect(merged.workOrder.supersedesWorkOrderId).toBe('wo-sup-merged');
    expect(repo.orders.get('wo-sup-successor-1')?.supersedesWorkOrderId).toBe('wo-sup-stopped');
    expect(repo.orders.get('wo-sup-successor-2')?.supersedesWorkOrderId).toBe('wo-sup-merged');
  });

  it('omits the supersedesWorkOrderId key when the field is absent', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const registered = await useCase.registerWorkOrder(validWorkOrderRequest());
    expect(registered.outcome).toBe('registered');
    const saved = repo.orders.get('wo-sup-b');
    expect(saved).toBeDefined();
    expect(Object.hasOwn(saved!, 'supersedesWorkOrderId')).toBe(false);
  });

  it('builds a linear chain: A stopped, B supersedes A, B stopped, C supersedes B', async () => {
    const repo = makeWorkOrderRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    await registerTerminal(useCase, repo, 'wo-chain-a');
    const b = await useCase.registerWorkOrder(
      validWorkOrderRequest({ workOrderId: 'wo-chain-b', supersedesWorkOrderId: 'wo-chain-a' }),
    );
    expect(b.outcome).toBe('registered');
    const bRecord = (b as { workOrder: WorkOrderRecord }).workOrder;
    await repo.saveWorkOrder({ ...bRecord, state: 'stopped', revision: bRecord.revision + 1 });
    const c = await useCase.registerWorkOrder(
      validWorkOrderRequest({ workOrderId: 'wo-chain-c', supersedesWorkOrderId: 'wo-chain-b' }),
    );
    expect(c.outcome).toBe('registered');

    const d = await useCase.registerWorkOrder(
      validWorkOrderRequest({
        workOrderId: 'wo-chain-d',
        supersedesWorkOrderId: 'wo-chain-a',
        ownedPaths: ['packages/example-other/**'],
      }),
    );
    expect(d).toEqual({
      outcome: 'rejected',
      reason: 'Work order wo-chain-a is already superseded by wo-chain-b',
    });
    expect(repo.orders.size).toBe(3);
  });

  it('round-trips the field through the file-backed adapter', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-wo-supersedes-'));
    tempStateDirs.push(stateDir);
    const repo = new WorkOrderRepositoryAdapter({ stateDir });
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    await registerTerminal(useCase, repo, 'wo-round-parent');
    const registered = await useCase.registerWorkOrder(
      validWorkOrderRequest({ workOrderId: 'wo-round-child', supersedesWorkOrderId: 'wo-round-parent' }),
    );
    expect(registered.outcome).toBe('registered');

    const reread = await new WorkOrderRepositoryAdapter({ stateDir }).findWorkOrderById(
      'wo-round-child',
    );
    expect(reread?.supersedesWorkOrderId).toBe('wo-round-parent');
    expect(reread?.state).toBe('approved');
  });

  it('keeps the field through the WorkOrder entity and refuses a blank or self value', () => {
    const base = storedRecord('wo-entity-1', 'approved');
    expect(WorkOrder.fromRecord({ ...base, supersedesWorkOrderId: 'wo-entity-0' }).toRecord()).toEqual(
      { ...base, supersedesWorkOrderId: 'wo-entity-0' },
    );
    expect(() => WorkOrder.fromRecord({ ...base, supersedesWorkOrderId: '   ' })).toThrow(
      'WorkOrder supersedesWorkOrderId must be a non-empty string',
    );
    expect(() => WorkOrder.fromRecord({ ...base, supersedesWorkOrderId: 1 as never })).toThrow(
      'WorkOrder supersedesWorkOrderId must be a non-empty string',
    );
    expect(() => WorkOrder.fromRecord({ ...base, supersedesWorkOrderId: 'wo-entity-1' })).toThrow(
      'WorkOrder cannot supersede itself',
    );
    // An own key holding undefined counts as absent and is not copied.
    const withUndefinedKey = { ...base, supersedesWorkOrderId: undefined } as WorkOrderRecord;
    const stored = WorkOrder.fromRecord(withUndefinedKey).toRecord();
    expect(Object.hasOwn(stored, 'supersedesWorkOrderId')).toBe(false);
  });

  it('reads a legacy stored record without the field and persists a successor beside it', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-wo-supersedes-legacy-'));
    tempStateDirs.push(stateDir);
    writeFileSync(path.join(stateDir, 'work-orders.json'), JSON.stringify([storedRecord('wo-legacy', 'stopped')]));

    const repo = new WorkOrderRepositoryAdapter({ stateDir });
    const found = await repo.findWorkOrderById('wo-legacy');
    expect(found).not.toBeNull();
    expect(Object.hasOwn(found!, 'supersedesWorkOrderId')).toBe(false);

    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const registered = await useCase.registerWorkOrder(
      validWorkOrderRequest({ workOrderId: 'wo-legacy-child', supersedesWorkOrderId: 'wo-legacy' }),
    );
    expect(registered.outcome).toBe('registered');
    const reread = await new WorkOrderRepositoryAdapter({ stateDir }).findWorkOrderById(
      'wo-legacy-child',
    );
    expect(reread?.supersedesWorkOrderId).toBe('wo-legacy');
  });
});

const NOW = '2026-10-31T08:00:00.000Z';
const PARKED_RUN = 'run-01JB0000000000000000000001';
const ACTIVE_RUN = 'run-01JB0000000000000000000002';
const DONE_RUN = 'run-01JB0000000000000000000003';
const ULID = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');
const PREDECESSOR = 'wo-sup-old';

function laneRun(runId: string, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return { runId, workOrderId: PREDECESSOR, prNumber: null, parked: null, ...overrides } as LaneRunRecord;
}

const PARK = { reason: 'halted', qualifier: null, parkedFrom: 'fixing', questionId: null } as const;

function parkedJournal(labelled: boolean): LaneRunJournalEntryRecord[] {
  const entries = [laneRunConductEntry(ULID(1), PARKED_RUN, 'parked', NOW)];
  if (!labelled) return entries;
  const key = laneRunParkLabelKey(PARKED_RUN, ULID(2));
  if (!key.ok) throw new Error('fixture key');
  entries.push(
    laneRunIntentEntry(ULID(3), PARKED_RUN, key.key, null, NOW),
    laneRunResultEntry(ULID(4), PARKED_RUN, key.key, 'completed', 'park-labelled', NOW, 'no-op'),
  );
  return entries;
}

interface RetireSetup {
  readonly runs?: readonly LaneRunRecord[];
  readonly journals?: Readonly<Record<string, readonly LaneRunJournalEntryRecord[]>>;
  readonly stop?: (request: RequestLaneRunStopRequest) => RequestLaneRunStopResult;
  readonly deps?: Partial<RegisterWorkOrderDependencies>;
}

function retireSetup({ runs = [], journals = {}, stop, deps = {} }: RetireSetup = {}) {
  const repo = makeWorkOrderRepo();
  repo.orders.set(PREDECESSOR, storedRecord(PREDECESSOR, 'approved'));
  const stops: RequestLaneRunStopRequest[] = [];
  let minted = 10;
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo: repo,
    runRepo: { list: async () => runs },
    runJournal: { listForRun: async (runId) => journals[runId] ?? [] },
    requestLaneRunStop: {
      async requestLaneRunStop(request) {
        stops.push(request);
        return stop?.(request) ?? { outcome: 'stop-recorded', runId: request.runId, mode: request.mode, key: 'k' };
      },
    },
    newUlid: () => ULID(minted++),
    ...deps,
  });
  return { repo, useCase, stops };
}

function retireRequest(overrides: Record<string, unknown> = {}) {
  return validWorkOrderRequest({
    supersedesWorkOrderId: PREDECESSOR,
    retirePredecessor: true,
    ...overrides,
  } as never);
}

/** The predecessor is byte-for-byte as seeded, no successor exists and no stop was requested. */
function expectUntouched(setup: ReturnType<typeof retireSetup>): void {
  expect([...setup.repo.orders.values()]).toEqual([storedRecord(PREDECESSOR, 'approved')]);
  expect(setup.stops).toEqual([]);
}

function forge(files: readonly string[] | 'throw'): ForgeReadPort {
  return {
    isConfigured: () => true,
    listOpenPullRequestsByBase: async () => {
      if (files === 'throw') throw new Error('unreadable');
      return {
        outcome: 'listed',
        pullRequests: [{ number: 7, headRef: 'h', headSha: 'a'.repeat(40), baseRef: 'main' }],
      };
    },
    readPullRequestChangedFiles: async () => ({ outcome: 'found', files }),
  } as unknown as ForgeReadPort;
}

describe('opt-in predecessor retirement on supersession', () => {
  it.each([
    ['omitted', undefined],
    ['false', false],
  ])('keeps rejecting a non-terminal predecessor when retirePredecessor is %s', async (_label, value) => {
    const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    expect(await setup.useCase.registerWorkOrder(retireRequest({ retirePredecessor: value }))).toEqual({
      outcome: 'rejected',
      reason: `Superseded work order is not terminal: ${PREDECESSOR} (approved)`,
    });
    expectUntouched(setup);
  });

  it('refuses non-boolean, getter, and standalone retirePredecessor inputs', async () => {
    const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    for (const bad of ['yes', 1, null]) {
      expect(await setup.useCase.registerWorkOrder(retireRequest({ retirePredecessor: bad }))).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
        field: 'retirePredecessor',
      });
    }
    let invoked = 0;
    const hostile = retireRequest();
    Object.defineProperty(hostile, 'retirePredecessor', {
      enumerable: true,
      get: () => {
        invoked += 1;
        return true;
      },
    });
    expect(await setup.useCase.registerWorkOrder(hostile)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'request',
    });
    expect(invoked).toBe(0);
    expect(Object.hasOwn(Object.prototype, 'retirePredecessor')).toBe(false);
    expect(
      await setup.useCase.registerWorkOrder(validWorkOrderRequest({ retirePredecessor: true } as never)),
    ).toEqual({ outcome: 'rejected', reason: 'retirePredecessor requires supersedesWorkOrderId' });
    expectUntouched(setup);
  });

  it.each(['runRepo', 'runJournal', 'requestLaneRunStop', 'newUlid'] as const)(
    'refuses with retire-predecessor-unavailable when %s is unwired',
    async (missing) => {
      const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)], deps: { [missing]: undefined } });
      expect(await setup.useCase.registerWorkOrder(retireRequest())).toEqual({
        outcome: 'rejected',
        reason: 'retire-predecessor-unavailable',
      });
      expectUntouched(setup);
    },
  );

  it('refuses an invalid nowIso before retiring a predecessor', async () => {
    const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    expect(await setup.useCase.registerWorkOrder(retireRequest({ nowIso: 'yesterday' }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'nowIso',
    });
    expectUntouched(setup);
  });

  it('refuses open-pr-overlap or overlap-unknown before retiring the predecessor', async () => {
    // The open pull request is bound to the predecessor through its run.
    const bound = retireSetup({
      runs: [laneRun(ACTIVE_RUN, { prNumber: 7 })],
      deps: { forgeRead: forge(['packages/example/a.ts']) },
    });
    const request = retireRequest({ repository: 'acme/fleet', ownedPaths: ['packages/example'] });
    expect(await bound.useCase.registerWorkOrder(request)).toMatchObject({
      outcome: 'refused',
      reason: 'open-pr-overlap',
      pullRequestNumber: 7,
    });
    expectUntouched(bound);
    const unreadable = retireSetup({ runs: [laneRun(ACTIVE_RUN)], deps: { forgeRead: forge('throw') } });
    expect(await unreadable.useCase.registerWorkOrder(request)).toMatchObject({
      outcome: 'refused',
      reason: 'overlap-unknown',
    });
    expectUntouched(unreadable);
  });

  it('refuses an unlabelled parked predecessor run before retiring', async () => {
    const setup = retireSetup({
      runs: [laneRun(PARKED_RUN, { parked: PARK })],
      journals: { [PARKED_RUN]: parkedJournal(false) },
    });
    expect(await setup.useCase.registerWorkOrder(retireRequest())).toMatchObject({
      outcome: 'refused',
      reason: 'unlabelled-park-redispatch',
      runId: PARKED_RUN,
    });
    expectUntouched(setup);
  });

  it('retires a non-terminal predecessor with active and labelled parked runs via graceful cli stop and registers the successor', async () => {
    const setup = retireSetup({
      // Listed out of order, with another order's run that must be left alone.
      runs: [
        laneRun(DONE_RUN),
        laneRun(ACTIVE_RUN),
        laneRun('run-01JB0000000000000000000009', { workOrderId: 'wo-unrelated' }),
        laneRun(PARKED_RUN, { parked: PARK }),
      ],
      journals: {
        [PARKED_RUN]: parkedJournal(true),
        [DONE_RUN]: [laneRunConductEntry(ULID(5), DONE_RUN, 'stopped', NOW)],
      },
    });
    // Newest run is the finished one, so the park label gate is decided on it.
    const result = await setup.useCase.registerWorkOrder(retireRequest());
    expect(result.outcome).toBe('registered');
    expect(setup.stops).toEqual([
      { runId: PARKED_RUN, mode: 'graceful', via: 'cli', entryId: ULID(10), nowIso: NOW },
      { runId: ACTIVE_RUN, mode: 'graceful', via: 'cli', entryId: ULID(11), nowIso: NOW },
    ]);
    expect(setup.repo.orders.get(PREDECESSOR)).toEqual({
      ...storedRecord(PREDECESSOR, 'stopped'),
      revision: 2,
      updatedAtIso: NOW,
    });
    expect(setup.repo.orders.get('wo-sup-b')?.supersedesWorkOrderId).toBe(PREDECESSOR);
  });

  it.each([
    ['already has a graceful stop', [laneRun(ACTIVE_RUN)], { outcome: 'already-requested' }, 1],
    ['turned terminal meanwhile', [laneRun(ACTIVE_RUN)], { outcome: 'refused', reason: 'run-terminal' }, 1],
    ['does not exist', [], { outcome: 'already-requested' }, 0],
  ] as const)('retires a predecessor when its run %s', async (_label, runs, answer, stopCount) => {
    const setup = retireSetup({
      runs,
      stop: (request) => ({ runId: request.runId, mode: request.mode, ...answer }) as RequestLaneRunStopResult,
    });
    expect((await setup.useCase.registerWorkOrder(retireRequest())).outcome).toBe('registered');
    expect(setup.stops).toHaveLength(stopCount);
    expect(setup.repo.orders.get(PREDECESSOR)?.state).toBe('stopped');
  });

  it.each([
    [{ outcome: 'refused', reason: 'stop-already-forced' }],
    [{ outcome: 'not-found', runId: ACTIVE_RUN }],
  ] as const)('fails closed without registering when the run stop answers %o', async (answer) => {
    const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)], stop: () => answer });
    expect(await setup.useCase.registerWorkOrder(retireRequest())).toEqual({
      outcome: 'rejected',
      reason: 'retire-predecessor-stop-refused',
    });
    expect([...setup.repo.orders.values()]).toEqual([storedRecord(PREDECESSOR, 'approved')]);
  });

  it('answers store-unavailable without registering when the run stop throws', async () => {
    const setup = retireSetup({
      runs: [laneRun(ACTIVE_RUN)],
      stop: () => {
        throw new Error('unwritable');
      },
    });
    expect(await setup.useCase.registerWorkOrder(retireRequest())).toMatchObject({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect([...setup.repo.orders.values()]).toEqual([storedRecord(PREDECESSOR, 'approved')]);
  });

  it('stops nothing when a successor already exists or a prerequisite is missing', async () => {
    const missing = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    expect(
      await missing.useCase.registerWorkOrder(retireRequest({ prerequisiteWorkOrderIds: ['wo-absent'] })),
    ).toEqual({ outcome: 'rejected', reason: 'Missing prerequisite work order: wo-absent' });
    expectUntouched(missing);

    const taken = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    taken.repo.orders.set('wo-first', {
      ...storedRecord('wo-first', 'stopped'),
      supersedesWorkOrderId: PREDECESSOR,
    });
    expect(await taken.useCase.registerWorkOrder(retireRequest())).toEqual({
      outcome: 'rejected',
      reason: `Work order ${PREDECESSOR} is already superseded by wo-first`,
    });
    expect(taken.stops).toEqual([]);
    expect(taken.repo.orders.get(PREDECESSOR)?.state).toBe('approved');
  });

  it('still refuses an overlap with another active order without retiring', async () => {
    const setup = retireSetup({ runs: [laneRun(ACTIVE_RUN)] });
    setup.repo.orders.set('wo-third', storedRecord('wo-third', 'approved'));
    expect(await setup.useCase.registerWorkOrder(retireRequest())).toMatchObject({
      outcome: 'refused',
      reason: 'active-work-order-overlap',
      blockerId: 'wo-third',
    });
    expect(setup.stops).toEqual([]);
    expect(setup.repo.orders.get(PREDECESSOR)?.state).toBe('approved');
  });
});
