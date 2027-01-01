// HLD1b2: release of held work orders whose recorded blocker has ended.
import { describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { HeldWorkOrderRecord } from '../../../domain/held-work-order.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { ForgeReadPort } from '../../ports/out/ForgeReadPort.out-port.js';
import { DuplicateJournalEntryError } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { HeldWorkOrderRepositoryPort } from '../../ports/out/HeldWorkOrderRepositoryPort.out-port.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import {
  RegisterWorkOrderUseCase,
  createHeldReleaseRecorder,
  type HeldReleaseEntry,
  type RegisterWorkOrderDependencies,
} from '../RegisterWorkOrderUseCase.use-case.js';

const NOW = '2026-11-07T12:00:00.000Z';

function request(overrides: Partial<RegisterWorkOrderRequest> = {}): RegisterWorkOrderRequest {
  return {
    workOrderId: 'wo-b',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src'],
    policyRevision: 'rev-1',
    nowIso: '2026-11-07T10:00:00.000Z',
    ...overrides,
  };
}

interface SetupOptions {
  readonly recorder?: boolean;
  readonly recorderImpl?: (entry: HeldReleaseEntry, options?: { readonly lockTimeoutMs?: number }) => Promise<void>;
  readonly heldOverride?: (base: HeldWorkOrderRepositoryPort) => HeldWorkOrderRepositoryPort;
}

function setup(deps: Partial<RegisterWorkOrderDependencies> = {}, options: SetupOptions = {}) {
  const log: string[] = [];
  const entries: HeldReleaseEntry[] = [];
  const lockOptions: Array<{ readonly lockTimeoutMs?: number } | undefined> = [];
  const updates: unknown[] = [];
  const saved: string[] = [];
  const hidden = new Set<string>();
  const throwFor = new Set<string>();
  const failures = { save: false, list: false };
  const workOrderRepo = new WorkOrderRepositoryAdapter();
  const spyRepo = {
    findWorkOrderById: async (id: string) => {
      if (throwFor.has(id)) throw new Error('boom');
      return hidden.has(id) ? null : workOrderRepo.findWorkOrderById(id);
    },
    listWorkOrdersByProject: async (projectId?: string) => {
      // One store answers both reads: a hidden order is missing from the list, and an unreadable one fails it.
      if (failures.list || throwFor.size > 0) throw new Error('boom');
      return (await workOrderRepo.listWorkOrdersByProject(projectId)).filter((order) => !hidden.has(order.id));
    },
    saveWorkOrder: async (record: WorkOrderRecord) => {
      if (failures.save) throw new Error('boom');
      saved.push(record.id);
      await workOrderRepo.saveWorkOrder(record);
    },
  };
  const inner = new HeldWorkOrderRepositoryAdapter();
  const base: HeldWorkOrderRepositoryPort = {
    listHeldWorkOrders: () => inner.listHeldWorkOrders(),
    findByWorkOrderId: (id) => inner.findByWorkOrderId(id),
    findByIntentId: (id) => inner.findByIntentId(id),
    recordHoldIntent: (record) => inner.recordHoldIntent(record),
    completeHoldIntent: (input) => inner.completeHoldIntent(input),
    deleteHeldWorkOrder: async (workOrderId, digest) => {
      log.push(`delete:${workOrderId}`);
      return inner.deleteHeldWorkOrder(workOrderId, digest);
    },
    updateHeldBlocker: async (input) => {
      updates.push(input);
      return inner.updateHeldBlocker!(input);
    },
  };
  const heldWorkOrderRepo = options.heldOverride === undefined ? base : options.heldOverride(base);
  const recordHeldRelease =
    options.recorder === false
      ? undefined
      : async (entry: HeldReleaseEntry, lock?: { readonly lockTimeoutMs?: number }) => {
          log.push(`journal:${entry.workOrderId}`);
          entries.push(entry);
          lockOptions.push(lock);
          await options.recorderImpl?.(entry, lock);
        };
  const useCase = new RegisterWorkOrderUseCase({
    workOrderRepo: spyRepo,
    heldWorkOrderRepo,
    ...(recordHeldRelease !== undefined ? { recordHeldRelease } : {}),
    ...deps,
  });
  const setState = async (id: string, state: WorkOrderRecord['state']) => {
    const current = (await workOrderRepo.findWorkOrderById(id))!;
    await workOrderRepo.saveWorkOrder({ ...current, state, revision: current.revision + 1 });
  };
  return {
    useCase, inner, heldWorkOrderRepo, log, entries, lockOptions, updates, saved, hidden, throwFor, failures, setState,
    workOrderRepo,
  };
}

