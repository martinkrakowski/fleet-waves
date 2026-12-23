import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  openStateConnection,
  StateDatabaseRefusedError,
  type StateDatabaseReason,
} from '../open-state-connection.js';
import {
  openStateDatabase,
  stateDatabaseOver,
  type StateStatements,
} from '../state-database.js';

const SOURCE_URL = pathToFileURL(join(import.meta.dirname, '..', 'state-database.ts')).href;

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'state-database-'));
  dirs.push(dir);
  return dir;
}

function makeFile(dir: string, name = 'state.db'): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectRefused(
  action: () => unknown,
  reason: StateDatabaseReason,
  filePath: string,
): StateDatabaseRefusedError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StateDatabaseRefusedError);
  const refusal = caught as StateDatabaseRefusedError;
  expect(refusal.reason).toBe(reason);
  expect(refusal.message).toContain(reason);
  expect(refusal.message).toContain(basename(filePath));
  expect(refusal.message).not.toMatch(/database is locked|cannot commit|constraint|no transaction/i);
  return refusal;
}

function openDb(filePath: string, busyTimeoutMs?: number) {
  return openStateDatabase({ filePath, create: !existsSync(filePath), busyTimeoutMs });
}

function rowsOf(db: ReturnType<typeof openDb>, sql: string): unknown[] {
  return db.read((statements) => statements.all(sql) as unknown[]);
}

