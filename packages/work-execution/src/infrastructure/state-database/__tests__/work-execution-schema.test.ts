import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { openStateConnection } from '../open-state-connection.js';
import { openStateDatabase, type StateDatabase } from '../state-database.js';
import {
  ensureWorkExecutionSchema,
  StateSchemaRefusedError,
  type WorkExecutionSchemaReason,
  WORK_EXECUTION_SCHEMA_OBJECTS,
} from '../work-execution-schema.js';

const SCHEMA_SOURCE_URL = pathToFileURL(
  join(import.meta.dirname, '..', 'work-execution-schema.ts'),
).href;
const DATABASE_SOURCE_URL = pathToFileURL(join(import.meta.dirname, '..', 'state-database.ts')).href;

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'work-execution-schema-'));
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

const ALL_OBJECTS = WORK_EXECUTION_SCHEMA_OBJECTS.map((object) => object.sql);

function buildDatabase(filePath: string, statements: readonly string[], version: number): void {
  const connection = openStateConnection({ filePath, create: true });
  try {
    for (const sql of statements) connection.exec(sql);
    connection.exec(`PRAGMA user_version = ${version}`);
  } finally {
    connection.close();
  }
}

function readBuiltSchema(filePath: string): { version: number; names: string[] } {
  const db = openStateDatabase({ filePath, create: false });
  try {
    return db.read((statements) => {
      const answer = statements.get('PRAGMA user_version') as { user_version: number };
      const rows = statements.all(
        "SELECT name FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'",
      ) as { name: string }[];
      return { version: answer.user_version, names: rows.map((row) => row.name).sort() };
    });
  } finally {
    db.close();
  }
}

interface RefusalExpectation {
  readonly reason: WorkExecutionSchemaReason;
  /** Texts that name an object read from the file and must never appear in the message. */
  readonly without?: readonly string[];
  readonly named?: string;
}

function expectSchemaRefused(
  ensure: () => unknown,
  expectation: RefusalExpectation,
): StateSchemaRefusedError {
  let caught: unknown;
  try {
    ensure();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StateSchemaRefusedError);
  const refusal = caught as StateSchemaRefusedError;
  expect(refusal.reason).toBe(expectation.reason);
  expect(refusal.message).toContain(expectation.reason);
  if (expectation.named !== undefined) expect(refusal.message).toContain(expectation.named);
  for (const forbidden of expectation.without ?? []) {
    expect(refusal.message).not.toContain(forbidden);
  }
  return refusal;
}

function childCode(): string {
  return `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const database = await import(${JSON.stringify(DATABASE_SOURCE_URL)});
const schema = await import(${JSON.stringify(SCHEMA_SOURCE_URL)});
`;
}

function collectLines(child: ReturnType<typeof spawn>, marker: string, onLine: (text: string) => void): void {
  let text = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    text += chunk.toString();
    for (;;) {
      const at = text.indexOf(marker);
      if (at < 0) return;
      onLine(text.slice(0, at + marker.length));
      text = text.slice(at + marker.length);
    }
  });
}

function exited(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
  });
}

function schemaNamesOf(db: StateDatabase): string[] {
  return db.read((statements) => {
    const rows = statements.all(
      "SELECT name FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
    ) as { name: string }[];
    return rows.map((row) => row.name);
  });
}