type State = ReturnType<typeof setup>;

async function registerA(state: State, ownedPaths = ['packages/a/src']) {
  expect(await state.useCase.registerWorkOrder(request({ workOrderId: 'wo-a', ownedPaths }))).toMatchObject({
    outcome: 'registered',
  });
}

async function holdB(state: State, overrides: Partial<RegisterWorkOrderRequest> = {}) {
  const result = await state.useCase.registerWorkOrder(request(overrides));
  expect(result).toMatchObject({ outcome: 'refused', held: true });
  return result as Extract<typeof result, { requestDigest: string }>;
}

async function heldRecord(state: State, id = 'wo-b'): Promise<HeldWorkOrderRecord | null> {
  const found = await state.inner.findByWorkOrderId(id);
  return found.outcome === 'found' ? found.record : null;
}

describe('releaseHeldWorkOrders', () => {
  it.each([
    ['withdrawn', { outcome: 'not-found' } as const],
    ['that cannot be read any more', { outcome: 'unreadable' } as const],
  ])('neither registers nor holds again a record %s after the pass listed it', async (_label, lookup) => {
    let listed = false;
    const state = setup({}, {
      heldOverride: (base) => ({
        ...base,
        listHeldWorkOrders: async () => {
          const result = await base.listHeldWorkOrders();
          listed = true;
          return result;
        },
        findByWorkOrderId: async (id) => (listed ? lookup : base.findByWorkOrderId(id)),
      }),
    });
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    state.saved.length = 0;
    listed = false;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(listed).toBe(true);
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
  });

  it('does not register a record replaced by another request after the pass listed it', async () => {
    let listed = false;
    const state = setup({}, {
      heldOverride: (base) => ({
        ...base,
        listHeldWorkOrders: async () => {
          const result = await base.listHeldWorkOrders();
          listed = true;
          return result;
        },
        findByWorkOrderId: async (id) => {
          const found = await base.findByWorkOrderId(id);
          return listed && found.outcome === 'found' ? { outcome: 'found', record: { ...found.record, requestDigest: 'f'.repeat(64) } } : found;
        },
      }),
    });
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    state.saved.length = 0;
    listed = false;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
  });

  it.each(['merged', 'stopped'] as const)(
    're-registers as approved once the blocker is %s, journalling before deleting',
    async (terminal) => {
      const state = setup();
      await registerA(state);
      const held = await holdB(state);
      await state.setState('wo-a', terminal);
      state.saved.length = 0;
      expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({
        outcome: 'completed',
        released: ['wo-b'],
        reheld: [],
      });
      expect(state.log).toEqual(['journal:wo-b', 'delete:wo-b']);
      expect(state.entries[0]).toMatchObject({
        workOrderId: 'wo-b',
        requestDigest: held.requestDigest,
        baseCommit: request().baseCommit,
        releasedAtIso: NOW,
        blockerKind: 'active-work-order',
        blockerId: 'wo-a',
      });
      expect(state.saved).toEqual(['wo-b']);
      expect((await state.workOrderRepo.findWorkOrderById('wo-b'))?.state).toBe('approved');
      expect(await heldRecord(state)).toBeNull();
    },
  );

  it('keeps a held order when the blocker is active', async () => {
    const state = setup();
    await registerA(state);
    await holdB(state);
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
    expect(await heldRecord(state)).not.toBeNull();
  });

  it('keeps held order when blocker is active, missing, or unknown', async () => {
    const state = setup();
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    state.hidden.add('wo-a');
    expect((await state.useCase.releaseHeldWorkOrders(NOW)) as unknown).toMatchObject({ released: [] });
    state.hidden.delete('wo-a');
    state.throwFor.add('wo-a');
    expect((await state.useCase.releaseHeldWorkOrders(NOW)) as unknown).toMatchObject({ released: [] });
    state.throwFor.delete('wo-a');
    await state.setState('wo-a', 'approved');
    expect((await state.useCase.releaseHeldWorkOrders(NOW)) as unknown).toMatchObject({ released: [] });
    expect(await heldRecord(state)).not.toBeNull();
    expect(state.log).toEqual([]);
    expect(state.saved).toEqual(['wo-a']);
  });

  it('stays held and records the new blocker when a new active order overlaps', async () => {
    const state = setup();
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'merged');
    await state.useCase.registerWorkOrder(request({ workOrderId: 'wo-c' }));
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: ['wo-b'] });
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
    expect(state.updates).toEqual([
      {
        workOrderId: 'wo-b',
        requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        blockerKind: 'active-work-order',
        blockerId: 'wo-c',
        pathCode: expect.stringMatching(/^path-[0-9a-f]{12}$/),
      },
    ]);
    expect(await heldRecord(state)).toMatchObject({ blockerId: 'wo-c' });
  });

  it.each([
    ['absent', (base: HeldWorkOrderRepositoryPort) => ({ ...base, updateHeldBlocker: undefined })],
    [
      'throwing',
      (base: HeldWorkOrderRepositoryPort) => ({
        ...base,
        updateHeldBlocker: async () => {
          throw new Error('boom');
        },
      }),
    ],
    [
      'refusing',
      (base: HeldWorkOrderRepositoryPort) => ({ ...base, updateHeldBlocker: async () => ({ outcome: 'refused' as const }) }),
    ],
  ])('stays held when updateHeldBlocker is absent, throws, or refuses (%s)', async (_name, heldOverride) => {
    const state = setup({}, { heldOverride });
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'merged');
    await state.useCase.registerWorkOrder(request({ workOrderId: 'wo-c' }));
    await expect(state.useCase.releaseHeldWorkOrders(NOW)).resolves.toMatchObject({ outcome: 'completed', released: [] });
    expect(await heldRecord(state)).toMatchObject({ blockerId: 'wo-a' });
    expect(state.log).toEqual([]);
  });

  it('stays held when a prerequisite is missing, with no save', async () => {
    const state = setup();
    await state.useCase.registerWorkOrder(request({ workOrderId: 'wo-p', ownedPaths: ['packages/p/src'] }));
    await registerA(state);
    await holdB(state, { prerequisiteWorkOrderIds: ['wo-p'] });
    await state.setState('wo-a', 'stopped');
    state.hidden.add('wo-p');
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
    expect(await heldRecord(state)).not.toBeNull();
  });

  it('stays held when the supersede constraint fails, with no save', async () => {
    const state = setup();
    await state.useCase.registerWorkOrder(request({ workOrderId: 'wo-old', ownedPaths: ['packages/o/src'] }));
    await state.setState('wo-old', 'stopped');
    await registerA(state);
    await holdB(state, { supersedesWorkOrderId: 'wo-old' });
    await state.setState('wo-a', 'stopped');
    await state.setState('wo-old', 'approved');
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(await heldRecord(state)).not.toBeNull();
  });

  it('is a no-op on a second pass and treats a duplicate journal entry as success', async () => {
    let first = true;
    const state = setup(
      {},
      {
        recorderImpl: async (entry) => {
          if (first) {
            first = false;
            throw new DuplicateJournalEntryError(entry.workOrderId);
          }
        },
      },
    );
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
    expect(await heldRecord(state)).toBeNull();
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.log).toEqual(['journal:wo-b', 'delete:wo-b']);
  });

  it('aborts hold deletion on journal failure and retries idempotently on next pass', async () => {
    let failing = true;
    const state = setup(
      {},
      {
        recorderImpl: async () => {
          if (failing) throw new Error('lock timeout');
        },
      },
    );
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.log).toEqual(['journal:wo-b']);
    expect(await heldRecord(state)).not.toBeNull();
    expect((await state.workOrderRepo.findWorkOrderById('wo-b'))?.state).toBe('approved');
    failing = false;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
    expect(state.log).toEqual(['journal:wo-b', 'journal:wo-b', 'delete:wo-b']);
    expect(await heldRecord(state)).toBeNull();
    expect(state.saved.filter((id) => id === 'wo-b')).toHaveLength(1);
  });

  it.each([
    ['deleted', true],
    ['not-found', true],
    ['refused', false],
  ] as const)(
    'on an already registered work order counts the held delete outcome %s as released=%s',
    async (outcome, counted) => {
      const state = setup(
        {},
        {
          heldOverride: (base) => ({
            ...base,
            deleteHeldWorkOrder: async (workOrderId, digest) => {
              await base.deleteHeldWorkOrder(workOrderId, digest);
              return { outcome };
            },
          }),
        },
      );
      await registerA(state);
      await holdB(state);
      const orderA = (await state.workOrderRepo.findWorkOrderById('wo-a'))!;
      await state.workOrderRepo.saveWorkOrder({ ...orderA, id: 'wo-b' });
      expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({
        outcome: 'completed',
        released: counted ? ['wo-b'] : [],
        reheld: [],
      });
    },
  );

  it('does nothing when recordHeldRelease is not configured', async () => {
    const state = setup({}, { recorder: false });
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(await heldRecord(state)).not.toBeNull();
  });

  it('keeps legacy held record without request snapshot', async () => {
    const state = setup();
    await registerA(state);
    await state.setState('wo-a', 'stopped');
    const record: HeldWorkOrderRecord = {
      version: 1,
      stage: 'intent',
      intentId: 'hold-legacy',
      workOrderId: 'wo-legacy',
      requestDigest: 'a'.repeat(64),
      briefRequestRef: null,
      blockerKind: 'active-work-order',
      blockerId: 'wo-a',
      pathCode: 'path-000000000000',
      heldAtIso: '2026-11-07T09:00:00.000Z',
    };
    await state.inner.recordHoldIntent(record);
    await state.inner.completeHoldIntent({ intentId: 'hold-legacy', workOrderId: 'wo-legacy', requestDigest: 'a'.repeat(64) });
    state.saved.length = 0;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
    expect(await heldRecord(state, 'wo-legacy')).not.toBeNull();
  });

  it('keeps record held when re-registration throws or is refused', async () => {
    const state = setup();
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    state.failures.list = true;
    await expect(state.useCase.releaseHeldWorkOrders(NOW)).resolves.toMatchObject({ released: [] });
    state.failures.list = false;
    state.failures.save = true;
    await expect(state.useCase.releaseHeldWorkOrders(NOW)).resolves.toMatchObject({ released: [] });
    expect(await heldRecord(state)).not.toBeNull();
    expect(state.log).toEqual([]);
    state.failures.save = false;
    await expect(state.useCase.releaseHeldWorkOrders(NOW)).resolves.toMatchObject({ released: ['wo-b'] });
  });

  it('returns unreadable and writes nothing when held store is unreadable', async () => {
    for (const listHeldWorkOrders of [
      async () => {
        throw new Error('boom');
      },
      async () => ({ outcome: 'unreadable' as const }),
    ]) {
      const state = setup({}, { heldOverride: (base) => ({ ...base, listHeldWorkOrders }) });
      expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'unreadable' });
      expect(state.saved).toEqual([]);
      expect(state.log).toEqual([]);
    }
  });

  it('treats a non-array records value as unreadable', async () => {
    const state = setup(
      {},
      { heldOverride: (base) => ({ ...base, listHeldWorkOrders: async () => ({ outcome: 'ok', records: 'nope' }) as never }) },
    );
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'unreadable' });
    expect(state.log).toEqual([]);
  });

  it('keeps malformed held records and continues', async () => {
    let extra: unknown[] = [];
    const state = setup(
      {},
      {
        heldOverride: (base) => ({
          ...base,
          listHeldWorkOrders: async () => {
            const listed = await base.listHeldWorkOrders();
            return listed.outcome === 'ok' ? { outcome: 'ok', records: [...extra, ...listed.records] as never } : listed;
          },
        }),
      },
    );
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    const real = (await heldRecord(state))!;
    extra = [
      null,
      7,
      'text',
      [],
      { ...real, workOrderId: 'wo-bad', request: { ...real.request, ownedPaths: 'nope' } },
      { ...real, workOrderId: 'wo-bad2', request: null },
    ];
    // The malformed lookalike (same lane, same instant, later id) never keeps the valid record held.
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
    expect(await heldRecord(state)).toBeNull();
  });

  it('does not start a second release while one is running', async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let proceed!: () => void;
    const gate = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const state = setup(
      {},
      {
        recorderImpl: async () => {
          enter();
          await gate;
        },
      },
    );
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    const first = state.useCase.releaseHeldWorkOrders(NOW);
    await entered;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.log).toEqual(['journal:wo-b']);
    proceed();
    expect(await first).toEqual({ outcome: 'completed', released: ['wo-b'], reheld: [] });
  });
});

