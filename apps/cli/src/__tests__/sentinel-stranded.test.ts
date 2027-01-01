import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConductorHaltAdapter, InvariantSnapshotAdapter, WorkOrderRepositoryAdapter, deadWaitOf, type WorkOrderRecord } from '@fleet/work-execution';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { composeSentinelRun, readStrandedWorkOrders, sentinelCommand, type StrandedWorkOrdersDeps } from '../sentinel.js';

// The real rule, wrapped so a test can count the records it is given.
vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  return { ...actual, deadWaitOf: vi.fn(actual.deadWaitOf) };
});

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
  /** The halt state a new start reads, and the last pass a credit block stopped. */
  readonly halt?: unknown;
  readonly blockedAtIso?: string;
  /** The open notices of a refused start. */
  readonly refused?: () => Promise<unknown>;
}

const haltState = (halted: boolean, changedAtIso: string): unknown => ({
  state: halted ? 'halted' : 'clear',
  record: { version: 1, halted, changedAtIso },
});

function deps(orders: readonly unknown[], options: DepsOptions = {}): StrandedWorkOrdersDeps {
  return {
    loadRuns: options.loadRuns ?? (async () => ({ listing: { orderIdsWithRun: options.runs ?? new Set<string>() } })),
    workOrderRepo: { listWorkOrdersByProject: options.listOrders ?? (async () => orders) } as never,
    heldOrderRepo: {
      listHeldWorkOrders: async () => options.held ?? { outcome: 'ok', records: [] },
    } as never,
    attentionRepo: { list: options.refused ?? (async () => []) } as never,
    halt: {
      readForStart: async () => options.halt ?? { state: 'clear', record: null },
      lastCreditBlockIso: async () => options.blockedAtIso ?? null,
    } as never,
    strandedOrderMinutes: 60,
    nowIso: NOW,
  };
}

