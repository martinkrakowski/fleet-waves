import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { ATTEMPT_STORE_MAX_BYTES, AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../adapters/ConductorDriverLeaseAdapter.adapter.js';
import { compareAttemptStores, startAttemptShadow } from '../attempt-migration.js';
import { SHADOW_ERROR_FILE_MAX_BYTES, SHADOW_ERROR_FILE_NAME } from '../attempt-shadow-writer.js';
import { switchAttemptStoreToDatabase } from '../attempt-switch.js';
import { loadNodeSqlite } from '../node-sqlite.js';
import { openStateDatabase, type StateStatements } from '../state-database.js';
import { formatStoreMarker } from '../store-marker.js';

const NOW = '2026-02-01T00:00:00.000Z';
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-switch-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => join(dir, 'attempts.json');
const databaseFile = (dir: string): string => join(dir, 'work-execution.db');
const leaseFile = (dir: string): string => join(dir, 'conductor-driver-lease.json');
const quarantine = (dir: string): string => join(dir, 'quarantine');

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

async function shadowDir(ids: readonly string[] = ['a-1', 'a-2']): Promise<string> {
  const dir = emptyDir();
  const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
  for (const id of ids) await adapter.saveAttempt(record(id));
  expect(await startAttemptShadow(dir)).toEqual({ ok: true, records: ids.length });
  return dir;
}

function withDatabase<T>(dir: string, work: (statements: StateStatements) => T): T {
  const handle = openStateDatabase({ filePath: databaseFile(dir), create: false });
  try {
    return handle.write(work);
  } finally {
    handle.close();
  }
}

const storeRow = (dir: string): unknown =>
  withDatabase(dir, (statements) =>
    statements.get('SELECT mode, generation, changed_at FROM store_state WHERE store = ?', 'attempts'),
  );

const attemptRows = (dir: string): unknown[] =>
  withDatabase(dir, (statements) => statements.all('SELECT * FROM attempt ORDER BY id'));

function snapshot(dir: string): unknown {
  return { file: readFileSync(attemptsFile(dir)).toString('base64'), row: storeRow(dir), rows: attemptRows(dir) };
}

function writeLease(dir: string, leaseUntilIso: string, over: Record<string, unknown> = {}): void {
  writeFileSync(leaseFile(dir), JSON.stringify([{ version: 1, holderId: 'driver', fence: 1, leaseUntilIso, ...over }]));
  chmodSync(leaseFile(dir), 0o600);
}

/** Switches, expects the reason, and expects both stores and the quarantine folder to be untouched. */
async function expectRefusal(dir: string, reason: string, nowIso: string = NOW): Promise<void> {
  const before = snapshot(dir);
  expect(await switchAttemptStoreToDatabase(dir, { nowIso })).toEqual({ ok: false, reason });
  expect(snapshot(dir)).toEqual(before);
  expect(existsSync(quarantine(dir))).toBe(false);
}

describe('switchAttemptStoreToDatabase', () => {
  it('switches a verified shadow attempts store to database mode so AttemptRepositoryAdapter reads and writes SQLite', async () => {
    const dir = await shadowDir();
    writeLease(dir, '2026-01-15T00:00:00.000Z');
    const original = readFileSync(attemptsFile(dir));

    const result = await switchAttemptStoreToDatabase(dir, { nowIso: NOW });

    if (!result.ok) throw new Error(result.reason);
    expect(result.records).toBe(2);
    expect(result.generation).toMatch(/^[0-9a-f]{32}$/);
    expect(storeRow(dir)).toEqual({ mode: 'database', generation: result.generation, changed_at: NOW });
    expect(readFileSync(attemptsFile(dir))).toEqual(formatStoreMarker('attempts', result.generation));
    const backup = join(quarantine(dir), result.backupName as string);
    expect(readFileSync(backup)).toEqual(original);
    expect(statSync(backup).mode & 0o777).toBe(0o600);

    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    expect((await adapter.listAllAttempts()).map((entry) => entry.id).sort()).toEqual(['a-1', 'a-2']);
    await adapter.saveAttempt(record('a-3'));
    expect(attemptRows(dir)).toHaveLength(3);
    expect(readFileSync(attemptsFile(dir))).toEqual(formatStoreMarker('attempts', result.generation));
  });

  it('refuses to switch while the conductor driver lease is live or unreadable', async () => {
    const dir = await shadowDir();
    writeLease(dir, '2026-03-01T00:00:00.000Z');
    const names = readdirSync(dir).sort();
    await expectRefusal(dir, 'driver-live');
    expect(readdirSync(dir).sort()).toEqual(names);

    writeLease(dir, '2026-01-15T00:00:00.000Z');
    await expectRefusal(dir, 'driver-live', 'not a time');

    for (const text of ['{', '[null]', '{"0":1,"length":1}']) {
      writeFileSync(leaseFile(dir), text);
      await expectRefusal(dir, 'lease-unreadable');
      expect(readFileSync(leaseFile(dir), 'utf8')).toBe(text);
    }
    writeLease(dir, '2026-01-15T00:00:00.000Z', { extra: true });
    await expectRefusal(dir, 'lease-unreadable');
    writeLease(dir, '2026-01-15T00:00:00.000Z', { fence: '1' });
    await expectRefusal(dir, 'lease-unreadable');
  });

  it('refuses to switch when no shadow exists or attempts is already switched', async () => {
    const missingDir = join(emptyDir(), 'absent');
    expect(await switchAttemptStoreToDatabase(missingDir)).toEqual({ ok: false, reason: 'no-shadow' });
    expect(existsSync(missingDir)).toBe(false);

    const bare = emptyDir();
    expect(await switchAttemptStoreToDatabase(bare)).toEqual({ ok: false, reason: 'no-shadow' });
    expect(readdirSync(bare)).toEqual([]);
    writeFileSync(databaseFile(bare), '', { mode: 0o600 });
    expect(await switchAttemptStoreToDatabase(bare)).toEqual({ ok: false, reason: 'no-shadow' });
    expect(statSync(databaseFile(bare)).size).toBe(0);

    const rowless = await shadowDir();
    withDatabase(rowless, (statements) => statements.run('DELETE FROM store_state'));
    await expectRefusal(rowless, 'no-shadow');

    const marked = await shadowDir();
    writeFileSync(attemptsFile(marked), formatStoreMarker('attempts', 'a'.repeat(32)));
    await expectRefusal(marked, 'already-switched');
  });

  it('refuses to switch when the file and database differ or shadow errors exist', async () => {
    const changes: readonly ((records: AttemptRecord[]) => AttemptRecord[])[] = [
      (records) => [{ ...records[0]!, baseCommit: 'other' }, records[1]!],
      (records) => [records[0]!],
      (records) => [...records, record('a-9')],
    ];
    for (const change of changes) {
      const dir = await shadowDir();
      const records = JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as AttemptRecord[];
      writeFileSync(attemptsFile(dir), JSON.stringify(change(records)));
      await expectRefusal(dir, 'stores-differ');
    }

    const logs: readonly ((target: string) => void)[] = [
      (target) => writeFileSync(target, '{"attemptId":"a-1"}\n'),
      (target) => writeFileSync(target, '{"attemptId":"a-1"'),
      (target) => writeFileSync(target, 'x'.repeat(2 * SHADOW_ERROR_FILE_MAX_BYTES + 1)),
      (target) => mkdirSync(target),
    ];
    for (const make of logs) {
      const dir = await shadowDir();
      make(join(dir, SHADOW_ERROR_FILE_NAME));
      await expectRefusal(dir, 'shadow-errors-present');
    }
  });

  it('refuses malformed, oversized, array-like, unknown-version, and reserved-key store files', async () => {
    const valid = JSON.stringify(record('a-1')).slice(1);
    const marker = JSON.parse(formatStoreMarker('attempts', 'a'.repeat(32)).toString('utf8')) as object[];
    const cases: readonly (readonly [string, string])[] = [
      ['{', 'file-unreadable'],
      ['[null]', 'file-unreadable'],
      ['[{"id":"a-1"}]', 'file-unreadable'],
      ['[{"id":1,"workOrderId":"wo-1"}]', 'file-unreadable'],
      [`{"0":{${valid},"length":1}`, 'file-unreadable'],
      [`[{"__proto__":{},${valid}]`, 'file-unreadable'],
      [`[{"constructor":1,${valid}]`, 'file-unreadable'],
      [`[{"prototype":1,${valid}]`, 'file-unreadable'],
      [' '.repeat(ATTEMPT_STORE_MAX_BYTES + 1), 'file-unreadable'],
      [JSON.stringify([{ ...marker[0], extra: 1 }]), 'unknown-version'],
      [`[{"schemaVersion":99,${valid}]`, 'unknown-version'],
      [`[{${valid},{${valid}]`, 'duplicate-id'],
    ];
    const dir = await shadowDir(['a-1']);
    for (const [text, reason] of cases) {
      writeFileSync(attemptsFile(dir), text);
      await expectRefusal(dir, reason);
    }

    const linked = await shadowDir();
    const real = join(linked, 'real.json');
    writeFileSync(real, readFileSync(attemptsFile(linked)));
    rmSync(attemptsFile(linked));
    symlinkSync(real, attemptsFile(linked));
    await expectRefusal(linked, 'file-unreadable');

    const reserved = ['__proto__', 'constructor', 'prototype'].map((key) => `{"${key}":{},${valid}`);
    for (const body of ['{', 'null', '{"id":"a-1"}', ...reserved]) {
      const damaged = await shadowDir(['a-1']);
      withDatabase(damaged, (statements) => statements.run('UPDATE attempt SET body = ?', body));
      await expectRefusal(damaged, 'row-unreadable');
    }
    // Many databases are built here; a loaded host takes longer than the default limit.
  }, 30_000);

  it('refuses a row whose mode is not shadow before comparing or writing anything', async () => {
    const dir = await shadowDir();
    // The column constraint forbids such a row, so it is planted with the constraint switched off.
    const raw = new (loadNodeSqlite()!.DatabaseSync)(databaseFile(dir));
    raw.exec("PRAGMA ignore_check_constraints = ON; UPDATE store_state SET mode = 'other'");
    raw.close();
    writeFileSync(attemptsFile(dir), JSON.stringify([record('a-9')]));
    writeFileSync(join(dir, SHADOW_ERROR_FILE_NAME), 'x');
    await expectRefusal(dir, 'no-shadow');
  });

  it('refuses when the driver lease becomes live before the lock is held', async () => {
    const dir = await shadowDir();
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

  it('keeps database mode when the marker write fails after the marker is in place', async () => {
    const dir = await shadowDir();
    const open = fs.open;
    let failed = 0;
    const result = await switchAttemptStoreToDatabase(dir, {
      nowIso: NOW,
      afterDatabaseUpdate: () => {
        vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
          if (file !== dir) return open(file, flags, mode);
          failed += 1;
          throw new Error('directory sync failed');
        });
      },
    });
    vi.restoreAllMocks();

    if (!result.ok) throw new Error(result.reason);
    expect(failed).toBe(1);
    expect(storeRow(dir)).toEqual({ mode: 'database', generation: result.generation, changed_at: NOW });
    expect(readFileSync(attemptsFile(dir))).toEqual(formatStoreMarker('attempts', result.generation));
  });

  it('refuses to switch when the pre-switch copy cannot be kept', async () => {
    const dir = await shadowDir();
    const elsewhere = emptyDir();
    symlinkSync(elsewhere, quarantine(dir));
    const before = snapshot(dir);
    expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toEqual({ ok: false, reason: 'backup-failed' });
    expect(snapshot(dir)).toEqual(before);
    expect(readdirSync(elsewhere)).toEqual([]);

    rmSync(quarantine(dir));
    writeFileSync(quarantine(dir), '');
    expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toEqual({ ok: false, reason: 'backup-failed' });
    expect(snapshot(dir)).toEqual(before);
  });

  it('rolls store_state back to shadow and returns marker-write-failed when writing the marker fails', async () => {
    const dir = await shadowDir();
    const before = storeRow(dir);
    let during: unknown;
    const result = await switchAttemptStoreToDatabase(dir, {
      nowIso: NOW,
      afterDatabaseUpdate: () => {
        during = storeRow(dir);
        rmSync(attemptsFile(dir));
        mkdirSync(attemptsFile(dir));
      },
    });
    expect(during).toMatchObject({ mode: 'database', changed_at: NOW });
    expect(result).toEqual({ ok: false, reason: 'marker-write-failed' });
    expect(storeRow(dir)).toEqual(before);
  });
});

/** The state a crash leaves between the database update and the write of the marker. */
async function interruptedDir(): Promise<string> {
  const dir = await shadowDir();
  withDatabase(dir, (statements) => statements.run("UPDATE store_state SET mode = 'database'"));
  return dir;
}

const fileRecords = (dir: string): AttemptRecord[] =>
  JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as AttemptRecord[];

async function expectSwitched(dir: string, records: number): Promise<void> {
  const result = await switchAttemptStoreToDatabase(dir, { nowIso: NOW });
  if (!result.ok) throw new Error(result.reason);
  expect(result.records).toBe(records);
  expect(readFileSync(attemptsFile(dir))).toEqual(formatStoreMarker('attempts', result.generation));
  expect(storeRow(dir)).toEqual({ mode: 'database', generation: result.generation, changed_at: NOW });
}

describe('switchAttemptStoreToDatabase after an interrupted switch', () => {
  it('completes the switch when the file and the database are equal', async () => {
    await expectSwitched(await interruptedDir(), 2);
  });

  it('returns to shadow when the file moved on, and the shadow migration then lets it switch', async () => {
    const dir = await interruptedDir();
    const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
    await adapter.saveAttempt(record('a-1', { revision: 1, updatedAtIso: NOW }));
    await adapter.saveAttempt(record('a-3'));
    const file = readFileSync(attemptsFile(dir));

    expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toEqual({ ok: false, reason: 'stores-differ' });
    expect(storeRow(dir)).toMatchObject({ mode: 'shadow' });
    expect(readFileSync(attemptsFile(dir))).toEqual(file);
    expect(attemptRows(dir)).toHaveLength(2);

    expect(await startAttemptShadow(dir)).toEqual({ ok: true, records: 3 });
    await expectSwitched(dir, 3);
  });

  it('changes nothing when a row is missing from the file, newer than it, or differs at its revision', async () => {
    const changes: readonly ((records: AttemptRecord[]) => AttemptRecord[])[] = [
      (records) => [records[0]!],
      (records) => [{ ...records[0]!, baseCommit: 'other' }, records[1]!],
      (records) => [{ ...records[0]!, revision: 1 }],
    ];
    for (const change of changes) {
      const dir = await interruptedDir();
      writeFileSync(attemptsFile(dir), JSON.stringify(change(fileRecords(dir))));
      await expectRefusal(dir, 'interrupted-switch-ambiguous');
    }
  });

  it('refuses an old file restored over the marker after later saves', async () => {
    const dir = await shadowDir();
    const old = readFileSync(attemptsFile(dir));
    await expectSwitched(dir, 2);
    await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(record('a-1', { revision: 1 }));
    writeFileSync(attemptsFile(dir), old);
    const before = snapshot(dir);
    expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toEqual({
      ok: false,
      reason: 'interrupted-switch-ambiguous',
    });
    expect(snapshot(dir)).toEqual(before);
  });

  it('recovers when neither the marker nor the restore of shadow could be written', async () => {
    const dir = await shadowDir();
    const sql = (text: string): void => {
      const connection = new (loadNodeSqlite()!.DatabaseSync)(databaseFile(dir));
      try {
        connection.exec(text);
      } finally {
        connection.close();
      }
    };
    const failed = await switchAttemptStoreToDatabase(dir, {
      nowIso: NOW,
      afterDatabaseUpdate: () => {
        sql("CREATE TRIGGER held BEFORE UPDATE ON store_state BEGIN SELECT RAISE(ABORT, 'held'); END");
        throw new Error('disk full');
      },
    });
    expect(failed).toEqual({ ok: false, reason: 'marker-write-failed' });
    sql('DROP TRIGGER held');
    expect(storeRow(dir)).toMatchObject({ mode: 'database' });
    expect(fileRecords(dir)).toHaveLength(2);

    await expectSwitched(dir, 2);
  });

  it('tells a comparison whether the file was there', async () => {
    const dir = await shadowDir();
    expect(await compareAttemptStores(dir)).toMatchObject({ ok: true, fileMissing: false });
    rmSync(attemptsFile(dir));
    expect(await compareAttemptStores(dir)).toMatchObject({ ok: true, fileMissing: true });
  });
});