function prWorld() {
  const prs = new Map<number, { state: 'open' | 'merged' | 'closed'; files: string[] }>();
  const calls = { total: 0, reads: 0 };
  let failReads = false;
  const forge: ForgeReadPort = {
    isConfigured: () => true,
    readPullRequest: async (read) => {
      calls.total += 1;
      calls.reads += 1;
      if (failReads) throw new Error('boom');
      const number = (read.ref as { number: number }).number;
      const pr = prs.get(number);
      return pr === undefined
        ? { outcome: 'unavailable', reason: 'missing' }
        : ({ outcome: 'found', pullRequest: { number, state: pr.state } } as never);
    },
    listOpenPullRequestsByBase: async () => {
      calls.total += 1;
      return {
        outcome: 'listed',
        pullRequests: [...prs.entries()]
          .filter(([, pr]) => pr.state === 'open')
          .map(([number]) => ({ number, headSha: 'f'.repeat(40), baseRef: 'main' })),
      };
    },
    readPullRequestChangedFiles: async (read) => {
      calls.total += 1;
      return { outcome: 'found', files: prs.get(read.pullRequestNumber)?.files ?? [] };
    },
  };
  return { forge, prs, calls, setFailReads: (value: boolean) => (failReads = value) };
}

describe('releaseHeldWorkOrders forge-backed records', () => {
  const pathFor = (id: string) => `packages/${id}/src`;

  async function holdBehindPr(state: State, id: string, number: number, world: ReturnType<typeof prWorld>, laneId?: string) {
    world.prs.set(number, { state: 'open', files: [`${pathFor(id)}/x.ts`] });
    await holdB(state, { workOrderId: id, ownedPaths: [pathFor(id)], ...(laneId !== undefined ? { laneId } : {}) });
    expect(await heldRecord(state, id)).toMatchObject({ blockerKind: 'open-pr', blockerId: String(number) });
  }

  it('releases two forge-backed records in one pass', async () => {
    const world = prWorld();
    let now = 0;
    const state = setup({ forgeRead: world.forge, clock: () => now });
    await holdBehindPr(state, 'wo-b', 42, world);
    await holdBehindPr(state, 'wo-c', 43, world, 'lane-3'); // own lane: held requests of one lane supersede each other
    world.prs.get(42)!.state = 'merged';
    world.prs.get(43)!.state = 'merged';
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({
      outcome: 'completed',
      released: ['wo-b', 'wo-c'],
      reheld: [],
    });
    expect(await heldRecord(state, 'wo-b')).toBeNull();
    expect(await heldRecord(state, 'wo-c')).toBeNull();

    // A third record, seeded after pass one, is held back by the interval and then released.
    now = 1_000;
    await holdBehindPr(state, 'wo-d', 44, world, 'lane-4'); // its own lane: a record is not released behind a newer order of its lane
    world.prs.get(44)!.state = 'merged';
    const callsAfterFirstPass = world.calls.total;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(world.calls.total).toBe(callsAfterFirstPass);
    expect(await heldRecord(state, 'wo-d')).not.toBeNull();
    now = 61_000;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: ['wo-d'], reheld: [] });
    expect(await heldRecord(state, 'wo-d')).toBeNull();
  });

  it('caps the journal lock wait at the remaining pass deadline', async () => {
    const world = prWorld();
    const now = 5_000;
    const state = setup({ forgeRead: world.forge, clock: () => now, releaseForgeDeadlineMs: 10_000 });
    await holdBehindPr(state, 'wo-b', 42, world);
    world.prs.get(42)!.state = 'merged';
    await state.useCase.releaseHeldWorkOrders(NOW);
    expect(state.lockOptions).toHaveLength(1);
    const lock = state.lockOptions[0]?.lockTimeoutMs;
    expect(Number.isFinite(lock)).toBe(true);
    expect(lock).toBeGreaterThanOrEqual(1);
    expect(lock).toBeLessThanOrEqual(10_000);
  });

  it('passes no lock option outside a release pass', async () => {
    const state = setup();
    await registerA(state);
    await holdB(state);
    await state.setState('wo-a', 'stopped');
    await state.useCase.registerWorkOrder(request());
    expect(state.lockOptions).toEqual([undefined]);
  });

  it.each([
    ['an invalid interval', { releaseForgeIntervalMs: Number.NaN }],
    ['a negative interval', { releaseForgeIntervalMs: -1 }],
    ['a zero deadline', { releaseForgeDeadlineMs: 0 }],
    ['a NaN deadline', { releaseForgeDeadlineMs: Number.NaN }],
  ])('keeps held order when the forge interval or deadline is invalid (%s)', async (_name, deps) => {
    const world = prWorld();
    const state = setup({ forgeRead: world.forge, ...deps });
    await holdBehindPr(state, 'wo-b', 42, world);
    world.prs.get(42)!.state = 'merged';
    const calls = world.calls.total;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(world.calls.total).toBe(calls);
    expect(await heldRecord(state, 'wo-b')).not.toBeNull();
  });

  it('keeps held order when the forge read times out, writing nothing', async () => {
    const world = prWorld();
    const state = setup({ forgeRead: world.forge });
    await holdBehindPr(state, 'wo-b', 42, world);
    world.prs.get(42)!.state = 'merged';
    state.saved.length = 0;
    world.forge.readPullRequest = async () => ({ outcome: 'unavailable', reason: 'timeout' }) as never;
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(state.saved).toEqual([]);
    expect(state.log).toEqual([]);
    expect(await heldRecord(state, 'wo-b')).not.toBeNull();
  });

  it('keeps held order when the forge read fails', async () => {
    const world = prWorld();
    const state = setup({ forgeRead: world.forge });
    await holdBehindPr(state, 'wo-b', 42, world);
    world.prs.get(42)!.state = 'merged';
    world.setFailReads(true);
    expect(await state.useCase.releaseHeldWorkOrders(NOW)).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(await heldRecord(state, 'wo-b')).not.toBeNull();
  });

  it('keeps held order when the pass deadline is already reached', async () => {
    const world = prWorld();
    let now = 0;
    const state = setup({ forgeRead: world.forge, clock: () => now, releaseForgeDeadlineMs: 1_000 });
    await holdBehindPr(state, 'wo-b', 42, world);
    await holdBehindPr(state, 'wo-c', 43, world, 'lane-3'); // own lane: held requests of one lane supersede each other
    world.prs.get(42)!.state = 'merged';
    world.prs.get(43)!.state = 'merged';
    // The clock jumps past the deadline as soon as the first read is made.
    const read = world.forge.readPullRequest;
    world.forge.readPullRequest = async (input) => {
      now += 5_000;
      return read(input);
    };
    const result = await state.useCase.releaseHeldWorkOrders(NOW);
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(await heldRecord(state, 'wo-c')).not.toBeNull();
  });
});