describe('work execution schema', () => {
  it('creates both tables and both indexes in an empty database and reports current the second time', () => {
    const filePath = join(makeDir(), 'state.db');
    const db = openStateDatabase({ filePath, create: true });

    expect(ensureWorkExecutionSchema(db)).toEqual({ status: 'created', version: 1 });

    const built = db.read((statements) => {
      const version = statements.get('PRAGMA user_version') as { user_version: number };
      const rows = statements.all(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
      ) as { type: string; name: string; tbl_name: string; sql: string }[];
      const count = statements.get('SELECT count(*) AS count FROM store_state') as { count: number };
      return { version: version.user_version, rows, count: count.count };
    });
    expect(built.version).toBe(1);
    expect(built.rows).toEqual(
      [...WORK_EXECUTION_SCHEMA_OBJECTS]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((object) => ({ type: object.type, name: object.name, tbl_name: object.table, sql: object.sql })),
    );
    expect(built.count).toBe(0);

    expect(ensureWorkExecutionSchema(db)).toEqual({ status: 'current', version: 1 });
    db.close();
  });

  it('four processes that prepare the same new file at once create the schema exactly once', async () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const barrier = join(dir, 'barrier');

    const code = `${childCode()}
import { existsSync } from 'node:fs';
const db = database.openStateDatabase({ filePath: ${JSON.stringify(filePath)}, create: false });
const realWrite = db.write.bind(db);
db.write = (work) => {
  console.log('ready');
  while (!existsSync(${JSON.stringify(barrier)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return realWrite(work);
};
const result = schema.ensureWorkExecutionSchema(db);
console.log('result ' + result.status);
`;
    const children: ReturnType<typeof spawn>[] = [];
    const outputs: string[] = [];
    const stderrParts: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      outputs.push('');
      stderrParts.push('');
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        outputs[index] += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrParts[index] += chunk.toString();
      });
      children.push(child);
    }
    const ready: string[] = [];
    for (const child of children) {
      collectLines(child, 'ready', () => ready.push('ready'));
    }

    await new Promise<void>((resolve, reject) => {
      const poll = setInterval(() => {
        if (ready.length === 4) {
          clearInterval(poll);
          writeFileSync(barrier, 'go');
          resolve();
        }
      }, 10);
      const leaveEarly = (index: number) => () => {
        clearInterval(poll);
        reject(new Error(`child ${index} left early: ${stderrParts[index]}`));
      };
      children.forEach((child, index) => child.on('close', leaveEarly(index)));
      setTimeout(() => {
        clearInterval(poll);
        reject(new Error(`children never became ready: ${stderrParts.join('')}`));
      }, 30_000);
    });

    const exits = await Promise.all(children.map(exited));
    expect(exits).toEqual([0, 0, 0, 0]);
    const statuses = outputs.join('');
    expect(statuses.split('result created').length - 1).toBe(1);
    expect(statuses.split('result current').length - 1).toBe(3);
    expect(readBuiltSchema(filePath)).toEqual({
      version: 1,
      names: ['attempt', 'attempt_updated_at', 'attempt_work_order', 'store_state'],
    });
  }, 60_000);

  it('refuses a version above or below its own, and tables without a version, and changes nothing', () => {
    const dir = makeDir();

    const newer = join(dir, 'newer.db');
    buildDatabase(newer, [], 2);
    expectSchemaRefused(
      () => ensureWorkExecutionSchema(openStateDatabase({ filePath: newer, create: false })),
      { reason: 'schema-version-unknown' },
    );
    expect(readBuiltSchema(newer)).toEqual({ version: 2, names: [] });

    const negative = join(dir, 'negative.db');
    buildDatabase(negative, [], -1);
    expectSchemaRefused(
      () => ensureWorkExecutionSchema(openStateDatabase({ filePath: negative, create: false })),
      { reason: 'schema-version-unknown' },
    );
    expect(readBuiltSchema(negative)).toEqual({ version: -1, names: [] });

    const tables = join(dir, 'tables.db');
    buildDatabase(tables, ['CREATE TABLE other (id TEXT)'], 0);
    expectSchemaRefused(
      () => ensureWorkExecutionSchema(openStateDatabase({ filePath: tables, create: false })),
      { reason: 'schema-incomplete' },
    );
    expect(readBuiltSchema(tables)).toEqual({ version: 0, names: ['other'] });
  });

  it('refuses version 1 when a table or index is missing, defined differently or added', () => {
    const dir = makeDir();
    const [storeState, attempt, workOrderIndex, updatedAtIndex] = ALL_OBJECTS;

    const cases: { name: string; statements: string[]; expect: RefusalExpectation }[] = [
      {
        name: 'without strict',
        statements: [storeState.replace(') STRICT', ')'), attempt, workOrderIndex, updatedAtIndex],
        expect: { reason: 'schema-differs', named: 'store_state' },
      },
      {
        name: 'without check',
        statements: [
          `CREATE TABLE store_state (
  store TEXT PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL,
  generation TEXT NOT NULL,
  changed_at TEXT NOT NULL
) STRICT`,
          attempt,
          workOrderIndex,
          updatedAtIndex,
        ],
        expect: { reason: 'schema-differs', named: 'store_state' },
      },
      {
        name: 'without primary key',
        statements: [
          storeState.replace('store TEXT PRIMARY KEY NOT NULL', 'store TEXT NOT NULL'),
          attempt,
          workOrderIndex,
          updatedAtIndex,
        ],
        expect: { reason: 'schema-differs', named: 'store_state' },
      },
      {
        name: 'with one more column',
        statements: [
          storeState.replace('  changed_at TEXT NOT NULL\n) STRICT', '  changed_at TEXT NOT NULL,\n  extra TEXT\n) STRICT'),
          attempt,
          workOrderIndex,
          updatedAtIndex,
        ],
        expect: { reason: 'schema-differs', named: 'store_state' },
      },
      {
        name: 'index on another column',
        statements: [
          storeState,
          attempt,
          'CREATE INDEX attempt_work_order ON attempt (updated_at)',
          updatedAtIndex,
        ],
        expect: { reason: 'schema-differs', named: 'attempt_work_order' },
      },
      {
        name: 'a unique index in its place',
        statements: [
          storeState,
          attempt,
          workOrderIndex,
          'CREATE UNIQUE INDEX attempt_updated_at ON attempt (updated_at)',
        ],
        expect: { reason: 'schema-differs', named: 'attempt_updated_at' },
      },
      {
        name: 'an extra trigger',
        statements: [
          ...ALL_OBJECTS,
          'CREATE TRIGGER attempt_tr AFTER INSERT ON attempt BEGIN SELECT 1; END',
        ],
        expect: { reason: 'schema-differs', without: ['attempt_tr'] },
      },
      {
        name: 'a trigger sharing an index name, stored before it',
        statements: [
          storeState,
          attempt,
          'CREATE TRIGGER attempt_work_order AFTER INSERT ON attempt BEGIN SELECT 1; END',
          workOrderIndex,
          updatedAtIndex,
        ],
        expect: { reason: 'schema-differs' },
      },
      {
        name: 'an extra table named like a reserved key',
        statements: [...ALL_OBJECTS, 'CREATE TABLE sqlitexfoo (id TEXT) STRICT'],
        expect: { reason: 'schema-differs', without: ['sqlitexfoo'] },
      },
      {
        name: 'a missing index',
        statements: [storeState, attempt, workOrderIndex],
        expect: { reason: 'schema-incomplete', named: 'attempt_updated_at' },
      },
      {
        name: 'both indexes missing',
        statements: [storeState, attempt],
        expect: { reason: 'schema-incomplete', named: 'attempt_work_order' },
      },
    ];

    for (const single of cases) {
      const filePath = join(dir, `${single.name.replace(/[^a-z]+/gi, '-')}.db`);
      buildDatabase(filePath, single.statements, 1);
      expectSchemaRefused(
        () => ensureWorkExecutionSchema(openStateDatabase({ filePath, create: false })),
        single.expect,
      );
      const names = single.statements
        .map((sql) => /CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER) (\S+)/.exec(sql)?.[1] ?? '')
        .filter((name) => name !== '')
        .sort();
      expect(readBuiltSchema(filePath), `${single.name}: ${JSON.stringify(names)}`).toEqual({
        version: 1,
        names,
      });
    }
  });
  it('refuses a definition over 4,000 characters and an extra table named constructor, without repeating the name', () => {
    const dir = makeDir();
    const [, attempt, workOrderIndex, updatedAtIndex] = ALL_OBJECTS;
    const padding = 'a'.repeat(4_200);

    const long = join(dir, 'long.db');
    buildDatabase(
      long,
      [
        `CREATE TABLE store_state ( /* ${padding} */
  store TEXT PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shadow', 'database')),
  generation TEXT NOT NULL,
  changed_at TEXT NOT NULL
) STRICT`,
        attempt,
        workOrderIndex,
        updatedAtIndex,
      ],
      1,
    );
    expectSchemaRefused(
      () => ensureWorkExecutionSchema(openStateDatabase({ filePath: long, create: false })),
      { reason: 'schema-differs', without: [padding] },
    );

    const reserved = join(dir, 'reserved.db');
    buildDatabase(
      reserved,
      [...ALL_OBJECTS, 'CREATE TABLE constructor (id TEXT) STRICT'],
      1,
    );
    expectSchemaRefused(
      () => ensureWorkExecutionSchema(openStateDatabase({ filePath: reserved, create: false })),
      { reason: 'schema-differs', without: ['constructor'] },
    );
  });

  it('a process killed before the commit leaves an empty database that the next one prepares', async () => {
    const dir = makeDir();
    const filePath = makeFile(dir);

    const code = `${childCode()}
const db = database.openStateDatabase({ filePath: ${JSON.stringify(filePath)}, create: false });
const realWrite = db.write.bind(db);
db.write = (work) => realWrite((statements) => {
  const result = work(statements);
  const version = statements.get('PRAGMA user_version');
  if (version !== null && typeof version === 'object' && version.user_version === 1) {
    console.log('prepared');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  }
  return result;
});
schema.ensureWorkExecutionSchema(db);
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const prepared = new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('prepared')) resolve();
      });
      child.on('error', reject);
      child.on('close', () => reject(new Error(`child exited before preparing: ${stderr}`)));
    });
    await prepared;
    child.kill('SIGKILL');
    expect(await exited(child)).toBeNull();

    const db = openStateDatabase({ filePath, create: false });
    const after = db.read((statements) => {
      const version = statements.get('PRAGMA user_version') as { user_version: number };
      const rows = statements.all(
        "SELECT name FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'",
      ) as { name: string }[];
      return { version: version.user_version, names: rows.map((row) => row.name) };
    });
    expect(after).toEqual({ version: 0, names: [] });
    expect(ensureWorkExecutionSchema(db)).toEqual({ status: 'created', version: 1 });
    expect(schemaNamesOf(db)).toEqual(['attempt', 'attempt_updated_at', 'attempt_work_order', 'store_state']);
    db.close();
  }, 30_000);

  it('passes a busy refusal on and creates nothing', () => {
    const dir = makeDir();
    const filePath = makeFile(dir);
    const db = openStateDatabase({ filePath, create: false, busyTimeoutMs: 200 });

    const holder = openStateConnection({ filePath, create: false });
    try {
      holder.exec('BEGIN IMMEDIATE');
      let thrownByWrite: unknown;
      const realWrite = db.write.bind(db);
      db.write = (work) => {
        try {
          return realWrite(work);
        } catch (error) {
          thrownByWrite = error;
          throw error;
        }
      };
      let caught: unknown;
      try {
        ensureWorkExecutionSchema(db);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(thrownByWrite);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { reason?: unknown }).reason).toBe('busy');
      expect((caught as Error).message).toContain(basename(filePath));
      expect((caught as Error).message).not.toMatch(/database is locked/i);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }

    expect(readBuiltSchema(filePath)).toEqual({ version: 0, names: [] });
    expect(ensureWorkExecutionSchema(db)).toEqual({ status: 'created', version: 1 });
    db.close();
  });

  it('bounds all four schema text columns when reading them from the database', () => {
    const filePath = join(makeDir(), 'state.db');
    const db = openStateDatabase({ filePath, create: true });
    const queries: string[] = [];
    const wrapped: StateDatabase = {
      read: (work) =>
        db.read((statements) =>
          work({
            run: (sql, ...values) => statements.run(sql, ...values),
            get: (sql, ...values) => statements.get(sql, ...values),
            all: (sql, ...values) => {
              queries.push(sql.replace(/\s+/g, ' '));
              return statements.all(sql, ...values);
            },
          }),
        ),
      write: (work) => db.write(work),
      writeCount: () => db.writeCount(),
      close: () => db.close(),
    };

    expect(ensureWorkExecutionSchema(wrapped)).toEqual({ status: 'created', version: 1 });
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      for (const column of ['type', 'name', 'tbl_name', 'sql']) {
        expect(query).toContain(`substr(${column}, 1, 4001) AS ${column}`);
      }
    }
    db.close();
  });

  it('the tables refuse a missing id, a wrong type and an unknown mode, and accept an attempt without a state', () => {
    const filePath = join(makeDir(), 'state.db');
    const db = openStateDatabase({ filePath, create: true });
    expect(ensureWorkExecutionSchema(db)).toEqual({ status: 'created', version: 1 });

    expect(() =>
      db.write((statements) => {
        statements.run(
          "INSERT INTO attempt (work_order_id, revision, body) VALUES ('w1', 1, '{}')",
        );
      }),
    ).toThrow();
    expect(() =>
      db.write((statements) => {
        statements.run(
          "INSERT INTO attempt (id, work_order_id, revision, body) VALUES ('a1', 'w1', 'not a number', '{}')",
        );
      }),
    ).toThrow();
    expect(() =>
      db.write((statements) => {
        statements.run(
          "INSERT INTO store_state (store, mode, generation, changed_at) VALUES ('s1', 'unknown', 'g1', 't1')",
        );
      }),
    ).toThrow();

    db.write((statements) => {
      statements.run(
        "INSERT INTO attempt (id, work_order_id, revision, body) VALUES ('a2', 'w1', 1, '{}')",
      );
    });
    const stored = db.read((statements) =>
      statements.get("SELECT state FROM attempt WHERE id = 'a2'") as { state: string | null },
    );
    expect(stored.state).toBeNull();
    db.close();
  });
});
