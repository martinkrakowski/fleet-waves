import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../domain/execution-records.js';
import { WorkOrderRepositoryAdapter } from './WorkOrderRepositoryAdapter.adapter.js';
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
