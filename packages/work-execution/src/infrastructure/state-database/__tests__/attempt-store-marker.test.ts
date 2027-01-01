import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import {
  AttemptRepositoryAdapter,
  attemptStoreStamp,
  parseVersionedAttemptStateRecord,
} from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import { attemptStoreStampOf } from '../sqlite-attempt-rows.js';
import {
  describeVersionedRecordListStore,
  inspectVersionedRecordListBytes,
  withFileLock,
} from '../../adapters/file-store.js';
import type * as NodeSqliteModule from '../node-sqlite.js';
import { openStateDatabase, type StateDatabase } from '../state-database.js';
import { formatStoreMarker, readStoreMarker, StateStoreMovedRefusedError } from '../store-marker.js';
import { ensureWorkExecutionSchema } from '../work-execution-schema.js';

/** Runs before the state database file is looked at or opened, when a test sets it; `node:fs` stays the real one. */
const beforeCall = vi.hoisted((): { run: ((name: 'lstatSync' | 'openSync') => void) | undefined } => ({ run: undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const isDatabase = (file: unknown): boolean => String(file).endsWith('work-execution.db');
  const lstatSync = (...args: Parameters<typeof real.lstatSync>) => {
    if (isDatabase(args[0])) beforeCall.run?.('lstatSync');
    return real.lstatSync(...args);
  };
  const openSync = (...args: Parameters<typeof real.openSync>) => {
    if (isDatabase(args[0])) beforeCall.run?.('openSync');
    return real.openSync(...args);
  };
  return { ...real, lstatSync, openSync };
});

/** How long each connection to a file may wait for a lock, in the order they were opened. */
const lockBudgets = vi.hoisted((): (number | undefined)[] => []);

vi.mock('../node-sqlite.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqliteModule>();
  const loadNodeSqlite = () => {
    const loaded = actual.loadNodeSqlite();
    if (loaded === null) return null;
    const { DatabaseSync: RealDatabase } = loaded;
    class WatchedDatabase extends RealDatabase {
      constructor(...args: ConstructorParameters<typeof RealDatabase>) {
        super(...args);
        if (args[0] !== ':memory:') lockBudgets.push(args[1]?.timeout);
      }
    }
    return { ...loaded, DatabaseSync: WatchedDatabase };
  };
  return { ...actual, loadNodeSqlite };
});

const GENERATION = '0123456789abcdef0123456789abcdef';
const OTHER_GENERATION = 'f'.repeat(32);

const dirs: string[] = [];
const handles: StateDatabase[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-store-marker-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => join(dir, 'attempts.json');
const databaseFile = (dir: string): string => join(dir, 'work-execution.db');

function emptyFile(filePath: string): void {
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function openRaw(dir: string): StateDatabase {
  const handle = openStateDatabase({ filePath: databaseFile(dir), create: false });
  handles.push(handle);
  return handle;
}

function setRow(handle: StateDatabase, mode: 'shadow' | 'database', generation: string): void {
  handle.write((statements) => {
    statements.run('DELETE FROM store_state');
    statements.run(
      'INSERT INTO store_state (store, mode, generation, changed_at) VALUES (?, ?, ?, ?)',
      'attempts',
      mode,
      generation,
      '2026-01-01T00:00:00.000Z',
    );
  });
}

function makeDatabase(dir: string, row?: { mode: 'shadow' | 'database'; generation: string }): StateDatabase {
  emptyFile(databaseFile(dir));
  const handle = openRaw(dir);
  ensureWorkExecutionSchema(handle);
  if (row !== undefined) setRow(handle, row.mode, row.generation);
  return handle;
}

function writeMarker(dir: string): void {
  writeFileSync(attemptsFile(dir), formatStoreMarker('attempts', GENERATION));
}

/** The records in the database itself, read without any marker. */
function inDatabase(handle: StateDatabase, dir: string): Promise<readonly AttemptRecord[]> {
  return new AttemptRepositoryAdapter({ database: { handle, filePath: databaseFile(dir) } }).listAllAttempts();
}

function record(id: string, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    worktreePath: '/w',
    baseCommit: 'abc',
    revision: 0,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
    ...over,
  } as AttemptRecord;
}

async function reasonOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof StateStoreMovedRefusedError) return error.reason;
    throw error;
  }
  return 'not refused';
}

