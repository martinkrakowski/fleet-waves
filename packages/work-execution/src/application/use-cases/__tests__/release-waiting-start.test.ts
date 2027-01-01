import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import { WaitingStartStoreAdapter } from '../../../infrastructure/adapters/WaitingStartStoreAdapter.adapter.js';
import type { AdmitBriefRequest, AdmitBriefResult } from '../../ports/in/AdmitBriefPort.in-port.js';
import type { WaitingStartStorePort } from '../../ports/out/WaitingStartStorePort.out-port.js';
import {
  ReleaseWaitingStartUseCase,
  type ReleaseWaitingStartDependencies,
  type ReleaseWaitingStartInput,
} from '../ReleaseWaitingStartUseCase.use-case.js';

const BASE = 'a'.repeat(40);
const NOW = '2026-12-01T10:00:00.000Z';

function order(id: string, over: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'proj',
    taskId: `task-${id}`,
    laneId: `lane-${id}`,
    repository: 'repo',
    baseCommit: BASE,
    ownedPaths: ['src/a.ts', 'src/b.ts'],
    policyRevision: 'p1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...over,
  };
}

const request = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  workOrderId: 'wo-1',
  projectId: 'proj',
  ownedPaths: ['src/b.ts', 'src/a.ts'],
  baseCommit: BASE,
  proseMarkdown: 'the brief',
  ...over,
});

const requestWithoutProse = (): Record<string, unknown> =>
  Object.fromEntries(Object.entries(request()).filter(([key]) => key !== 'proseMarkdown'));

const input = (over: Partial<ReleaseWaitingStartInput> = {}): ReleaseWaitingStartInput => ({
  request: request(),
  tier: 2,
  notes: 'the notes',
  repositoryPath: '/repo',
  batchIds: [],
  holdCode: null,
  ...over,
});

let stateDir: string;
let store: WaitingStartStoreAdapter;
let orders: Map<string, WorkOrderRecord>;
let admitted: AdmitBriefRequest[];
let verdict: AdmitBriefResult['outcome'];
let minted: number;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'release-waiting-'));
  store = new WaitingStartStoreAdapter({ stateDir });
  orders = new Map([['wo-1', order('wo-1')]]);
  admitted = [];
  verdict = 'ready';
  minted = 0;
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

function useCase(over: Partial<ReleaseWaitingStartDependencies> = {}): ReleaseWaitingStartUseCase {
  return new ReleaseWaitingStartUseCase({
    store,
    isProxy: types.isProxy,
    findWorkOrder: async (id) => orders.get(id) ?? null,
    admit: async (value) => {
      admitted.push(value);
      return { outcome: verdict, verdict: 'ready', reason: 'invalid-input' };
    },
    readBriefFile: async () => ({ outcome: 'ok', text: 'brief from file' }),
    newUlid: () => `0${String(++minted).padStart(25, '0')}`,
    nowIso: () => NOW,
    sha256: (text) => createHash('sha256').update(text).digest('hex'),
    ...over,
  });
}

async function records() {
  const listed = await store.list();
  if (listed.outcome !== 'ok') throw new Error(listed.outcome);
  return listed.records;
}

async function expectRefused(result: unknown, reason: string): Promise<void> {
  expect(result).toEqual({ outcome: 'refused', reason });
  expect(await records()).toEqual([]);
}

