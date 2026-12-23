import { describe, expect, it } from 'vitest';

import { readStrandedWorkOrders, type StrandedWorkOrdersDeps } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const minutesAgo = (m: number): string => new Date(Date.parse(NOW) - m * 60_000).toISOString();

/** One work order record, readable unless an override replaces a field. */
function order(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    projectId: 'proj-1',
    taskId: `task-${id}`,
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1'.repeat(40),
    ownedPaths: [],
    policyRevision: 'rev-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: minutesAgo(600),
    updatedAtIso: minutesAgo(60),
    ...over,
  };
}

interface DepsOptions {
  readonly runs?: ReadonlySet<string>;
  readonly held?: unknown;
  readonly listOrders?: () => Promise<unknown>;
  readonly loadRuns?: () => Promise<{ readonly listing: { readonly orderIdsWithRun: ReadonlySet<string> } } | null>;
}

function deps(orders: readonly unknown[], options: DepsOptions = {}): StrandedWorkOrdersDeps {
  return {
    loadRuns: options.loadRuns ?? (async () => ({ listing: { orderIdsWithRun: options.runs ?? new Set<string>() } })),
    workOrderRepo: { listWorkOrdersByProject: options.listOrders ?? (async () => orders) } as never,
    heldOrderRepo: {
      listHeldWorkOrders: async () => options.held ?? { outcome: 'ok', records: [] },
    } as never,
  };
}

