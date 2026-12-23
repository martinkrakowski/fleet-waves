import { constants as fsConstants, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StatusEventRecord, StatusSnapshotIndex } from '../../domain/status-projection.js';
import { STATUS_REDUCE_MAX_EVENTS_PER_CHUNK } from '../../domain/status-projection.js';
import { STORE_FILE_MAX_BYTES, withFileLock } from './file-store.js';
import { DurableWriteNotRestoredError } from './journal-segments/manifest.js';
import {
  LaneRunStatusIndexAdapter,
  STATUS_EVENTS_FILE_NAME,
  STATUS_INDEX_FILE_NAME,
} from './LaneRunStatusIndexAdapter.adapter.js';

/** A run id the domain accepts: `run-` plus a ULID-shaped tail. */
function runId(index: number): string {
  return `run-0${String(index).padStart(25, '0')}`;
}

const RUN_A = runId(1);
const RUN_B = runId(2);
const NOW = 1_760_000_000_000;

function runCreated(target: string, revision = 1, recordedAtMs = NOW): StatusEventRecord {
  return {
    version: 1,
    runId: target,
    revision,
    recordedAtMs,
    kind: 'run-created',
    state: 'ready',
    round: 0,
    tier: 1,
    baseBranch: 'main',
    stopMode: null,
    prNumber: null,
  };
}

function stateChanged(target: string, revision = 1, recordedAtMs = NOW): StatusEventRecord {
  return {
    version: 1,
    runId: target,
    revision,
    recordedAtMs,
    kind: 'state-changed',
    state: 'running',
    round: null,
    tier: null,
    baseBranch: null,
    stopMode: null,
    prNumber: null,
  };
}

function snapshotIndex(runs: readonly StatusSnapshotIndex['runs'][string][]): StatusSnapshotIndex {
  const byRun: Record<string, StatusSnapshotIndex['runs'][string]> = {};
  for (const entry of runs) {
    byRun[entry.runId] = entry;
  }
  return {
    version: 1,
    indexRevision: 7,
    updatedAtMs: NOW,
    runs: byRun,
    removedRevisions: {},
  };
}

function entryOf(target: string, revision: number): StatusSnapshotIndex['runs'][string] {
  return {
    runId: target,
    revision,
    updatedAtMs: NOW,
    state: 'ready',
    round: 0,
    tier: 1,
    baseBranch: 'main',
    stopMode: null,
    prNumber: null,
  };
}

async function holdLock(target: string): Promise<{ release: () => void; done: Promise<void> }> {
  let release: () => void = () => {};
  let acquired: () => void = () => {};
  const acquiredPromise = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = withFileLock(`${target}.lock`, async () => {
    acquired();
    await released;
  });
  await acquiredPromise;
  return { release, done };
}

/** Fails the first directory sync after the index rename; the flag fails the restoration rename too. */
function failIndexDirectorySync(indexTarget: string, failRestoreRename = false): void {
  let renamed = false;
  let syncsAfterRename = 0;
  let indexRenames = 0;
  const realRename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof realRename>) => {
    if (String(args[1]) === indexTarget) {
      indexRenames += 1;
      if (failRestoreRename && indexRenames === 2) {
        throw new Error('index restore failed');
      }
    }
    const result = await realRename(...args);
    if (String(args[1]) === indexTarget) {
      renamed = true;
    }
    return result;
  });
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
    const handle = await realOpen(...args);
    const stat = await handle.stat();
    if (stat.isDirectory()) {
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        if (renamed) {
          syncsAfterRename += 1;
          if (syncsAfterRename === 1) {
            throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
          }
        }
        await realSync();
      });
    }
    return handle;
  });
}

