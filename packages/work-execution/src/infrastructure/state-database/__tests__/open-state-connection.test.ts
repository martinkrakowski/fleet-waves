import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { NodeSqlite } from '../node-sqlite.js';
import {
  openStateConnection,
  stateDatabaseReasonOf,
  StateDatabaseRefusedError,
  type OpenStateConnectionOptions,
  type StateDatabaseReason,
} from '../open-state-connection.js';

const SQLITE = (await import('node:sqlite')).DatabaseSync;
const SOURCE_URL = pathToFileURL(join(import.meta.dirname, '..', 'open-state-connection.ts')).href;

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'open-state-connection-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectNoSideFiles(filePath: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    expect(existsSync(`${filePath}${suffix}`), `${suffix} must not exist`).toBe(false);
  }
}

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
  expect(refusal.message).not.toMatch(/database is locked|not a database|unable to open/i);
  return refusal;
}

interface FakeState {
  readonly sqlite: NodeSqlite;
  readonly closeCount: () => number;
  readonly opens: readonly { readonly arg: unknown; readonly options: unknown }[];
  readonly executed: readonly string[];
}

function fakeSqlite(config: {
  readonly failOn?: string;
  readonly failError?: unknown;
  readonly journalModeAnswer?: string;
} = {}): FakeState {
  let fileCloses = 0;
  const opens: { readonly arg: unknown; readonly options: unknown }[] = [];
  const executed: string[] = [];

  class FakeDatabaseSync {
    readonly isFile: boolean;
    constructor(arg?: unknown, options?: unknown) {
      this.isFile = arg !== ':memory:';
      if (this.isFile) opens.push({ arg, options });
    }
    prepare(statement: string): { get: () => unknown } {
      return {
        get: () => {
          if (statement === config.failOn && config.failError !== undefined) throw config.failError;
          if (statement === 'SELECT sqlite_version() AS version') return { version: '3.51.3' };
          if (statement === 'PRAGMA schema_version') return { schema_version: 0 };
          if (statement === 'PRAGMA journal_mode') return { journal_mode: 'delete' };
          if (statement === 'PRAGMA journal_mode = WAL') {
            return { journal_mode: config.journalModeAnswer ?? 'wal' };
          }
          throw new Error('unexpected statement');
        },
      };
    }
    exec(statement: string): void {
      executed.push(statement);
    }
    close(): void {
      if (this.isFile) fileCloses += 1;
    }
  }

  return {
    sqlite: { DatabaseSync: FakeDatabaseSync } as unknown as NodeSqlite,
    closeCount: () => fileCloses,
    opens,
    executed,
  };
}

function sqliteError(errcode: number): Error {
  return Object.assign(new Error('raw sqlite message that must not be echoed'), {
    code: 'ERR_SQLITE_ERROR',
    errcode,
  });
}

/**
 * A database with the rollback journal a writer leaves when it dies in the middle of a transaction: both
 * files are copied while a real transaction is open and has already written changed pages to the database.
 */
function makeHotJournal(dir: string): string {
  const source = join(dir, 'source.db');
  const filePath = join(dir, 'hot.db');
  const writer = new SQLITE(source);
  try {
    writer.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, text TEXT)');
    const insert = writer.prepare('INSERT INTO item (text) VALUES (?)');
    for (let index = 0; index < 50; index += 1) insert.run('before'.repeat(300));
    writer.exec('PRAGMA cache_size = 1');
    writer.exec('BEGIN IMMEDIATE');
    writer.exec("UPDATE item SET text = replace(text, 'before', 'behind')");
    for (const suffix of ['', '-journal']) {
      writeFileSync(`${filePath}${suffix}`, readFileSync(`${source}${suffix}`), { mode: 0o600 });
      chmodSync(`${filePath}${suffix}`, 0o600);
    }
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }
  return filePath;
}