describe('state database transactions', () => {
  it('keeps all of a write that returns and nothing of a write that throws, and passes the same error on', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);

    const inserted = db.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      const first = statements.run('INSERT INTO items (name) VALUES (?)', 'one');
      statements.run('INSERT INTO items (name) VALUES (?)', 'two');
      return { changes: first.changes, names: statements.all('SELECT name FROM items ORDER BY id') };
    });
    expect(Number(inserted.changes)).toBe(1);
    expect((inserted.names as { name: string }[]).map((row) => row.name)).toEqual(['one', 'two']);

    const readAnswer = db.read((statements) =>
      statements.get('SELECT count(*) AS count FROM items') as { count: number },
    );
    expect(readAnswer.count).toBe(2);

    const marker = new Error('work gave up halfway');
    let caught: unknown;
    try {
      db.write((statements) => {
        statements.run('INSERT INTO items (name) VALUES (?)', 'three');
        throw marker;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(marker);
    expect(rowsOf(db, 'SELECT name FROM items ORDER BY id')).toEqual([{ name: 'one' }, { name: 'two' }]);

    expect(db.read((statements) => statements.get('PRAGMA user_version'))).toMatchObject({
      user_version: 0,
    });
    db.close();
  });

  it('refuses transaction control and a second statement in a write and any change in a read, and keeps nothing', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);

    const control = [
      'COMMIT',
      'END',
      'ROLLBACK',
      'BEGIN',
      'BEGIN IMMEDIATE',
      'SAVEPOINT layer',
      'RELEASE layer',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA synchronous = OFF',
      '; SELECT 1',
      '-- SELECT 1',
      '/* SELECT */ SELECT 1',
      "ATTACH DATABASE ':memory:' AS other",
      'INSERT INTO items VALUES (1); INSERT INTO items VALUES (2)',
    ];
    for (const sql of control) {
      expectRefused(
        () =>
          db.write((statements) => {
            statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
            statements.run(sql);
          }),
        'statement-not-allowed',
        filePath,
      );
      expect(rowsOf(db, "SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    }

    expectRefused(
      () =>
        db.read((statements) => {
          statements.run('CREATE TABLE never (id INTEGER)');
        }),
      'statement-not-allowed',
      filePath,
    );
    for (const sql of ['INSERT INTO items VALUES (1)', 'UPDATE items SET id = 2', 'PRAGMA user_version = 2']) {
      expectRefused(() => db.read((statements) => statements.get(sql)), 'statement-not-allowed', filePath);
    }

    db.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      statements.run('PRAGMA user_version = 7');
      statements.run('PRAGMA user_version = 9');
    });
    expect(db.read((statements) => statements.get('PRAGMA user_version'))).toMatchObject({
      user_version: 9,
    });
    expect(db.read((statements) => statements.get('SELECT count(*) AS count FROM items'))).toMatchObject({
      count: 0,
    });
    db.close();
  });

  it('answers transaction-ended when the transaction was committed underneath and the work then throws or returns', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const connection = openStateConnection({ filePath, create: false });
    const db = stateDatabaseOver(connection, filePath);

    const marker = new Error('work threw after committing underneath');
    const refusal = expectRefused(
      () =>
        db.write((statements) => {
          statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
          statements.run('INSERT INTO items VALUES (1)');
          connection.exec('COMMIT');
          throw marker;
        }),
      'transaction-ended',
      filePath,
    );
    expect(refusal.cause).toBe(marker);
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);

    const withoutError = expectRefused(
      () =>
        db.write(() => {
          connection.exec('COMMIT');
          return 'unreachable';
        }),
      'transaction-ended',
      filePath,
    );
    expect(withoutError.cause).toBeUndefined();
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);

    const elsewhere = new StateDatabaseRefusedError('busy', join(dir, 'elsewhere.db'));
    const fromElsewhere = expectRefused(
      () =>
        db.write((statements) => {
          statements.run('INSERT INTO items VALUES (2)');
          connection.exec('COMMIT');
          throw elsewhere;
        }),
      'transaction-ended',
      filePath,
    );
    expect(fromElsewhere.cause).toBe(elsewhere);
    expect(rowsOf(db, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    connection.close();
  });

  it('runs nothing more after SQLite has ended the transaction itself, even when the work caught the error', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);

    db.write((statements) => {
      statements.run('CREATE TABLE dup (a INTEGER UNIQUE)');
      statements.run('INSERT INTO dup VALUES (1)');
    });

    let firstError: unknown;
    const endTransaction = (statements: StateStatements): void => {
      firstError = undefined;
      try {
        statements.run('INSERT OR ROLLBACK INTO dup VALUES (1)');
      } catch (error) {
        firstError = error;
      }
    };
    const later = new Error('a later error of the work');
    const elsewhere = new StateDatabaseRefusedError('busy', join(dir, 'elsewhere.db'));
    const afterwards: [(statements: StateStatements) => unknown, unknown][] = [
      [(statements) => statements.run('INSERT INTO dup VALUES (2)'), undefined],
      [() => 'returned as if nothing had happened', undefined],
      [
        () => {
          throw later;
        },
        later,
      ],
      [
        () => {
          throw elsewhere;
        },
        elsewhere,
      ],
      [
        () => {
          throw firstError;
        },
        undefined,
      ],
      [() => Promise.resolve('too late'), expect.any(TypeError)],
    ];
    for (const [next, laterError] of afterwards) {
      const refusal = expectRefused(
        () =>
          db.write((statements) => {
            endTransaction(statements);
            return next(statements);
          }),
        'transaction-ended',
        filePath,
      );
      expect(firstError).toBeInstanceOf(Error);
      expect(refusal.cause).toBe(firstError);
      if (laterError === undefined) expect(refusal).not.toHaveProperty('laterError');
      else if (laterError instanceof Error) expect(refusal.laterError).toBe(laterError);
      else expect(refusal.laterError).toEqual(laterError);
      expect(rowsOf(db, 'SELECT a FROM dup')).toEqual([{ a: 1 }]);
    }

    expect(db.write((statements) => statements.run('INSERT INTO dup VALUES (3)')).changes).toBe(1);
    expect(rowsOf(db, 'SELECT a FROM dup ORDER BY a')).toEqual([{ a: 1 }, { a: 3 }]);
    db.close();
  });

  it('refuses work that returns a promise and every statement after the work has ended', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);

    db.write((statements) => statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)'));
    db.write((statements) => statements.run('INSERT INTO items VALUES (1)'));

    let caught: unknown;
    try {
      db.write((statements) => {
        statements.run('INSERT INTO items VALUES (2)');
        return Promise.reject(new Error('this rejection must never end the process'));
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);

    let getterCaught: unknown;
    try {
      db.write((statements) => {
        statements.run('INSERT INTO items VALUES (2)');
        return {
          get then(): never {
            throw new Error('then getter must not escape');
          },
        };
      });
    } catch (error) {
      getterCaught = error;
    }
    expect(getterCaught).toBeInstanceOf(TypeError);
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);

    let kept: StateStatements | undefined;
    db.read((statements) => {
      kept = statements;
      return null;
    });
    expect(kept).toBeDefined();
    expectRefused(() => kept?.get('SELECT 1'), 'transaction-ended', filePath);

    let keptFromWrite: StateStatements | undefined;
    try {
      db.write((statements) => {
        keptFromWrite = statements;
        statements.run('INSERT INTO items VALUES (3)');
        throw new Error('end of work');
      });
    } catch {
      // The work error itself is covered by the first test.
    }
    expectRefused(() => keptFromWrite?.run('INSERT INTO items VALUES (4)'), 'transaction-ended', filePath);
    db.write(() => {
      expectRefused(() => kept?.get('SELECT 1'), 'transaction-ended', filePath);
      return null;
    });
    expect(rowsOf(db, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }]);
    db.close();
  });

  it('a process killed inside a write leaves no part of it and the next write succeeds', async () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath, 200);
    db.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      statements.run('INSERT INTO items VALUES (1)');
    });

    const code = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { openStateDatabase } = await import(${JSON.stringify(SOURCE_URL)});
