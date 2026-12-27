/** `fleet-v2 state db shadow|verify attempts`: the shadow copy of the attempt store and its comparison. */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AttemptRepositoryAdapter, startAttemptShadow, withFileLock, type AttemptRecord } from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const dirs: string[] = [];
// A command without --state-dir must never reach a directory named by the host's environment.
beforeEach(() => {
  vi.stubEnv('FLEET_STATE_DIR', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-state-db-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => path.join(dir, 'attempts.json');
const databaseFile = (dir: string): string => path.join(dir, 'work-execution.db');

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
  const code = await runCli(argv, io);
  return { code, out: out.join(''), err: err.join('') };
}

const shadow = (dir: string) => run(['--state-dir', dir, 'state', 'db', 'shadow', 'attempts']);
const verify = (dir: string) => run(['--state-dir', dir, 'state', 'db', 'verify', 'attempts']);

function attempt(id: string, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'work-1',
    kind: 'initial',
    revision: 0,
    worktreePath: `/secret-path/${id}`,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
    ...over,
  } as AttemptRecord;
}

async function seed(dir: string, ...ids: string[]): Promise<void> {
  const store = new AttemptRepositoryAdapter({ stateDir: dir });
  for (const id of ids) await store.saveAttempt(attempt(id));
}

type Stored = Record<string, unknown>;
const readRecords = (dir: string): Stored[] => JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as Stored[];
const writeRecords = (dir: string, records: readonly unknown[]): void =>
  writeFileSync(attemptsFile(dir), JSON.stringify(records));

function query(dir: string, sql: string): unknown[] {
  const database = new DatabaseSync(databaseFile(dir), { readOnly: true });
  try {
    return database.prepare(sql).all().map((row) => ({ ...(row as object) }));
  } finally {
    database.close();
  }
}

function change(dir: string, sql: string): void {
  const database = new DatabaseSync(databaseFile(dir));
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

const rowIds = (dir: string): unknown[] => query(dir, 'SELECT id FROM attempt ORDER BY id');
const stateRows = (dir: string): unknown[] => query(dir, 'SELECT store, mode, generation FROM store_state');

const equalLine = (count: number, lines = 0): string =>
  `state db verify: ${count} equal, 0 differing, 0 only in the file, 0 only in the database, ${lines} shadow error lines\n`;

const refusal = (action: string, reason: string) => ({
  code: 1,
  out: '',
  err: `state db ${action}: refused (${reason})\n`,
});

describe('state db shadow and verify', () => {
  it('shadow imports every attempt, sets the row and verify then finds no difference', async () => {
    const dir = makeDir();
    await seed(dir, 'a', 'b', '__proto__x');
    const before = readFileSync(attemptsFile(dir));

    expect(await shadow(dir)).toEqual({
      code: 0,
      out: 'state db shadow: attempts in shadow, 3 records imported\n',
      err: '',
    });
    expect(rowIds(dir)).toEqual([{ id: '__proto__x' }, { id: 'a' }, { id: 'b' }]);
    expect(stateRows(dir)).toEqual([
      { store: 'attempts', mode: 'shadow', generation: expect.stringMatching(/^[0-9a-f]{32}$/) },
    ]);
    expect(await verify(dir)).toEqual({ code: 0, out: equalLine(3), err: '' });
    expect(readFileSync(attemptsFile(dir))).toEqual(before);

    writeFileSync(path.join(dir, 'attempts-shadow-errors.jsonl'), '{}\n{}\n');
    expect(await verify(dir)).toEqual({
      code: 1,
      out: equalLine(3, 2),
      err: 'state db verify: refused (shadow-errors-present)\n',
    });
  });

  it('verify names a changed, a missing and an extra record and prints no record text', async () => {
    const dir = makeDir();
    await seed(dir, 'kept', 'changed', 'gone-from-database');
    await shadow(dir);
    const extra = `extra\n\u2028${'x'.repeat(200)}`;
    const records = readRecords(dir);
    writeRecords(dir, [records[0], { ...records[1], worktreePath: '/secret-path/other' }, records[2]]);
    change(
      dir,
      "DELETE FROM attempt WHERE id = 'gone-from-database'; " +
        `INSERT INTO attempt (id, work_order_id, revision, body) VALUES ('${extra}', 'w', 0, ` +
        `'${JSON.stringify(attempt(extra, { workOrderId: 'w' }))}')`,
    );
    const rowsBefore = query(dir, 'SELECT * FROM attempt ORDER BY id');

    const result = await verify(dir);
    expect(result).toEqual({
      code: 1,
      out:
        'state db verify: 1 equal, 1 differing, 1 only in the file, 1 only in the database, 0 shadow error lines\n' +
        'differing: changed\n' +
        'only in the file: gone-from-database\n' +
        `only in the database: extra??${'x'.repeat(121)}\n`,
      err: '',
    });
    expect(result.out).not.toContain('secret-path');
    expect(query(dir, 'SELECT * FROM attempt ORDER BY id')).toEqual(rowsBefore);

    // Each direction alone is a difference.
    await shadow(dir);
    change(dir, "DELETE FROM attempt WHERE id = 'kept'");
    expect((await verify(dir)).code).toBe(1);
    await shadow(dir);
    writeRecords(dir, readRecords(dir).slice(1));
    expect((await verify(dir)).code).toBe(1);
  });

  it('names at most fifty ids of one kind and counts them all', async () => {
    const dir = makeDir();
    writeRecords(dir, []);
    await shadow(dir);
    writeRecords(
      dir,
      Array.from({ length: 60 }, (_, index) => attempt(`id-${index}`)),
    );
    const { out } = await verify(dir);
    expect(out).toContain('0 equal, 0 differing, 60 only in the file');
    expect(out.match(/^only in the file: /gm)).toHaveLength(50);
  });

  it('running shadow again removes rows that the file no longer holds', async () => {
    const dir = makeDir();
    await seed(dir, 'a', 'b');
    await shadow(dir);
    const first = stateRows(dir);
    writeRecords(dir, readRecords(dir).slice(1));

    expect((await shadow(dir)).out).toBe('state db shadow: attempts in shadow, 1 records imported\n');
    expect(rowIds(dir)).toEqual([{ id: 'b' }]);
    expect(stateRows(dir)).not.toEqual(first);

    rmSync(attemptsFile(dir));
    expect((await shadow(dir)).code).toBe(0);
    expect(rowIds(dir)).toEqual([]);
    expect(existsSync(attemptsFile(dir))).toBe(false);
  });

  it('refuses an unreadable, unknown-version or duplicate file and writes no row', async () => {
    const good = attempt('a', { schemaVersion: 1 });
    const cases: readonly (readonly [string, string])[] = [
      ['{not json', 'file-unreadable'],
      ['{"0":{},"length":1}', 'file-unreadable'],
      [JSON.stringify([good, { ...good, id: null }]), 'file-unreadable'],
      [JSON.stringify([good, { id: 'b' }]), 'file-unreadable'],
      [JSON.stringify([good, { ...good, id: 'b', fixNumber: 'one' }]), 'file-unreadable'],
      [JSON.stringify([good, { ...good, id: 'b', schemaVersion: 99 }]), 'unknown-version'],
      [JSON.stringify([good, good]), 'duplicate-id'],
    ];
    for (const [text, reason] of cases) {
      const dir = makeDir();
      writeFileSync(attemptsFile(dir), text);
      expect(await shadow(dir)).toEqual(refusal('shadow', reason));
      expect(existsSync(databaseFile(dir))).toBe(false);
      expect(readFileSync(attemptsFile(dir), 'utf8')).toBe(text);
    }

    // With rows already there, a refused file leaves them and the row as they were.
    const dir = makeDir();
    await seed(dir, 'a');
    await shadow(dir);
    const before = stateRows(dir);
    writeFileSync(attemptsFile(dir), '{not json');
    expect(await shadow(dir)).toEqual(refusal('shadow', 'file-unreadable'));
    expect(await verify(dir)).toEqual(refusal('verify', 'file-unreadable'));
    expect(rowIds(dir)).toEqual([{ id: 'a' }]);
    expect(stateRows(dir)).toEqual(before);
  });

  it('refuses a switched store and a verify without a shadow', async () => {
    const empty = makeDir();
    await seed(empty, 'a');
    expect(await verify(empty)).toEqual(refusal('verify', 'no-shadow'));
    expect(existsSync(databaseFile(empty))).toBe(false);
    writeFileSync(databaseFile(empty), '', { mode: 0o600 });
    expect(await verify(empty)).toEqual(refusal('verify', 'no-shadow'));
    expect(readFileSync(databaseFile(empty))).toHaveLength(0);

    const absent = path.join(makeDir(), 'absent');
    expect(await verify(absent)).toEqual(refusal('verify', 'no-shadow'));
    expect(existsSync(absent)).toBe(false);

    const dir = makeDir();
    await seed(dir, 'a');
    await shadow(dir);
    change(dir, 'DELETE FROM store_state');
    expect(await verify(dir)).toEqual(refusal('verify', 'no-shadow'));

    await shadow(dir);
    change(dir, "UPDATE store_state SET mode = 'database'; DELETE FROM attempt");
    const switched = stateRows(dir);
    expect(await shadow(dir)).toEqual(refusal('shadow', 'already-switched'));
    expect(await verify(dir)).toEqual(refusal('verify', 'already-switched'));
    expect(rowIds(dir)).toEqual([]);
    expect(stateRows(dir)).toEqual(switched);

    const marked = makeDir();
    const marker = `${JSON.stringify([
      { schemaVersion: 'database', database: 'work-execution.db', store: 'attempts', generation: 'a'.repeat(32) },
    ])}\n`;
    writeFileSync(attemptsFile(marked), marker);
    expect(await shadow(marked)).toEqual(refusal('shadow', 'already-switched'));
    expect(existsSync(databaseFile(marked))).toBe(false);
    expect(readFileSync(attemptsFile(marked), 'utf8')).toBe(marker);
  });

  it('takes the file lock so that a concurrent save is in both sides', async () => {
    const dir = makeDir();
    await seed(dir, 'a');
    let pending: ReturnType<typeof shadow> | undefined;
    // This test stands for a save in progress: it holds the store's lock and then changes the file.
    await withFileLock(`${attemptsFile(dir)}.lock`, async () => {
      pending = shadow(dir);
      let done = false;
      void pending.then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(done).toBe(false);
      writeRecords(dir, [...readRecords(dir), attempt('late', { schemaVersion: 1 })]);
    });
    expect((await pending)?.code).toBe(0);
    expect(rowIds(dir)).toEqual([{ id: 'a' }, { id: 'late' }]);

    // A save after the shadow started reaches both sides.
    await seed(dir, 'after');
    expect(await verify(dir)).toEqual({ code: 0, out: equalLine(3), err: '' });
  });

  it('verify takes the file lock and compares what the holder left', async () => {
    const dir = makeDir();
    await seed(dir, 'a');
    await shadow(dir);
    let pending: ReturnType<typeof verify> | undefined;
    await withFileLock(`${attemptsFile(dir)}.lock`, async () => {
      pending = verify(dir);
      let done = false;
      void pending.then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(done).toBe(false);
      writeRecords(dir, [...readRecords(dir), attempt('late', { schemaVersion: 1 })]);
    });
    const result = await pending;
    expect(result?.code).toBe(1);
    expect(result?.out).toContain('only in the file: late\n');
  });

  it('keeps the old rows and row when the import fails part of the way', async () => {
    const dir = makeDir();
    await seed(dir, 'old');
    await shadow(dir);
    const before = stateRows(dir);
    writeRecords(dir, [
      attempt('new', { schemaVersion: 1 }),
      { ...attempt('huge', { schemaVersion: 1 }), extra: 'x'.repeat(8 * 1024 * 1024) },
    ]);

    expect(await shadow(dir)).toEqual(refusal('shadow', 'failed'));
    expect(rowIds(dir)).toEqual([{ id: 'old' }]);
    expect(stateRows(dir)).toEqual(before);
  });

  it('reports a read back that differs and leaves the store in shadow', async () => {
    const dir = makeDir();
    await seed(dir, 'a', 'b');
    const result = await startAttemptShadow(dir, {
      afterImport: () => change(dir, "DELETE FROM attempt WHERE id = 'b'"),
    });
    expect(result).toEqual({ ok: false, reason: 'read-back-differs' });
    expect(stateRows(dir)).toEqual([expect.objectContaining({ mode: 'shadow' })]);
  });

  it('treats any other store name or argument as a usage error', async () => {
    const dir = makeDir();
    await seed(dir, 'a');
    for (const words of [
      [],
      ['shadow'],
      ['shadow', 'journal'],
      ['shadow', 'attempts', 'attempts'],
      ['verify', 'attempts', '--yes'],
      ['constructor', 'attempts'],
      ['drop', 'attempts'],
    ]) {
      const result = await run(['--state-dir', dir, 'state', 'db', ...words]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('state db shadow attempts');
    }
    expect((await run(['state', 'db', 'shadow', 'attempts'])).code).toBe(2);
    expect(existsSync(databaseFile(dir))).toBe(false);
  });
});