describe('openStateConnection', () => {
  it('creates the file and its side files with mode 600 and sets WAL and full synchronisation', () => {
    const dir = makeDir();
    const filePath = join(dir, 'created.db');

    const connection = openStateConnection({ filePath, create: true });
    try {
      expect(statSync(filePath).mode & 0o7777).toBe(0o600);
      connection.exec('CREATE TABLE marker (id INTEGER)');
      for (const path of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
        expect(existsSync(path)).toBe(true);
        expect(statSync(path).mode & 0o7777).toBe(0o600);
      }
      expect(connection.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      expect(connection.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
    } finally {
      connection.close();
    }

    const reopened = openStateConnection({ filePath, create: false });
    try {
      expect(reopened.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      expect(reopened.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
      expect(statSync(filePath).mode & 0o7777).toBe(0o600);
    } finally {
      reopened.close();
    }

    const empty = join(dir, 'empty.db');
    writeFileSync(empty, '', { mode: 0o600 });
    chmodSync(empty, 0o600);
    const zeroByte = openStateConnection({ filePath: empty, create: true });
    try {
      expect(zeroByte.prepare('PRAGMA schema_version').get()).toMatchObject({ schema_version: 0 });
      expect(zeroByte.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    } finally {
      zeroByte.close();
    }
  });

  it('refuses a missing Node module and every version answer that is not 3.51.3 or newer without touching the file', () => {
    const dir = makeDir();
    const filePath = join(dir, 'absent.db');

    expectRefused(
      () => openStateConnection({ filePath, create: true }, { loadSqlite: () => null }),
      'sqlite-missing',
      filePath,
    );
    expect(existsSync(filePath)).toBe(false);
    expectNoSideFiles(filePath);

    const badAnswers: unknown[] = [
      '3.51.2',
      '3.50.99',
      '2.0.0',
      '3.51',
      '3.51.3.1',
      '3.51.x',
      '',
      '3.51.3 ',
      '3.51.3'.padEnd(33, '0'),
      null,
      undefined,
      3.513,
      {},
      { version: null },
      { version: undefined },
      { version: 3.513 },
      { version: ['3', '51', '3'] },
      { version: '3.51.2' },
      { version: '3.51.3-rc' },
    ];
    for (const answer of badAnswers) {
      expectRefused(
        () => openStateConnection({ filePath, create: true }, { readVersion: () => answer }),
        'sqlite-too-old',
        filePath,
      );
      expect(existsSync(filePath)).toBe(false);
      expectNoSideFiles(filePath);
    }

    for (const answer of [{ version: '3.51.3' }, { version: '3.52.0' }, { version: '4.0.0' }]) {
      const connection = openStateConnection({ filePath, create: true }, { readVersion: () => answer });
      connection.close();
      expect(statSync(filePath).mode & 0o7777).toBe(0o600);
      rmSync(filePath);
      expectNoSideFiles(filePath);
    }
  });

  it('names the reason for a missing, special, wrongly protected, unreachable or foreign file and creates nothing', () => {
    const dir = makeDir();

    const missing = join(dir, 'missing.db');
    expectRefused(() => openStateConnection({ filePath: missing, create: false }), 'file-missing', missing);
    expect(existsSync(missing)).toBe(false);
    expectNoSideFiles(missing);

    const absentFolder = join(dir, 'no-such-folder', 'state.db');
    expectRefused(
      () => openStateConnection({ filePath: absentFolder, create: true }),
      'file-missing',
      absentFolder,
    );
    expect(existsSync(dirname(absentFolder))).toBe(false);

    const folder = join(dir, 'folder.db');
    mkdirSync(folder);
    expectRefused(() => openStateConnection({ filePath: folder, create: false }), 'file-not-regular', folder);
    expectRefused(() => openStateConnection({ filePath: folder, create: true }), 'file-not-regular', folder);
    expectNoSideFiles(folder);

    const target = join(dir, 'target.db');
    writeFileSync(target, '', { mode: 0o600 });
    chmodSync(target, 0o600);
    const link = join(dir, 'link.db');
    symlinkSync(target, link);
    expectRefused(() => openStateConnection({ filePath: link, create: false }), 'file-not-regular', link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expectNoSideFiles(link);

    const loose = join(dir, 'loose.db');
    writeFileSync(loose, '', { mode: 0o644 });
    chmodSync(loose, 0o644);
    expectRefused(() => openStateConnection({ filePath: loose, create: true }), 'file-permissions', loose);
    expect(statSync(loose).mode & 0o7777).toBe(0o644);
    expectNoSideFiles(loose);

    const belowFile = join(target, 'child.db');
    expectRefused(
      () => openStateConnection({ filePath: belowFile, create: true }),
      'file-unreadable',
      belowFile,
    );
    expectRefused(
      () => openStateConnection({ filePath: belowFile, create: false }),
      'file-unreadable',
      belowFile,
    );
    expectNoSideFiles(belowFile);

    const foreign = join(dir, 'foreign.db');
    const bytes = Buffer.from('this is not an SQLite database file'.repeat(8));
    writeFileSync(foreign, bytes, { mode: 0o600 });
    chmodSync(foreign, 0o600);
    expectRefused(() => openStateConnection({ filePath: foreign, create: false }), 'file-damaged', foreign);
    expectRefused(() => openStateConnection({ filePath: foreign, create: true }), 'file-damaged', foreign);
    expect(readFileSync(foreign)).toEqual(bytes);
    expect(statSync(foreign).mode & 0o7777).toBe(0o600);
    expectNoSideFiles(foreign);
  });

  it('six processes that open the same new file at once all succeed', async () => {
    const dir = makeDir();
    for (let round = 0; round < 3; round += 1) {
      const filePath = join(dir, `contended-${round}.db`);
      const startFile = join(dir, `start-${round}.flag`);
      const code = `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { openStateConnection } = await import(${JSON.stringify(SOURCE_URL)});
console.log('ready');
while (!existsSync(${JSON.stringify(startFile)})) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
const connection = openStateConnection({ filePath: ${JSON.stringify(filePath)}, create: true });
console.log(connection.prepare('PRAGMA journal_mode').get().journal_mode);
connection.close();
`;
      const children = Array.from({ length: 6 }, () =>
        spawn(process.execPath, ['--input-type=module', '-e', code], {
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
      const results = children.map(
        (child) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
            let stdout = '';
            let stderr = '';
            child.stdout?.on('data', (chunk: Buffer) => {
              stdout += chunk.toString();
            });
            child.stderr?.on('data', (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (exitCode) => resolve({ code: exitCode, stdout, stderr }));
          }),
      );
      const readyResults = children.map(
        (child) =>
          new Promise<void>((resolve, reject) => {
            let text = '';
            child.stdout?.on('data', (chunk: Buffer) => {
              text += chunk.toString();
              if (text.includes('ready')) resolve();
            });
            child.on('error', reject);
            child.on('close', () => reject(new Error(`child exited before ready: ${text}`)));
          }),
      );
      await Promise.all(readyResults);
      writeFileSync(startFile, 'go');
      const finished = await Promise.all(results);
      for (const result of finished) {
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout.trim().split('\n')).toEqual(['ready', 'wal']);
      }
      expect(statSync(filePath).mode & 0o7777).toBe(0o600);
    }
  }, 60_000);

  it('maps each SQLite code to its reason, masks extended codes, and closes the connection on every refusal', () => {
    const dir = makeDir();
    const filePath = join(dir, 'codes.db');
    writeFileSync(filePath, '', { mode: 0o600 });
    chmodSync(filePath, 0o600);

    const baseline = fakeSqlite();
    const opened = openStateConnection(
      { filePath, create: false, busyTimeoutMs: 123 },
      { loadSqlite: () => baseline.sqlite },
    );
    expect(baseline.opens).toHaveLength(1);
    const url = baseline.opens[0].arg as URL;
    expect(url.protocol).toBe('file:');
    expect(url.search).toBe('?mode=rw');
    expect(url.pathname).toMatch(/^\/(?:proc\/self|dev)\/fd\/\d+$/);
    expect(baseline.opens[0].options).toEqual({ timeout: 123 });
    expect(baseline.executed).toEqual(['PRAGMA synchronous = FULL']);
    expect(baseline.closeCount()).toBe(0);
    opened.close();

    const cases: readonly [number, StateDatabaseReason | null, string][] = [
      [5, 'busy', 'PRAGMA journal_mode = WAL'],
      [6, 'busy', 'PRAGMA journal_mode = WAL'],
      [261, 'busy', 'PRAGMA journal_mode = WAL'],
      [8, 'write-failed', 'PRAGMA schema_version'],
      [10, 'write-failed', 'PRAGMA schema_version'],
      [13, 'write-failed', 'PRAGMA schema_version'],
      [522, 'write-failed', 'PRAGMA schema_version'],
      [11, 'file-damaged', 'PRAGMA schema_version'],
      [26, 'file-damaged', 'PRAGMA schema_version'],
      [14, 'file-unreadable', 'PRAGMA schema_version'],
      [1, null, 'PRAGMA schema_version'],
    ];
    for (const [errcode, reason, failOn] of cases) {
      const failure = sqliteError(errcode);
      const state = fakeSqlite({ failOn, failError: failure });
      expect(stateDatabaseReasonOf(failure)).toBe(reason);
      let caught: unknown;
      try {
        openStateConnection(
          { filePath, create: false, busyTimeoutMs: 0 },
          { loadSqlite: () => state.sqlite },
        );
      } catch (error) {
        caught = error;
      }
      if (reason === null) {
        expect(caught).toBe(failure);
      } else {
        expectRefused(() => {
          throw caught;
        }, reason, filePath);
      }
      expect(state.closeCount()).toBe(1);
    }

    const stuck = fakeSqlite({ journalModeAnswer: 'delete' });
    expectRefused(
      () => openStateConnection({ filePath, create: false }, { loadSqlite: () => stuck.sqlite }),
      'write-failed',
      filePath,
    );
    expect(stuck.closeCount()).toBe(1);
    expect(stuck.executed).toEqual([]);

    const raw = new Error('unrelated failure');
    const broken = fakeSqlite({ failOn: 'PRAGMA schema_version', failError: raw });
    let caught: unknown;
    try {
      openStateConnection({ filePath, create: false }, { loadSqlite: () => broken.sqlite });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(raw);
    expect(stateDatabaseReasonOf(raw)).toBeNull();
    expect(stateDatabaseReasonOf(null)).toBeNull();
    expect(stateDatabaseReasonOf({ code: 'ERR_SQLITE_ERROR', errcode: '5' })).toBeNull();
    expect(broken.closeCount()).toBe(1);
  });

  it('refuses as busy when another connection keeps the file locked until the wait ends', () => {
    const dir = makeDir();
    for (const [index, lock] of ['BEGIN EXCLUSIVE', 'BEGIN IMMEDIATE'].entries()) {
      const filePath = join(dir, `locked-${index}.db`);
      writeFileSync(filePath, '', { mode: 0o600 });
      chmodSync(filePath, 0o600);
      const holder = new SQLITE(filePath);
      holder.exec(lock);

      const started = Date.now();
      expectRefused(
        () => openStateConnection({ filePath, create: false, busyTimeoutMs: 200 }),
        'busy',
        filePath,
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(180);
      expect(existsSync(`${filePath}-wal`)).toBe(false);
      expect(existsSync(`${filePath}-shm`)).toBe(false);

      holder.exec('ROLLBACK');
      holder.close();

      const opened = openStateConnection({ filePath, create: false, busyTimeoutMs: 200 });
      try {
        expect(opened.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
        expect(opened.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
      } finally {
        opened.close();
      }

      const walHolder = new SQLITE(filePath);
      walHolder.exec('BEGIN IMMEDIATE');
      const inWal = openStateConnection({ filePath, create: false, busyTimeoutMs: 200 });
      try {
        expect(inWal.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      } finally {
        inWal.close();
      }
      walHolder.exec('ROLLBACK');
      walHolder.close();
    }
  });

  it('refuses a relative path and a wait outside 0 to 10,000 before it touches anything', () => {
    const dir = makeDir();
    const existing = join(dir, 'existing.db');
    writeFileSync(existing, '', { mode: 0o600 });
    chmodSync(existing, 0o600);
    const before = readFileSync(existing);
    const absent = join(dir, 'absent.db');

    const invalid: readonly (readonly [string, number | undefined])[] = [
      ['relative.db', undefined],
      ['', undefined],
      [existing, -1],
      [existing, 10_001],
      [existing, 10.5],
      [existing, Number.NaN],
      [existing, '100' as unknown as number],
      [existing, null as unknown as number],
    ];
    for (const [filePath, busyTimeoutMs] of invalid) {
      expect(() => openStateConnection({ filePath, create: false, busyTimeoutMs })).toThrow(TypeError);
    }
    expect(() => openStateConnection({ filePath: absent, create: true, busyTimeoutMs: 10_001 })).toThrow(
      TypeError,
    );
    expect(() => openStateConnection({ filePath: 'relative.db', create: true })).toThrow(TypeError);
    expect(() =>
      openStateConnection({ filePath: existing } as unknown as OpenStateConnectionOptions),
    ).toThrow(TypeError);

    expect(existsSync(absent)).toBe(false);
    expect(existsSync(join(process.cwd(), 'relative.db'))).toBe(false);
    expect(readFileSync(existing)).toEqual(before);
    expectNoSideFiles(existing);
  });

  it('opens with mode=ro without configuring WAL when readOnly is true and refuses create with readOnly', () => {
    const dir = makeDir();
    const filePath = join(dir, 'delete-mode.db');
    const seed = new SQLITE(filePath);
    seed.exec('CREATE TABLE marker (id INTEGER)');
    seed.close();
    chmodSync(filePath, 0o600);
    const before = readFileSync(filePath);

    const fake = fakeSqlite();
    openStateConnection({ filePath, create: false, readOnly: true }, { loadSqlite: () => fake.sqlite }).close();
    expect(String(fake.opens[0]?.arg)).toMatch(/\?mode=ro$/);
    expect(fake.executed).toEqual([]);

    const reader = openStateConnection({ filePath, create: false, readOnly: true });
    try {
      expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'delete' });
      let refusal: unknown;
      try {
        reader.exec('INSERT INTO marker (id) VALUES (1)');
      } catch (error) {
        refusal = error;
      }
      expect(stateDatabaseReasonOf(refusal)).toBe('write-failed');
    } finally {
      reader.close();
    }
    expect(readFileSync(filePath)).toEqual(before);
    expectNoSideFiles(filePath);

    const absent = join(dir, 'absent.db');
    expect(() => openStateConnection({ filePath: absent, create: true, readOnly: true })).toThrow(TypeError);
    for (const readOnly of ['true', 1, null]) {
      expect(() =>
        openStateConnection({ filePath: absent, create: true, readOnly } as unknown as OpenStateConnectionOptions),
      ).toThrow(TypeError);
    }
    expect(existsSync(absent)).toBe(false);
  });

  it('refuses a hot rollback journal when opened readOnly without modifying the database or journal', () => {
    const filePath = makeHotJournal(makeDir());
    const database = readFileSync(filePath);
    const journal = readFileSync(`${filePath}-journal`);

    expectRefused(() => openStateConnection({ filePath, create: false, readOnly: true }), 'write-failed', filePath);
    expect(readFileSync(filePath).equals(database)).toBe(true);
    expect(readFileSync(`${filePath}-journal`).equals(journal)).toBe(true);

    // The journal really was hot: a writable open rolls the interrupted transaction back.
    openStateConnection({ filePath, create: false }).close();
    expect(readFileSync(filePath).equals(database)).toBe(false);
    expect(existsSync(`${filePath}-journal`)).toBe(false);
  });
});
