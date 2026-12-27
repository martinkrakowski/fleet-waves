import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { ATTEMPT_STORE_MAX_BYTES, AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../adapters/ConductorDriverLeaseAdapter.adapter.js';
import { startAttemptShadow } from '../attempt-migration.js';
import { rollbackAttemptStoreToFile, type RollbackAttemptStoreOptions } from '../attempt-rollback.js';
import { switchAttemptStoreToDatabase } from '../attempt-switch.js';
import { loadNodeSqlite } from '../node-sqlite.js';
import type * as AttemptRows from '../sqlite-attempt-rows.js';
import { openStateDatabase, type StateStatements } from '../state-database.js';
import { formatStoreMarker } from '../store-marker.js';

const exportedWith = vi.hoisted((): { statements: unknown } => ({ statements: undefined }));

vi.mock('../sqlite-attempt-rows.js', async (importOriginal) => {
  const actual = await importOriginal<typeof AttemptRows>();
  return {
    ...actual,
    readAllAttemptRows: (...args: Parameters<typeof actual.readAllAttemptRows>) => {
      exportedWith.statements = args[0];
      return actual.readAllAttemptRows(...args);
    },
  };
});

const NOW = '2026-02-01T00:00:00.000Z';
const LATER = '2026-02-02T00:00:00.000Z';
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-rollback-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => join(dir, 'attempts.json');
const databaseFile = (dir: string): string => join(dir, 'work-execution.db');
const leaseFile = (dir: string): string => join(dir, 'conductor-driver-lease.json');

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

function withDatabase<T>(dir: string, work: (statements: StateStatements) => T): T {
  const handle = openStateDatabase({ filePath: databaseFile(dir), create: false });
  try {
    return handle.write(work);
  } finally {
    handle.close();
  }
}

interface Row {
  readonly mode: string;
  readonly generation: string;
  readonly changed_at: string;
}

const storeRow = (dir: string): Row =>
  withDatabase(dir, (statements) =>
    statements.get('SELECT mode, generation, changed_at FROM store_state WHERE store = ?', 'attempts'),
  ) as Row;

async function switchedDir(ids: readonly string[] = ['a-1', 'a-2']): Promise<string> {
  const dir = emptyDir();
  const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
  for (const id of ids) await adapter.saveAttempt(record(id));
  expect(await startAttemptShadow(dir)).toEqual({ ok: true, records: ids.length });
  expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toMatchObject({ ok: true });
  return dir;
}

const listed = async (dir: string): Promise<string[]> =>
  (await new AttemptRepositoryAdapter({ stateDir: dir }).listAllAttempts()).map((entry) => entry.id).sort();

const fileIds = (dir: string): string[] =>
  (JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as AttemptRecord[]).map((entry) => entry.id).sort();

function writeLease(dir: string, leaseUntilIso: string, over: Record<string, unknown> = {}): void {
  writeFileSync(leaseFile(dir), JSON.stringify([{ version: 1, holderId: 'driver', fence: 1, leaseUntilIso, ...over }]));
  chmodSync(leaseFile(dir), 0o600);
}

function snapshot(dir: string): unknown {
  return { file: readFileSync(attemptsFile(dir)).toString('base64'), row: storeRow(dir) };
}

/** Rolls back, expects the reason, and expects the file and the store row to be untouched. */
async function expectRefusal(
  dir: string,
  reason: string,
  nowIso: string = LATER,
  options: Partial<RollbackAttemptStoreOptions> = {},
): Promise<void> {
  const before = snapshot(dir);
  expect(await rollbackAttemptStoreToFile(dir, { nowIso, ...options })).toEqual({ ok: false, reason });
  expect(snapshot(dir)).toEqual(before);
}

describe('rollbackAttemptStoreToFile', () => {
  it('rolls back a switched attempts store to attempts.json including writes made in database mode', async () => {
    const dir = await switchedDir();
    const database = new AttemptRepositoryAdapter({ stateDir: dir });
    await database.saveAttempt(record('a-3'));
    await database.saveAttempt(record('a-1', { revision: 1, updatedAtIso: NOW }));
    const saved = await database.listAllAttempts();
    const { generation } = storeRow(dir);

    expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER })).toEqual({ ok: true, records: 3 });

    const written = JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as { schemaVersion?: number }[];
    expect(written.map((entry) => entry.schemaVersion)).toEqual([1, 1, 1]);
    expect(storeRow(dir)).toEqual({ mode: 'shadow', generation, changed_at: LATER });
    const file = new AttemptRepositoryAdapter({ stateDir: dir });
    expect(await file.listAllAttempts()).toMatchObject(saved);
    await file.saveAttempt(record('a-4'));
    expect(fileIds(dir)).toEqual(['a-1', 'a-2', 'a-3', 'a-4']);
  });

  it('refuses rollback while the conductor driver lease is live or unreadable', async () => {
    const dir = await switchedDir();
    writeLease(dir, '2026-03-01T00:00:00.000Z');
    await expectRefusal(dir, 'driver-live');
    writeLease(dir, '2026-01-15T00:00:00.000Z');
    await expectRefusal(dir, 'driver-live', 'not a time');

    for (const text of ['{', '[null]', '{"0":1,"length":1}']) {
      writeFileSync(leaseFile(dir), text);
      await expectRefusal(dir, 'lease-unreadable');
    }
    for (const over of [{ extra: true }, { fence: '1' }, { constructor: 1 }]) {
      writeLease(dir, '2026-01-15T00:00:00.000Z', over);
      await expectRefusal(dir, 'lease-unreadable');
    }

    // A driver that takes the lease after the first look is seen again under the lock.
    writeLease(dir, '2026-01-15T00:00:00.000Z');
    const read = ConductorDriverLeaseAdapter.prototype.read;
    vi.spyOn(ConductorDriverLeaseAdapter.prototype, 'read').mockImplementationOnce(async function (
      this: ConductorDriverLeaseAdapter,
    ) {
      const lease = await read.call(this);
      writeLease(dir, '2026-03-01T00:00:00.000Z');
      return lease;
    });
    await expectRefusal(dir, 'driver-live');
  });

  it('refuses rollback at a malformed time, whether the lease is absent, lapsed or held by the named holder', async () => {
    const dir = await switchedDir();
    const named = { heldByHolderId: 'release-rollback' };
    await expectRefusal(dir, 'driver-live', 'not a time');
    await expectRefusal(dir, 'driver-live', 'not a time', named);
    for (const leaseUntilIso of ['2026-01-15T00:00:00.000Z', '2026-03-01T00:00:00.000Z']) {
      writeLease(dir, leaseUntilIso, { holderId: 'release-rollback' });
      await expectRefusal(dir, 'driver-live', 'not a time', named);
    }
  });

  it('rollback accepts a live lease held by the named holder', async () => {
    const dir = await switchedDir();
    const { generation } = storeRow(dir);
    writeLease(dir, '2026-03-01T00:00:00.000Z', { holderId: 'release-rollback' });
    const lease = readFileSync(leaseFile(dir));

    expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER, heldByHolderId: 'release-rollback' })).toEqual({
      ok: true,
      records: 2,
    });
    expect(storeRow(dir)).toEqual({ mode: 'shadow', generation, changed_at: LATER });
    expect(fileIds(dir)).toEqual(['a-1', 'a-2']);
    expect(readFileSync(leaseFile(dir))).toEqual(lease);
  });

  it('rollback still refuses a lease held by someone else', async () => {
    const dir = await switchedDir();
    const live = '2026-03-01T00:00:00.000Z';
    writeLease(dir, live, { holderId: 'release-rollback' });
    // Only the exact holder id counts: no prefix, longer id, other case or empty name.
    for (const heldByHolderId of ['someone-else', 'release', 'release-rollback-2', 'Release-Rollback', '']) {
      await expectRefusal(dir, 'driver-live', LATER, { heldByHolderId });
    }

    // Someone else who takes the lease after the first look is seen again under the lock.
    const read = ConductorDriverLeaseAdapter.prototype.read;
    vi.spyOn(ConductorDriverLeaseAdapter.prototype, 'read').mockImplementationOnce(async function (
      this: ConductorDriverLeaseAdapter,
    ) {
      const lease = await read.call(this);
      writeLease(dir, live, { holderId: 'someone-else', fence: 2 });
      return lease;
    });
    await expectRefusal(dir, 'driver-live', LATER, { heldByHolderId: 'release-rollback' });
  });

  it('rollback refuses an unreadable lease even for a named holder', async () => {
    const dir = await switchedDir();
    const named = { heldByHolderId: 'release-rollback' };
    for (const text of ['{', '[null]', '{"0":1,"length":1}']) {
      writeFileSync(leaseFile(dir), text);
      await expectRefusal(dir, 'lease-unreadable', LATER, named);
    }
    // A lease that names the holder but does not decode is unreadable, not held.
    writeLease(dir, '2026-03-01T00:00:00.000Z', { holderId: 'release-rollback', extra: true });
    await expectRefusal(dir, 'lease-unreadable', LATER, named);
  });

  it('refuses rollback when marker generation differs or store is not switched', async () => {
    const absent = join(emptyDir(), 'absent');
    expect(await rollbackAttemptStoreToFile(absent)).toEqual({ ok: false, reason: 'not-switched' });
    expect(existsSync(absent)).toBe(false);

    const dir = await switchedDir();
    const marker = readFileSync(attemptsFile(dir));
    const entry = (JSON.parse(marker.toString('utf8')) as Record<string, unknown>[])[0]!;
    const body = JSON.stringify(entry).slice(1);
    const texts = [
      '[]',
      '{',
      '[null]',
      JSON.stringify([record('a-1')]),
      JSON.stringify([{ ...entry, extra: 1 }]),
      JSON.stringify([{ ...entry, generation: null }]),
      `[{"__proto__":{},${body}]`,
      `{"0":${JSON.stringify(entry)},"length":1}`,
      marker.toString('utf8') + ' '.repeat(512),
    ];
    for (const text of texts) {
      writeFileSync(attemptsFile(dir), text);
      await expectRefusal(dir, 'not-switched');
    }

    writeFileSync(attemptsFile(dir), formatStoreMarker('attempts', 'b'.repeat(32)));
    await expectRefusal(dir, 'generation-differs');
    writeFileSync(attemptsFile(dir), marker);
    withDatabase(dir, (statements) => statements.run("UPDATE store_state SET mode = 'shadow', generation = 'x'"));
    await expectRefusal(dir, 'generation-differs');

    const raw = new (loadNodeSqlite()!.DatabaseSync)(databaseFile(dir));
    raw.exec("PRAGMA ignore_check_constraints = ON; UPDATE store_state SET mode = 'other'");
    raw.close();
    await expectRefusal(dir, 'not-switched');
    withDatabase(dir, (statements) => statements.run('DELETE FROM store_state'));
    await expectRefusal(dir, 'not-switched');
  });

  it('refuses rollback on missing database or unreadable attempt row without overwriting the marker', async () => {
    const valid = JSON.stringify({ ...record('a-1'), schemaVersion: 1 }).slice(1);
    const reserved = ['__proto__', 'constructor', 'prototype'].map((key) => `{"${key}":{},${valid}`);
    for (const body of ['{', 'null', '{"id":"a-1"}', `{"schemaVersion":99,${valid.slice(0, -1)},"schemaVersion":99}`, ...reserved]) {
      const damaged = await switchedDir(['a-1']);
      withDatabase(damaged, (statements) => statements.run('UPDATE attempt SET body = ?', body));
      await expectRefusal(damaged, 'row-unreadable');
    }

    const dir = await switchedDir();
    const marker = readFileSync(attemptsFile(dir));
    const refuses = async (reason: string): Promise<void> => {
      expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER })).toEqual({ ok: false, reason });
      expect(readFileSync(attemptsFile(dir))).toEqual(marker);
    };
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${databaseFile(dir)}${suffix}`, { force: true });
    await refuses('database-missing');
    expect(existsSync(databaseFile(dir))).toBe(false);
    writeFileSync(databaseFile(dir), '', { mode: 0o600 });
    await refuses('database-empty');
    expect(statSync(databaseFile(dir)).size).toBe(0);
    const raw = new (loadNodeSqlite()!.DatabaseSync)(databaseFile(dir));
    raw.exec('CREATE TABLE other (id TEXT)');
    raw.close();
    chmodSync(databaseFile(dir), 0o600);
    await refuses('database-empty');
    // Many databases are built here; a loaded host takes longer than the default limit.
  }, 30_000);

  it('refuses rollback when exported attempts.json exceeds maxBytes or options are invalid', async () => {
    const dir = await switchedDir();
    const before = snapshot(dir);
    for (const maxBytes of [0, -1, 1.5, Number.NaN, ATTEMPT_STORE_MAX_BYTES + 1]) {
      expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER, maxBytes })).toEqual({
        ok: false,
        reason: 'invalid-options',
      });
      expect(snapshot(dir)).toEqual(before);
    }
    expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER, maxBytes: 10 })).toEqual({
      ok: false,
      reason: 'file-too-large',
    });
    expect(snapshot(dir)).toEqual(before);

    const twin = await switchedDir();
    expect(await rollbackAttemptStoreToFile(twin)).toEqual({ ok: true, records: 2 });
    const size = statSync(attemptsFile(twin)).size;
    expect(await rollbackAttemptStoreToFile(dir, { maxBytes: size - 1 })).toEqual({ ok: false, reason: 'file-too-large' });
    expect(await rollbackAttemptStoreToFile(dir, { maxBytes: size })).toEqual({ ok: true, records: 2 });
  });

  it('rolls store_state back to database and returns file-write-failed when writing attempts.json fails', async () => {
    const dir = await switchedDir();
    const before = storeRow(dir);
    let during: unknown;
    const result = await rollbackAttemptStoreToFile(dir, {
      nowIso: LATER,
      afterDatabaseUpdate: () => {
        during = storeRow(dir);
        rmSync(attemptsFile(dir));
        mkdirSync(attemptsFile(dir));
      },
    });
    expect(during).toEqual({ mode: 'shadow', generation: before.generation, changed_at: LATER });
    expect(result).toEqual({ ok: false, reason: 'file-write-failed' });
    expect(storeRow(dir)).toEqual(before);
  });

  it('reports success when the write fails after attempts.json is in place', async () => {
    const dir = await switchedDir();
    const open = fs.open;
    let failed = 0;
    const result = await rollbackAttemptStoreToFile(dir, {
      nowIso: LATER,
      afterDatabaseUpdate: () => {
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
          if (file !== dir) return open(file, flags, mode);
          failed += 1;
          throw new Error('directory sync failed');
        });
      },
    });
    vi.restoreAllMocks();

    expect(failed).toBe(1);
    expect(result).toEqual({ ok: true, records: 2 });
    expect(storeRow(dir).mode).toBe('shadow');
    expect(fileIds(dir)).toEqual(['a-1', 'a-2']);
  });

  it('holds the lock of attempts.json during the export and releases it on every exit', async () => {
    const lockFile = (dir: string): string => join(dir, 'attempts.json.lock');
    const rollsBack = async (dir: string, expected: object, options: RollbackAttemptStoreOptions = {}) => {
      expect(await rollbackAttemptStoreToFile(dir, { nowIso: LATER, ...options })).toEqual(expected);
      expect(existsSync(lockFile(dir))).toBe(false);
    };
    const refused = (reason: string): object => ({ ok: false, reason });

    const dir = await switchedDir();
    const held: boolean[] = [];
    const look = (): void => {
      held.push(existsSync(lockFile(dir)));
    };
    const crash = (): never => {
      look();
      throw new Error('crash');
    };
    const marker = readFileSync(attemptsFile(dir));
    await rollsBack(dir, refused('failed'), { beforeDatabaseCommit: crash });
    await rollsBack(dir, refused('file-too-large'), { maxBytes: 10 });
    writeFileSync(attemptsFile(dir), formatStoreMarker('attempts', 'b'.repeat(32)));
    await rollsBack(dir, refused('generation-differs'));
    writeFileSync(attemptsFile(dir), '[]');
    await rollsBack(dir, refused('not-switched'));
    writeFileSync(attemptsFile(dir), marker);
    await rollsBack(dir, refused('file-write-failed'), {
      afterDatabaseUpdate: () => {
        rmSync(attemptsFile(dir));
        mkdirSync(attemptsFile(dir));
      },
    });
    rmSync(attemptsFile(dir), { recursive: true });
    writeFileSync(attemptsFile(dir), marker);
    await rollsBack(dir, { ok: true, records: 2 }, { beforeDatabaseCommit: look, afterDatabaseUpdate: look });
    expect(held).toEqual([true, true, true]);

    const read = ConductorDriverLeaseAdapter.prototype.read;
    const late = await switchedDir();
    vi.spyOn(ConductorDriverLeaseAdapter.prototype, 'read').mockImplementationOnce(async function (
      this: ConductorDriverLeaseAdapter,
    ) {
      const lease = await read.call(this);
      writeLease(late, '2026-03-01T00:00:00.000Z');
      return lease;
    });
    await rollsBack(late, refused('driver-live'));

    const unreadable = await switchedDir();
    withDatabase(unreadable, (statements) => statements.run("UPDATE attempt SET body = '{'"));
    await rollsBack(unreadable, refused('row-unreadable'));

    const gone = await switchedDir();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${databaseFile(gone)}${suffix}`, { force: true });
    await rollsBack(gone, refused('database-missing'));
    writeFileSync(databaseFile(gone), '', { mode: 0o600 });
    await rollsBack(gone, refused('database-empty'));
  }, 30_000);

  it('returns file-write-failed when the new file cannot be created and the older file stays', async () => {
    const dir = await switchedDir();
    const marker = readFileSync(attemptsFile(dir));
    const open = fs.open;
    let failed = 0;
    const result = await rollbackAttemptStoreToFile(dir, {
      nowIso: LATER,
      afterDatabaseUpdate: () => {
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
          if (!String(file).endsWith('.tmp')) return open(file, flags, mode);
          failed += 1;
          throw new Error('no space');
        });
      },
    });
    vi.restoreAllMocks();

    expect(failed).toBe(1);
    expect(result).toEqual({ ok: false, reason: 'file-write-failed' });
    expect(readFileSync(attemptsFile(dir))).toEqual(marker);
    expect(storeRow(dir).mode).toBe('database');
  });

  it('returns file-write-failed and stays in shadow when a written file does not read back', async () => {
    const dir = await switchedDir();
    const rename = fs.rename;
    let after = false;
    const result = await rollbackAttemptStoreToFile(dir, {
      nowIso: LATER,
      afterDatabaseUpdate: () => {
        vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          await rename(from, to);
          writeFileSync(attemptsFile(dir), '[]');
        });
      },
      afterFileWrite: () => {
        after = true;
      },
    });
    vi.restoreAllMocks();

    expect(result).toEqual({ ok: false, reason: 'file-write-failed' });
    expect(after).toBe(false);
    expect(storeRow(dir).mode).toBe('shadow');
  });

  it('resumes on a rerun after a crash at each step', async () => {
    const crash = (): never => {
      throw new Error('crash');
    };
    const failed = { ok: false, reason: 'failed' };

    // Before the commit: the export and the mode change are one transaction, which holds the write lock.
    const early = await switchedDir();
    const switched = snapshot(early);
    let otherWrite: unknown;
    const first = await rollbackAttemptStoreToFile(early, {
      nowIso: LATER,
      beforeDatabaseCommit: () => {
        // Throws `transaction-ended` if the rows were read in an earlier transaction.
        (exportedWith.statements as StateStatements).get('SELECT 1');
        const other = openStateDatabase({ filePath: databaseFile(early), create: false, busyTimeoutMs: 0 });
        try {
          other.write((statements) => statements.run('DELETE FROM attempt'));
          otherWrite = 'written';
        } catch (error) {
          otherWrite = (error as { reason?: unknown }).reason;
        } finally {
          other.close();
        }
        crash();
      },
    });
    expect(otherWrite).toBe('busy');
    expect(first).toEqual(failed);
    expect(snapshot(early)).toEqual(switched);
    expect(await rollbackAttemptStoreToFile(early, { nowIso: LATER })).toEqual({ ok: true, records: 2 });
    expect(await listed(early)).toEqual(['a-1', 'a-2']);

    // Between the commit and the write of the file: nothing can read or save until the rerun.
    const middle = await switchedDir();
    const marker = readFileSync(attemptsFile(middle));
    const { generation } = storeRow(middle);
    expect(await rollbackAttemptStoreToFile(middle, { nowIso: LATER, afterDatabaseUpdate: crash })).toEqual(failed);
    expect(readFileSync(attemptsFile(middle))).toEqual(marker);
    expect(storeRow(middle)).toEqual({ mode: 'shadow', generation, changed_at: LATER });
    await expect(listed(middle)).rejects.toMatchObject({ reason: 'not-switched' });
    // A second interruption at the same place changes nothing either.
    expect(await rollbackAttemptStoreToFile(middle, { nowIso: LATER, afterDatabaseUpdate: crash })).toEqual(failed);
    expect(await rollbackAttemptStoreToFile(middle, { nowIso: LATER })).toEqual({ ok: true, records: 2 });
    expect(await listed(middle)).toEqual(['a-1', 'a-2']);

    // A resumed rollback whose write fails returns the store to database mode, which works.
    const retried = await switchedDir();
    await rollbackAttemptStoreToFile(retried, { nowIso: LATER, afterDatabaseUpdate: crash });
    const kept = readFileSync(attemptsFile(retried));
    const open = fs.open;
    const unwritable = await rollbackAttemptStoreToFile(retried, {
      nowIso: LATER,
      afterDatabaseUpdate: () => {
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
          if (String(file).startsWith(attemptsFile(retried))) throw new Error('no space');
          return open(file, flags, mode);
        });
      },
    });
    vi.restoreAllMocks();
    expect(unwritable).toEqual({ ok: false, reason: 'file-write-failed' });
    expect(readFileSync(attemptsFile(retried))).toEqual(kept);
    expect(storeRow(retried).mode).toBe('database');
    expect(await listed(retried)).toEqual(['a-1', 'a-2']);

    // After the write of the file: the rollback is complete.
    const late = await switchedDir();
    expect(await rollbackAttemptStoreToFile(late, { nowIso: LATER, afterFileWrite: crash })).toEqual(failed);
    await expectRefusal(late, 'not-switched');
    await new AttemptRepositoryAdapter({ stateDir: late }).saveAttempt(record('a-3'));
    expect(await listed(late)).toEqual(['a-1', 'a-2', 'a-3']);
  }, 30_000);
});
