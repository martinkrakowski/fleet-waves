import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../domain/execution-records.js';
import { openStateDatabase } from '../state-database/state-database.js';
import { formatStoreMarker } from '../state-database/store-marker.js';
import { ensureWorkExecutionSchema } from '../state-database/work-execution-schema.js';
import { AttemptRepositoryAdapter, attemptStoreStamp } from './AttemptRepositoryAdapter.adapter.js';

const GENERATION = '0123456789abcdef0123456789abcdef';
const ATTEMPTS = 40;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const databaseFile = (dir: string): string => join(dir, 'work-execution.db');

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

function markedDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-read-only-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'attempts.json'), formatStoreMarker('attempts', GENERATION));
  return dir;
}

/** A state directory whose attempts live in a database in rollback-journal mode, with no side files. */
async function movedStore(): Promise<string> {
  const dir = markedDir();
  const filePath = databaseFile(dir);
  const handle = openStateDatabase({ filePath, create: true });
  ensureWorkExecutionSchema(handle);
  handle.write((statements) => {
    statements.run(
      'INSERT INTO store_state (store, mode, generation, changed_at) VALUES (?, ?, ?, ?)',
      'attempts',
      'database',
      GENERATION,
      '2026-01-01T00:00:00.000Z',
    );
  });
  const seed = new AttemptRepositoryAdapter({ database: { handle, filePath } });
  for (let index = 0; index < ATTEMPTS; index += 1) {
    await seed.saveAttempt(record(`a-${index}`, { worktreePath: `/${'w'.repeat(2_000)}` }));
  }
  handle.close();
  const connection = new DatabaseSync(filePath);
  connection.exec('PRAGMA journal_mode = DELETE');
  connection.close();
  return dir;
}

/**
 * The same store as a writer leaves it when it dies in the middle of a transaction: both files are copied
 * while a real transaction is open and has already written changed pages to the database.
 */
async function interruptedStore(): Promise<string> {
  const source = databaseFile(await movedStore());
  const dir = markedDir();
  const writer = new DatabaseSync(source);
  try {
    writer.exec('PRAGMA cache_size = 1');
    writer.exec('BEGIN IMMEDIATE');
    writer.exec('UPDATE attempt SET revision = revision + 1');
    for (const suffix of ['', '-journal']) {
      const target = `${databaseFile(dir)}${suffix}`;
      writeFileSync(target, readFileSync(`${source}${suffix}`), { mode: 0o600 });
      chmodSync(target, 0o600);
    }
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }
  return dir;
}

function files(dir: string): readonly (string | null)[] {
  return ['', '-journal', '-wal'].map((suffix) => {
    const filePath = `${databaseFile(dir)}${suffix}`;
    return existsSync(filePath) ? readFileSync(filePath).toString('base64') : null;
  });
}

describe('read-only access to a moved attempt database', () => {
  it('reads a moved attempt database read-only without switching journal mode or replaying a hot journal', async () => {
    const dir = await movedStore();
    const before = files(dir);
    const reader = new AttemptRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect(await reader.listAllAttempts()).toHaveLength(ATTEMPTS);
    expect((await reader.findAttemptById('a-1'))?.workOrderId).toBe('wo-1');
    expect(files(dir)).toEqual(before);

    const interrupted = await interruptedStore();
    const left = files(interrupted);
    expect(left[1]).not.toBeNull();
    await expect(
      new AttemptRepositoryAdapter({ stateDir: interrupted, readOnly: true }).listAllAttempts(),
    ).rejects.toMatchObject({ name: 'StateDatabaseRefusedError', reason: 'write-failed' });
    expect(files(interrupted)).toEqual(left);

    // The journal really was hot: a writable adapter rolls the interrupted transaction back.
    expect(await new AttemptRepositoryAdapter({ stateDir: interrupted }).listAllAttempts()).toHaveLength(ATTEMPTS);
    expect(files(interrupted)).not.toEqual(left);
  });

  it('keeps moved database handles separate between read-only and writable adapters in the same process', async () => {
    const readFirst = await movedStore();
    const reader = new AttemptRepositoryAdapter({ stateDir: readFirst, readOnly: true });
    const writer = new AttemptRepositoryAdapter({ stateDir: readFirst });
    expect(await reader.listAllAttempts()).toHaveLength(ATTEMPTS);
    await writer.saveAttempt(record('saved'));
    // The reader sees what the other handle wrote.
    expect(await reader.listAllAttempts()).toHaveLength(ATTEMPTS + 1);
    expect((await reader.findAttemptById('saved'))?.id).toBe('saved');

    // After a writable adapter opened a store, a read-only one still opens its own read-only handle.
    const writeFirst = await movedStore();
    const filePath = databaseFile(writeFirst);
    expect(await new AttemptRepositoryAdapter({ stateDir: writeFirst }).listAllAttempts()).toHaveLength(ATTEMPTS);
    chmodSync(filePath, 0o640);
    await expect(
      new AttemptRepositoryAdapter({ stateDir: writeFirst, readOnly: true }).listAllAttempts(),
    ).rejects.toMatchObject({ reason: 'file-permissions' });
    chmodSync(filePath, 0o600);
  });

  it('reads attemptStoreStamp read-only without switching journal mode or modifying a hot journal', async () => {
    const dir = await movedStore();
    const before = files(dir);
    expect(await attemptStoreStamp(dir)).toEqual({ mtimeMs: 0, size: ATTEMPTS, ino: ATTEMPTS });
    expect(files(dir)).toEqual(before);

    const interrupted = await interruptedStore();
    const left = files(interrupted);
    expect(left[1]).not.toBeNull();
    expect(await attemptStoreStamp(interrupted)).toBeNull();
    expect(files(interrupted)).toEqual(left);
  });
});
