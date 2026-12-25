import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openStateConnection } from '../open-state-connection.js';
import {
  backupStateDatabase,
  checkStateDatabaseFile,
  STATE_BACKUP_TIME_LIMIT_MS,
  type StateBackupResult,
} from '../state-backup.js';

const NOW = '2026-03-04T05:06:07.890Z';
const COPY = 'work-execution-20260304T050607Z.db';

const dirs: string[] = [];
const connections: DatabaseSync[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'state-backup-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function addRows(connection: DatabaseSync, count: number, body = '{}', prefix = 'a'): void {
  const insert = connection.prepare(
    "INSERT INTO attempt (id, work_order_id, revision, body) VALUES (?, 'w', 1, ?)",
  );
  connection.exec('BEGIN');
  for (let i = 0; i < count; i += 1) insert.run(`${prefix}-${i}`, body);
  connection.exec('COMMIT');
}

/** A live database whose connection stays open, so committed rows stay in the side file. */
function liveDatabase(stateDir: string, rows = 3, body = '{}'): DatabaseSync {
  const connection = openStateConnection({
    filePath: join(stateDir, 'work-execution.db'),
    create: true,
  });
  connections.push(connection);
  connection.exec(
    'CREATE TABLE attempt (id TEXT PRIMARY KEY, work_order_id TEXT, revision INTEGER, body TEXT)',
  );
  connection.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  connection.exec('PRAGMA wal_autocheckpoint = 0');
  addRows(connection, rows, body);
  return connection;
}

function earlierCopies(stateDir: string, days: readonly number[]): string[] {
  const folder = join(stateDir, 'backups');
  mkdirSync(folder, { recursive: true });
  return days.map((day) => {
    const name = `work-execution-202601${String(day).padStart(2, '0')}T000000Z.db`;
    writeFileSync(join(folder, name), `copy ${day}`);
    return name;
  });
}

function listed(stateDir: string): string[] {
  return readdirSync(join(stateDir, 'backups')).sort();
}

const NINE_DAYS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** Opens real connections that close and then report a failure. */
const closingBadly: typeof openStateConnection = (options) => {
  const connection = openStateConnection(options);
  const close = connection.close.bind(connection);
  connection.close = () => {
    close();
    throw new Error('close failed');
  };
  return connection;
};

/** A connection whose two check statements answer with the given values. */
function answering(integrity: unknown, count: unknown): () => DatabaseSync {
  return () =>
    ({
      prepare: (sql: string) => ({
        all: () => integrity,
        get: () => (sql.includes('count') ? count : undefined),
      }),
      close: () => undefined,
    }) as unknown as DatabaseSync;
}

