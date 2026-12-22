import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { installSqliteWarningFilter, loadNodeSqlite, type WarningHost } from '../node-sqlite.js';

const SQLITE_TEXT = 'SQLite is an experimental feature and might change at any time';

let dirs: string[] = [];

afterEach(async () => {
  const pending = dirs;
  dirs = [];
  await Promise.all(pending.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface RecordedCall {
  readonly self: unknown;
  readonly args: readonly unknown[];
}

function recordingHost(): { readonly host: WarningHost; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const host: WarningHost = {
    emitWarning(this: unknown, ...args: unknown[]): void {
      calls.push({ self: this, args });
    },
  };
  return { host, calls };
}

/** True when `version` is `minimum` or newer, compared number by number. */
function atLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split('.').map(Number);
  const index = minimum.findIndex((wanted, position) => parts[position] !== wanted);
  return index === -1 || parts[index] > minimum[index];
}

describe('loadNodeSqlite', () => {
  it('loads the SQLite module in vitest and writes and reads a real file with version 3.51.3 or newer', async () => {
    const sqlite = loadNodeSqlite();
    if (sqlite === null) throw new Error('the running Node has no usable SQLite module');
    const dir = await mkdtemp(join(tmpdir(), 'node-sqlite-'));
    dirs.push(dir);
    const file = join(dir, 'state.db');

    const writer = new sqlite.DatabaseSync(file);
    writer.exec('CREATE TABLE entry (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    writer.prepare('INSERT INTO entry (id, body) VALUES (?, ?)').run(1, 'first');
    writer.close();

    expect((await readFile(file)).subarray(0, 15).toString('latin1')).toBe('SQLite format 3');
    const reader = new sqlite.DatabaseSync(file);
    const row = reader.prepare('SELECT id, body, sqlite_version() AS version FROM entry').get();
    reader.close();
    expect(row).toMatchObject({ id: 1, body: 'first' });
    const version = String(row?.version);
    expect(atLeast(version, [3, 51, 3]), `SQLite ${version}`).toBe(true);
  });

  it('returns null when the running Node has no usable SQLite module', () => {
    const throwing = (): never => {
      throw new Error('no such module');
    };
    expect(loadNodeSqlite({})).toBeNull();
    expect(loadNodeSqlite({ getBuiltinModule: throwing })).toBeNull();
    expect(loadNodeSqlite({ getBuiltinModule: () => undefined })).toBeNull();
    expect(loadNodeSqlite({ getBuiltinModule: () => null })).toBeNull();
    expect(loadNodeSqlite({ getBuiltinModule: () => ({}) })).toBeNull();
    expect(loadNodeSqlite({ getBuiltinModule: () => ({ DatabaseSync: 'not a function' }) })).toBeNull();
  });
});

describe('installSqliteWarningFilter', () => {
  it('drops only the experimental warning about SQLite and passes every other warning on unchanged', () => {
    const { host, calls } = recordingHost();
    installSqliteWarningFilter(host);

    host.emitWarning(SQLITE_TEXT, 'ExperimentalWarning');
    expect(calls).toEqual([]);

    const passedOn: readonly (readonly unknown[])[] = [
      ['Another module is an experimental feature', 'ExperimentalWarning'],
      [`About this: ${SQLITE_TEXT}`, 'ExperimentalWarning'],
      [SQLITE_TEXT, 'DeprecationWarning', 'DEP0000'],
      [SQLITE_TEXT],
      [new Error(SQLITE_TEXT), 'ExperimentalWarning'],
      ['With options', { type: 'ExperimentalWarning', code: 'X', detail: 'more' }],
      [],
    ];
    for (const args of passedOn) host.emitWarning(...args);
    expect(calls.map((call) => call.args)).toEqual(passedOn);
    calls.forEach((call, index) => {
      expect(call.self).toBe(host);
      call.args.forEach((arg, position) => expect(arg).toBe(passedOn[index][position]));
    });
  });

  it('wraps the warning function once when the filter is installed twice', () => {
    const { host, calls } = recordingHost();
    const original = host.emitWarning;
    installSqliteWarningFilter(host);
    const wrapped = host.emitWarning;
    expect(wrapped).not.toBe(original);

    installSqliteWarningFilter(host);
    expect(host.emitWarning).toBe(wrapped);
    host.emitWarning('Something else', 'ExperimentalWarning');
    expect(calls).toHaveLength(1);
  });
});