describe('release a waiting start', () => {
  it('records a ready unit with a frozen brief', async () => {
    const rest = requestWithoutProse();
    const result = await useCase().execute(input({ request: { ...rest, handWrittenBriefPath: '/b.md', extra: 1 } }));
    expect(result.outcome).toBe('released');
    const [record] = await records();
    expect(record).toMatchObject({
      workOrderId: 'wo-1',
      projectId: 'proj',
      tier: 2,
      status: 'waiting',
      holdCode: null,
      releasedAtIso: NOW,
      runId: `run-0${'1'.padStart(25, '0')}`,
      attemptId: `attempt-0${'2'.padStart(25, '0')}`,
    });
    const payload = await store.readPayload('wo-1');
    expect(payload).toEqual({ outcome: 'ok', payload: { ...rest, extra: 1, proseMarkdown: 'brief from file' } });
    expect(admitted).toEqual([
      { workOrderId: 'wo-1', repositoryPath: '/repo', baseCommit: BASE, dispatch: 'brief from file', notes: 'the notes', batchIds: [] },
    ]);
  });

  it('takes the prose over a brief path', async () => {
    const reads: string[] = [];
    const reader = useCase({
      readBriefFile: async (path) => {
        reads.push(path);
        return { outcome: 'ok', text: 'brief from file' };
      },
    });
    const result = await reader.execute(input({ request: request({ handWrittenBriefPath: '/b.md' }) }));
    expect(result.outcome).toBe('released');
    expect(reads).toEqual([]);
    expect(await store.readPayload('wo-1')).toEqual({ outcome: 'ok', payload: request() });
    expect(admitted[0]?.dispatch).toBe('the brief');
  });

  it('refuses a relative brief path without reading it', async () => {
    const reads: string[] = [];
    const reader = useCase({
      readBriefFile: async (path) => {
        reads.push(path);
        return { outcome: 'ok', text: 'text' };
      },
    });
    const relative = { ...requestWithoutProse(), handWrittenBriefPath: 'briefs/b.md' };
    await expectRefused(await reader.execute(input({ request: relative })), 'brief-path-not-absolute');
    expect(reads).toEqual([]);
  });

  it('refuses a base commit that differs from the work order', async () => {
    const other = request({ baseCommit: 'b'.repeat(40) });
    await expectRefused(await useCase().execute(input({ request: other })), 'base-commit-mismatch');
    expect(admitted).toEqual([]);
  });

  it('prints the stored ids when a re-release clears a hold', async () => {
    const first = await useCase().execute(input({ holdCode: 'owner-hold' }));
    const second = await useCase().execute(input());
    expect(second.outcome).toBe('hold-cleared');
    if (first.outcome === 'refused' || second.outcome === 'refused') throw new Error('refused');
    expect(second.record.runId).toBe(first.record.runId);
    expect(second.record.attemptId).toBe(first.record.attemptId);
    expect(second.record.holdCode).toBeNull();
    expect(minted).toBe(4);
  });

  it('refuses a request with no brief text', async () => {
    const rest = requestWithoutProse();
    await expectRefused(await useCase().execute(input({ request: rest })), 'brief-missing');
    await expectRefused(await useCase().execute(input({ request: request({ proseMarkdown: '  \n' }) })), 'brief-missing');
    expect(admitted).toEqual([]);
  });

  it.each([
    ['worktreePath', { worktreePath: '/w' }],
    ['attemptId', { attemptId: 'attempt-x' }],
    ['a reserved key', JSON.parse('{"deep":{"__proto__":1}}') as Record<string, unknown>],
    ['a constructor key', { deep: [{ constructor: 1 }] }],
    ['an array-like ownedPaths', { ownedPaths: { 0: 'src/a.ts', length: 1 } }],
    ['a null projectId', { projectId: null }],
    ['a numeric workOrderId', { workOrderId: 7 }],
    ['a numeric baseCommit', { baseCommit: 7 }],
    ['a null brief path', { handWrittenBriefPath: null }],
    ['a numeric prose', { proseMarkdown: 7 }],
    ['an over-long prose', { proseMarkdown: 'x'.repeat(65_537) }],
  ])('refuses a request carrying %s', async (_name, over) => {
    await expectRefused(await useCase().execute(input({ request: { ...request(), ...over } })), 'invalid-request');
  });

  it('refuses a request that is not an object', async () => {
    for (const value of [null, [], 'text']) {
      await expectRefused(await useCase().execute(input({ request: value })), 'invalid-request');
    }
  });

  it('refuses a brief file with the reader reason', async () => {
    const rest = requestWithoutProse();
    const reader = useCase({ readBriefFile: async () => ({ outcome: 'refused', reason: 'file-is-link' }) });
    await expectRefused(await reader.execute(input({ request: { ...rest, handWrittenBriefPath: '/b' } })), 'file-is-link');
  });

  it('refuses owned paths that differ from the work order', async () => {
    const run = (over: Record<string, unknown>) => useCase().execute(input({ request: request(over) }));
    await expectRefused(await run({ ownedPaths: ['src/a.ts'] }), 'work-order-mismatch');
    await expectRefused(await run({ ownedPaths: ['src/a.ts', 'src/c.ts'] }), 'work-order-mismatch');
    await expectRefused(await run({ projectId: 'other' }), 'work-order-mismatch');
    await expectRefused(await run({ workOrderId: 'wo-9' }), 'work-order-mismatch');
    orders.set('wo-1', order('wo-1', { state: 'stopped' }));
    await expectRefused(await run({}), 'work-order-mismatch');
  });

  it('refuses a batch id with no matching prerequisite', async () => {
    orders.set('wo-1', order('wo-1', { prerequisiteWorkOrderIds: ['wo-2'] }));
    orders.set('wo-2', order('wo-2', { taskId: 'TASK-Unit-1' }));
    orders.set('wo-3', order('wo-3', { taskId: 'task-unit-2' }));
    await expectRefused(await useCase().execute(input({ batchIds: ['UNIT-1', 'unit-2'] })), 'prerequisite-missing');
    const ok = await useCase().execute(input({ batchIds: ['UNIT-1'] }));
    expect(ok.outcome).toBe('released');
  });

  it.each(['blocked', 'unknown'] as const)('refuses a brief that admission does not call ready (%s)', async (outcome) => {
    verdict = outcome;
    await expectRefused(await useCase().execute(input()), 'brief-not-ready');
  });

  it('refuses a brief that admission does not call ready', async () => {
    const failing = useCase({ admit: async () => Promise.reject(new Error('x')) });
    await expectRefused(await failing.execute(input()), 'brief-not-ready');
  });

  it('a released start carries the warnings of its admission', async () => {
    const plain = await useCase().execute(input());
    if (plain.outcome === 'refused') throw new Error('refused');
    const freshDir = await mkdtemp(join(tmpdir(), 'release-waiting-'));
    try {
      const freshStore = new WaitingStartStoreAdapter({ stateDir: freshDir });
      const warned = useCase({
        store: freshStore,
        admit: async (value) => {
          admitted.push(value);
          return { outcome: 'ready', verdict: 'ready', reason: 'admitted', warnings: ['measured-rule: owned-cap'] };
        },
      });
      const result = await warned.execute(input());
      if (result.outcome === 'refused') throw new Error('refused');
      expect(result.warnings).toEqual(['measured-rule: owned-cap']);
      // The stored record is the one of today: the warnings are not written to the store.
      const ids = { runId: 'run', attemptId: 'attempt' };
      expect({ ...result.record, ...ids }).toEqual({ ...plain.record, ...ids });
      expect(await freshStore.readPayload('wo-1')).toEqual({ outcome: 'ok', payload: request() });
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });

  it('leaves unknown or malformed admission warnings out', async () => {
    for (const warnings of [undefined, [], ['measured-rule: owned-cap', 7], 'measured-rule'] as unknown[]) {
      const freshDir = await mkdtemp(join(tmpdir(), 'release-waiting-'));
      try {
        const bad = useCase({
          store: new WaitingStartStoreAdapter({ stateDir: freshDir }),
          admit: async () =>
            ({ outcome: 'ready', verdict: 'ready', reason: 'admitted', warnings }) as AdmitBriefResult,
        });
        const result = await bad.execute(input());
        expect(result.outcome).toBe('released');
        expect(result).not.toHaveProperty('warnings');
      } finally {
        await rm(freshDir, { recursive: true, force: true });
      }
    }
  });

  it('releases the start when the warnings of its admission cannot be read', async () => {
    const storedAtRead: number[] = [];
    const stored = { count: 0 };
    const counting = {
      release: async (...args: Parameters<WaitingStartStorePort['release']>) => {
        const result = await store.release(...args);
        stored.count += 1;
        return result;
      },
    } as unknown as WaitingStartStorePort;
    const throwing = useCase({
      store: counting,
      admit: async () => ({
        outcome: 'ready',
        verdict: 'ready',
        reason: 'admitted',
        get warnings(): readonly string[] {
          storedAtRead.push(stored.count);
          throw new Error('unreadable');
        },
      }),
    });
    const result = await throwing.execute(input());
    expect(result.outcome).toBe('released');
    expect(result).not.toHaveProperty('warnings');
    expect(await records()).toHaveLength(1);
    // The warnings are read before the write.
    expect(storedAtRead).toEqual([0]);
  });

  it('a refused start carries no warnings', async () => {
    const blocked = useCase({
      admit: async () => ({ outcome: 'blocked', verdict: 'format', reason: 'too-long', warnings: ['x'] }) as AdmitBriefResult,
    });
    await expectRefused(await blocked.execute(input()), 'brief-not-ready');
  });

  it('reports a store refusal with its code', async () => {
    await useCase().execute(input());
    const before = await readFile(join(stateDir, 'waiting-starts.json'), 'utf8');
    expect(await useCase().execute(input({ tier: 1 }))).toEqual({ outcome: 'refused', reason: 'conflict' });
    expect(await readFile(join(stateDir, 'waiting-starts.json'), 'utf8')).toBe(before);

    for (const outcome of ['drop-pending', 'store-full'] as const) {
      const fake = { release: async () => ({ outcome }) } as unknown as WaitingStartStorePort;
      expect(await useCase({ store: fake }).execute(input())).toEqual({ outcome: 'refused', reason: outcome });
    }
    for (const outcome of ['unreadable', 'unavailable'] as const) {
      const fake = { release: async () => ({ outcome }) } as unknown as WaitingStartStorePort;
      expect(await useCase({ store: fake }).execute(input())).toEqual({ outcome: 'refused', reason: 'store-unavailable' });
    }
    const unreadable = useCase({ findWorkOrder: async () => Promise.reject(new Error('x')) });
    expect(await unreadable.execute(input())).toEqual({ outcome: 'refused', reason: 'store-unavailable' });
  });
});