describe('the attempt store marker', () => {
  it('an older reader reports the marker as an unsupported version and keeps the file', () => {
    const dir = stateDir();
    writeMarker(dir);
    const bytes = readFileSync(attemptsFile(dir));

    expect(inspectVersionedRecordListBytes(bytes, parseVersionedAttemptStateRecord).status).toBe('unknown-version');
    const described = describeVersionedRecordListStore('attempts.json', parseVersionedAttemptStateRecord);
    expect(described.inspect(bytes).status).toBe('unknown-version');
    expect(readFileSync(attemptsFile(dir))).toEqual(bytes);
    expect(readdirSync(dir)).toEqual(['attempts.json']);
  });

  it('reads and saves attempts in the database when the marker is present', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const marker = readFileSync(attemptsFile(dir));
    const writer = new AttemptRepositoryAdapter({ stateDir: dir });
    const reader = new AttemptRepositoryAdapter({ stateDir: dir, readOnly: true });

    await writer.saveAttempt(record('a-1'));

    expect((await inDatabase(handle, dir)).map((item) => item.id)).toEqual(['a-1']);
    expect((await reader.findAttemptById('a-1'))?.workOrderId).toBe('wo-1');
    expect((await reader.listAttemptsByWorkOrder('wo-1')).map((item) => item.id)).toEqual(['a-1']);
    expect((await reader.listAllAttempts()).map((item) => item.id)).toEqual(['a-1']);
    await expect(reader.saveAttempt(record('a-2'))).rejects.toThrow(/read-only/i);
    await expect(writer.saveAttempt(record('a-1'))).rejects.toThrow(/revision/i);
    await expect(writer.saveAttempt(record('a-1', { revision: 1, baseCommit: 'def' }))).rejects.toThrow(
      /identity/i,
    );
    expect((await inDatabase(handle, dir)).map((item) => [item.id, item.revision])).toEqual([['a-1', 0]]);
    expect(readFileSync(attemptsFile(dir))).toEqual(marker);
  });

  it('a normal list is the truth even when the database holds other records', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    await new AttemptRepositoryAdapter({ database: { handle, filePath: databaseFile(dir) } }).saveAttempt(
      record('in-database'),
    );
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    writeFileSync(attemptsFile(dir), JSON.stringify([record('in-file')]));

    await adapter.saveAttempt(record('saved'));

    expect((await adapter.listAllAttempts()).map((item) => item.id).sort()).toEqual(['in-file', 'saved']);
    expect(await adapter.findAttemptById('in-database')).toBeNull();
    expect((await inDatabase(handle, dir)).map((item) => item.id)).toEqual(['in-database']);
  });

  it('refuses a missing or empty database, a row not switched and another generation, and creates nothing', async () => {
    const cases: readonly { reason: string; prepare: (dir: string) => void }[] = [
      { reason: 'database-missing', prepare: () => {} },
      { reason: 'database-empty', prepare: (dir) => emptyFile(databaseFile(dir)) },
      {
        reason: 'database-empty',
        // A database file that exists and is not empty, but holds no schema version.
        prepare: (dir) => {
          emptyFile(databaseFile(dir));
          openRaw(dir);
        },
      },
      { reason: 'not-switched', prepare: (dir) => void makeDatabase(dir) },
      { reason: 'not-switched', prepare: (dir) => void makeDatabase(dir, { mode: 'shadow', generation: GENERATION }) },
      {
        reason: 'generation-differs',
        prepare: (dir) => void makeDatabase(dir, { mode: 'database', generation: OTHER_GENERATION }),
      },
    ];
    const contents = (dir: string) =>
      readdirSync(dir)
        .filter((name) => !/-(wal|shm)$/.test(name))
        .sort()
        .map((name) => [name, readFileSync(join(dir, name)).toString('base64')]);

    for (const { reason, prepare } of cases) {
      const dir = stateDir();
      writeMarker(dir);
      prepare(dir);
      const before = contents(dir);
      const adapter = new AttemptRepositoryAdapter({ stateDir: dir });

      expect(await reasonOf(() => adapter.listAllAttempts())).toBe(reason);
      expect(await reasonOf(() => adapter.findAttemptById('a-1'))).toBe(reason);
      expect(await reasonOf(() => adapter.listAttemptsByWorkOrder('wo-1'))).toBe(reason);
      expect(await reasonOf(() => adapter.saveAttempt(record('a-1')))).toBe(reason);
      expect(contents(dir)).toEqual(before);
      expect(existsSync(databaseFile(dir))).toBe(reason !== 'database-missing');
    }
  });

  it('refuses a late save after the mode was set back', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    await adapter.saveAttempt(record('a-1'));

    setRow(handle, 'shadow', GENERATION);

    expect(await reasonOf(() => adapter.saveAttempt(record('a-2')))).toBe('not-switched');
    expect((await inDatabase(handle, dir)).map((item) => item.id)).toEqual(['a-1']);
  });

  it('refuses a listing it had kept once the mode was set back', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    await adapter.saveAttempt(record('a-1'));
    expect((await adapter.listAllAttempts()).map((item) => item.id)).toEqual(['a-1']);

    setRow(handle, 'shadow', GENERATION);

    expect(await reasonOf(() => adapter.listAllAttempts())).toBe('not-switched');
  });

  it('refuses reads and saves once the opened database file is removed', async () => {
    const dir = stateDir();
    makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    await adapter.saveAttempt(record('a-1'));
    expect((await adapter.listAllAttempts()).map((item) => item.id)).toEqual(['a-1']);

    for (const suffix of ['', '-wal', '-shm']) rmSync(`${databaseFile(dir)}${suffix}`, { force: true });

    expect(await reasonOf(() => adapter.saveAttempt(record('a-2')))).toBe('database-missing');
    expect(await reasonOf(() => adapter.findAttemptById('a-1'))).toBe('database-missing');
    expect(await reasonOf(() => adapter.listAttemptsByWorkOrder('wo-1'))).toBe('database-missing');
    expect(await reasonOf(() => adapter.listAllAttempts())).toBe('database-missing');
    expect(existsSync(databaseFile(dir))).toBe(false);
  });

  it('reads and saves in the new file after the database was replaced under the same generation', async () => {
    const dir = stateDir();
    makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    await adapter.saveAttempt(record('old'));
    expect((await adapter.listAllAttempts()).map((item) => item.id)).toEqual(['old']);

    const other = stateDir();
    const next = makeDatabase(other, { mode: 'database', generation: GENERATION });
    await new AttemptRepositoryAdapter({ database: { handle: next, filePath: databaseFile(other) } }).saveAttempt(
      record('new'),
    );
    // Closing folds the write-ahead log into the file, so the one file holds everything.
    handles.splice(handles.indexOf(next), 1);
    next.close();
    for (const suffix of ['-wal', '-shm']) rmSync(`${databaseFile(dir)}${suffix}`, { force: true });
    renameSync(databaseFile(other), databaseFile(dir));

    expect((await adapter.listAllAttempts()).map((item) => item.id)).toEqual(['new']);
    expect(await adapter.findAttemptById('old')).toBeNull();
    await adapter.saveAttempt(record('after'));

    const reopened = openRaw(dir);
    expect((await inDatabase(reopened, dir)).map((item) => item.id).sort()).toEqual(['after', 'new']);
  });

  it('a save that waited for the file lock finds the marker and writes to the database', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeFileSync(attemptsFile(dir), '[]');
    const signals: (string | null)[] = [];
    const adapter = new AttemptRepositoryAdapter({
      stateDir: dir,
      changeSignal: { emit: (signal) => void signals.push(signal.stateFile) },
    });

    let pending: Promise<void> | undefined;
    await withFileLock(join(dir, 'attempts.json.lock'), async () => {
      pending = adapter.saveAttempt(record('a-1'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      writeMarker(dir);
    });
    await pending;

    expect((await inDatabase(handle, dir)).map((item) => item.id)).toEqual(['a-1']);
    expect(readFileSync(attemptsFile(dir))).toEqual(formatStoreMarker('attempts', GENERATION));
    expect(signals).toEqual([resolve(attemptsFile(dir))]);
  });

  it('the store stamp counts rows, sums revisions and keeps the highest rowid', async () => {
    const dir = stateDir();
    makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });

    expect(await attemptStoreStamp(dir)).toEqual({ mtimeMs: 0, size: 0, ino: 0 });
    await adapter.saveAttempt(record('a-1'));
    expect(await attemptStoreStamp(dir)).toEqual({ mtimeMs: 0, size: 1, ino: 1 });
    await adapter.saveAttempt(record('a-1', { revision: 1, state: 'running' }));
    expect(await attemptStoreStamp(dir)).toEqual({ mtimeMs: 1, size: 1, ino: 1 });
    await adapter.saveAttempt(record('a-2'));
    expect(await attemptStoreStamp(dir)).toEqual({ mtimeMs: 1, size: 2, ino: 2 });
  });

  it('the store stamp is undefined without a marker and null when the database cannot be read', async () => {
    const noMarker = stateDir();
    expect(await attemptStoreStamp(noMarker)).toBeUndefined();
    writeFileSync(attemptsFile(noMarker), JSON.stringify([record('in-file')]));
    expect(await attemptStoreStamp(noMarker)).toBeUndefined();

    const missing = stateDir();
    writeMarker(missing);
    expect(await attemptStoreStamp(missing)).toBeNull();

    const damaged = stateDir();
    writeFileSync(databaseFile(damaged), 'not a database', { mode: 0o600 });
    chmodSync(databaseFile(damaged), 0o600);
    writeMarker(damaged);
    expect(await attemptStoreStamp(damaged)).toBeNull();
  });

  it('attemptStoreStamp returns null instead of throwing when lstatSync fails on an inaccessible state directory', async () => {
    const dir = stateDir();
    makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);

    beforeCall.run = (name) => {
      if (name === 'lstatSync') throw Object.assign(new Error('i/o error'), { code: 'EIO' });
    };
    try {
      await expect(attemptStoreStamp(dir)).resolves.toBeNull();
    } finally {
      beforeCall.run = undefined;
    }
    await expect(attemptStoreStamp(dir)).resolves.toEqual({ mtimeMs: 0, size: 0, ino: 0 });
  });

  it('attemptStoreStamp opens nothing and reads nothing once its time is spent', async () => {
    const dir = stateDir();
    makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);

    const stampWhenSlow = async (slow: string, elapsedMs: number) => {
      let nowMs = 1_000_000;
      const calls: string[] = [];
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      beforeCall.run = (name) => {
        calls.push(name);
        if (name === slow) nowMs += elapsedMs;
      };
      try {
        return { stamp: await attemptStoreStamp(dir), calls };
      } finally {
        beforeCall.run = undefined;
        clock.mockRestore();
      }
    };
    const stamp = { mtimeMs: 0, size: 0, ino: 0 };
    expect(await stampWhenSlow('lstatSync', 249)).toEqual({ stamp, calls: ['lstatSync', 'openSync'] });
    expect(await stampWhenSlow('lstatSync', 250)).toEqual({ stamp: null, calls: ['lstatSync'] });
    expect(await stampWhenSlow('openSync', 249)).toEqual({ stamp, calls: ['lstatSync', 'openSync'] });
    expect(await stampWhenSlow('openSync', 250)).toEqual({ stamp: null, calls: ['lstatSync', 'openSync'] });
  });

  it('attemptStoreStamp returns null within the busy timeout budget when the state database is locked', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
    writeMarker(dir);
    handles.splice(handles.indexOf(handle), 1);
    handle.close();

    const lock = new DatabaseSync(databaseFile(dir));
    try {
      // In write-ahead-log mode a writer never blocks a reader, so the lock is taken in rollback-journal mode.
      lock.exec('PRAGMA journal_mode = DELETE');
      lock.exec('BEGIN EXCLUSIVE');
      lockBudgets.length = 0;
      // The clock stands still, so that a slow machine spends nothing of the budget before the database is opened.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await expect(attemptStoreStamp(dir)).resolves.toBeNull();
      } finally {
        clock.mockRestore();
      }
      // One connection, which waits for the lock no longer than the budget; the default is 10 s.
      expect(lockBudgets).toEqual([250]);
      lock.exec('ROLLBACK');
      await expect(attemptStoreStamp(dir)).resolves.toEqual({ mtimeMs: 0, size: 0, ino: 0 });
    } finally {
      lock.close();
    }
  });

  it('the store stamp rejects an answer that is not three non-negative safe integers', () => {
    expect(attemptStoreStampOf({ size: 2, mtimeMs: 5, ino: 7 })).toEqual({ mtimeMs: 5, size: 2, ino: 7 });
    const invalid: unknown[] = [
      null,
      undefined,
      [],
      [0, 0, 0],
      {},
      { size: 0, mtimeMs: 0 },
      { size: 0, mtimeMs: 0, ino: null },
      { size: '0', mtimeMs: 0, ino: 0 },
      { size: 0, mtimeMs: -1, ino: 0 },
      { size: 0, mtimeMs: 0, ino: 1.5 },
      { size: 0, mtimeMs: 0, ino: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const answer of invalid) {
      expect(attemptStoreStampOf(answer), JSON.stringify(answer)).toBeNull();
    }
  });

  it('treats a longer, altered or extended marker as an unreadable file', async () => {
    const entry = { schemaVersion: 'database', database: 'work-execution.db', store: 'attempts', generation: GENERATION };
    const marker = JSON.stringify([entry]);
    const notMarkers = [
      marker.padEnd(513, ' '),
      'not json',
      JSON.stringify(entry),
      JSON.stringify({ 0: entry, length: 1 }),
      JSON.stringify([entry, entry]),
      JSON.stringify([null]),
      JSON.stringify([[entry]]),
      JSON.stringify([{ ...entry, extra: 1 }]),
      marker.replace('{', '{"__proto__":1,'),
      marker.replace('{', '{"constructor":1,'),
      marker.replace('{', '{"prototype":1,'),
      JSON.stringify([{ ...entry, database: '../work-execution.db' }]),
      JSON.stringify([{ ...entry, store: 'runs' }]),
      JSON.stringify([{ ...entry, schemaVersion: 2 }]),
      JSON.stringify([{ ...entry, generation: null }]),
      JSON.stringify([{ ...entry, generation: 7 }]),
      JSON.stringify([{ ...entry, generation: GENERATION.toUpperCase() }]),
      JSON.stringify([{ ...entry, generation: `${GENERATION}0` }]),
      JSON.stringify([{ schemaVersion: 'database', database: 'work-execution.db', store: 'attempts' }]),
    ];

    expect(readStoreMarker(Buffer.from(marker.padEnd(512, ' ')), 'attempts')).toEqual({
      kind: 'marker',
      generation: GENERATION,
    });
    expect(formatStoreMarker('attempts', GENERATION).toString('utf8')).toBe(`${marker}\n`);
    for (const text of notMarkers) {
      expect(readStoreMarker(Buffer.from(text), 'attempts'), text).toEqual({ kind: 'not-a-marker' });
    }

    // Through the adapter, with a usable database beside it: the file path judges the bytes and refuses them.
    for (const text of [marker.padEnd(513, ' '), JSON.stringify([{ ...entry, extra: 1 }])]) {
      const dir = stateDir();
      const handle = makeDatabase(dir, { mode: 'database', generation: GENERATION });
      writeFileSync(attemptsFile(dir), text);
      const adapter = new AttemptRepositoryAdapter({ stateDir: dir, readOnly: true });

      await expect(adapter.listAllAttempts()).rejects.toThrow(/schemaVersion/);
      await expect(new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(record('a-1'))).rejects.toThrow(
        /schemaVersion/,
      );
      expect(await inDatabase(handle, dir)).toEqual([]);
      expect(readFileSync(attemptsFile(dir), 'utf8')).toBe(text);
    }
  });
});
