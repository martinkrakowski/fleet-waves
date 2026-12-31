import {
  promises as fsPromises,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_STOP_WHEN_RECORDS,
  type StopWhenRecord,
} from '../../domain/stop-when-records.js';
import { StopWhenRepositoryAdapter } from './StopWhenRepositoryAdapter.adapter.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stop-when-'));
  dirs.push(dir);
  return dir;
}

function pendingRecord(
  id: string,
  over: Partial<StopWhenRecord> = {},
): StopWhenRecord {
  return {
    version: 1,
    id,
    target: { kind: 'run', runId: `run-${id}` },
    condition: {
      kind: 'pr-merged',
      repository: { owner: 'fleet', repo: 'v2' },
      pullRequest: 7,
    },
    state: 'pending',
    createdAtIso: '2026-12-31T10:00:00.000Z',
    firedAtIso: null,
    ...over,
  };
}

function storedFile(dir: string): string {
  return join(dir, 'stop-when.json');
}

describe('StopWhenRepositoryAdapter', () => {
  it('persists StopWhen records across restart and enforces markFired, cancel, and readOnly', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    expect(await adapter.list()).toEqual([]);

    const first = pendingRecord('stop-1');
    expect(await adapter.add(first)).toEqual({ outcome: 'saved', record: first });
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([first]);

    // Idempotent retry returns the stored record, while a changed target or condition conflicts.
    const firedStored = { ...first, state: 'fired' as const, firedAtIso: '2026-12-31T12:00:00.000Z' };
    await adapter.markFired('stop-1', '2026-12-31T12:00:00.000Z');
    expect(await adapter.add(first)).toEqual({ outcome: 'duplicate', record: firedStored });
    expect(
      await adapter.add(pendingRecord('stop-1', { target: { kind: 'driver' } })),
    ).toEqual({ outcome: 'refused', reason: 'id-conflict' });
    expect(
      await adapter.add(
        pendingRecord('stop-1', {
          condition: {
            kind: 'pr-merged',
            repository: { owner: 'fleet', repo: 'other' },
            pullRequest: 7,
          },
        }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'id-conflict' });

    expect(
      await adapter.add({ ...pendingRecord('stop-new'), state: 'fired', firedAtIso: '2026-12-31T12:00:00.000Z' }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-record' });

    expect(await adapter.markFired('missing', '2026-12-31T12:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(await adapter.markFired('stop-1', 'not-a-zoned-time')).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.markFired('stop-1', '2026-12-31T13:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.cancel('stop-1')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });

    const freshAfterFire = await new StopWhenRepositoryAdapter({ stateDir: dir }).list();
    expect(freshAfterFire).toEqual([firedStored]);

    const second = pendingRecord('stop-2', { target: { kind: 'driver' } });
    expect(await adapter.add(second)).toEqual({ outcome: 'saved', record: second });
    expect(await adapter.cancel('stop-2')).toEqual({
      outcome: 'saved',
      record: { ...second, state: 'cancelled' },
    });
    expect(await adapter.cancel('stop-2')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.markFired('stop-2', '2026-12-31T14:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.cancel('missing')).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([
      firedStored,
      { ...second, state: 'cancelled' },
    ]);

    const readOnlyDir = tempDir();
    const readOnly = new StopWhenRepositoryAdapter({ stateDir: readOnlyDir, readOnly: true });
    expect(await readOnly.add(pendingRecord('ro-1'))).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(await readOnly.markFired('ro-1', '2026-12-31T12:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(await readOnly.cancel('ro-1')).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(existsSync(storedFile(readOnlyDir))).toBe(false);
    expect(existsSync(`${storedFile(readOnlyDir)}.lock`)).toBe(false);

    // A read-only adapter still reads what a writable one persisted.
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true }).list()).toEqual([
      firedStored,
      { ...second, state: 'cancelled' },
    ]);
  });

  it('refuses corrupt files and symlinks and leaves the file bytes unchanged', async () => {
    const corruptDir = tempDir();
    const stopFile = storedFile(corruptDir);
    const corruptBytes = Buffer.from('{"not":"a list"', 'utf8');
    writeFileSync(stopFile, corruptBytes);
    const corruptAdapter = new StopWhenRepositoryAdapter({ stateDir: corruptDir });
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    await expect(corruptAdapter.add(pendingRecord('stop-x'))).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
    });
    expect(readFileSync(stopFile).equals(corruptBytes)).toBe(true);

    const badRecordBytes = Buffer.from(
      JSON.stringify([{ ...pendingRecord('stop-bad'), target: { kind: 'unknown' } }]),
      'utf8',
    );
    writeFileSync(stopFile, badRecordBytes);
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    expect(readFileSync(stopFile).equals(badRecordBytes)).toBe(true);

    const oversizedBytes = Buffer.alloc(1024 * 1024 + 1, 0x20);
    writeFileSync(stopFile, oversizedBytes);
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    expect(readFileSync(stopFile).equals(oversizedBytes)).toBe(true);

    const readOnlyCorrupt = new StopWhenRepositoryAdapter({ stateDir: corruptDir, readOnly: true });
    await expect(readOnlyCorrupt.list()).rejects.toMatchObject({
      name: 'StateFileUnreadableReadOnlyError',
    });
    expect(readFileSync(stopFile).equals(oversizedBytes)).toBe(true);

    const linkDir = tempDir();
    const targetFile = join(linkDir, 'target.json');
    const targetBytes = Buffer.from(JSON.stringify([pendingRecord('stop-link')]), 'utf8');
    writeFileSync(targetFile, targetBytes);
    symlinkSync(targetFile, storedFile(linkDir));
    const linkAdapter = new StopWhenRepositoryAdapter({ stateDir: linkDir });
    await expect(linkAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    await expect(linkAdapter.add(pendingRecord('stop-link-2'))).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
    });
    expect(lstatSync(storedFile(linkDir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetFile).equals(targetBytes)).toBe(true);
  });

  it('throws a typed unreadable error when the store read fails with a filesystem error', async () => {
    const dir = tempDir();
    writeFileSync(storedFile(dir), JSON.stringify([pendingRecord('stop-io')]));
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const lstat = vi.spyOn(fsPromises, 'lstat').mockRejectedValue(denied);
    try {
      const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
      await expect(adapter.list()).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
        detail: 'read failed (EACCES)',
      });
      await expect(adapter.add(pendingRecord('stop-io-2'))).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
        detail: 'read failed (EACCES)',
      });
      const readOnly = new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true });
      await expect(readOnly.list()).rejects.toMatchObject({
        name: 'StateFileUnreadableReadOnlyError',
        detail: 'read failed (EACCES)',
      });
    } finally {
      lstat.mockRestore();
    }
  });

  it('drops the oldest finished record at the limit and refuses only when every record is pending', async () => {
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const isoAt = (index: number): string => new Date(baseMs + index * 60_000).toISOString();

    const dropDir = tempDir();
    const dropRecords: StopWhenRecord[] = [];
    for (let index = 0; index < MAX_STOP_WHEN_RECORDS; index += 1) {
      const state = index === 0 ? 'fired' : index === 1 ? 'cancelled' : 'pending';
      dropRecords.push(
        pendingRecord(`stop-${index}`, {
          state,
          firedAtIso: state === 'fired' ? isoAt(index + 1000) : null,
          createdAtIso: isoAt(index),
        }),
      );
    }
    writeFileSync(storedFile(dropDir), JSON.stringify(dropRecords));
    const dropAdapter = new StopWhenRepositoryAdapter({ stateDir: dropDir });
    const added = pendingRecord('stop-added', { createdAtIso: isoAt(2000) });
    expect(await dropAdapter.add(added)).toEqual({ outcome: 'saved', record: added });
    const afterDrop = await new StopWhenRepositoryAdapter({ stateDir: dropDir }).list();
    expect(afterDrop).toHaveLength(MAX_STOP_WHEN_RECORDS);
    expect(afterDrop.some((record) => record.id === 'stop-0')).toBe(false);
    expect(afterDrop.some((record) => record.id === 'stop-1')).toBe(true);
    expect(afterDrop.some((record) => record.id === 'stop-added')).toBe(true);

    const fullDir = tempDir();
    const fullRecords: StopWhenRecord[] = [];
    for (let index = 0; index < MAX_STOP_WHEN_RECORDS; index += 1) {
      fullRecords.push(pendingRecord(`pending-${index}`, { createdAtIso: isoAt(index) }));
    }
    writeFileSync(storedFile(fullDir), JSON.stringify(fullRecords));
    const fullAdapter = new StopWhenRepositoryAdapter({ stateDir: fullDir });
    expect(await fullAdapter.add(pendingRecord('pending-new'))).toEqual({
      outcome: 'refused',
      reason: 'store-full',
    });
    const afterFull = await new StopWhenRepositoryAdapter({ stateDir: fullDir }).list();
    expect(afterFull).toHaveLength(MAX_STOP_WHEN_RECORDS);
    expect(afterFull.some((record) => record.id === 'pending-new')).toBe(false);
  });
});
