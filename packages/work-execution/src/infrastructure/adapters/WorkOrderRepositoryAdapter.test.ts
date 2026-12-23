import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ChangeSignal } from '../../application/ports/out/ChangeSignalPort.out-port.js';
import type { WorkOrderRecord } from '../../domain/execution-records.js';
import { WORK_ORDER_STORE_MAX_BYTES, WorkOrderRepositoryAdapter } from './WorkOrderRepositoryAdapter.adapter.js';
import { StaleWorkOrderRevisionError } from '../../application/ports/out/WorkOrderRepositoryPort.out-port.js';
import {
  ReadOnlyStateStoreError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
} from './file-store.js';

describe('WorkOrderRepositoryAdapter cross-process safe persistence', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-order-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('preserves both records when two adapter instances concurrently save to the same stateDir', async () => {
    const adapterA = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const adapterB = new WorkOrderRepositoryAdapter({ stateDir: tempDir });

    const wo1: WorkOrderRecord = {
      id: 'wo-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    const wo2: WorkOrderRecord = {
      id: 'wo-2',
      projectId: 'proj-1',
      taskId: 'task-2',
      laneId: 'lane-2',
      repository: 'repo-1',
      baseCommit: 'commit-2',
      ownedPaths: ['src/b'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:01:00.000Z',
      updatedAtIso: '2026-10-15T10:01:00.000Z',
    };

    await Promise.all([adapterA.saveWorkOrder(wo1), adapterB.saveWorkOrder(wo2)]);

    const found1FromA = await adapterA.findWorkOrderById('wo-1');
    const found2FromA = await adapterA.findWorkOrderById('wo-2');
    const found1FromB = await adapterB.findWorkOrderById('wo-1');
    const found2FromB = await adapterB.findWorkOrderById('wo-2');

    expect(found1FromA?.id).toBe('wo-1');
    expect(found2FromA?.id).toBe('wo-2');
    expect(found1FromB?.id).toBe('wo-1');
    expect(found2FromB?.id).toBe('wo-2');

    const projectOrders = await adapterA.listWorkOrdersByProject('proj-1');
    expect(projectOrders.map((o) => o.id).sort()).toEqual(['wo-1', 'wo-2']);
  });

  it('evaluates optimistic revision against the freshly read record', async () => {
    const adapterA = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const adapterB = new WorkOrderRepositoryAdapter({ stateDir: tempDir });

    const wo1: WorkOrderRecord = {
      id: 'wo-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    await adapterA.saveWorkOrder(wo1);

    // adapterB advances wo1 to revision 2
    await adapterB.saveWorkOrder({ ...wo1, revision: 2 });

    // adapterA tries to save wo1 with stale revision 1
    await expect(adapterA.saveWorkOrder({ ...wo1, revision: 1 })).rejects.toThrow(
      'Stale work order revision for wo-1: expected > 2, got 1',
    );
  });

  it('WorkOrderRepositoryAdapter throws StaleWorkOrderRevisionError with typed fields on stale revision in memory and on disk', async () => {
    const record: WorkOrderRecord = {
      id: 'wo-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 2,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    for (const adapter of [
      new WorkOrderRepositoryAdapter(),
      new WorkOrderRepositoryAdapter({ stateDir: tempDir }),
    ]) {
      await adapter.saveWorkOrder(record);
      const error: unknown = await adapter
        .saveWorkOrder({ ...record, revision: 1 })
        .then(() => undefined)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(StaleWorkOrderRevisionError);
      expect(error).toMatchObject({
        name: 'StaleWorkOrderRevisionError',
        workOrderId: 'wo-1',
        existingRevision: 2,
        actualRevision: 1,
        message: 'Stale work order revision for wo-1: expected > 2, got 1',
      });
    }
  });

  it('throws and preserves file content when saving to a corrupt file', async () => {
    const filePath = path.join(tempDir, 'work-orders.json');
    const corruptContent = '{ not valid json';
    await fs.writeFile(filePath, corruptContent, 'utf8');

    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const wo: WorkOrderRecord = {
      id: 'wo-corrupt',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    await expect(adapter.saveWorkOrder(wo)).rejects.toThrow();

    const contentAfter = await fs.readFile(filePath, 'utf8');
    expect(contentAfter).toBe(corruptContent);
  });
});

describe('WorkOrderRepositoryAdapter quarantines unreadable state files', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-order-quarantine-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeWorkOrder(): WorkOrderRecord {
    return {
      id: 'wo-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };
  }

  const workOrdersPath = () => path.join(tempDir, 'work-orders.json');
  const quarantineDir = () => path.join(tempDir, 'quarantine');

  it('throws StateFileUnreadableError and quarantines garbage bytes', async () => {
    await fs.writeFile(workOrdersPath(), '{ not valid json', 'utf8');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listWorkOrdersByProject()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError and quarantines a wrong top-level shape', async () => {
    await fs.writeFile(workOrdersPath(), JSON.stringify({ orders: [] }), 'utf8');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listWorkOrdersByProject()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError instead of skipping a record that fails validation', async () => {
    await fs.writeFile(workOrdersPath(), JSON.stringify([makeWorkOrder(), { id: 'broken' }]), 'utf8');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listWorkOrdersByProject()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws and leaves the bytes unchanged when a save reads an unreadable file', async () => {
    const garbage = '{ not valid json';
    await fs.writeFile(workOrdersPath(), garbage, 'utf8');
    const before = createHash('sha256').update(await fs.readFile(workOrdersPath())).digest('hex');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveWorkOrder(makeWorkOrder())).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
    const after = createHash('sha256').update(await fs.readFile(workOrdersPath())).digest('hex');
    expect(after).toBe(before);
  });

  it('rejects saveWorkOrder with StateFileUnreadableError, keeps SHA-256 unchanged, and writes one quarantine copy when the file holds one valid and one invalid record', async () => {
    await fs.writeFile(
      workOrdersPath(),
      JSON.stringify([makeWorkOrder(), { id: 'broken' }]),
      'utf8',
    );
    const before = createHash('sha256').update(await fs.readFile(workOrdersPath())).digest('hex');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(
      adapter.saveWorkOrder({ ...makeWorkOrder(), id: 'wo-2' }),
    ).rejects.toBeInstanceOf(StateFileUnreadableError);
    const after = createHash('sha256').update(await fs.readFile(workOrdersPath())).digest('hex');
    expect(after).toBe(before);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });
});

