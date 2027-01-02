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
  const cleared = { round: null, tier: null, baseBranch: null };
  return { ...runCreated(target, revision, recordedAtMs), ...cleared, kind: 'state-changed', state: 'running' };
}

function snapshotIndex(runs: readonly StatusSnapshotIndex['runs'][string][]): StatusSnapshotIndex {
  const byRun = Object.fromEntries(runs.map((entry) => [entry.runId, entry]));
  return { version: 1, indexRevision: 7, updatedAtMs: NOW, runs: byRun, removedRevisions: {} };
}

function appendedResult(applied: number, indexRevision: number): Record<string, unknown> {
  return { outcome: 'appended', applied, ignored: 0, indexRevision, updatedAtMs: NOW };
}

function refusedResult(reason: string): Record<string, unknown> {
  return { outcome: 'refused', reason };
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
    vi.useRealTimers();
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
  const adapterWithRunA = async (): Promise<LaneRunStatusIndexAdapter> => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual(appendedResult(1, 1));
    return adapter;
  };

  it('refuses a blank state directory at construction', () => {
    expect(() => new LaneRunStatusIndexAdapter({ stateDir: '' })).toThrow(/state directory/);
    expect(() => new LaneRunStatusIndexAdapter({ stateDir: '   ' })).toThrow(/state directory/);
  });

  it('appends status events to status-events.jsonl and atomically updates status-index.json under file lock', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });

    const opened = vi.spyOn(fs, 'open');
    const appended = await adapter.appendEvents([runCreated(RUN_A)]);
    expect(appended).toEqual(appendedResult(1, 1));
    expect(opened).toHaveBeenCalledWith(`${indexPath()}.lock`, 'wx');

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
    expect(second).toEqual(appendedResult(1, 2));
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
    expect(await readEvents()).toHaveLength(3);
  });

  it('separates a new event from an existing log line without a trailing newline', async () => {
    const adapter = await adapterWithRunA();
    const existing = await fs.readFile(eventsPath(), 'utf8');
    await fs.writeFile(eventsPath(), existing.replace(/\n$/, ''), { mode: 0o600 });

    const appended = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(appended).toEqual(appendedResult(1, 2));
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
    const adapter = await adapterWithRunA();
    const raised = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(raised).toEqual(appendedResult(1, 2));
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
    const pair = await adapter.appendEvents([stateChanged(RUN_A, 1), stateChanged(RUN_A, 1)]);
    expect(pair).toEqual(appendedResult(2, 4));
    expect(await runEntry(RUN_A)).toMatchObject({ revision: 4 });
  });

  it('restores the event log and index when the index write fails after its rename', async () => {
    const adapter = await adapterWithRunA();
    const eventsBefore = await fs.readFile(eventsPath());
    const indexBefore = await fs.readFile(indexPath());

    failIndexDirectorySync(indexPath());

    const refused = await adapter.appendEvents([stateChanged(RUN_A, 1)]);
    expect(refused).toEqual(refusedResult('write-failed'));
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
    expect((await fs.readdir(tempDir)).sort()).toEqual(
      [STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME].sort(),
    );
  });

  it('does not report a clean refusal when the prior index cannot be restored', async () => {
    const adapter = await adapterWithRunA();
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
    expect(refused).toEqual(refusedResult('write-failed'));
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('restores the event log when its durable append fails', async () => {
    const adapter = await adapterWithRunA();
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
    expect(refused).toEqual(refusedResult('write-failed'));
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
  });

  it('reads the index and one run without the lock and answers absent when there is no index', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    const empty = await holdLock(indexPath());
    expect(await adapter.readIndex()).toEqual({ outcome: 'absent' });
    expect(await adapter.readRun(RUN_A)).toEqual({ outcome: 'absent' });
    empty.release();
    await empty.done;
    expect(await fs.readdir(tempDir)).toEqual([]);
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ outcome: 'appended' });
    const { release, done } = await holdLock(indexPath());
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
    expect(await adapter.readRun('not-a-run-id')).toEqual(refusedResult('invalid-run-id'));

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
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual(refusedResult('store-unreadable'));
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

    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual(refusedResult('lock-busy'));
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), null)).toEqual(refusedResult('lock-busy'));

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
        // few elements, but more nodes in all than one batch snapshot may hold
        [Array.from({ length: 20 }, () => Array.from({ length: 1_000 }, () => 0)), 'too-large'],
        [
          Array.from({ length: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK + 1 }, (_unused, index) =>
            runCreated(runId(index)),
          ),
          'too-large',
        ],
      ];
      for (const [batch, reason] of rows) {
        expect(await hostile.appendEvents(batch as never)).toEqual(refusedResult(reason));
        expect(await fs.readdir(hostileDir)).toEqual([]);
      }
      expect(getterRan).toBe(false);

      expect(await hostile.readRun('not-a-run-id')).toEqual(refusedResult('invalid-run-id'));
      const runs: Record<string, unknown> = {};
      for (let index = 0; index < 4097; index += 1) {
        runs[runId(index)] = entryOf(runId(index), 1);
      }
      const oversized = { version: 1, indexRevision: 1, updatedAtMs: NOW, runs, removedRevisions: {} };
      expect(await hostile.replaceIndex(oversized as never, null)).toEqual(refusedResult('too-large'));
      expect(await fs.readdir(hostileDir)).toEqual([]);
    } finally {
      await fs.rm(hostileDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('replaces the index atomically and keeps the logged event lines', async () => {
    const adapter = await adapterWithRunA();
    const eventsBefore = await fs.readFile(eventsPath());

    const replaced = await adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]), 1);
    expect(replaced).toEqual({
      outcome: 'replaced',
      indexRevision: 7,
      updatedAtMs: NOW,
      runCount: 1,
    });
    expect(await runEntry(RUN_B)).toMatchObject({ runId: RUN_B, revision: 3 });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect((await fs.readFile(eventsPath(), 'utf8')).startsWith(eventsBefore.toString('utf8'))).toBe(true);
  });

  it('restores the old index when a replace fails after its rename, and throws when it cannot', async () => {
    const adapter = await adapterWithRunA();
    const indexBefore = await fs.readFile(indexPath());

    failIndexDirectorySync(indexPath());
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]), 1)).toEqual(refusedResult('write-failed'));
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
    vi.restoreAllMocks();
    failIndexDirectorySync(indexPath(), true);
    await expect(adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 3)]), 1)).rejects.toBeInstanceOf(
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
      await reader.replaceIndex(snapshotIndex([entryOf(RUN_B, 1)]), 1),
      await reader.replaceIndex(null as never, 1),
    ]) {
      expect(refused).toEqual(refusedResult('read-only'));
    }

    expect(await reader.readIndex()).toMatchObject({ outcome: 'read' });
    expect(await reader.readRun(RUN_A)).toMatchObject({ outcome: 'found' });
    expect(await fs.readFile(indexPath())).toEqual(before);
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
  });

  /** The state a process death between the event append and the index write leaves behind. */
  const orphan = async (event: StatusEventRecord): Promise<void> => {
    await fs.appendFile(eventsPath(), `${JSON.stringify(event)}\n`);
  };
  const loggedRevisions = async (target: string): Promise<number[]> =>
    (await readEvents())
      .slice(1)
      .map((line) => JSON.parse(line) as StatusEventRecord)
      .filter((event) => event.runId === target)
      .map((event) => event.revision);

  it('gives every concurrent append from separate adapters its own revision', async () => {
    await adapterWithRunA();
    // Only the clock stands still: twelve appends wait for one lock and each syncs its files, so on a busy disk the last
    // ones can outlast their lock wait. An append that never ends still meets the time limit of the test.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        new LaneRunStatusIndexAdapter({ stateDir: tempDir }).appendEvents([stateChanged(RUN_A, 1)]),
      ),
    );

    expect(results.map((result) => result.outcome)).toEqual(Array.from({ length: 12 }, () => 'appended'));
    expect(await runEntry(RUN_A)).toMatchObject({ revision: 13 });
    expect((await loggedRevisions(RUN_A)).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 13 }, (_unused, index) => index + 1),
    );
  });

  it('refuses a replace built before a concurrent append and keeps the appended event', async () => {
    const adapter = await adapterWithRunA();
    // A rebuild reads revision 1, then another writer appends before it replaces.
    const other = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await other.appendEvents([stateChanged(RUN_A, 1)])).toEqual(appendedResult(1, 2));

    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), 1)).toEqual(
      refusedResult('revision-conflict'),
    );
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
  });

  it('refuses a replace that does not move the index revision forward or expects no index', async () => {
    const adapter = await adapterWithRunA();
    const before = await fs.readFile(indexPath());
    const same = { ...snapshotIndex([entryOf(RUN_A, 1)]), indexRevision: 1 };

    expect(await adapter.replaceIndex(same, 1)).toEqual(refusedResult('revision-conflict'));
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), null)).toEqual(
      refusedResult('revision-conflict'),
    );
    for (const expected of [undefined, -1, 1.5, '1']) {
      expect(await adapter.replaceIndex(snapshotIndex([]), expected as never)).toEqual(refusedResult('malformed'));
    }
    expect(await fs.readFile(indexPath())).toEqual(before);
  });

  it('never lowers a run revision and tombstones a run the replacement drops', async () => {
    const adapter = await adapterWithRunA();
    expect(await adapter.appendEvents([stateChanged(RUN_A), runCreated(RUN_B)])).toEqual(appendedResult(2, 3));

    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), 3)).toMatchObject({
      outcome: 'replaced',
      runCount: 1,
    });

    expect(await runEntry(RUN_A)).toMatchObject({ state: 'ready', revision: 2 });
    expect((await readIndexFile())['removedRevisions']).toEqual({ [RUN_B]: 1 });
    // The older log lines must not come back over the replacement.
    expect(await adapter.appendEvents([runCreated(runId(3))])).toEqual(appendedResult(1, 8));
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'ready', revision: 2 });
    expect(await adapter.readRun(RUN_B)).toMatchObject({ outcome: 'not-found' });
  });

  it('refuses to append over a missing index while the log holds events, until it is replaced', async () => {
    const adapter = await adapterWithRunA();
    await fs.rm(indexPath());
    const eventsBefore = await fs.readFile(eventsPath());

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(refusedResult('index-missing'));
    expect(await adapter.readIndex()).toEqual({ outcome: 'absent' });
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);

    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), null)).toMatchObject({
      outcome: 'replaced',
    });
    expect(await adapter.appendEvents([stateChanged(RUN_A)])).toEqual(appendedResult(1, 8));
  });

  it('appends over a missing index when the log holds only its header', async () => {
    await fs.writeFile(eventsPath(), '{"version":1}\n', { mode: 0o600 });
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });

    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual(appendedResult(1, 1));
  });

  it('folds an orphaned event into the index instead of reusing its revision', async () => {
    const adapter = await adapterWithRunA();
    await orphan({ ...stateChanged(RUN_A, 2), state: 'merging' });
    await orphan(runCreated(RUN_B, 1));
    await fs.appendFile(eventsPath(), '{"version":1,"runId":');

    expect(await adapter.appendEvents([{ ...stateChanged(RUN_A), kind: 'round-updated', state: null, round: 1 }]))
      .toEqual(appendedResult(1, 4));

    expect(await runEntry(RUN_A)).toMatchObject({ state: 'merging', round: 1, revision: 3 });
    expect(await runEntry(RUN_B)).toMatchObject({ revision: 1 });
  });

  it('refuses a replace built before an orphaned event, after folding the event in', async () => {
    const adapter = await adapterWithRunA();
    await orphan(stateChanged(RUN_A, 2));

    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), 1)).toEqual(
      refusedResult('revision-conflict'),
    );
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_A, 1)]), 2)).toMatchObject({
      outcome: 'replaced',
    });
  });

  const removed = (target: string, revision = 1): StatusEventRecord => ({
    ...stateChanged(target, revision),
    kind: 'run-removed',
    state: null,
  });
  /** Tombstones for `count` runs that are neither RUN_A nor RUN_B. */
  const tombstones = (count: number): Record<string, number> =>
    Object.fromEntries(Array.from({ length: count }, (_unused, index) => [runId(index + 100), 1]));

  it('logs only the events that change the index, so no logged revision is used twice', async () => {
    const adapter = await adapterWithRunA();

    expect(await adapter.appendEvents([runCreated(RUN_A), runCreated(RUN_A)])).toMatchObject({
      applied: 0,
      ignored: 2,
    });
    expect(await adapter.appendEvents([stateChanged(RUN_A)])).toEqual(appendedResult(1, 2));

    expect(await loggedRevisions(RUN_A)).toEqual([1, 2]);
  });

  it('does not bring a removed run back from ignored duplicate creates', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([runCreated(RUN_A), runCreated(RUN_A)]);
    expect(await adapter.appendEvents([removed(RUN_A)])).toMatchObject({ applied: 1 });

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toMatchObject({ applied: 1 });

    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
  });

  it('does not delete a live run because of an earlier ignored removal', async () => {
    const adapter = new LaneRunStatusIndexAdapter({ stateDir: tempDir });
    expect(await adapter.appendEvents([removed(RUN_A, 5)])).toMatchObject({ applied: 0, ignored: 1 });
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toMatchObject({ applied: 1 });

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toMatchObject({ applied: 1 });

    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'found' });
  });

  it('sheds a tombstone at the cap for a removal, lets a replace drop the rest, and no older line brings a shed run back', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([removed(RUN_A)]);
    const full = {
      ...snapshotIndex([entryOf(RUN_B, 1)]),
      removedRevisions: { ...tombstones(4095), [RUN_A]: 2 },
    };
    // Seeded directly: a store that is already at the tombstone cap.
    await fs.writeFile(indexPath(), JSON.stringify({ ...full, indexRevision: 2 }), 'utf8');
    expect(await adapter.appendEvents([removed(RUN_B)])).toEqual(appendedResult(1, 3));
    const shedOnce = (await readIndexFile())['removedRevisions'] as Record<string, number>;
    expect(Object.keys(shedOnce)).toHaveLength(4096);
    expect(shedOnce[RUN_B]).toBe(2);

    expect(await adapter.replaceIndex(snapshotIndex([entryOf(RUN_B, 1)]), 3)).toMatchObject({
      outcome: 'replaced',
    });

    expect((await readIndexFile())['removedRevisions']).toEqual({});
    expect(await adapter.appendEvents([removed(RUN_B)])).toEqual(appendedResult(1, 8));
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
  });

  it('accepts a replace that drops a live run when its tombstones are at the cap', async () => {
    const adapter = await adapterWithRunA();
    const next = { ...snapshotIndex([]), removedRevisions: tombstones(4096) };

    expect(await adapter.replaceIndex(next, 1)).toMatchObject({ outcome: 'replaced', runCount: 0 });

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(appendedResult(1, 8));
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
  });

  /** Drops RUN_A with one rebuild and sheds its tombstone with the next. */
  const adapterWithShedRunA = async (): Promise<LaneRunStatusIndexAdapter> => {
    const adapter = await adapterWithRunA();
    expect(await adapter.replaceIndex(snapshotIndex([]), 1)).toMatchObject({ outcome: 'replaced' });
    expect(await adapter.replaceIndex({ ...snapshotIndex([]), indexRevision: 8 }, 7)).toMatchObject({
      outcome: 'replaced',
    });
    expect((await readIndexFile())['removedRevisions']).toEqual({});
    return adapter;
  };
  /** Pushes every earlier log line out of the part an append reads by default. */
  const padEventLog = async (): Promise<void> => {
    await fs.appendFile(eventsPath(), `${'x'.repeat(1023)}\n`.repeat(2100));
  };
  /** Counts the opens of the event log for reading; from `failFrom` on they fail. */
  const watchLogReads = (failFrom = Number.POSITIVE_INFINITY): { count: number } => {
    const reads = { count: 0 };
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const flags = args[1];
      const writes = fsConstants.O_WRONLY | fsConstants.O_RDWR;
      if (String(args[0]) === eventsPath() && typeof flags === 'number' && (flags & writes) === 0) {
        reads.count += 1;
        if (reads.count >= failFrom) {
          throw Object.assign(new Error('the log cannot be read'), { code: 'EACCES' });
        }
      }
      return realOpen(...args);
    });
    return reads;
  };

  it('ignores a late update for a shed run and applies the rest of the batch', async () => {
    const adapter = await adapterWithShedRunA();

    expect(await adapter.appendEvents([stateChanged(RUN_A), runCreated(RUN_B)])).toEqual({
      ...appendedResult(1, 9),
      ignored: 1,
    });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await runEntry(RUN_B)).toMatchObject({ state: 'ready' });
    expect(await loggedRevisions(RUN_A)).toEqual([1]);

    const logBefore = await fs.readFile(eventsPath());
    expect(await adapter.appendEvents([stateChanged(RUN_A)])).toEqual({ ...appendedResult(0, 9), ignored: 1 });
    expect(await fs.readFile(eventsPath())).toEqual(logBefore);
  });

  it('ignores a late update for a shed run that only the older part of the log names', async () => {
    const adapter = await adapterWithShedRunA();
    await padEventLog();
    const reads = watchLogReads();

    expect(await adapter.appendEvents([stateChanged(RUN_A), runCreated(RUN_B), stateChanged(RUN_A)])).toEqual({
      ...appendedResult(1, 9),
      ignored: 2,
    });
    expect(reads.count).toBe(2);
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await adapter.readRun(RUN_B)).toMatchObject({ outcome: 'found' });
  });

  it('does not bring back a removed run or a shed run from a late create', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([removed(RUN_A)]);
    // RUN_A: only its tombstone names it. RUN_B: only the log's end names it.
    await padEventLog();
    await adapter.appendEvents([runCreated(RUN_B)]);
    const kept = { ...snapshotIndex([]), removedRevisions: { [RUN_A]: 2 } };
    expect(await adapter.replaceIndex(kept, 3)).toMatchObject({ outcome: 'replaced' });
    expect(await adapter.replaceIndex({ ...kept, indexRevision: 8 }, 7)).toMatchObject({ outcome: 'replaced' });
    expect((await readIndexFile())['removedRevisions']).toEqual({ [RUN_A]: 2 });

    expect(await adapter.appendEvents([runCreated(RUN_A), runCreated(RUN_B)])).toEqual({
      ...appendedResult(0, 8),
      ignored: 2,
    });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await adapter.readRun(RUN_B)).toMatchObject({ outcome: 'not-found' });
  });

  it('does not bring back a run removed earlier in the same batch', async () => {
    const adapter = await adapterWithRunA();

    const batch = [removed(RUN_A), runCreated(RUN_A), runCreated(RUN_B), removed(RUN_B), runCreated(RUN_B)];
    expect(await adapter.appendEvents(batch)).toEqual({ ...appendedResult(3, 4), ignored: 2 });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await adapter.readRun(RUN_B)).toMatchObject({ outcome: 'not-found' });
    expect(await loggedRevisions(RUN_A)).toEqual([1, 2]);
    expect(await loggedRevisions(RUN_B)).toEqual([1, 2]);
  });

  it('applies an update for a run created earlier in the same batch', async () => {
    const adapter = await adapterWithRunA();

    expect(await adapter.appendEvents([runCreated(RUN_B), stateChanged(RUN_B)])).toEqual(appendedResult(2, 3));
    expect(await runEntry(RUN_B)).toMatchObject({ state: 'running', revision: 2 });
  });

  it('reads the log once for a batch whose runs are all known or new', async () => {
    const adapter = await adapterWithRunA();
    const reads = watchLogReads();

    const batch = [stateChanged(RUN_A), runCreated(RUN_B), stateChanged(RUN_B), removed(runId(9))];
    expect(await adapter.appendEvents(batch)).toEqual({ ...appendedResult(3, 4), ignored: 1 });
    expect(reads.count).toBe(1);
  });

  it('refuses a batch with an update for a run no log line names', async () => {
    const adapter = await adapterWithRunA();
    const eventsBefore = await fs.readFile(eventsPath());
    const indexBefore = await fs.readFile(indexPath());

    expect(await adapter.appendEvents([runCreated(RUN_B), stateChanged(runId(9))])).toEqual(
      refusedResult('malformed'),
    );
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
  });

  it('answers store-unreadable and writes nothing when the second read of the log fails', async () => {
    const adapter = await adapterWithRunA();
    const eventsBefore = await fs.readFile(eventsPath());
    const indexBefore = await fs.readFile(indexPath());
    const reads = watchLogReads(2);

    expect(await adapter.appendEvents([runCreated(RUN_B), stateChanged(runId(9))])).toEqual(
      refusedResult('store-unreadable'),
    );
    expect(reads.count).toBe(2);
    vi.restoreAllMocks();
    expect(await fs.readFile(eventsPath())).toEqual(eventsBefore);
    expect(await fs.readFile(indexPath())).toEqual(indexBefore);
  });

  /** A store at the tombstone cap: `oldest` first, RUN_B live. */
  const seedFullStore = async (indexRevision: number, oldest: Record<string, number>): Promise<void> => {
    const removedRevisions = { ...oldest, ...tombstones(4096 - Object.keys(oldest).length) };
    const full = { ...snapshotIndex([entryOf(RUN_B, 1)]), indexRevision, removedRevisions };
    await fs.writeFile(indexPath(), JSON.stringify(full), { mode: 0o600 });
  };
  const removedIds = async (): Promise<string[]> =>
    Object.keys((await readIndexFile())['removedRevisions'] as Record<string, number>);
  /** An adapter over a log that holds only its header, so only `orphan` lines are folded. */
  const adapterWithEmptyLog = async (): Promise<LaneRunStatusIndexAdapter> => {
    await fs.writeFile(eventsPath(), '{"version":1}\n', { mode: 0o600 });
    return new LaneRunStatusIndexAdapter({ stateDir: tempDir });
  };
  const storeText = async (): Promise<string[]> => [await fs.readFile(eventsPath(), 'utf8'), await fs.readFile(indexPath(), 'utf8')];

  it('ignores a late create for a shed run that only the older part of the log names', async () => {
    const adapter = await adapterWithShedRunA();
    await padEventLog();
    const reads = watchLogReads();

    expect(await adapter.appendEvents([runCreated(RUN_A), runCreated(RUN_B)])).toEqual({
      ...appendedResult(1, 9),
      ignored: 1,
    });
    expect(reads.count).toBe(2);
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await adapter.readRun(RUN_B)).toMatchObject({ outcome: 'found' });
  });

  it('answers store-unreadable and writes nothing when checking a late create on a padded log fails to read the log', async () => {
    const adapter = await adapterWithRunA();
    await padEventLog();
    const before = await storeText();
    const reads = watchLogReads(2);

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(refusedResult('store-unreadable'));
    expect(reads.count).toBe(2);
    vi.restoreAllMocks();
    expect(await storeText()).toStrictEqual(before);
  });

  it('sheds the oldest tombstone on append at the cap and ignores a late create for the shed run', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([removed(RUN_A)]);
    await seedFullStore(2, { [RUN_A]: 2 });

    expect(await adapter.appendEvents([removed(RUN_B)])).toEqual(appendedResult(1, 3));
    const ids = await removedIds();
    expect(ids).toHaveLength(4096);
    expect(ids).not.toContain(RUN_A);
    expect(ids).toContain(runId(100));
    expect(ids).toContain(RUN_B);

    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual({ ...appendedResult(0, 3), ignored: 1 });
    await padEventLog();
    expect(await adapter.appendEvents([runCreated(RUN_A)])).toEqual({ ...appendedResult(0, 3), ignored: 1 });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
  });

  it('does not replay tail lines of a tombstone shed on append during later folds or replaceIndex', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([removed(RUN_A)]);
    await seedFullStore(2, { [RUN_A]: 2 });
    expect(await adapter.appendEvents([removed(RUN_B)])).toEqual(appendedResult(1, 3));

    expect(await adapter.appendEvents([runCreated(runId(3))])).toEqual(appendedResult(1, 4));
    expect(await removedIds()).not.toContain(RUN_A);
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
    expect(await adapter.replaceIndex(snapshotIndex([entryOf(runId(3), 1)]), 4)).toMatchObject({
      outcome: 'replaced',
    });
  });

  it('marks the log when a replace folds in removals that shed a tombstone, so a retry replaces', async () => {
    const adapter = await adapterWithRunA();
    await adapter.appendEvents([removed(RUN_A)]);
    await seedFullStore(2, { [RUN_A]: 2 });
    await orphan(removed(RUN_B, 2));
    const next = snapshotIndex([]);

    expect(await adapter.replaceIndex(next, 2)).toEqual(refusedResult('revision-conflict'));
    expect(await removedIds()).not.toContain(RUN_A);
    expect(await adapter.replaceIndex(next, 3)).toMatchObject({ outcome: 'replaced' });
    expect(await adapter.readRun(RUN_A)).toMatchObject({ outcome: 'not-found' });
  });

  it('restores the log and index when the write of a shedding replace fold fails', async () => {
    const adapter = await adapterWithEmptyLog();
    await seedFullStore(1, {});
    await orphan(removed(RUN_B, 2));
    const before = await storeText();
    failIndexDirectorySync(indexPath());

    expect(await adapter.replaceIndex(snapshotIndex([]), 1)).toEqual(refusedResult('write-failed'));
    expect(await storeText()).toStrictEqual(before);
  });

  it('ignores a late create for a run whose unlogged tombstone the same append fold sheds', async () => {
    const adapter = await adapterWithEmptyLog();
    const shedRun = runId(9);
    await seedFullStore(1, { [shedRun]: 1 });
    await orphan(removed(RUN_B, 2));

    expect(await adapter.appendEvents([runCreated(shedRun)])).toEqual({ ...appendedResult(0, 2), ignored: 1 });
    expect(await removedIds()).not.toContain(shedRun);
    expect(await adapter.readRun(shedRun)).toMatchObject({ outcome: 'not-found' });
  });

  it('ignores an uncommitted replay mark above the index revision so orphaned events still fold', async () => {
    const adapter = await adapterWithRunA();
    await orphan(stateChanged(RUN_A, 2));
    await fs.appendFile(eventsPath(), '{"version":1,"replacedAtRevision":99}\n');

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(appendedResult(1, 3));
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
  });

  it('skips a replay mark whose revision is not a non-negative safe integer', async () => {
    const adapter = await adapterWithRunA();
    await orphan(stateChanged(RUN_A, 2));
    for (const revision of [-1, 0.5, '0', null]) {
      await fs.appendFile(eventsPath(), `${JSON.stringify({ version: 1, replacedAtRevision: revision })}\n`);
    }

    expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(appendedResult(1, 3));
    expect(await runEntry(RUN_A)).toMatchObject({ state: 'running', revision: 2 });
  });

  it('folds logged removals past the tombstone cap without refusing too-large', async () => {
    const adapter = await adapterWithEmptyLog();
    await seedFullStore(1, {});
    await orphan(removed(RUN_B, 2));

    expect(await adapter.appendEvents([runCreated(runId(3))])).toEqual(appendedResult(1, 3));
    const ids = await removedIds();
    expect(ids).toHaveLength(4096);
    expect(ids).toContain(RUN_B);
    expect(ids).not.toContain(runId(100));
  });

  it('refuses creating a run past the live-run cap even when tombstones can be shed', async () => {
    // An empty log: nothing is folded, so the batch alone reaches the cap.
    const adapter = await adapterWithEmptyLog();
    const live = Array.from({ length: 4096 }, (_unused, index) => entryOf(runId(index + 10_000), 1));
    const full = { ...snapshotIndex(live), indexRevision: 1, removedRevisions: tombstones(4096) };
    await fs.writeFile(indexPath(), JSON.stringify(full), { mode: 0o600 });
    const before = await storeText();
    const oneLiveSlot = [removed(runId(10_000)), runCreated(RUN_B)];

    // The removal sheds a tombstone and frees one live slot, so only the second create is past the cap.
    expect(await adapter.appendEvents([...oneLiveSlot, runCreated(runId(3))])).toEqual(refusedResult('too-large'));
    expect(await storeText()).toStrictEqual(before);

    expect(await adapter.appendEvents(oneLiveSlot)).toEqual(appendedResult(2, 3));
    const ids = await removedIds();
    expect(ids).toHaveLength(4096);
    expect(ids).toContain(runId(10_000));
    expect(ids).not.toContain(runId(100));
  }, 30_000);

  it('refuses invalid, oversized, array-shaped, and reserved-key index snapshots without writing', async () => {
    const adapter = await adapterWithRunA();
    const valid = { version: 1, indexRevision: 1, updatedAtMs: NOW, runs: {}, removedRevisions: {} };
    const body = (change: Record<string, unknown>): string => JSON.stringify({ ...valid, ...change });
    const reserved = (key: string): string => body({}).replace('"runs":{}', `"runs":{"${key}":{}}`);
    const overCap = Object.fromEntries(Array.from({ length: 4097 }, (_unused, i) => [runId(i), entryOf(runId(i), 1)]));
    const rows: readonly [string, string][] = [
      ['{ not json', 'malformed'],
      [body({ updatedAtMs: undefined }), 'malformed'],
      [body({ runs: null }), 'malformed'],
      [body({ indexRevision: '1' }), 'malformed'],
      [body({ extra: 1 }), 'malformed'],
      [body({ removedRevisions: [] }), 'malformed'],
      [body({ runs: { length: 1 } }), 'malformed'],
      [body({ removedRevisions: [1] }), 'too-large'],
      [body({ runs: overCap }), 'too-large'],
      [reserved('__proto__'), 'hostile-input'],
      [reserved('constructor'), 'hostile-input'],
      [reserved('prototype'), 'hostile-input'],
    ];
    for (const [text, reason] of rows) {
      await fs.writeFile(indexPath(), text, { mode: 0o600 });
      const before = await storeText();
      expect(await adapter.appendEvents([runCreated(RUN_B)])).toEqual(refusedResult(reason));
      expect(await adapter.readIndex()).toEqual({ outcome: 'unreadable', reason });
      expect(await storeText()).toStrictEqual(before);
    }
  });
});