const db = openStateDatabase({ filePath: ${JSON.stringify(filePath)}, create: false });
db.write((statements) => {
  statements.run('INSERT INTO items VALUES (2)');
  console.log('inserted');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
});
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const inserted = new Promise<void>((resolve, reject) => {
      let text = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        if (text.includes('inserted')) resolve();
      });
      child.on('error', reject);
      child.on('close', () => reject(new Error(`child exited before inserting: ${text}${stderr}`)));
    });
    await inserted;
    expectRefused(() => db.write(() => 'a write without statements still needs the lock'), 'busy', filePath);
    expectRefused(() => db.write((statements) => statements.run('INSERT INTO items VALUES (3)')), 'busy', filePath);
    expect(rowsOf(db, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }]);

    child.kill('SIGKILL');
    const exit = await new Promise<number | null>((resolve) => {
      child.on('close', (code) => resolve(code));
    });
    expect(exit).toBeNull();

    db.write((statements) => statements.run('INSERT INTO items VALUES (3)'));
    expect(rowsOf(db, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
    db.close();
  }, 30_000);

  it('names a busy lock, a damaged page and a full database and keeps the earlier rows', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);
    db.write((statements) => {
      statements.run('CREATE TABLE many (id INTEGER PRIMARY KEY, payload TEXT)');
      for (let id = 1; id <= 400; id += 1) {
        statements.run('INSERT INTO many VALUES (?, ?)', id, 'x'.repeat(48));
      }
    });

    const holder = openStateConnection({ filePath, create: false });
    try {
      holder.exec('BEGIN IMMEDIATE');
      expectRefused(() => db.write((statements) => statements.run('INSERT INTO many VALUES (500)')), 'busy', filePath);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    expect(rowsOf(db, 'SELECT count(*) AS count FROM many')[0]).toMatchObject({ count: 400 });
    db.close();

    const full = openStateConnection({ filePath, create: false });
    try {
      const pages = full.prepare('PRAGMA page_count').get() as { page_count: number };
      full.exec(`PRAGMA max_page_count = ${pages.page_count}`);
      const over = stateDatabaseOver(full, filePath);
      expectRefused(
        () =>
          over.write((statements) => {
            for (let id = 501; id <= 600; id += 1) {
              statements.run('INSERT INTO many VALUES (?, ?)', id, 'y'.repeat(4000));
            }
          }),
        'write-failed',
        filePath,
      );
      expect(rowsOf(over, 'SELECT count(*) AS count FROM many')[0]).toMatchObject({ count: 400 });
    } finally {
      full.close();
    }

    const afterFull = openDb(filePath);
    expect(rowsOf(afterFull, 'SELECT count(*) AS count FROM many')[0]).toMatchObject({ count: 400 });
    afterFull.close();

    const raw = readFileSync(filePath);
    expect(raw.length).toBeGreaterThan(4096);
    const handle = openSync(filePath, 'r+');
    try {
      writeSync(handle, Buffer.alloc(raw.length - 4096, 0xff), 0, raw.length - 4096, 4096);
    } finally {
      try {
        closeSync(handle);
      } catch {
        // The damage is already written; a failed close changes no refusal.
      }
    }

    const damaged = openDb(filePath);
    expect(damaged).toBeDefined();
    expectRefused(() => rowsOf(damaged, 'SELECT id FROM many ORDER BY id'), 'file-damaged', filePath);
    damaged.close();
  }, 30_000);

  it('refuses a read or write inside another one and keeps the outer write', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);

    const answer = db.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      for (const nested of [
        () => db.read(() => 1),
        () => db.write(() => 2),
      ]) {
        let caught: unknown;
        try {
          nested();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(StateDatabaseRefusedError);
        expect((caught as { name?: unknown }).name).toBe('Error');
        expect((caught as { code?: unknown }).code).toBeUndefined();
      }
      statements.run('INSERT INTO items VALUES (1)');
      return 'outer answer';
    });
    expect(answer).toBe('outer answer');
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);
    db.close();
  });

  it('answers closed to read and write after close, allows a second close and refuses close inside work', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openDb(filePath);
    db.write((statements) => statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)'));
    db.close();
    expectRefused(() => db.read(() => 1), 'closed', filePath);
    expectRefused(() => db.write(() => 2), 'closed', filePath);
    expect(() => db.close()).not.toThrow();

    const other = makeFile(dir, 'other.db');
    const nested = openDb(other);
    const closeError = (): unknown => {
      try {
        nested.close();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    let insideWrite: unknown;
    const answer = nested.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      statements.run('INSERT INTO items VALUES (1)');
      insideWrite = closeError();
      statements.run('INSERT INTO items VALUES (2)');
      return 'kept';
    });
    expect(answer).toBe('kept');
    let insideRead: unknown;
    const rows = nested.read((statements) => {
      insideRead = closeError();
      return statements.all('SELECT id FROM items ORDER BY id');
    });
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    for (const refusedClose of [insideWrite, insideRead]) {
      expect(refusedClose).toBeInstanceOf(Error);
      expect(refusedClose).not.toBeInstanceOf(StateDatabaseRefusedError);
      expect((refusedClose as Error).message).toBe('close cannot run inside a read or write');
    }
    nested.close();
    expectRefused(() => nested.read(() => 1), 'closed', other);
  });

  it('keeps nothing and returns nothing when the commit fails', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const connection = openStateConnection({ filePath, create: false });
    connection.exec('PRAGMA foreign_keys = ON');
    const db = stateDatabaseOver(connection, filePath);

    db.write((statements) => {
      statements.run('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
      statements.run(
        'CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)',
      );
    });
    db.write((statements) => statements.run('INSERT INTO parent VALUES (1)'));

    const exec = connection.exec.bind(connection);
    let commitError: unknown;
    connection.exec = (sql: string): void => {
      try {
        exec(sql);
      } catch (error) {
        if (sql === 'COMMIT') commitError = error;
        throw error;
      }
    };
    let caught: unknown;
    try {
      db.write((statements) => {
        statements.run('INSERT INTO child VALUES (10, 99)');
        return 'this result must never come back';
      });
    } catch (error) {
      caught = error;
    }
    expect(commitError).toBeInstanceOf(Error);
    expect(caught).toBe(commitError);
    expect(rowsOf(db, 'SELECT id FROM child')).toEqual([]);

    expect(db.write((statements) => statements.run('INSERT INTO child VALUES (11, 1)')).changes).toBe(1);
    expect(rowsOf(db, 'SELECT id FROM child')).toEqual([{ id: 11 }]);

    connection.exec = (sql: string): void => {
      if (sql === 'ROLLBACK') throw new Error('the rollback failed');
      exec(sql);
    };
    const marker = new Error('work gave up');
    let thrown: unknown;
    try {
      db.write((statements) => {
        statements.run('INSERT INTO child VALUES (12, 1)');
        throw marker;
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(marker);
    expectRefused(() => db.read(() => 1), 'closed', filePath);
    const reopened = openDb(filePath);
    expect(rowsOf(reopened, 'SELECT id FROM child')).toEqual([{ id: 11 }]);
    reopened.close();
  });

  it('refuses a commit that finds the file busy, keeps nothing of it and accepts the next write', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const connection = openStateConnection({ filePath, create: false, busyTimeoutMs: 50 });
    const db = stateDatabaseOver(connection, filePath);
    db.write((statements) => {
      statements.run('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      statements.run('INSERT INTO items VALUES (1)');
    });

    // Without the write-ahead log a reader blocks the commit itself, not the start of the write.
    expect(connection.prepare('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
    const reader = new DatabaseSync(filePath);
    let finished = false;
    try {
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT id FROM items').all()).toEqual([{ id: 1 }]);
      const refusal = expectRefused(
        () =>
          db.write((statements) => {
            statements.run('INSERT INTO items VALUES (2)');
            finished = true;
            return 'this result must never come back';
          }),
        'busy',
        filePath,
      );
      expect(refusal).not.toHaveProperty('laterError');
    } finally {
      reader.close();
    }
    expect(finished).toBe(true);
    expect(connection.isTransaction).toBe(false);
    expect(rowsOf(db, 'SELECT id FROM items')).toEqual([{ id: 1 }]);
    db.write((statements) => statements.run('INSERT INTO items VALUES (3)'));
    expect(rowsOf(db, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
    db.close();
  });
});