describe('state database backup', () => {
  it('copies a live database including rows still in the side file and checks the copy', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir, 3);
    expect(statSync(join(stateDir, 'work-execution.db-wal')).size).toBeGreaterThan(0);
    const plain = join(makeDir(), 'plain.db');
    writeFileSync(plain, readFileSync(join(stateDir, 'work-execution.db')), { mode: 0o600 });
    expect(checkStateDatabaseFile(plain)).toEqual({ ok: true, records: 0 });

    const result = await backupStateDatabase({ stateDir, nowIso: NOW });

    expect(result).toEqual({
      outcome: 'backed-up',
      name: COPY,
      records: 3,
      removed: 0,
      notRemoved: 0,
      unfinished: 0,
      retentionSkipped: false,
    });
    expect(checkStateDatabaseFile(join(stateDir, 'backups', COPY))).toEqual({ ok: true, records: 3 });
  });

  it('the copy and its folder are private and no side file is left beside the copy', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);

    await backupStateDatabase({ stateDir, nowIso: NOW });

    expect(statSync(join(stateDir, 'backups')).mode & 0o7777).toBe(0o700);
    expect(statSync(join(stateDir, 'backups', COPY)).mode & 0o7777).toBe(0o600);
    expect(listed(stateDir)).toEqual([COPY]);
  });

  it('keeps the newest seven copies and never touches another file', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const earlier = earlierCopies(stateDir, NINE_DAYS);
    const folder = join(stateDir, 'backups');
    const others = [
      'constructor',
      'notes.txt',
      'work-execution-20250101T000000Z.db.bak',
      'work-execution-20250101T000000Z.db.partial',
      'xwork-execution-20250101T000000Z.db',
    ];
    for (const name of others) writeFileSync(join(folder, name), name);
    const target = join(stateDir, 'elsewhere');
    writeFileSync(target, 'x');
    const link = 'work-execution-20250102T000000Z.db';
    symlinkSync(target, join(folder, link));
    const subfolder = 'work-execution-20250103T000000Z.db';
    mkdirSync(join(folder, subfolder));

    const result = await backupStateDatabase({ stateDir, nowIso: NOW });

    expect(result).toMatchObject({ outcome: 'backed-up', removed: 3, unfinished: 1 });
    expect(listed(stateDir)).toEqual([...earlier.slice(3), COPY, ...others, link, subfolder].sort());
  });

  it('keeps the copy just made when the clock went back', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const earlier = earlierCopies(stateDir, NINE_DAYS);
    const nowIso = '2025-01-01T00:00:00Z';
    const made = 'work-execution-20250101T000000Z.db';

    const result = await backupStateDatabase({ stateDir, nowIso });

    expect(result).toMatchObject({ outcome: 'backed-up', name: made, removed: 3 });
    expect(listed(stateDir)).toEqual([made, ...earlier.slice(3)].sort());
  });

  it('keeps every earlier copy when the source is damaged or the check fails', async () => {
    const damaged = makeDir();
    const earlierDamaged = earlierCopies(damaged, NINE_DAYS);
    writeFileSync(join(damaged, 'work-execution.db'), 'not a database '.repeat(600), { mode: 0o600 });

    await expect(backupStateDatabase({ stateDir: damaged, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'file-damaged',
    });
    expect(listed(damaged)).toEqual(earlierDamaged);

    const stateDir = makeDir();
    const connection = liveDatabase(stateDir, 200, 'x'.repeat(200));
    connection.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    connections.splice(0)[0].close();
    const earlier = earlierCopies(stateDir, NINE_DAYS);
    const fd = openSync(join(stateDir, 'work-execution.db'), 'r+');
    writeSync(fd, Buffer.alloc(4096, 0x5a), 0, 4096, 3 * 4096);
    closeSync(fd);

    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'check-failed',
    });
    expect(listed(stateDir)).toEqual(earlier);
  });

  it.each([
    ['no row', [], { records: 1 }],
    ['a second row', [{ integrity_check: 'ok' }, { integrity_check: 'ok' }], { records: 1 }],
    ['a missing field', [{}], { records: 1 }],
    ['a null row', [null], { records: 1 }],
    ['a wrong type', [{ integrity_check: 1 }], { records: 1 }],
    ['other text', [{ integrity_check: 'row missing' }], { records: 1 }],
    ['no count row', [{ integrity_check: 'ok' }], undefined],
    ['a null count', [{ integrity_check: 'ok' }], { records: null }],
    ['a text count', [{ integrity_check: 'ok' }], { records: '1' }],
    ['a negative count', [{ integrity_check: 'ok' }], { records: -1 }],
    ['a fractional count', [{ integrity_check: 'ok' }], { records: 1.5 }],
  ])('answers check-failed for %s', (_label, integrity, count) => {
    expect(checkStateDatabaseFile('/unused', { open: answering(integrity, count) })).toEqual({
      ok: false,
      reason: 'check-failed',
    });
  });

  it('refuses a target that exists and a backup folder that is a link', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const [earlier] = earlierCopies(stateDir, [1]);
    const folder = join(stateDir, 'backups');

    writeFileSync(join(folder, `${COPY}.partial`), 'left');
    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'target-exists',
    });
    expect(readFileSync(join(folder, `${COPY}.partial`), 'utf8')).toBe('left');
    rmSync(join(folder, `${COPY}.partial`));

    writeFileSync(join(folder, COPY), 'kept');
    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'target-exists',
    });
    expect(readFileSync(join(folder, COPY), 'utf8')).toBe('kept');
    expect(listed(stateDir)).toEqual([earlier, COPY]);

    const linked = makeDir();
    liveDatabase(linked);
    const elsewhere = makeDir();
    symlinkSync(elsewhere, join(linked, 'backups'));
    await expect(backupStateDatabase({ stateDir: linked, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'backup-folder-invalid',
    });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses a backup folder that is a file', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    writeFileSync(join(stateDir, 'backups'), 'x');

    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'backup-folder-invalid',
    });
  });

  it('passes on the reason for a source with a wrong mode', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    chmodSync(join(stateDir, 'work-execution.db'), 0o644);

    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'refused',
      reason: 'file-permissions',
    });
    expect(listed(stateDir)).toEqual([]);
  });

  it('answers no-database and creates nothing when there is no database', async () => {
    const stateDir = makeDir();

    await expect(backupStateDatabase({ stateDir, nowIso: NOW })).resolves.toEqual({
      outcome: 'no-database',
    });
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it.each([
    ['no module', () => null],
    ['a module without backup', () => ({ DatabaseSync: class {} }) as never],
  ])('answers sqlite-missing and writes nothing for %s', async (_label, loadSqlite) => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const before = readdirSync(stateDir).sort();

    await expect(backupStateDatabase({ stateDir, nowIso: NOW, loadSqlite })).resolves.toEqual({
      outcome: 'refused',
      reason: 'sqlite-missing',
    });
    expect(readdirSync(stateDir).sort()).toEqual(before);
  });

  it('gives the copy its final name only after the check passed', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const folder = join(stateDir, 'backups');
    const seen: Array<{ path: string; finalExists: boolean }> = [];

    const result = await backupStateDatabase({
      stateDir,
      nowIso: NOW,
      open: (options) => {
        if (options.filePath.endsWith('.partial')) {
          seen.push({ path: options.filePath, finalExists: existsSync(join(folder, COPY)) });
        }
        return openStateConnection(options);
      },
    });

    expect(result.outcome).toBe('backed-up');
    expect(seen).toEqual([{ path: join(folder, `${COPY}.partial`), finalExists: false }]);
    expect(lstatSync(join(folder, COPY)).nlink).toBe(1);
  });

  it('refuses an existing copy before it copies anything', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    earlierCopies(stateDir, [1]);
    writeFileSync(join(stateDir, 'backups', COPY), 'kept');
    const before = listed(stateDir);
    const backup = vi.fn(() => Promise.resolve(0));

    await expect(
      backupStateDatabase({
        stateDir,
        nowIso: NOW,
        loadSqlite: () => ({ DatabaseSync: class {}, backup }) as never,
      }),
    ).resolves.toEqual({ outcome: 'refused', reason: 'target-exists' });

    expect(backup).not.toHaveBeenCalled();
    expect(listed(stateDir)).toEqual(before);
  });

  it('answers the reason of the refusal when closing fails', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const [earlier] = earlierCopies(stateDir, [1]);
    writeFileSync(join(stateDir, 'backups', `${COPY}.partial`), 'left');

    await expect(backupStateDatabase({ stateDir, nowIso: NOW, open: closingBadly })).resolves.toEqual({
      outcome: 'refused',
      reason: 'target-exists',
    });
    expect(listed(stateDir)).toEqual([earlier, `${COPY}.partial`]);

    const damaged = (): DatabaseSync => {
      const connection = answering([], { records: 1 })();
      connection.close = () => {
        throw new Error('close failed');
      };
      return connection;
    };
    expect(checkStateDatabaseFile('/unused', { open: damaged })).toEqual({
      ok: false,
      reason: 'check-failed',
    });
  });

  it('answers the finished copy when closing fails', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir, 3);

    const result = await backupStateDatabase({ stateDir, nowIso: NOW, open: closingBadly });

    expect(result).toMatchObject({ outcome: 'backed-up', name: COPY, records: 3 });
    expect(listed(stateDir)).toEqual([COPY]);
  });

  it('does not replace a file that takes the final name during the run', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    const final = join(stateDir, 'backups', COPY);

    const result = await backupStateDatabase({
      stateDir,
      nowIso: NOW,
      open: (options) => {
        if (options.filePath.endsWith('.partial')) writeFileSync(final, 'other');
        return openStateConnection(options);
      },
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'target-exists' });
    expect(readFileSync(final, 'utf8')).toBe('other');
    expect(listed(stateDir)).toEqual([COPY]);
  });

  it('answers copy-failed and removes the partial copy when the time limit passes', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir, 1500, 'x'.repeat(4000));
    const earlier = earlierCopies(stateDir, NINE_DAYS);
    let time = 0;
    const nowMs = (): number => {
      time += STATE_BACKUP_TIME_LIMIT_MS + 1;
      return time;
    };

    await expect(backupStateDatabase({ stateDir, nowIso: NOW, nowMs })).resolves.toEqual({
      outcome: 'refused',
      reason: 'copy-failed',
    });
    expect(listed(stateDir)).toEqual(earlier);
    expect(STATE_BACKUP_TIME_LIMIT_MS).toBe(300_000);

    const within: StateBackupResult = await backupStateDatabase({ stateDir, nowIso: NOW, nowMs: () => 0 });
    expect(within).toMatchObject({ outcome: 'backed-up', records: 1500 });
  });

  it('counts an old copy it cannot remove and still backs up', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    earlierCopies(stateDir, NINE_DAYS);

    const result = await backupStateDatabase({
      stateDir,
      nowIso: NOW,
      removeOldCopy: () => {
        throw new Error('denied');
      },
    });

    expect(result).toMatchObject({ outcome: 'backed-up', removed: 0, notRemoved: 3 });
    expect(listed(stateDir)).toHaveLength(10);
  });

  it('removes nothing when the backup folder holds more than 10,000 entries', async () => {
    const stateDir = makeDir();
    liveDatabase(stateDir);
    earlierCopies(stateDir, NINE_DAYS);
    for (let i = 0; i < 9991; i += 1) writeFileSync(join(stateDir, 'backups', `n${i}`), '');

    const result = await backupStateDatabase({ stateDir, nowIso: NOW });

    expect(result).toMatchObject({ outcome: 'backed-up', removed: 0, retentionSkipped: true });
    expect(listed(stateDir)).toHaveLength(10_001);
  });
});
