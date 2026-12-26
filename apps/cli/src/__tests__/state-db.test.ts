/** `fleet-v2 state db switch|rollback attempts`, and a verify that cannot compare everything. */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AttemptRepositoryAdapter,
  readStoreMarker,
  SHADOW_ERROR_FILE_NAME,
  type AttemptRecord,
} from '@fleet/work-execution';

import type { CliIo } from '../index.js';
import { stateDbCommand } from '../state-db.js';
import { stateCommand } from '../state.js';

const USAGE =
  'Usage: fleet-v2 --state-dir <path> state db shadow attempts | state db verify attempts | ' +
  'state db switch attempts [--yes] | state db rollback attempts [--yes]\n';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-state-db-switch-'));
  dirs.push(dir);
  return dir;
}

const attemptsFile = (dir: string): string => path.join(dir, 'attempts.json');
const databaseFile = (dir: string): string => path.join(dir, 'work-execution.db');

function attempt(id: string): AttemptRecord {
  return {
    id,
    workOrderId: 'work-1',
    kind: 'initial',
    revision: 0,
    worktreePath: `/secret-path/${id}`,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
  } as AttemptRecord;
}

const save = (dir: string, id: string): Promise<unknown> =>
  new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(attempt(id));

interface Result {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function capture(step: (io: CliIo) => Promise<number>): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await step({ stdout: (t) => out.push(t), stderr: (t) => err.push(t) });
  return { code, out: out.join(''), err: err.join('') };
}

/** A confirmation that must never be asked. */
const unasked = () => vi.fn(async (): Promise<boolean> => Promise.reject(new Error('asked')));

const db = (dir: string, words: string[], confirm: (question: string) => Promise<boolean> = unasked()) =>
  capture((io) => stateCommand(['db', ...words], io, { stateDir: dir, confirm }));

/** A directory with one attempt, in shadow. */
async function shadowed(): Promise<string> {
  const dir = makeDir();
  await save(dir, 'a');
  expect((await db(dir, ['shadow', 'attempts'])).code).toBe(0);
  return dir;
}

const bytes = (dir: string): Buffer[] => [readFileSync(attemptsFile(dir)), readFileSync(databaseFile(dir))];

const fileIds = (dir: string): string[] =>
  (JSON.parse(readFileSync(attemptsFile(dir), 'utf8')) as AttemptRecord[]).map((record) => record.id).sort();

const equalLine = (count: number): string =>
  `state db verify: ${count} equal, 0 differing, 0 only in the file, 0 only in the database, 0 shadow error lines\n`;

