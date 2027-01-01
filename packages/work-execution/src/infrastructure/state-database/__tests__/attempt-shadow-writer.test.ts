import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import {
  clearShadowHandles,
  SHADOW_ERROR_FILE_MAX_BYTES,
  SHADOW_HANDLE_CACHE_LIMIT,
  shadowHandleCacheSize,
  writeAttemptShadow,
} from '../attempt-shadow-writer.js';
import type * as NodeSqliteModule from '../node-sqlite.js';
import { openStateDatabase, type StateDatabase } from '../state-database.js';
import { ensureWorkExecutionSchema } from '../work-execution-schema.js';

/** `budgets`: how long each connection to a file may wait for a lock, in the order they were opened. */
const sqliteModule = vi.hoisted(() => ({ missing: false, loads: 0, budgets: [] as (number | undefined)[] }));
vi.mock('../node-sqlite.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqliteModule>();
  const loadNodeSqlite = () => {
    sqliteModule.loads += 1;
    const loaded = sqliteModule.missing ? null : actual.loadNodeSqlite();
    if (loaded === null) return null;
    const { DatabaseSync: RealDatabase } = loaded;
    class WatchedDatabase extends RealDatabase {
      constructor(...args: ConstructorParameters<typeof RealDatabase>) {
        super(...args);
        if (args[0] !== ':memory:') sqliteModule.budgets.push(args[1]?.timeout);
      }
    }
    return { ...loaded, DatabaseSync: WatchedDatabase };
  };
  return { ...actual, loadNodeSqlite };
});

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** Watchers of the synchronous calls the writer makes on the error file's descriptor. */
const fileCalls = vi.hoisted(() => ({
  opened: [] as { readonly fd: number; readonly append: boolean }[],
  written: [] as { readonly fd: number; readonly bytes: number; readonly text?: string }[],
  closed: [] as number[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const watched = {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      fileCalls.opened.push({ fd, append: Boolean((args[1] as number) & actual.constants.O_APPEND) });
      return fd;
    },
    writeSync: (...args: Parameters<typeof actual.writeSync>) => {
      const bytes = actual.writeSync(...args);
      fileCalls.written.push({
        fd: args[0] as number,
        bytes,
        text: typeof args[1] === 'string' ? args[1] : undefined,
      });
      return bytes;
    },
    closeSync: (fd: number) => {
      fileCalls.closed.push(fd);
      return actual.closeSync(fd);
    },
  };
  return { ...watched, default: watched };
});

const GENERATION = '0123456789abcdef0123456789abcdef';

const dirs: string[] = [];
const handles: StateDatabase[] = [];

afterEach(() => {
  sqliteModule.missing = false;
  clearShadowHandles();
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-shadow-writer-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => join(dir, 'attempts.json');
const databaseFile = (dir: string): string => join(dir, 'work-execution.db');
const errorFile = (dir: string): string => join(dir, 'attempts-shadow-errors.jsonl');

function emptyFile(filePath: string): void {
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function makeDatabase(dir: string, mode?: 'shadow' | 'database'): StateDatabase {
  emptyFile(databaseFile(dir));
  const handle = openStateDatabase({ filePath: databaseFile(dir), create: false });
  handles.push(handle);
  ensureWorkExecutionSchema(handle);
  if (mode !== undefined) {
    handle.write((statements) => {
      statements.run(
        'INSERT INTO store_state (store, mode, generation, changed_at) VALUES (?, ?, ?, ?)',
        'attempts',
        mode,
        GENERATION,
        '2026-01-01T00:00:00.000Z',
      );
    });
  }
  return handle;
}

/** A state directory in shadow whose only open handles are the writer's. */
function shadowDir(): string {
  const dir = stateDir();
  makeDatabase(dir, 'shadow');
  handles.pop()?.close();
  return dir;
}

/** Whether this process holds a descriptor on the database file of a state directory. */
function holdsOpen(dir: string): boolean {
  return readdirSync('/proc/self/fd').some((entry) => {
    try {
      return readlinkSync(join('/proc/self/fd', entry)) === databaseFile(dir);
    } catch {
      // The descriptor disappeared between the listing and the link read.
      return false;
    }
  });
}

function rows(handle: StateDatabase): Promise<readonly AttemptRecord[]> {
  return new AttemptRepositoryAdapter({ database: { handle, filePath: 'work-execution.db' } }).listAllAttempts();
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

const inFile = (dir: string): { id: string; revision: number }[] =>
  JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as { id: string; revision: number }[];

const logged = (dir: string): Record<string, unknown>[] =>
  readFileSync(errorFile(dir), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

function watched(dir: string): { adapter: AttemptRepositoryAdapter; signals: string[] } {
  const signals: string[] = [];
  const adapter = new AttemptRepositoryAdapter({
    stateDir: dir,
    changeSignal: { emit: (signal) => void signals.push(signal.id) },
  });
  return { adapter, signals };
}

describe('the attempt shadow writer', () => {
  it('writes the row after the file while the store is in shadow', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, 'shadow');
    const { adapter, signals } = watched(dir);

    await adapter.saveAttempt(record('a-1'));
    await adapter.saveAttempt(record('a-1', { revision: 1, updatedAtIso: '2026-01-02T00:00:00.000Z' }));

    const stored = await rows(handle);
    expect(stored).toEqual(inFile(dir));
    expect(stored.map((item) => [item.id, item.revision])).toEqual([['a-1', 1]]);
    expect(adapter.shadowFailures).toBe(0);
    expect(signals).toEqual(['a-1', 'a-1']);

    // A file that cannot be written leaves the database without the row: the file comes first.
    const blocked = new AttemptRepositoryAdapter({ stateDir: dir, maxBytes: readFileSync(attemptsFile(dir)).length });
    await expect(blocked.saveAttempt(record('a-2'))).rejects.toThrow(/exceed/);
    expect((await rows(handle)).map((item) => item.id)).toEqual(['a-1']);
    expect(existsSync(errorFile(dir))).toBe(false);
  });

  it('writes nothing without a database, without a row or in another mode', async () => {
    const without = stateDir();
    await new AttemptRepositoryAdapter({ stateDir: without }).saveAttempt(record('a-1'));
    expect(readdirSync(without)).toEqual(['attempts.json']);
    expect(writeAttemptShadow(without, record('a-1'))).toEqual({ kind: 'inactive' });

    const empty = stateDir();
    emptyFile(databaseFile(empty));
    expect(writeAttemptShadow(empty, record('a-1'))).toEqual({ kind: 'inactive' });
    expect(readFileSync(databaseFile(empty)).length).toBe(0);

    const bare = stateDir();
    emptyFile(databaseFile(bare));
    const unprepared = openStateDatabase({ filePath: databaseFile(bare), create: false });
    handles.push(unprepared);
    expect(writeAttemptShadow(bare, record('a-1'))).toEqual({ kind: 'inactive' });
    expect(unprepared.read((statements) => statements.all('SELECT name FROM sqlite_schema'))).toEqual([]);

    for (const mode of [undefined, 'database'] as const) {
      const dir = stateDir();
      const handle = makeDatabase(dir, mode);
      writeFileSync(attemptsFile(dir), '[]');
      const { adapter, signals } = watched(dir);

      await adapter.saveAttempt(record('a-1'));

      expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'inactive' });
      expect(await rows(handle)).toEqual([]);
      expect(inFile(dir).map((item) => item.id)).toEqual(['a-1']);
      expect(signals).toEqual(['a-1']);
      expect(adapter.shadowFailures).toBe(0);
      expect(existsSync(errorFile(dir))).toBe(false);
    }
  });

  it('keeps the file save and counts the failure when the database is damaged or locked', async () => {
    const cases: readonly { reason: string; prepare: (dir: string) => () => void }[] = [
      {
        reason: 'file-damaged',
        prepare: (dir) => {
          writeFileSync(databaseFile(dir), 'not a database '.repeat(100), { mode: 0o600 });
          return () => {};
        },
      },
      {
        reason: 'file-permissions',
        prepare: (dir) => {
          makeDatabase(dir, 'shadow');
          chmodSync(databaseFile(dir), 0o644);
          return () => {};
        },
      },
      {
        reason: 'file-not-regular',
        prepare: (dir) => {
          makeDatabase(dir, 'shadow');
          renameSync(databaseFile(dir), join(dir, 'elsewhere.db'));
          symlinkSync(join(dir, 'elsewhere.db'), databaseFile(dir));
          return () => {};
        },
      },
      {
        reason: 'busy',
        prepare: (dir) => {
          makeDatabase(dir, 'shadow');
          const holder = new DatabaseSync(databaseFile(dir));
          holder.exec('BEGIN IMMEDIATE');
          return () => holder.close();
        },
      },
      {
        reason: 'sqlite-missing',
        prepare: (dir) => {
          makeDatabase(dir, 'shadow');
          sqliteModule.missing = true;
          return () => {
            sqliteModule.missing = false;
          };
        },
      },
    ];

    for (const { reason, prepare } of cases) {
      const dir = stateDir();
      const release = prepare(dir);
      const { adapter, signals } = watched(dir);
      sqliteModule.budgets.length = 0;

      await adapter.saveAttempt(record('a-1'));

      // One connection at most, and it waits a quarter of a second for a lock where the default is 10 s.
      expect([[], [250]], reason).toContainEqual(sqliteModule.budgets);
      if (reason === 'busy') expect(sqliteModule.budgets).toEqual([250]);
      release();
      expect(inFile(dir).map((item) => item.id)).toEqual(['a-1']);
      expect(signals).toEqual(['a-1']);
      expect(adapter.shadowFailures).toBe(1);
      expect(logged(dir).map((line) => line['reason'])).toEqual([reason]);
    }
  });

  it('opens again after a failed open and after the database file was replaced', async () => {
    const dir = stateDir();
    const first = makeDatabase(dir, 'shadow');
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    chmodSync(databaseFile(dir), 0o644);
    await adapter.saveAttempt(record('a-1'));
    chmodSync(databaseFile(dir), 0o600);
    await adapter.saveAttempt(record('a-2'));
    expect((await rows(first)).map((item) => item.id)).toEqual(['a-2']);

    const other = stateDir();
    makeDatabase(other, 'shadow');
    handles.pop()?.close();
    copyFileSync(databaseFile(other), join(dir, 'next.db'));
    chmodSync(join(dir, 'next.db'), 0o600);
    handles.splice(handles.indexOf(first), 1);
    first.close();
    for (const suffix of ['-wal', '-shm']) rmSync(`${databaseFile(dir)}${suffix}`, { force: true });
    renameSync(join(dir, 'next.db'), databaseFile(dir));

    await adapter.saveAttempt(record('a-3'));

    const replaced = openStateDatabase({ filePath: databaseFile(dir), create: false });
    handles.push(replaced);
    expect((await rows(replaced)).map((item) => item.id)).toEqual(['a-3']);
    expect(adapter.shadowFailures).toBe(1);
  });

  it('writes no row for a save that the file refuses', async () => {
    const dir = stateDir();
    const handle = makeDatabase(dir, 'shadow');
    writeFileSync(attemptsFile(dir), JSON.stringify([record('a-1')]));
    const { adapter, signals } = watched(dir);

    await expect(adapter.saveAttempt(record('a-1'))).rejects.toThrow(/revision/i);
    await expect(adapter.saveAttempt(record('a-1', { revision: 1, baseCommit: 'def' }))).rejects.toThrow(/identity/i);

    expect(await rows(handle)).toEqual([]);
    expect(signals).toEqual([]);
    expect(adapter.shadowFailures).toBe(0);
  });

  it('keeps the save and the failed result when the error line cannot be appended', async () => {
    const dir = stateDir();
    writeFileSync(databaseFile(dir), 'not a database '.repeat(100), { mode: 0o600 });
    mkdirSync(errorFile(dir));
    const { adapter, signals } = watched(dir);

    await adapter.saveAttempt(record('a-1'));

    expect(inFile(dir).map((item) => item.id)).toEqual(['a-1']);
    expect(signals).toEqual(['a-1']);
    expect(adapter.shadowFailures).toBe(1);
    expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'failed', reason: 'file-damaged' });
    expect(readdirSync(errorFile(dir))).toEqual([]);
  });

  it('reports an error that is no named refusal as unknown, without its message', () => {
    const dir = stateDir();
    makeDatabase(dir, 'shadow');
    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'written' });
    // The kept handle does not look at the schema again, so the write itself fails inside SQLite.
    const other = new DatabaseSync(databaseFile(dir));
    other.exec('DROP TABLE attempt');
    other.close();

    expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'failed', reason: 'unknown' });

    expect(logged(dir).map((line) => line['reason'])).toEqual(['unknown']);
    expect(readFileSync(errorFile(dir), 'utf8')).not.toMatch(/no such table|work-execution/);
  });

  it('opens the database once for saves to the same file', () => {
    const dir = stateDir();
    makeDatabase(dir, 'shadow');
    sqliteModule.loads = 0;

    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'written' });
    expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'written' });

    expect(sqliteModule.loads).toBe(1);
  });

  it('logs only time, id and reason code and stops at the size limit', () => {
    const dir = stateDir();
    writeFileSync(databaseFile(dir), 'not a database '.repeat(100), { mode: 0o600 });

    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'failed', reason: 'file-damaged' });

    const [line] = logged(dir);
    expect(Object.keys(line!)).toEqual(['time', 'attemptId', 'reason']);
    expect(line).toMatchObject({ attemptId: 'a-1', reason: 'file-damaged' });
    expect(new Date(line!['time'] as string).toISOString()).toBe(line!['time']);

    writeFileSync(errorFile(dir), 'x'.repeat(SHADOW_ERROR_FILE_MAX_BYTES));
    expect(writeAttemptShadow(dir, record('a-2')).kind).toBe('failed');
    expect(readFileSync(errorFile(dir)).length).toBe(SHADOW_ERROR_FILE_MAX_BYTES);
  });

  it('closes the error file descriptor after writing to it', () => {
    const dir = stateDir();
    writeFileSync(databaseFile(dir), 'not a database '.repeat(100), { mode: 0o600 });
    fileCalls.opened.length = 0;
    fileCalls.written.length = 0;
    fileCalls.closed.length = 0;

    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'failed', reason: 'file-damaged' });

    const opened = fileCalls.opened.find((entry) => entry.append);
    expect(opened).toBeDefined();
    const writes = fileCalls.written.filter((entry) => entry.fd === opened!.fd);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.bytes).toBeGreaterThan(0);
    expect(writes[0]!.text).toContain('"attemptId":"a-1"');
    // The descriptor of the append-only error file is closed, and after the line is written.
    const closedAt = fileCalls.closed.lastIndexOf(opened!.fd);
    expect(closedAt).toBeGreaterThan(fileCalls.written.indexOf(writes[0]!));
    expect(logged(dir)).toMatchObject([{ attemptId: 'a-1', reason: 'file-damaged' }]);
  });

  it('closes the earlier database handle when the file is replaced', async () => {
    const dir = stateDir();
    makeDatabase(dir, 'shadow');
    handles.pop()?.close();
    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'written' });

    const other = stateDir();
    makeDatabase(other, 'shadow');
    handles.pop()?.close();
    copyFileSync(databaseFile(other), join(dir, 'next.db'));
    chmodSync(join(dir, 'next.db'), 0o600);
    for (const suffix of ['-wal', '-shm']) rmSync(`${databaseFile(dir)}${suffix}`, { force: true });
    renameSync(join(dir, 'next.db'), databaseFile(dir));

    expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'written' });

    const replaced = openStateDatabase({ filePath: databaseFile(dir), create: false });
    handles.push(replaced);
    expect((await rows(replaced)).map((item) => item.id)).toEqual(['a-2']);

    // The replaced file is unlinked, so any descriptor still naming it belongs to the
    // handle `handleFor` was meant to release.
    const descriptors: string[] = [];
    for (const entry of readdirSync('/proc/self/fd')) {
      try {
        descriptors.push(readlinkSync(join('/proc/self/fd', entry)));
      } catch {
        // The descriptor disappeared between the listing and the link read.
      }
    }
    const kept = descriptors.filter((link) => link.includes(dir) && link.includes('work-execution.db'));
    expect(kept).toContain(databaseFile(dir));
    expect(kept.filter((link) => link.includes('(deleted)'))).toEqual([]);
  });
  it('bounds cached shadow handles at the cache limit and closes evicted handles', () => {
    clearShadowHandles();
    const many = Array.from({ length: SHADOW_HANDLE_CACHE_LIMIT + 2 }, shadowDir);

    for (const dir of many) {
      expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'written' });
      expect(shadowHandleCacheSize()).toBeLessThanOrEqual(SHADOW_HANDLE_CACHE_LIMIT);
    }

    expect(shadowHandleCacheSize()).toBe(SHADOW_HANDLE_CACHE_LIMIT);
    expect(many.map(holdsOpen)).toEqual(many.map((_dir, index) => index >= 2));

    sqliteModule.loads = 0;
    expect(writeAttemptShadow(many[0]!, record('a-2'))).toEqual({ kind: 'written' });
    expect(sqliteModule.loads).toBe(1);
    expect(shadowHandleCacheSize()).toBe(SHADOW_HANDLE_CACHE_LIMIT);
  });

  it('refreshes recency on cache hit so the least-recently-used handle is evicted', () => {
    clearShadowHandles();
    const full = Array.from({ length: SHADOW_HANDLE_CACHE_LIMIT }, shadowDir);
    for (const dir of full) writeAttemptShadow(dir, record('a-1'));
    const [oldest, next] = [full[0]!, full[1]!];

    expect(writeAttemptShadow(oldest, record('a-2'))).toEqual({ kind: 'written' });
    expect(writeAttemptShadow(shadowDir(), record('a-1'))).toEqual({ kind: 'written' });

    expect([holdsOpen(oldest), holdsOpen(next)]).toEqual([true, false]);
    sqliteModule.loads = 0;
    expect(writeAttemptShadow(oldest, record('a-3'))).toEqual({ kind: 'written' });
    expect(sqliteModule.loads).toBe(0);
    expect(writeAttemptShadow(next, record('a-2'))).toEqual({ kind: 'written' });
    expect(sqliteModule.loads).toBe(1);
  });

  it('evicts the cached handle and returns failed when writing a shadow row throws', () => {
    clearShadowHandles();
    const dir = shadowDir();
    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'written' });
    expect(shadowHandleCacheSize()).toBe(1);
    const other = new DatabaseSync(databaseFile(dir));
    other.exec('DROP TABLE attempt');
    other.close();

    expect(writeAttemptShadow(dir, record('a-2'))).toEqual({ kind: 'failed', reason: 'unknown' });

    expect(shadowHandleCacheSize()).toBe(0);
    expect(holdsOpen(dir)).toBe(false);
    expect(logged(dir)).toMatchObject([{ attemptId: 'a-2', reason: 'unknown' }]);
  });

  it('closes the database handle it opens for a version-0 file and does not keep', () => {
    clearShadowHandles();
    const dir = stateDir();
    emptyFile(databaseFile(dir));
    const bare = new DatabaseSync(databaseFile(dir));
    bare.exec('PRAGMA journal_mode = WAL');
    bare.close();
    expect(holdsOpen(dir)).toBe(false);

    expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'inactive' });

    expect(holdsOpen(dir)).toBe(false);
    expect(shadowHandleCacheSize()).toBe(0);
  });

  it('leaves missing, empty, and version-0 database files out of the handle cache', () => {
    clearShadowHandles();
    const missing = stateDir();
    const empty = stateDir();
    emptyFile(databaseFile(empty));
    const unprepared = stateDir();
    emptyFile(databaseFile(unprepared));
    // Gives the file a header while its schema version stays 0.
    const bare = new DatabaseSync(databaseFile(unprepared));
    bare.exec('PRAGMA journal_mode = WAL');
    bare.close();
    expect(readFileSync(databaseFile(unprepared)).length).toBeGreaterThan(0);

    for (const dir of [missing, empty, unprepared]) {
      expect(writeAttemptShadow(dir, record('a-1'))).toEqual({ kind: 'inactive' });
      expect(shadowHandleCacheSize()).toBe(0);
    }
  });
});