describe('WorkOrderRepositoryAdapter read-only (telemetry plan §3.3)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-order-readonly-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeWorkOrder(): WorkOrderRecord {
    return {
      id: 'wo-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'repo-1',
      baseCommit: 'commit-1',
      ownedPaths: ['src/a'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };
  }

  const workOrdersPath = () => path.join(tempDir, 'work-orders.json');

  it('refuses saveWorkOrder with ReadOnlyStateStoreError and writes nothing', async () => {
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir, readOnly: true });
    await expect(adapter.saveWorkOrder(makeWorkOrder())).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    await expect(adapter.saveWorkOrder(makeWorkOrder())).rejects.toThrow('read-only');
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('refuses an in-memory save when read-only', async () => {
    const adapter = new WorkOrderRepositoryAdapter({ readOnly: true });
    await expect(adapter.saveWorkOrder(makeWorkOrder())).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
  });

  it('rejects an unreadable file with StateFileUnreadableReadOnlyError and writes no quarantine copy', async () => {
    await fs.writeFile(workOrdersPath(), '{ not valid json', 'utf8');
    const before = await fs.readdir(tempDir, { recursive: true });
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir, readOnly: true });
    await expect(adapter.listWorkOrdersByProject()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(adapter.findWorkOrderById('wo-1')).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await fs.readdir(tempDir, { recursive: true })).toEqual(before);
  });

  it('keeps quarantining an unreadable file when not read-only', async () => {
    await fs.writeFile(workOrdersPath(), '{ not valid json', 'utf8');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listWorkOrdersByProject()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(path.join(tempDir, 'quarantine'))).toHaveLength(1);
  });
});