describe('readStrandedWorkOrders', () => {
  it('reports an approved order whose prerequisite was stopped without a successor', async () => {
    const stopped = order('wo-blocker', { state: 'stopped', updatedAtIso: minutesAgo(30) });
    const waiting = order('wo-waiting', { prerequisiteWorkOrderIds: ['wo-blocker'], updatedAtIso: minutesAgo(90) });
    expect(await readStrandedWorkOrders(deps([stopped, waiting]))).toEqual([
      { workOrderId: 'wo-waiting', code: 'dead-prerequisite', sinceIso: minutesAgo(30) },
    ]);
  });

  it('reports an approved order whose prerequisites all merged and that no run names', async () => {
    const merged = order('wo-merged', { state: 'merged', updatedAtIso: minutesAgo(20) });
    const waiting = order('wo-next', { prerequisiteWorkOrderIds: ['wo-merged'], updatedAtIso: minutesAgo(50) });
    expect(await readStrandedWorkOrders(deps([merged, waiting]))).toEqual([
      { workOrderId: 'wo-next', code: 'never-started', sinceIso: minutesAgo(20) },
    ]);
  });

  it('counts the wait from the last prerequisite that changed', async () => {
    const merged = order('wo-merged-late', { state: 'merged', updatedAtIso: minutesAgo(1) });
    const waiting = order('wo-old', { prerequisiteWorkOrderIds: ['wo-merged-late'], updatedAtIso: minutesAgo(500) });
    expect(await readStrandedWorkOrders(deps([merged, waiting]))).toEqual([
      { workOrderId: 'wo-old', code: 'never-started', sinceIso: minutesAgo(1) },
    ]);
  });

  it('reports nothing while a prerequisite is still live or has a successor', async () => {
    const live = order('wo-live', { state: 'implementing', updatedAtIso: minutesAgo(10) });
    const waitingLive = order('wo-waiting-live', { prerequisiteWorkOrderIds: ['wo-live'] });
    const stopped = order('wo-stopped', { state: 'stopped', updatedAtIso: minutesAgo(10) });
    const successor = order('wo-successor', {
      state: 'implementing',
      taskId: 'task-wo-stopped',
      createdAtIso: minutesAgo(5),
      updatedAtIso: minutesAgo(5),
    });
    const waitingSuccessor = order('wo-waiting-successor', { prerequisiteWorkOrderIds: ['wo-stopped'] });
    expect(await readStrandedWorkOrders(deps([live, waitingLive, stopped, successor, waitingSuccessor]))).toEqual([]);
  });

  it('reports nothing for an order that a run names', async () => {
    const stopped = order('wo-blocker', { state: 'stopped' });
    const waiting = order('wo-running', { prerequisiteWorkOrderIds: ['wo-blocker'] });
    expect(await readStrandedWorkOrders(deps([stopped, waiting], { runs: new Set(['wo-running']) }))).toEqual([]);
  });

  it('reports nothing for a held order that waits for nothing else', async () => {
    const waiting = order('wo-held', { updatedAtIso: minutesAgo(10) });
    const held = { outcome: 'ok', records: [{ workOrderId: 'wo-held' }] };
    expect(await readStrandedWorkOrders(deps([waiting], { held }))).toEqual([]);
  });

  it('keeps the 64 oldest rows in a fixed order', async () => {
    const orders = Array.from({ length: 66 }, (_, i) =>
      order(`wo-${String(i).padStart(2, '0')}`, { updatedAtIso: minutesAgo(100 - i) }),
    );
    // Two orders share the oldest wait: the id breaks the tie in code unit order.
    orders.push(order('wo-tie-b', { updatedAtIso: minutesAgo(100) }));
    orders.push(order('wo-tie-a', { updatedAtIso: minutesAgo(100) }));
    const rows = await readStrandedWorkOrders(deps(orders));
    expect(rows).not.toBeNull();
    expect(rows).toHaveLength(64);
    expect(rows?.slice(0, 3).map((row) => row.workOrderId)).toEqual(['wo-00', 'wo-tie-a', 'wo-tie-b']);
    expect(rows?.at(-1)?.workOrderId).toBe('wo-61');
    expect(rows?.some((row) => row.workOrderId === 'wo-62')).toBe(false);
  });

  it('is unavailable when a prerequisite carries a getter-backed plan reference', async () => {
    // The plan reference cannot be read, so the successor it would name cannot be told apart: the wait is
    // unknown, never a dead prerequisite.
    const blocked = Object.defineProperty(order('wo-blocked', { state: 'stopped', taskId: 'task-shared' }), 'planRef', {
      enumerable: true,
      get: () => ({ projectId: 'proj-1', planId: 'plan-1', laneId: 'lane-1' }),
    });
    const successor = order('wo-successor', {
      state: 'implementing',
      taskId: 'task-shared',
      planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: 'lane-1' },
    });
    const waiting = order('wo-waiting', { prerequisiteWorkOrderIds: ['wo-blocked'] });
    expect(await readStrandedWorkOrders(deps([blocked, successor, waiting]))).toBeNull();
  });

  it('is unavailable when a store cannot be read or an order record is malformed', async () => {
    const readable = order('wo-ok');
    const getterSuperseded = order('wo-x');
    Object.defineProperty(getterSuperseded, 'supersedesWorkOrderId', { enumerable: true, get: () => 'wo-old' });
    const cases: readonly [string, StrandedWorkOrdersDeps][] = [
      ['no run listing', deps([readable], { loadRuns: async () => null })],
      ['orders not a list', deps([readable], { listOrders: async () => 'not a list' })],
      ['held answer not ok', deps([readable], { held: { outcome: 'unreadable' } })],
      ['held records not a list', deps([readable], { held: { outcome: 'ok', records: 'nope' } })],
      ['order without an id', deps([order('wo-x', { id: undefined })])],
      ['order with an unknown state', deps([order('wo-x', { state: 'paused' })])],
      ['order with a non-list prerequisite list', deps([order('wo-x', { prerequisiteWorkOrderIds: 'wo-y' })])],
      ['order with an unreadable update time', deps([order('wo-x', { updatedAtIso: 'yesterday' })])],
      ['a malformed prerequisite record', deps([order('wo-x', { prerequisiteWorkOrderIds: ['wo-bad'] }), order('wo-bad', { updatedAtIso: 7 })])],
      ['a stopped prerequisite with a missing lane', deps([order('wo-x', { prerequisiteWorkOrderIds: ['wo-stop'] }), order('wo-stop', { state: 'stopped', laneId: undefined })])],
      ['a stopped prerequisite with a non-string task', deps([order('wo-x', { prerequisiteWorkOrderIds: ['wo-stop'] }), order('wo-stop', { state: 'stopped', taskId: 3 })])],
      ['a successor with a non-string superseded id', deps([order('wo-x', { supersedesWorkOrderId: 5 })])],
      ['a successor with a getter-backed superseded id', deps([getterSuperseded])],
      ['an order with a non-string project', deps([order('wo-x', { projectId: null })])],
      ['an order with an unreadable creation time', deps([order('wo-x', { createdAtIso: 'today' })])],
      ['an order with a malformed plan reference', deps([order('wo-x', { planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: 7 } })])],
      ['an order with a getter plan reference', deps([order('wo-x', { planRef: { get projectId(): string { throw new Error('getter'); }, planId: 'plan-1', laneId: 'lane-1' } })])],
    ];
    for (const [name, stores] of cases) {
      expect(await readStrandedWorkOrders(stores), name).toBeNull();
    }
  });
});