describe('readStrandedWorkOrders', () => {
  afterEach(() => {
    vi.mocked(deadWaitOf).mockClear();
  });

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

  const notice = (workOrderId: unknown, lastRaisedAtIso: unknown): unknown => ({ revision: 1, item: { workOrderId, lastRaisedAtIso } });

  it('reports an order whose start was refused from the refusal on, also while halted', async () => {
    const orders = [order('wo-refused'), order('wo-idle', { updatedAtIso: NOW })];
    const refused = async () => [notice('wo-refused', minutesAgo(3)), notice('wo-gone', minutesAgo(9))];
    expect(await readStrandedWorkOrders(deps(orders, { refused, halt: haltState(true, minutesAgo(1)) }))).toEqual([
      { workOrderId: 'wo-refused', code: 'start-refused', sinceIso: minutesAgo(3) },
      { workOrderId: 'wo-idle', code: 'never-started', sinceIso: NOW },
    ]);
    // A run took the order, or its prerequisite is dead: the refusal no longer decides.
    expect(await readStrandedWorkOrders(deps([order('wo-refused')], { refused, runs: new Set(['wo-refused']) }))).toEqual([]);
    const stopped = order('wo-blocker', { state: 'stopped' });
    const dead = order('wo-refused', { prerequisiteWorkOrderIds: ['wo-blocker'] });
    expect(await readStrandedWorkOrders(deps([stopped, dead], { refused }))).toMatchObject([{ code: 'dead-prerequisite' }]);
  });

  it('is unavailable when the notices of refused starts are not readable', async () => {
    for (const rows of [null, [null], [{}], [notice(7, NOW)], [notice('wo-a', 'yesterday')]]) {
      expect(await readStrandedWorkOrders(deps([order('wo-a')], { refused: async () => rows }))).toBeNull();
    }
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
      ['halt marker unreadable', deps([readable], { halt: { state: 'unreadable' } })],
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

  it('counts the wait from the end of the last halt when that is later', async () => {
    const day = 24 * 60;
    const stopped = order('wo-blocker', { state: 'stopped', updatedAtIso: minutesAgo(10 * day) });
    const dead = order('wo-dead', { prerequisiteWorkOrderIds: ['wo-blocker'], updatedAtIso: minutesAgo(10 * day) });
    const idle = order('wo-idle', { updatedAtIso: minutesAgo(10 * day) });
    const recent = order('wo-recent', { updatedAtIso: minutesAgo(60) });
    // Halted for nine of the ten days: only the last day was waiting.
    const rows = await readStrandedWorkOrders(deps([stopped, dead, idle, recent], { halt: haltState(false, minutesAgo(day)) }));
    expect(rows).toEqual([
      { workOrderId: 'wo-dead', code: 'dead-prerequisite', sinceIso: minutesAgo(day) },
      { workOrderId: 'wo-idle', code: 'never-started', sinceIso: minutesAgo(day) },
      { workOrderId: 'wo-recent', code: 'never-started', sinceIso: minutesAgo(60) },
    ]);
  });

  it('is unknown when the conductor is halted and the order waited before it without a history', async () => {
    const idle = order('wo-idle', { updatedAtIso: minutesAgo(500) });
    expect(await readStrandedWorkOrders(deps([idle], { halt: haltState(true, minutesAgo(300)) }))).toEqual([
      { workOrderId: 'wo-idle', code: 'wait-unknown', sinceIso: minutesAgo(500) },
    ]);
  });

  it.each([true, false])('keeps the orders that count as stranded beside one whose wait is not known, halted: %s', async (halted) => {
    const halt = haltState(halted, minutesAgo(20));
    const unknown = order('wo-unknown', { updatedAtIso: minutesAgo(500) });
    const dead = order('wo-dead', { prerequisiteWorkOrderIds: ['wo-stop'], updatedAtIso: minutesAgo(500) });
    const stop = order('wo-stop', { state: 'stopped', updatedAtIso: minutesAgo(500) });
    const rows = await readStrandedWorkOrders(deps([unknown, dead, stop], { halt }));
    expect(rows?.map((row) => [row.workOrderId, row.code])).toEqual([
      ['wo-dead', 'dead-prerequisite'],
      ['wo-unknown', 'wait-unknown'],
    ]);
    // 64 orders under the limit never push the unknown one out, and 64 stranded ones are never pushed out by it.
    const many = (ageMin: number): unknown[] => Array.from({ length: 64 }, (_, i) => order(`wo-${i}`, { updatedAtIso: minutesAgo(ageMin) }));
    const codes = async (orders: readonly unknown[], state: unknown): Promise<unknown> =>
      (await readStrandedWorkOrders(deps(orders, { halt: state })))?.map((row) => row.code);
    expect(await codes([...many(5), unknown], halt)).toEqual(['wait-unknown', ...Array.from({ length: 63 }, () => 'never-started')]);
    const refusedAll = many(5).map((item) => ({ ...(item as Record<string, unknown>), prerequisiteWorkOrderIds: ['wo-stop'] }));
    expect(await codes([...refusedAll, stop, unknown], halt)).toEqual(Array.from({ length: 64 }, () => 'dead-prerequisite'));
  });

  describe('the advisory of a check that stays unknown for six passes', () => {
    /** Whether each of six passes over one state directory hands the check to the doctor as a failure. */
    const sixPasses = async (halted: boolean, prepare: (stateDir: string) => void = () => undefined): Promise<readonly boolean[]> => {
      const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
      try {
        await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-idle', { updatedAtIso: minutesAgo(500) }) as unknown as WorkOrderRecord);
        writeFileSync(join(stateDir, 'conductor-halt.json'), JSON.stringify([{ version: 1, halted, changedAtIso: minutesAgo(20) }]));
        prepare(stateDir);
        const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
        const raised: boolean[] = [];
        for (let pass = 0; pass < 6; pass += 1) {
          let failed = false;
          await sentinelCommand(['invariants', '--doctor'], { stdout: () => undefined, stderr: () => undefined }, {
            stateDir,
            env,
            now: () => NOW,
            doctor: async (request) => {
              failed = request.results.some((result) => result.id === 'INV24' && result.verdict === 'fail');
              return { outcome: 'refused', exitCode: 1, reasonCode: 'doctor-busy' };
            },
          });
          raised.push(failed);
        }
        return raised;
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    };
    const firstFive = [false, false, false, false, false];

    it('does not come for a wait that is not known while the conductor is halted', async () => {
      expect(await sixPasses(true)).toEqual([...firstFive, false]);
    }, 120_000);

    it('comes during a halt when the changes of the marker cannot be read', async () => {
      expect(await sixPasses(true, (dir) => writeFileSync(join(dir, 'conductor-halt-history.json'), 'not a list'))).toEqual([...firstFive, true]);
    }, 120_000);

    it('comes for a wait that is not known while the conductor is not halted', async () => {
      expect(await sixPasses(false)).toEqual([...firstFive, true]);
    }, 120_000);

    it('comes when the halt marker itself cannot be read', async () => {
      expect(await sixPasses(true, (dir) => writeFileSync(join(dir, 'conductor-halt.json'), 'not a marker'))).toEqual([...firstFive, true]);
    }, 120_000);
  });

  it.each([
    ['without a halt', undefined, 40],
    ['after the last halt', haltState(false, minutesAgo(90)), 40],
    ['before the last halt', haltState(false, minutesAgo(61)), 61],
  ])('counts the wait from the last credit block or halt, whichever is later: a block %s', async (name, halt, expected) => {
    const idle = order('wo-idle', { updatedAtIso: minutesAgo(500) });
    const blockedAtIso = minutesAgo(name === 'before the last halt' ? 90 : 40);
    expect(await readStrandedWorkOrders(deps([idle], { halt, blockedAtIso }))).toEqual([
      { workOrderId: 'wo-idle', code: 'never-started', sinceIso: minutesAgo(expected) },
    ]);
  });

  it('asks about a shared prerequisite once, with only the orders that can succeed it', async () => {
    const blockers = Array.from({ length: 128 }, (_, i) => order(`wo-blocker-${i}`, { state: 'stopped' }));
    // Every blocker but the last has a live successor, so each order needs all 128 answers.
    const successors = blockers.slice(0, -1).map((blocker, i) => order(`wo-successor-${i}`, { state: 'implementing', taskId: blocker.taskId }));
    const prerequisiteWorkOrderIds = blockers.map((blocker) => blocker.id);
    const waiting = Array.from({ length: 3000 }, (_, i) => order(`wo-waiting-${i}`, { prerequisiteWorkOrderIds }));
    const rows = await readStrandedWorkOrders(deps([...blockers, ...successors, ...waiting]));
    expect(rows).toHaveLength(64);
    expect(rows?.every((row) => row.code === 'dead-prerequisite')).toBe(true);
    const { calls } = vi.mocked(deadWaitOf).mock;
    expect(calls).toHaveLength(128);
    expect(calls.reduce((sum, [, given]) => sum + given.length, 0)).toBe(255);
  }, 30_000);

  it('is unavailable when the dead waits would take too many comparisons', async () => {
    const lineage = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, i) => order(`wo-retry-${i}`, { state: 'stopped', taskId: 'task-shared', createdAtIso: minutesAgo(9000 - i) }));
    const last = (count: number): Record<string, unknown> => order('wo-waiting', { prerequisiteWorkOrderIds: [`wo-retry-${count - 1}`] });
    // One pass to find the prerequisite and one for each stopped order: 1413 * 1414 is within the limit, 1414 * 1415 is not.
    expect(await readStrandedWorkOrders(deps([...lineage(1413), last(1413)]))).toEqual([
      { workOrderId: 'wo-waiting', code: 'dead-prerequisite', sinceIso: minutesAgo(60) },
    ]);
    vi.mocked(deadWaitOf).mockClear();
    expect(await readStrandedWorkOrders(deps([...lineage(1414), last(1414)]))).toBeNull();
    expect(deadWaitOf).not.toHaveBeenCalled();
  });

  it('finds the same dead waits as the rule asked with every order', async () => {
    // A fixed pseudo-random sequence: small pools of tasks, plans and states make shared lineages, supersede links and missing ids common.
    let seed = 7;
    const pick = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    const states = ['approved', 'approved', 'stopped', 'stopped', 'stopped', 'merged', 'implementing'];
    let deadSeen = 0;
    let liveSeen = 0;
    for (let round = 0; round < 200; round += 1) {
      const orders = Array.from({ length: 12 }, (_, i) =>
        order(`wo-${i}`, {
          state: states[pick(states.length)],
          taskId: `task-${pick(6)}`,
          createdAtIso: minutesAgo(600 + pick(5)),
          prerequisiteWorkOrderIds: Array.from({ length: pick(3) }, () => `wo-${pick(13)}`),
          ...(pick(4) === 0 ? { supersedesWorkOrderId: `wo-${pick(13)}` } : {}),
          ...(pick(3) === 0 ? { planRef: { projectId: 'proj-1', planId: `plan-${pick(2)}`, laneId: 'lane-1' } } : {}),
        }),
      );
      const records = orders as unknown as WorkOrderRecord[];
      const approved = records.filter((record) => record.state === 'approved');
      const expected = approved.filter((record) => deadWaitOf(record, records).dead).map((record) => record.id);
      const rows = await readStrandedWorkOrders(deps(orders));
      const found = rows?.filter((row) => row.code === 'dead-prerequisite').map((row) => row.workOrderId);
      expect(found?.sort(), `round ${round}`).toEqual(expected.sort());
      deadSeen += expected.length;
      liveSeen += approved.length - expected.length;
    }
    expect(deadSeen).toBeGreaterThan(100);
    expect(liveSeen).toBeGreaterThan(100);
  });

  it('reads the halt marker of the state directory in a composed pass', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
    const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
    try {
      const store = new WorkOrderRepositoryAdapter({ stateDir });
      await store.saveWorkOrder(order('wo-idle', { updatedAtIso: minutesAgo(500) }) as unknown as WorkOrderRecord);
      // Approved while the conductor is halted: that wait counts from the lift, not from the approval.
      await store.saveWorkOrder(order('wo-late', { updatedAtIso: minutesAgo(250) }) as unknown as WorkOrderRecord);
      const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
      const marker = new ConductorHaltAdapter({ stateDir });
      const composed = async (): Promise<unknown> => {
        await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
        return ((await read.mock.results.at(-1)?.value) as { snapshot?: { strandedWorkOrders?: unknown } }).snapshot?.strandedWorkOrders;
      };
      const row = (workOrderId: string, sinceIso: string): unknown => ({ workOrderId, code: 'never-started', sinceIso });
      expect(await composed()).toEqual([row('wo-idle', minutesAgo(500)), row('wo-late', minutesAgo(250))]);
      // The halt does not erase the wait the order had before it.
      await marker.set({ halted: true, nowIso: minutesAgo(300) });
      expect(await composed()).toEqual([row('wo-idle', minutesAgo(200)), row('wo-late', NOW)]);
      // The lift adds the time since it to the wait the order already had.
      await marker.set({ halted: false, nowIso: minutesAgo(30) });
      expect(await composed()).toEqual([row('wo-idle', minutesAgo(230)), row('wo-late', minutesAgo(30))]);
    } finally {
      read.mockRestore();
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('reads the notices of refused starts in a composed pass, and never writes to a file it cannot read', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
    try {
      await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-refused', { updatedAtIso: minutesAgo(1) }) as unknown as WorkOrderRecord);
      const body = { projectId: 'proj-1', kind: 'start-refused', subject: { kind: 'work-order', ref: 'wo-refused' }, workOrderId: 'wo-refused', summary: 'refused' };
      await createFleetCliRuntime({ stateDir }).coordination.recordAttentionItem.recordAttentionItem(body, 'conductor');
      const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
      const inv24 = async (): Promise<unknown> => {
        const pass = await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
        return pass.outcome === 'ok' ? pass.results.find((entry) => entry.id === 'INV24') : pass;
      };
      expect(await inv24()).toMatchObject({ verdict: 'fail', evidence: ['stranded=1', 'thresholdMin=60', 'wo-refused=start-refused'] });
      writeFileSync(join(stateDir, 'attention-items.json'), '{');
      expect(await inv24()).toMatchObject({ verdict: 'unknown' });
      expect(readFileSync(join(stateDir, 'attention-items.json'), 'utf8')).toBe('{');
      expect(existsSync(join(stateDir, 'quarantine'))).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('reads a wait that begins after the pass started as ok, halted or approved during the pass', async () => {
    const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
    const readLater = new Date(Date.parse(NOW) + 5_000).toISOString();
    const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
    try {
      for (const { halted, updatedAtIso } of [
        { halted: true, updatedAtIso: minutesAgo(250) },
        { halted: false, updatedAtIso: readLater },
      ]) {
        const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
        try {
          await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-idle', { updatedAtIso }) as unknown as WorkOrderRecord);
          if (halted) await new ConductorHaltAdapter({ stateDir }).set({ halted: true, nowIso: minutesAgo(300) });
          // The pass starts at NOW; every clock read the composition makes after that is five seconds later.
          const pass = await composeSentinelRun({ stateDir, now: () => readLater, env })({ nowIso: NOW, deadlineMs: 20_000 });
          const { snapshot } = (await read.mock.results.at(-1)?.value) as { snapshot?: { strandedWorkOrders?: unknown } };
          expect(snapshot?.strandedWorkOrders, `halted ${halted}`).toEqual([{ workOrderId: 'wo-idle', code: 'never-started', sinceIso: readLater }]);
          const results = pass.outcome === 'ok' ? pass.results : [];
          expect(results.find((entry) => entry.id === 'INV24'), `halted ${halted}`).toMatchObject({
            verdict: 'ok',
            evidence: ['stranded=0', 'thresholdMin=60'],
          });
        } finally {
          rmSync(stateDir, { recursive: true, force: true });
        }
      }
    } finally {
      read.mockRestore();
    }
  }, 60_000);

  it('counts the wait an order had before and between the halts of the conductor', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
    const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
    try {
      await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-idle', { updatedAtIso: minutesAgo(100) }) as unknown as WorkOrderRecord);
      const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
      const marker = new ConductorHaltAdapter({ stateDir });
      const composed = async (): Promise<{ readonly rows: unknown; readonly inv24: unknown }> => {
        const pass = await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
        const { snapshot } = (await read.mock.results.at(-1)?.value) as { snapshot?: { strandedWorkOrders?: unknown } };
        const result = pass.outcome === 'ok' ? pass.results.find((entry) => entry.id === 'INV24') : pass;
        return { rows: snapshot?.strandedWorkOrders, inv24: result };
      };
      // 20 minutes of waiting, then a halt: the wait the order already had counts and is under the limit.
      const rows = (sinceIso: string): unknown => [{ workOrderId: 'wo-idle', code: 'never-started', sinceIso }];
      const failed = { verdict: 'fail', evidence: ['stranded=1', 'thresholdMin=60', 'wo-idle=never-started'] };
      await marker.set({ halted: true, nowIso: minutesAgo(80) });
      expect(await composed()).toMatchObject({ rows: rows(minutesAgo(20)), inv24: { verdict: 'ok', evidence: ['stranded=0', 'thresholdMin=60'] } });
      // The lift adds the 70 minutes since it: 90 minutes of waiting, over the limit.
      await marker.set({ halted: false, nowIso: minutesAgo(70) });
      expect(await composed()).toMatchObject({ rows: rows(minutesAgo(90)), inv24: failed });
      // A second halt covers the last 10 minutes: the wait happened, so the finding stays.
      await marker.set({ halted: true, nowIso: minutesAgo(10) });
      expect(await composed()).toMatchObject({ rows: rows(minutesAgo(80)), inv24: failed });
      // The second lift adds the last 5 minutes: 85 minutes of waiting.
      await marker.set({ halted: false, nowIso: minutesAgo(5) });
      expect(await composed()).toMatchObject({ rows: rows(minutesAgo(85)), inv24: failed });
    } finally {
      read.mockRestore();
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('is unknown, not ok, for an order older than a list that starts with a lift, until the recorded part is enough', async () => {
    const change = (halted: boolean, minutes: number): unknown => ({ version: 1, halted, changedAtIso: minutesAgo(minutes) });
    const verdictOf = async (age: number, changes: readonly unknown[]): Promise<unknown> => {
      const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
      try {
        await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-idle', { updatedAtIso: minutesAgo(age) }) as unknown as WorkOrderRecord);
        writeFileSync(join(stateDir, 'conductor-halt.json'), JSON.stringify(changes.slice(-1)));
        writeFileSync(join(stateDir, 'conductor-halt-history.json'), JSON.stringify(changes));
        const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
        const pass = await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
        return pass.outcome === 'ok' ? pass.results.find((entry) => entry.id === 'INV24')?.verdict : pass;
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    };
    expect(await verdictOf(500, [change(false, 40), change(true, 30), change(false, 20)])).toBe('unknown');
    expect(await verdictOf(35, [change(false, 40), change(true, 30), change(false, 20)])).toBe('ok');
    expect(await verdictOf(500, [change(false, 100), change(true, 30), change(false, 20)])).toBe('fail');
  }, 60_000);

  it('is unknown when the list of the changes of the marker cannot be read', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-stranded-'));
    try {
      await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder(order('wo-idle', { updatedAtIso: minutesAgo(500) }) as unknown as WorkOrderRecord);
      const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
      await new ConductorHaltAdapter({ stateDir }).set({ halted: true, nowIso: minutesAgo(300) });
      const historyFile = join(stateDir, 'conductor-halt-history.json');
      writeFileSync(historyFile, 'not a list of changes');
      const pass = await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
      const inv24 = pass.outcome === 'ok' ? pass.results.find((entry) => entry.id === 'INV24') : pass;
      expect(inv24).toMatchObject({ verdict: 'unknown' });
      // The reading writes nothing and quarantines nothing.
      expect(readFileSync(historyFile, 'utf8')).toBe('not a list of changes');
      expect(existsSync(join(stateDir, 'quarantine'))).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60_000);
});
