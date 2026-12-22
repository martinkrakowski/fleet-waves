import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MAX_WORK_ORDER_PINS,
  type WorkOrderPinRecord,
} from '../../../domain/work-order-pins.js';
import { WorkOrderPinRepositoryAdapter } from '../WorkOrderPinRepositoryAdapter.adapter.js';
import { withFileLock } from '../file-store.js';

const CREATED_AT_ISO = '2026-12-19T10:00:00.000+00:00';

function makePin(overrides: Partial<WorkOrderPinRecord> = {}): WorkOrderPinRecord {
  return {
    pinId: 'pin-1',
    projectId: 'project-1',
    pinKind: 'pin-first',
    workOrderId: 'work-order-1',
    targetWorkOrderId: null,
    lockedWorkOrderIds: [],
    actor: 'owner',
    createdAtIso: CREATED_AT_ISO,
    expiresAtIso: null,
    reason: null,
    ...overrides,
  };
}

function storedRow(pin: WorkOrderPinRecord): Record<string, unknown> {
  return { ...pin, schemaVersion: 1 };
}

async function makeStateDir(): Promise<string> {
  return fs.mkdtemp(join(tmpdir(), 'fleet-v2-work-order-pins-'));
}

async function writeStore(
  stateDir: string,
  content: string | readonly Record<string, unknown>[],
): Promise<string> {
  const directory = join(stateDir, 'work-ordering');
  await fs.mkdir(directory, { recursive: true });
  const target = join(directory, 'pins.json');
  const bytes = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
  await fs.writeFile(target, bytes, 'utf8');
  return target;
}