describe('createHeldReleaseRecorder', () => {
  const entry: HeldReleaseEntry = {
    workOrderId: 'wo-b',
    requestDigest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    baseCommit: '1111111111111111111111111111111111111111',
    releasedAtIso: NOW,
    blockerKind: 'open-pr',
    blockerId: '42',
  };

  it('appends one deterministic release-held entry and passes the options through', async () => {
    const appended: Array<{ entry: ActionJournalEntryRecord; options: unknown }> = [];
    const record = createHeldReleaseRecorder({
      appendJournalEntry: async (journalEntry, options) => {
        appended.push({ entry: journalEntry, options });
      },
    });
    await record(entry, { lockTimeoutMs: 250 });
    await record(entry);
    expect(appended[0]).toEqual({
      entry: {
        id: 'release-held:wo-b:abcdef0123456789abcdef01',
        attemptId: 'held-release-wo-b',
        workOrderId: 'wo-b',
        action: 'release-held',
        baseCommit: entry.baseCommit,
        recordedAtIso: NOW,
        status: 'completed',
        sessionId: null,
        detail: 'blocker=open-pr:42',
      },
      options: { lockTimeoutMs: 250 },
    });
    expect(appended[1]?.entry.id).toBe(appended[0]?.entry.id);
    expect(appended[1]?.options).toBeUndefined();
  });

  it('lets a duplicate error propagate', async () => {
    const record = createHeldReleaseRecorder({
      appendJournalEntry: async (journalEntry) => {
        throw new DuplicateJournalEntryError(journalEntry.id);
      },
    });
    await expect(record(entry)).rejects.toBeInstanceOf(DuplicateJournalEntryError);
  });
});