describe('WorkOrderRepositoryAdapter bounded and checked store', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-order-checked-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const FULL: Readonly<Record<string, unknown>> = {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'repo-1',
    baseCommit: 'commit-1',
    ownedPaths: ['src/a'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };
  const full = (change: Record<string, unknown> = {}): WorkOrderRecord => ({ ...FULL, ...change }) as unknown as WorkOrderRecord;
  const without = (...keys: string[]): Record<string, unknown> =>
    Object.fromEntries(Object.entries(FULL).filter(([key]) => !keys.includes(key)));

  const storePath = () => path.join(tempDir, 'work-orders.json');
  const storeHash = async () => createHash('sha256').update(await fs.readFile(storePath())).digest('hex');
  const quarantined = async () => fs.readdir(path.join(tempDir, 'quarantine')).catch(() => []);

  /** Stores `[valid, raw]` as text and expects both kinds of reader to refuse record 1 and leave the file alone. */
  async function expectRecordRefused(rawJson: string, hiddenValue?: string): Promise<void> {
    await fs.rm(path.join(tempDir, 'quarantine'), { recursive: true, force: true });
    await fs.writeFile(storePath(), `[${JSON.stringify(full({ id: 'wo-0' }))},${rawJson}]`, 'utf8');
    const before = await storeHash();
    const readOnly = await new WorkOrderRepositoryAdapter({ stateDir: tempDir, readOnly: true })
      .listWorkOrdersByProject()
      .catch((caught: unknown) => caught);
    expect(readOnly, rawJson).toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await quarantined()).toEqual([]);
    const refused = await new WorkOrderRepositoryAdapter({ stateDir: tempDir })
      .listWorkOrdersByProject()
      .catch((caught: unknown) => caught);
    expect(refused, rawJson).toBeInstanceOf(StateFileUnreadableError);
    expect((refused as Error).message).toContain('record 1 failed validation');
    if (hiddenValue !== undefined) expect((refused as Error).message).not.toContain(hiddenValue);
    expect(await quarantined()).toHaveLength(1);
    expect(await storeHash()).toBe(before);
  }

  it('reads a store of exactly the limit and refuses one byte more without a quarantine copy', async () => {
    expect(WORK_ORDER_STORE_MAX_BYTES).toBe(64 * 1024 * 1024);
    const text = `${JSON.stringify([full()], null, 2)}\n`;
    const maxBytes = Buffer.byteLength(text);
    await fs.writeFile(storePath(), text, 'utf8');
    const atLimit = await new WorkOrderRepositoryAdapter({ stateDir: tempDir, maxBytes }).listWorkOrdersByProject();
    expect(atLimit).toEqual([FULL]);

    await fs.writeFile(storePath(), `${text} `, 'utf8');
    const before = await storeHash();
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir, maxBytes });
    for (const attempt of [() => adapter.listWorkOrdersByProject(), () => adapter.saveWorkOrder(full({ revision: 2 }))]) {
      const refused = await attempt().then(() => undefined, (caught: unknown) => caught);
      expect(refused).toBeInstanceOf(StateFileUnreadableError);
      expect((refused as Error).message).toContain(`exceeds ${maxBytes} bytes`);
    }
    await expect(
      new WorkOrderRepositoryAdapter({ stateDir: tempDir, maxBytes, readOnly: true }).findWorkOrderById('wo-1'),
    ).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await quarantined()).toEqual([]);
    expect(await storeHash()).toBe(before);
  });

  it('refuses a symbolic link in place of the store and leaves its target unchanged', async () => {
    const target = path.join(tempDir, 'elsewhere.json');
    const text = JSON.stringify([full()]);
    await fs.writeFile(target, text, 'utf8');
    await fs.symlink(target, storePath());
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    for (const attempt of [() => adapter.listWorkOrdersByProject(), () => adapter.saveWorkOrder(full({ revision: 2 }))]) {
      const refused = await attempt().then(() => undefined, (caught: unknown) => caught);
      expect(refused).toBeInstanceOf(StateFileUnreadableError);
      expect((refused as Error).message).toContain('not a regular file');
    }
    await expect(
      new WorkOrderRepositoryAdapter({ stateDir: tempDir, readOnly: true }).listWorkOrdersByProject(),
    ).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await fs.readFile(target, 'utf8')).toBe(text);
    expect((await fs.lstat(storePath())).isSymbolicLink()).toBe(true);
    expect(await quarantined()).toEqual([]);
  });

  it('refuses a record whose repository, owned paths, state or revision has the wrong type', async () => {
    const wrong: Record<string, unknown>[] = [
      { repository: 7 },
      { repository: '' },
      { repository: null },
      { ownedPaths: 'src/a' },
      { ownedPaths: null },
      { ownedPaths: ['src/a', 7] },
      { ownedPaths: ['src/a', null] },
      { state: 'unheard-of-state' },
      { state: null },
      { state: ['approved'] },
      { revision: '1' },
      { revision: null },
      { revision: 1.5 },
      { revision: -1 },
    ];
    for (const change of wrong) {
      await expectRecordRefused(JSON.stringify(full(change)), 'unheard-of-state');
    }
  });

  it('refuses owned paths given as an array-like object and a record with a reserved key', async () => {
    await expectRecordRefused(JSON.stringify(full({ ownedPaths: { 0: 'src/a', length: 1 } })));
    const body = JSON.stringify(FULL).slice(1);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      await expectRecordRefused(`{"${key}":{},${body}`);
    }
  });

  it('refuses an unfinished record without a repository or owned paths, and reads a finished one', async () => {
    await expectRecordRefused(JSON.stringify(without('repository')));
    await expectRecordRefused(JSON.stringify(without('ownedPaths')));

    const finished = ['merged', 'stopped'].map((state) => ({ ...without('repository', 'ownedPaths'), id: `wo-${state}`, state }));
    const ownsNothing = { ...FULL, ownedPaths: [] };
    await fs.writeFile(storePath(), JSON.stringify([...finished, ownsNothing]), 'utf8');
    expect(await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).listWorkOrdersByProject()).toEqual([...finished, ownsNothing]);
  });

  it('reads a record of only id and revision, and keeps an unknown key', async () => {
    const records = [{ id: 'wo-old', revision: 0 }, { ...FULL, addedLater: { note: 'kept' } }];
    await fs.writeFile(storePath(), JSON.stringify(records), 'utf8');
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    expect(await adapter.listWorkOrdersByProject()).toEqual(records);
    await adapter.saveWorkOrder(full({ id: 'wo-2' }));
    expect(JSON.parse(await fs.readFile(storePath(), 'utf8'))).toEqual([...records, { ...FULL, id: 'wo-2' }]);
  });

  it('refuses to save a malformed record or one that would exceed the limit, and leaves the file unchanged', async () => {
    const signals: ChangeSignal[] = [];
    const changeSignal = { emit: (signal: ChangeSignal) => void signals.push(signal) };
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(full());
    const before = await storeHash();
    const maxBytes = (await fs.stat(storePath())).size;
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir, changeSignal, maxBytes });

    for (const change of [{ revision: Number.NaN }, { state: 'unheard-of-state' }, { ownedPaths: undefined }, { repository: '' }]) {
      await expect(adapter.saveWorkOrder(full({ id: 'wo-bad', ...change }))).rejects.toThrow(/wo-bad failed validation/);
    }
    // A stored id with a malformed revision is refused for the record, not as a stale revision.
    await expect(adapter.saveWorkOrder(full({ revision: null }))).rejects.toThrow(/failed validation/);
    await expect(adapter.saveWorkOrder(full({ id: 'wo-big' }))).rejects.toThrow(
      `would exceed ${maxBytes} bytes: work order wo-big was not saved`,
    );
    expect(await storeHash()).toBe(before);
    expect(signals).toEqual([]);

    // The same size with a higher revision still fits: the limit itself is allowed.
    await adapter.saveWorkOrder(full({ revision: 2 }));
    expect((await adapter.findWorkOrderById('wo-1'))?.revision).toBe(2);
    expect(signals).toHaveLength(1);
  });

  it('refuses a limit that is not a positive whole number, and accepts one', () => {
    for (const maxBytes of [Number.POSITIVE_INFINITY, Number.NaN, 1.5, 0, -1]) {
      expect(() => new WorkOrderRepositoryAdapter({ stateDir: tempDir, maxBytes }), String(maxBytes)).toThrow(RangeError);
    }
    expect(() => new WorkOrderRepositoryAdapter({ stateDir: tempDir, maxBytes: 1 })).not.toThrow();
  });

  it('saves a record whose optional key is undefined, and reads it back without the key', async () => {
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveWorkOrder(full({ baseBranch: undefined }));
    const found = await adapter.findWorkOrderById('wo-1');
    expect(found).toEqual(FULL);
    expect(Object.hasOwn(found as object, 'baseBranch')).toBe(false);
  });
});