describe('WorkOrderPinRepositoryAdapter', () => {
  it('persists pins atomically under lock, reloads across adapter instances, and fails closed on corrupt or oversized pins.json', async () => {
    const stateDir = await makeStateDir();
    const target = join(stateDir, 'work-ordering', 'pins.json');
    const first = new WorkOrderPinRepositoryAdapter({ stateDir });
    const pin = makePin();

    await expect(first.save(pin)).resolves.toEqual({ outcome: 'saved' });
    await expect(
      Promise.all([
        first.save(makePin({ pinId: 'pin-2', workOrderId: 'work-order-2' })),
        first.save(makePin({ pinId: 'pin-3', workOrderId: 'work-order-3' })),
      ]),
    ).resolves.toEqual([{ outcome: 'saved' }, { outcome: 'saved' }]);

    const reloaded = new WorkOrderPinRepositoryAdapter({ stateDir });
    const listed = await reloaded.list();
    expect(listed.outcome).toBe('listed');
    if (listed.outcome !== 'listed') {
      throw new Error('expected the saved pins to be listed');
    }
    expect([...listed.pins].sort((left, right) => left.pinId.localeCompare(right.pinId))).toEqual(
      [
        pin,
        makePin({ pinId: 'pin-2', workOrderId: 'work-order-2' }),
        makePin({ pinId: 'pin-3', workOrderId: 'work-order-3' }),
      ].sort((left, right) => left.pinId.localeCompare(right.pinId)),
    );
    await expect(reloaded.findById('project-1', 'pin-2')).resolves.toEqual({
      outcome: 'found',
      pin: makePin({ pinId: 'pin-2', workOrderId: 'work-order-2' }),
    });
    await expect(reloaded.remove('project-1', 'pin-2')).resolves.toEqual({
      outcome: 'removed',
      pin: makePin({ pinId: 'pin-2', workOrderId: 'work-order-2' }),
    });
    await expect(reloaded.remove('project-1', 'pin-2')).resolves.toEqual({ outcome: 'not-found' });
    await expect(reloaded.findById('project-1', 'pin-2')).resolves.toEqual({ outcome: 'not-found' });

    const corruptTarget = await writeStore(stateDir, '{not json');
    const corruptBytes = await fs.readFile(corruptTarget);
    const corrupt = new WorkOrderPinRepositoryAdapter({ stateDir });
    await expect(corrupt.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });
    await expect(corrupt.findById('project-1', 'pin-1')).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });
    await expect(corrupt.save(makePin({ pinId: 'pin-4' }))).resolves.toEqual({
      outcome: 'refused',
      code: 'store-unreadable',
    });
    expect(await fs.readFile(corruptTarget)).toEqual(corruptBytes);

    const wrongVersionTarget = await writeStore(stateDir, [
      { ...storedRow(makePin()), schemaVersion: 2 },
    ]);
    const wrongVersionBytes = await fs.readFile(wrongVersionTarget);
    const wrongVersion = new WorkOrderPinRepositoryAdapter({ stateDir });
    await expect(wrongVersion.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });
    expect(await fs.readFile(wrongVersionTarget)).toEqual(wrongVersionBytes);

    const duplicateTarget = await writeStore(stateDir, [
      storedRow(makePin()),
      storedRow(makePin()),
    ]);
    const duplicateBytes = await fs.readFile(duplicateTarget);
    const duplicate = new WorkOrderPinRepositoryAdapter({ stateDir });
    await expect(duplicate.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });
    expect(await fs.readFile(duplicateTarget)).toEqual(duplicateBytes);

    const tooManyRows = Array.from({ length: MAX_WORK_ORDER_PINS + 1 }, (_, index) =>
      storedRow(makePin({ pinId: `pin-${index}`, workOrderId: `work-order-${index}` })),
    );
    const tooManyTarget = await writeStore(stateDir, tooManyRows);
    const tooManyBytes = await fs.readFile(tooManyTarget);
    const tooMany = new WorkOrderPinRepositoryAdapter({ stateDir });
    await expect(tooMany.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });
    expect(await fs.readFile(tooManyTarget)).toEqual(tooManyBytes);

    const oversizedTarget = await writeStore(stateDir, [storedRow(pin)]);
    const oversizedBytes = await fs.readFile(oversizedTarget);
    const oversized = new WorkOrderPinRepositoryAdapter({ stateDir, maxFileBytes: 32 });
    await expect(oversized.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-too-large',
    });
    await expect(oversized.save(makePin({ pinId: 'pin-oversized' }))).resolves.toEqual({
      outcome: 'refused',
      code: 'store-too-large',
    });
    expect(await fs.readFile(oversizedTarget)).toEqual(oversizedBytes);

    const symlinkTarget = await makeStateDir();
    const symlinkPath = join(symlinkTarget, 'pins.json');
    await fs.writeFile(symlinkPath, `${JSON.stringify([storedRow(pin)])}\n`, 'utf8');
    const linkedStateDir = await makeStateDir();
    await fs.mkdir(join(linkedStateDir, 'work-ordering'), { recursive: true });
    await fs.symlink(symlinkPath, join(linkedStateDir, 'work-ordering', 'pins.json'));
    const linked = new WorkOrderPinRepositoryAdapter({ stateDir: linkedStateDir });
    await expect(linked.list()).resolves.toEqual({
      outcome: 'unreadable',
      code: 'store-unreadable',
    });

    expect(target.endsWith(join('work-ordering', 'pins.json'))).toBe(true);
  });

  it('enforces the pin limit per project across projects', async () => {
    const stateDir = await makeStateDir();
    const projectAPins = Array.from({ length: MAX_WORK_ORDER_PINS }, (_, index) =>
      makePin({
        projectId: 'project-a',
        pinId: `pin-a-${index}`,
        workOrderId: `work-order-a-${index}`,
      }),
    );
    await writeStore(
      stateDir,
      projectAPins.map((pin) => storedRow(pin)),
    );

    const adapter = new WorkOrderPinRepositoryAdapter({ stateDir });
    const projectBPin = makePin({
      projectId: 'project-b',
      pinId: 'pin-b-1',
      workOrderId: 'work-order-b-1',
    });
    await expect(adapter.save(projectBPin)).resolves.toEqual({ outcome: 'saved' });

    const listed = await adapter.list();
    expect(listed.outcome).toBe('listed');
    if (listed.outcome !== 'listed') {
      throw new Error('expected pins from both projects to be listed');
    }
    expect(listed.pins).toHaveLength(MAX_WORK_ORDER_PINS + 1);
    expect(listed.pins.filter((pin) => pin.projectId === 'project-b')).toEqual([projectBPin]);
  });

  it('in-memory mode keeps state isolated and readOnly mode refuses writes', async () => {
    const first = new WorkOrderPinRepositoryAdapter();
    const second = new WorkOrderPinRepositoryAdapter({ stateDir: '   ' });
    const pin = makePin();

    await expect(first.save(pin)).resolves.toEqual({ outcome: 'saved' });
    await expect(first.list()).resolves.toEqual({ outcome: 'listed', pins: [pin] });
    await expect(second.list()).resolves.toEqual({ outcome: 'listed', pins: [] });

    const lockPin = makePin({
      pinId: 'pin-lock',
      pinKind: 'lock-order',
      lockedWorkOrderIds: ['work-order-1', 'work-order-2'],
    });
    await expect(first.save(lockPin)).resolves.toEqual({ outcome: 'saved' });
    const listedPins = await first.list();
    if (listedPins.outcome !== 'listed') {
      throw new Error('expected the pins to be listed');
    }
    const exposed = listedPins.pins.find((record) => record.pinId === 'pin-lock');
    if (exposed === undefined) {
      throw new Error('expected the lock pin to be listed');
    }
    (exposed.lockedWorkOrderIds as string[]).push('mutated');
    (exposed.lockedWorkOrderIds as string[])[0] = 'changed';
    const exposedById = await first.findById('project-1', 'pin-lock');
    if (exposedById.outcome !== 'found') {
      throw new Error('expected the lock pin to be found');
    }
    (exposedById.pin.lockedWorkOrderIds as string[]).push('mutated-again');
    await expect(first.findById('project-1', 'pin-lock')).resolves.toEqual({
      outcome: 'found',
      pin: lockPin,
    });

    const readOnly = new WorkOrderPinRepositoryAdapter({ readOnly: true });
    await expect(readOnly.save(pin)).resolves.toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    await expect(readOnly.list()).resolves.toEqual({ outcome: 'listed', pins: [] });

    const agentPin = {
      ...makePin({ pinId: 'pin-agent' }),
      actor: 'agent',
    } as unknown as WorkOrderPinRecord;
    await expect(first.save(agentPin)).resolves.toEqual({
      outcome: 'refused',
      code: 'invalid-input',
    });
    const hostile = new Proxy({}, {});
    await expect(first.save(hostile as WorkOrderPinRecord)).resolves.toEqual({
      outcome: 'refused',
      code: 'hostile-input',
    });
    await expect(first.remove('', 'pin-1')).resolves.toEqual({
      outcome: 'refused',
      code: 'invalid-input',
    });
    await expect(first.findById('project-1', '')).resolves.toEqual({
      outcome: 'unreadable',
      code: 'invalid-input',
    });

    const bounded = new WorkOrderPinRepositoryAdapter();
    for (let index = 0; index < MAX_WORK_ORDER_PINS; index += 1) {
      await bounded.save(makePin({ pinId: `pin-${index}`, workOrderId: `work-order-${index}` }));
    }
    await expect(
      bounded.save(makePin({ pinId: 'one-too-many', workOrderId: 'one-too-many' })),
    ).resolves.toEqual({
      outcome: 'refused',
      code: 'too-many-pins',
    });

    const stateDir = await makeStateDir();
    const fileAdapter = new WorkOrderPinRepositoryAdapter({ stateDir });
    await fileAdapter.save(pin);
    const target = join(stateDir, 'work-ordering', 'pins.json');
    const bytes = await fs.readFile(target);
    const readOnlyFile = new WorkOrderPinRepositoryAdapter({ stateDir, readOnly: true });
    await expect(readOnlyFile.save(makePin({ pinId: 'pin-2' }))).resolves.toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    await expect(readOnlyFile.remove('project-1', 'pin-1')).resolves.toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    expect(await fs.readFile(target)).toEqual(bytes);

    const lockTimeoutAdapter = new WorkOrderPinRepositoryAdapter({
      stateDir,
      lockTimeoutMs: 1,
    });
    await withFileLock(
      `${target}.lock`,
      async () => {
        await expect(lockTimeoutAdapter.save(makePin({ pinId: 'pin-locked' }))).resolves.toEqual({
          outcome: 'refused',
          code: 'lock-timeout',
        });
      },
      { timeoutMs: 1_000 },
    );
  });

  it('compareAndSave and compareAndRemove answer conflict on a changed value and never overwrite it', async () => {
    const memory = new WorkOrderPinRepositoryAdapter();
    const original = makePin();
    await memory.save(original);

    await expect(
      memory.save(makePin({ reason: 'unconditional update' })),
    ).resolves.toEqual({ outcome: 'saved' });
    await expect(memory.list()).resolves.toEqual({
      outcome: 'listed',
      pins: [makePin({ reason: 'unconditional update' })],
    });
    await expect(memory.save(original)).resolves.toEqual({ outcome: 'saved' });
    await expect(memory.list()).resolves.toEqual({ outcome: 'listed', pins: [original] });

    const changedExpected = makePin({ reason: 'changed' });
    const next = makePin({ reason: 'next' });
    await expect(memory.compareAndSave(changedExpected, next)).resolves.toEqual({
      outcome: 'conflict',
    });
    await expect(memory.compareAndRemove(changedExpected)).resolves.toEqual({
      outcome: 'conflict',
    });
    await expect(memory.list()).resolves.toEqual({ outcome: 'listed', pins: [original] });

    await expect(memory.compareAndSave(original, next)).resolves.toEqual({ outcome: 'saved' });
    await expect(
      memory.compareAndSave(original, makePin({ reason: 'stale writer' })),
    ).resolves.toEqual({ outcome: 'conflict' });
    await expect(memory.list()).resolves.toEqual({ outcome: 'listed', pins: [next] });
    await expect(memory.compareAndRemove(next)).resolves.toEqual({
      outcome: 'removed',
      pin: next,
    });
    await expect(memory.compareAndSave(null, original)).resolves.toEqual({ outcome: 'saved' });
    await expect(memory.compareAndSave(null, makePin())).resolves.toEqual({
      outcome: 'conflict',
    });
    await expect(memory.compareAndRemove(original)).resolves.toEqual({
      outcome: 'removed',
      pin: original,
    });
    await expect(memory.compareAndRemove(original)).resolves.toEqual({ outcome: 'not-found' });

    const stateDir = await makeStateDir();
    const file = new WorkOrderPinRepositoryAdapter({ stateDir });
    await file.save(original);
    const target = join(stateDir, 'work-ordering', 'pins.json');
    await expect(
      file.save(makePin({ reason: 'unconditional update' })),
    ).resolves.toEqual({ outcome: 'saved' });
    await expect(file.list()).resolves.toEqual({
      outcome: 'listed',
      pins: [makePin({ reason: 'unconditional update' })],
    });
    await expect(file.save(original)).resolves.toEqual({ outcome: 'saved' });
    await expect(file.compareAndSave(changedExpected, next)).resolves.toEqual({
      outcome: 'conflict',
    });
    await expect(file.compareAndRemove(changedExpected)).resolves.toEqual({
      outcome: 'conflict',
    });
    await expect(file.list()).resolves.toEqual({ outcome: 'listed', pins: [original] });

    const bytesBeforeConflict = await fs.readFile(target);
    await file.compareAndSave(changedExpected, next);
    expect(await fs.readFile(target)).toEqual(bytesBeforeConflict);
  });
});