describe('state db switch and rollback', () => {
  it('switches attempts to database mode and rolls back to JSON end-to-end with --yes', async () => {
    const dir = await shadowed();
    const confirm = unasked();
    expect(await db(dir, ['verify', 'attempts'])).toEqual({ code: 0, out: equalLine(1), err: '' });

    const switched = await db(dir, ['switch', 'attempts', '--yes'], confirm);
    expect(switched).toEqual({
      code: 0,
      out: expect.stringMatching(
        /^state db switch: attempts in the database, 1 records, generation [0-9a-f]{8}, file backed up\n$/,
      ),
      err: '',
    });
    const marker = readFileSync(attemptsFile(dir));
    expect(readStoreMarker(marker, 'attempts').kind).toBe('marker');
    expect(await db(dir, ['verify', 'attempts'])).toEqual({
      code: 1,
      out: '',
      err: 'state db verify: refused (already-switched)\n',
    });

    await save(dir, 'b');
    expect(readFileSync(attemptsFile(dir))).toEqual(marker);

    expect(await db(dir, ['rollback', 'attempts', '--yes'], confirm)).toEqual({
      code: 0,
      out: 'state db rollback: attempts in attempts.json, 2 records\n',
      err: '',
    });
    expect(fileIds(dir)).toEqual(['a', 'b']);
    expect(await db(dir, ['verify', 'attempts'])).toEqual({ code: 0, out: equalLine(2), err: '' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks for confirmation before switch or rollback unless --yes is passed', async () => {
    const dir = await shadowed();
    for (const action of ['switch', 'rollback']) {
      const before = bytes(dir);
      for (const confirm of [
        vi.fn(async () => false),
        vi.fn(async (): Promise<boolean> => Promise.reject(new Error('no terminal'))),
      ]) {
        expect(await db(dir, [action, 'attempts'], confirm)).toEqual({
          code: 1,
          out: '',
          err: `state db ${action}: declined\n`,
        });
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(bytes(dir)).toEqual(before);
      }
      const accept = vi.fn(async (_question: string) => true);
      expect((await db(dir, [action, 'attempts'], accept)).code).toBe(0);
      expect(accept).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`state db ${action} attempts`));
      expect(bytes(dir)).not.toEqual(before);
    }
  });

  it('declines any confirmation answer other than true', async () => {
    const dir = await shadowed();
    const before = bytes(dir);
    for (const answer of ['y', 1, {}]) {
      const confirm = vi.fn(async () => answer as unknown as boolean);
      expect(await db(dir, ['switch', 'attempts'], confirm)).toEqual({
        code: 1,
        out: '',
        err: 'state db switch: declined\n',
      });
      expect(bytes(dir)).toEqual(before);
    }
  });

  it('asks on stdin when no confirmation is passed in', async () => {
    const dir = await shadowed();
    const before = bytes(dir);
    const answer = (text: string) => {
      const stdin = new PassThrough();
      stdin.end(text);
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
      return capture((io) => stateCommand(['db', 'switch', 'attempts'], io, { stateDir: dir }));
    };
    for (const text of ['', 'n\n']) {
      const result = await answer(text);
      expect(result.code).toBe(1);
      expect(result.err).toBe('state db switch: declined\n');
      expect(bytes(dir)).toEqual(before);
    }
    expect((await answer('y\n')).code).toBe(0);
    expect(bytes(dir)).not.toEqual(before);
  });

  it('refuses unknown actions, stores, flags, and reserved names with exit code 2', async () => {
    const dir = await shadowed();
    const before = bytes(dir);
    const confirm = unasked();
    const refused = { code: 2, out: '', err: USAGE };
    for (const words of [
      [],
      ['switch'],
      ['drop', 'attempts'],
      ['switch', 'lane-runs'],
      ['__proto__', 'attempts'],
      ['constructor', 'attempts'],
      ['prototype', 'attempts'],
      ['switch', '__proto__'],
      ['switch', 'constructor'],
      ['switch', 'prototype'],
      ['switch', 'attempts', '--force'],
      ['switch', 'attempts', '--yes=true'],
      ['switch', 'attempts', '--yes', '--yes'],
      ['rollback', 'attempts', '--force'],
      ['shadow', 'attempts', '--yes'],
      ['verify', 'attempts', '--yes'],
      ['switch', 'attempts', 'a'.repeat(129)],
      ['switch', 'attempts', '--yes', 'x', 'y'],
    ]) {
      expect(await db(dir, words, confirm), JSON.stringify(words)).toEqual(refused);
    }
    for (const argv of [
      null,
      undefined,
      'switch attempts',
      { 0: 'switch', 1: 'attempts', 2: '--yes', length: 3 },
      [null, 'attempts'],
      ['switch', 1],
    ]) {
      const result = await capture((io) => stateDbCommand(argv as unknown as string[], io, dir, { confirm }));
      expect(result, JSON.stringify(argv)).toEqual(refused);
    }
    expect(bytes(dir)).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('reports switch and rollback refusals with exit code 1 and no paths', async () => {
    const refusal = (action: string, reason: string) => ({
      code: 1,
      out: '',
      err: `state db ${action}: refused (${reason})\n`,
    });
    const empty = makeDir();
    await save(empty, 'a');
    expect(await db(empty, ['switch', 'attempts', '--yes'])).toEqual(refusal('switch', 'no-shadow'));
    expect(await db(empty, ['rollback', 'attempts', '--yes'])).toEqual(refusal('rollback', 'not-switched'));
    expect(existsSync(databaseFile(empty))).toBe(false);

    const dir = await shadowed();
    const lease = path.join(dir, 'conductor-driver-lease.json');
    writeFileSync(
      lease,
      JSON.stringify([{ version: 1, holderId: 'driver', fence: 1, leaseUntilIso: '2999-01-01T00:00:00.000Z' }]),
    );
    chmodSync(lease, 0o600);
    const before = bytes(dir);
    expect(await db(dir, ['switch', 'attempts', '--yes'])).toEqual(refusal('switch', 'driver-live'));
    expect(await db(dir, ['rollback', 'attempts', '--yes'])).toEqual(refusal('rollback', 'driver-live'));
    expect(bytes(dir)).toEqual(before);
  });
});

describe('state db verify', () => {
  it('reports an incomplete verify with exit code 1', async () => {
    const dir = await shadowed();
    mkdirSync(path.join(dir, SHADOW_ERROR_FILE_NAME));
    expect(await db(dir, ['verify', 'attempts'])).toEqual({
      code: 1,
      out:
        'state db verify: 1 equal, 0 differing, 0 only in the file, 0 only in the database, ' +
        'unknown shadow error lines\n',
      err: 'state db verify: incomplete (shadow-errors-unreadable)\n',
    });
  });

  it('reports an attempts file that cannot be read as unreadable, not missing', async () => {
    const dir = await shadowed();
    rmSync(attemptsFile(dir));
    mkdirSync(attemptsFile(dir));
    expect(await db(dir, ['verify', 'attempts'])).toEqual({
      code: 1,
      out: '',
      err: 'state db verify: refused (file-unreadable)\n',
    });
  });

  it('refuses a shadow error file that holds an unfinished line', async () => {
    const dir = await shadowed();
    writeFileSync(path.join(dir, SHADOW_ERROR_FILE_NAME), '{"attemptId":"a"');
    const result = await db(dir, ['verify', 'attempts']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('1 shadow error lines');
    expect(result.err).toBe('state db verify: refused (shadow-errors-present)\n');
  });

  it('reports a missing attempts file with exit code 1', async () => {
    const none = makeDir();
    expect((await db(none, ['shadow', 'attempts'])).code).toBe(0);
    const some = await shadowed();
    for (const [dir, onlyInDatabase] of [
      [none, 0],
      [some, 1],
    ] as const) {
      rmSync(attemptsFile(dir), { force: true });
      const result = await db(dir, ['verify', 'attempts']);
      expect(result.code).toBe(1);
      expect(result.out).toContain(`0 equal, 0 differing, 0 only in the file, ${onlyInDatabase} only in the database`);
      expect(result.err).toBe('state db verify: incomplete (file-missing)\n');
    }
  });
});