describe('LaneRunStatusIndexAdapter', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-status-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const eventsPath = (): string => path.join(tempDir, STATUS_EVENTS_FILE_NAME);
  const indexPath = (): string => path.join(tempDir, STATUS_INDEX_FILE_NAME);
  const readEvents = async (): Promise<string[]> =>
    (await fs.readFile(eventsPath(), 'utf8')).split('\n').filter((line) => line.length > 0);
  const readIndexFile = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await fs.readFile(indexPath(), 'utf8')) as Record<string, unknown>;
  const runEntry = async (target: string): Promise<Record<string, unknown>> =>
    ((await readIndexFile())['runs'] as Record<string, Record<string, unknown>>)[target];

  it('refuses a blank state directory at construction', () => {
    expect(() => new LaneRunStatusIndexAdapter({ stateDir: '' })).toThrow(/state directory/);
    expect(() => new LaneRunStatusIndexAdapter({ stateDir: '   ' })).toThrow(/state directory/);
  });

  it('appends status events to status-events.jsonl and atomically updates status-index.json under file lock', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });

    const appended = await adapter.appendEvents([runCreated(RUN_A)]);
    expect(appended).toEqual({
      outcome: 'appended',
      applied: 1,
      ignored: 0,
      indexRevision: 1,
      updatedAtMs: NOW,
    });

    const lines = await readEvents();
    expect(lines[0]).toBe('{"version":1}');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1] as string)).toMatchObject({
      runId: RUN_A,
      kind: 'run-created',
      revision: 1,
      state: 'ready',
    });
    const index = await readIndexFile();
    expect(index['indexRevision']).toBe(1);
    expect((index['runs'] as Record<string, Record<string, unknown>>)[RUN_A]).toMatchObject({
      runId: RUN_A,
      state: 'ready',
      revision: 1,
    });

    const second = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(second).toEqual({
      outcome: 'appended',
      applied: 1,
      ignored: 0,
      indexRevision: 2,
      updatedAtMs: NOW,
    });
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
    expect(await readEvents()).toHaveLength(3);
  });

  it('separates a new event from an existing log line without a trailing newline', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const existing = await fs.readFile(eventsPath(), 'utf8');
    await fs.writeFile(eventsPath(), existing.replace(/\n$/, ''), { mode: 0o600 });

    const appended = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(appended).toEqual({
      outcome: 'appended',
      applied: 1,
      ignored: 0,
      indexRevision: 2,
      updatedAtMs: NOW,
    });
    const lines = await readEvents();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('{"version":1}');
    expect(JSON.parse(lines[1] as string)).toMatchObject({ runId: RUN_A, kind: 'run-created' });
    expect(JSON.parse(lines[2] as string)).toMatchObject({
      runId: RUN_A,
      kind: 'state-changed',
      revision: 2,
    });
  });

  it('raises an event\'s revision above the run\'s current revision', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const raised = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(raised).toEqual({
      outcome: 'appended',
      applied: 1,
      ignored: 0,
      indexRevision: 2,
      updatedAtMs: NOW,
    });
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
    const pair = await adapter.appendEvents([stateChanged(RUN_A, 1), stateChanged(RUN_A, 1)]);
    expect(pair).toEqual({
      outcome: 'appended',
      applied: 2,
      ignored: 0,
      indexRevision: 4,
      updatedAtMs: NOW,
    });
    expect(await runEntry(RUN_A)).toMatchObject({ revision: 4 });
  });

  it('restores the event log and index when the index write fails after its rename', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const eventsBefore = await fs.readFile(eventsPath());
    const indexBefore = await fs.readFile(indexPath());

    failIndexDirectorySync(indexPath());

    const refused = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(refused).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
    expect((await fs.readdir(tempDir)).sort()).toEqual(
      [STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME].sort(),
    );
  });

  it('does not report a clean refusal when the prior index cannot be restored', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    failIndexDirectorySync(indexPath(), true);

    await expect(adapter.appendEvents([stateChanged(RUN_A, 1)])).rejects.toBeInstanceOf(
      DurableWriteNotRestoredError,
    );
    // The index may hold the new generation: the event log keeps the event.
    expect(await readEvents()).toHaveLength(3);
    expect((await readIndexFile())['indexRevision']).toBe(2);
  });

  it('removes a newly created event log when the index write fails after its rename', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    failIndexDirectorySync(indexPath());

    const refused = await adapter.appendEvents([runCreated(RUN_A)]);
    expect(refused).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('restores the event log when its durable append fails', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const eventsBefore = await fs.readFile(eventsPath());
    const indexBefore = await fs.readFile(indexPath());

    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const flags = args[1];
      if (
        String(args[0]) === eventsPath() &&
        typeof flags === 'number' &&
        (flags & fsConstants.O_APPEND) !== 0
      ) {
        vi.spyOn(handle, 'sync').mockRejectedValue(
          Object.assign(new Error('event log sync failed'), { code: 'EIO' }),
        );
      }
      return handle;
    });

    const refused = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(refused).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
  });

  it('reads the index and one run without the lock and answers absent when there is no index', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.readIndex()).toEqual({ outcome: 'absent' });
    expect(await adapter.readRun(RUN_A)).toEqual({ outcome: 'absent' });
    expect(await fs.readdir(tempDir)).toEqual([]);
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    expect(await adapter.readIndex()).toMatchObject({ outcome: 'read', index: { indexRevision: 1 } });

    expect(await adapter.readRun(RUN_A)).toEqual({
      outcome: 'found',
      entry: entryOf(RUN_A, 1),
      indexRevision: 1,
      updatedAtMs: NOW,
    });
    expect(await adapter.readRun(RUN_B)).toEqual({
      outcome: 'not-found',
      indexRevision: 1,
      updatedAtMs: NOW,
    });
    expect(await adapter.readRun('not-a-run-id')).toEqual({
      outcome: 'refused',
      reason: 'invalid-run-id',
    });

    const { release, done } = await holdLock(indexPath());
    const reader = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await reader.readIndex()).toMatchObject({ outcome: 'read' });
    expect(await reader.readRun(RUN_A)).toMatchObject({ outcome: 'found' });
    release();
    await done;
  });

  it('answers unreadable for a symlink, a directory, an oversized, an unparsable and an unknown-version index and leaves it alone', async () => {
    const target = path.join(tempDir, 'real-index.json');
    const body = JSON.stringify({ version: 1, indexRevision: 0, updatedAtMs: 0, runs: {}, removedRevisions: {} });
    await fs.writeFile(target, body, 'utf8');
    await fs.symlink(target, indexPath());
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    expect(await adapter.readRun(RUN_A)).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual({
      outcome: 'refused',
      reason: 'store-unreadable',
    });
    expect(await fs.readFile(target, 'utf8')).toBe(body);
    expect(await fs.readdir(tempDir)).toEqual(['real-index.json', STATUS_INDEX_FILE_NAME]);
    await fs.rm(indexPath());

    await fs.mkdir(indexPath());
    expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    await fs.rmdir(indexPath());

    await fs.writeFile(indexPath(), body, 'utf8');
    await fs.truncate(indexPath(), STORE_FILE_MAX_BYTES + 1);
    expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    await fs.rm(indexPath());

    await fs.writeFile(indexPath(), '{ not json', 'utf8');
    expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'malformed' });
    expect(await fs.readFile(indexPath(), 'utf8')).toBe('{ not json');

    await fs.writeFile(
      indexPath(),
      JSON.stringify({ version: 2, indexRevision: 1, updatedAtMs: NOW, runs: {}, removedRevisions: {} }),
      'utf8',
    );
    expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'unknown-version' });
    expect(await adapter.readRun(RUN_A)).toEqual({ outcome: 'unreadable', reason: 'unknown-version' });

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      await fs.writeFile(indexPath(), body, 'utf8');
      await fs.chmod(indexPath(), 0o000);
      try {
        expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
      } finally {
        await fs.chmod(indexPath(), 0o600);
      }
    }
  });

  it('refuses an append and a replace with lock-busy while another writer holds the lock', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir, lockTimeoutMs: 50 });
    const { release, done } = await holdLock(indexPath());

    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual({
      outcome: 'refused',
      reason: 'lock-busy',
    });
    expect(
      await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)])),
    ).toEqual({ outcome: 'refused', reason: 'lock-busy' });

    release();
    await done;
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('refuses an invalid batch, run id and index and writes nothing', async () => {
    const hostileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-status-hostile-'));
    try {
      const hostile = new LaneRunStatusIndexAdapter({ stateDir: hostileDir });
      let getterRan = false;
      const throwing = Object.defineProperty({ ...runCreated(RUN_A) }, 'baseBranch', {
        enumerable: true,
        get: () => {
          getterRan = true;
          return 'main';
        },
      });
      const polluting = Object.defineProperty({ ...runCreated(RUN_A) }, '__proto__', {
        value: { polluted: true },
        enumerable: true,
      });
      const sparse = [runCreated(RUN_A)];
      sparse.length = 2;
      const rows: readonly [unknown, string][] = [
        [null, 'malformed'],
        [undefined, 'malformed'],
        [7, 'malformed'],
        ['events', 'malformed'],
        [{}, 'malformed'],
        [[null], 'malformed'],
        [sparse, 'hostile-input'],
        [[throwing], 'hostile-input'],
        [[new Proxy({}, {})], 'hostile-input'],
        [[polluting], 'hostile-input'],
        [{ length: 1_000_000_000 }, 'malformed'],
        [
          Array.from({ length: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK + 1 }, (_unused, index) =>
            runCreated(runId(index)),
          ),
          'too-large',
        ],
      ];
      for (const [batch, reason] of rows) {
        expect(await hostile.appendEvents(batch as never)).toEqual({
          outcome: 'refused',
          reason,
        });
        expect(await fs.readdir(hostileDir)).toEqual([]);
      }
      expect(getterRan).toBe(false);

      expect(await hostile.readRun('not-a-run-id')).toEqual({
        outcome: 'refused',
        reason: 'invalid-run-id',
      });
      const runs: Record<string, unknown> = {};
      for (let index = 0; index < 4097; index += 1) {
        runs[runId(index)] = entryOf(runId(index), 1);
      }
      expect(
        await hostile.replaceIndex({
          version: 1,
          indexRevision: 1,
          updatedAtMs: NOW,
          runs,
          removedRevisions: {},
        } as never),
      ).toEqual({ outcome: 'refused', reason: 'too-large' });
      expect(await fs.readdir(hostileDir)).toEqual([]);
    } finally {
      await fs.rm(hostileDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('replaces the index atomically and leaves the event log as it is', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const eventsBefore = await fs.readFile(eventsPath());

    const replaced = await adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]));
    expect(replaced).toEqual({
      outcome: 'replaced',
      indexRevision: 7,
      updatedAtMs: NOW,
      runCount: 1,
    });
    expect(await runEntry(RUN_B)).toMatchObject({ runId: RUN_B, revision: 3 });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
  });

  it('restores the old index when a replace fails after its rename, and throws when it cannot', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const indexBefore = await fs.readFile(indexPath());

    failIndexDirectorySync(indexPath());
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]))).toEqual({
      outcome: 'refused',
      reason: 'write-failed',
    });
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
    vi.restoreAllMocks();
    failIndexDirectorySync(indexPath(), true);
    await expect(adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]))).rejects.toBeInstanceOf(
      DurableWriteNotRestoredError,
    );
    expect((await readIndexFile())['indexRevision']).toBe(7);
  });

  it('readOnly adapter refuses every write without modifying disk', async () => {
    const writer = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await writer.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const before = await fs.readFile(indexPath());
    const eventsBefore = await fs.readFile(eventsPath());
    const reader = new LaneRunStatusIndexAdapter({ stateDir: tempDir, readOnly: true });
    for (const refused of [
      await reader.appendEvents([runCreated(RUN_B)]),
      await reader.appendEvents(null as never),
      await reader.replaceIndex(snapshotIndex([entryOf(RUN_B, 1)])),
      await reader.replaceIndex(null as never),
    ]) {
      expect(refused).toEqual({ outcome: 'refused', reason: 'read-only' });
    }

    expect(await reader.readIndex()).toMatchObject({ outcome: 'read' });    expect(await reader.readRun(RUN_A)).toMatchObject({ outcome: 'found' });
    expect(await fs.readFile(indexPath())).toEqual(before);
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
  });
});
