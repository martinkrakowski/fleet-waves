import type * as NodeFs from 'node:fs';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ensureWorkExecutionSchema, openStateDatabase } from '@fleet/work-execution';

import { readsMovedAttempts } from '../release-state-capabilities.js';

/** The most bytes the reader may take from a capability file. */
const BYTE_LIMIT = 4096;

/**
 * The reader's file calls are hooked: `afterCheck` runs right after the reader
 * has checked the file, so a test can put a link in its place, `afterOpen`
 * runs right after the reader has opened it, and `bytesRead` counts the bytes the reader takes from a file.
 */
const fsHook = vi.hoisted(() => ({
  afterCheck: null as (() => void) | null,
  afterOpen: null as (() => void) | null,
  bytesRead: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const hooked =
    <A extends unknown[], R>(hook: 'afterCheck' | 'afterOpen', call: (...args: A) => R) =>
    (...args: A): R => {
      const result = call(...args);
      const run = fsHook[hook];
      fsHook[hook] = null;
      run?.();
      return result;
    };
  const readFile = actual.readFileSync as unknown as (...args: unknown[]) => string | Buffer;
  const readSync = actual.readSync as unknown as (...args: unknown[]) => number;
  return {
    ...actual,
    openSync: hooked('afterOpen', actual.openSync as unknown as (...args: unknown[]) => number),
    fstatSync: hooked('afterCheck', actual.fstatSync as unknown as (...args: unknown[]) => NodeFs.Stats),
    lstatSync: hooked('afterCheck', actual.lstatSync as unknown as (...args: unknown[]) => NodeFs.Stats),
    readFileSync: (...args: unknown[]) => {
      const result = readFile(...args);
      fsHook.bytesRead += typeof result === 'string' ? Buffer.byteLength(result) : result.byteLength;
      return result;
    },
    readSync: (...args: unknown[]) => {
      const result = readSync(...args);
      fsHook.bytesRead += result;
      return result;
    },
  };
});

const dirs: string[] = [];

afterEach(() => {
  fsHook.afterCheck = null;
  fsHook.afterOpen = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function buildDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'state-capabilities-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'apps', 'cli'), { recursive: true });
  return dir;
}

const capabilitiesFile = (dir: string): string => join(dir, 'apps', 'cli', 'state-capabilities.json');

function writeCapabilities(dir: string, text: string): void {
  writeFileSync(capabilitiesFile(dir), text);
}

const VALID = '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}';

describe('readsMovedAttempts', () => {
  it('answers true only for a file that lists attempts at this schema or later', () => {
    const dir = buildDir();
    writeCapabilities(dir, VALID);
    expect(readsMovedAttempts(dir, 1)).toBe(true);

    // The declared schema may be newer than the store asked about, but not older.
    const newer = buildDir();
    writeCapabilities(newer, '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":2}}');
    expect(readsMovedAttempts(newer, 2)).toBe(true);
    expect(readsMovedAttempts(newer, 3)).toBe(false);
    expect(readsMovedAttempts(dir, 2)).toBe(false);

    // A store list without `attempts` never answers true, whatever the schema says.
    const other = buildDir();
    writeCapabilities(other, '{"version":1,"databaseStores":["runs"],"schema":{"work-execution.db":1}}');
    expect(readsMovedAttempts(other, 1)).toBe(false);
  });

  it('answers false for every unreadable or unknown capability file', () => {
    const dir = buildDir();
    expect(readsMovedAttempts(dir, 1)).toBe(false);

    // A directory, a broken link and a link out of the build are all false.
    mkdirSync(join(dir, 'apps', 'cli', 'state-capabilities.json'));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    rmSync(join(dir, 'apps', 'cli', 'state-capabilities.json'), { recursive: true });
    symlinkSync('nowhere', capabilitiesFile(dir));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    rmSync(capabilitiesFile(dir));
    // The link's target is a valid file, so only the link itself is the reason.
    const target = join(dir, 'target.json');
    writeFileSync(target, VALID);
    symlinkSync(target, capabilitiesFile(dir));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    rmSync(capabilitiesFile(dir));

    // One byte over the limit is refused; the same text at the limit is read.
    writeCapabilities(dir, VALID.padEnd(BYTE_LIMIT + 1));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    writeCapabilities(dir, VALID.padEnd(BYTE_LIMIT));
    expect(readsMovedAttempts(dir, 1)).toBe(true);

    const refusals: string[] = [
      '{',
      'null',
      '[]',
      '{"0":1,"length":1}',
      '{"version":1,"databaseStores":["attempts"]}',
      '{"version":1,"schema":{"work-execution.db":1}}',
      '{"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":2,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":null,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":"1","databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":"attempts","schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts",1],"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":null,"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":null}',
      '{"version":1,"databaseStores":["attempts"],"schema":{}}',
      '{"version":1,"databaseStores":{"0":"attempts","length":1},"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":[1]}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":"1"}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1.5}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":null}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"runs.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1,"runs.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"extra":true}',
      '{"version":1,"databaseStores":["attempts"],"runs":["x"],"schema":{"work-execution.db":1}}',
    ];
    for (const text of refusals) {
      writeCapabilities(dir, text);
      expect(readsMovedAttempts(dir, 1), text).toBe(false);
    }

    // Every reserved key, beside the declared keys and in the place of one.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      for (const text of [
        `{"${key}":1,"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}`,
        `{"${key}":{"version":1},"databaseStores":["attempts"],"schema":{"work-execution.db":1}}`,
        `{"version":1,"databaseStores":["attempts"],"schema":{"${key}":1,"work-execution.db":1}}`,
        `{"version":1,"databaseStores":["attempts"],"schema":{"${key}":{"work-execution.db":1}}}`,
      ]) {
        writeCapabilities(dir, text);
        expect(readsMovedAttempts(dir, 1), text).toBe(false);
      }
    }
  });

  it('answers false when a key is repeated at the top or inside schema, whatever the last value says', () => {
    const dir = buildDir();
    for (const text of [
      '{"version":2,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"version":1}',
      '{"version":1,"databaseStores":[],"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":0,"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"\\u0076ersion":1}',
    ]) {
      writeCapabilities(dir, text);
      expect(readsMovedAttempts(dir, 1), text).toBe(false);
    }
  });

  it('answers false for bytes that are not strict UTF-8 and for a leading byte order mark', () => {
    const dir = buildDir();
    const [head, tail] = VALID.split('"attempts"') as [string, string];
    const withStore = (...bytes: number[]): Buffer =>
      Buffer.concat([Buffer.from(`${head}"attempts","x`), Buffer.from(bytes), Buffer.from(`"${tail}`)]);

    // The same text with a valid two-byte character is read, so only the bytes are the reason below.
    writeFileSync(capabilitiesFile(dir), withStore(0xc3, 0xa9));
    expect(readsMovedAttempts(dir, 1)).toBe(true);

    // A stray byte, a cut character, an overlong form and an encoded surrogate.
    for (const bytes of [[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]]) {
      writeFileSync(capabilitiesFile(dir), withStore(...bytes));
      expect(readsMovedAttempts(dir, 1), bytes.join(' ')).toBe(false);
    }

    writeFileSync(capabilitiesFile(dir), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(VALID)]));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
  });

  it('answers false for a schema version below 1 or not a safe integer, in the file or as the argument', () => {
    const dir = buildDir();
    writeCapabilities(dir, VALID);
    for (const asked of [0, -1, 0.5, Number.NaN, -Infinity]) {
      expect(readsMovedAttempts(dir, asked), String(asked)).toBe(false);
    }
    writeCapabilities(dir, VALID.replace('.db":1', '.db":2'));
    expect(readsMovedAttempts(dir, 1.5)).toBe(false);
    for (const declared of ['0', '-1', '1.5', '9007199254740992']) {
      writeCapabilities(dir, VALID.replace('.db":1', `.db":${declared}`));
      for (const asked of [-1, 0, 1]) expect(readsMovedAttempts(dir, asked), declared).toBe(false);
    }
  });

  it('answers false when apps or apps/cli is a link, and true when only the build directory is one', () => {
    const other = buildDir();
    writeCapabilities(other, VALID);

    const linkedApps = mkdtempSync(join(tmpdir(), 'state-capabilities-'));
    dirs.push(linkedApps);
    symlinkSync(join(other, 'apps'), join(linkedApps, 'apps'));
    expect(readsMovedAttempts(linkedApps, 1)).toBe(false);

    // A link that stays inside the build is refused as well.
    const linkedCli = buildDir();
    writeCapabilities(linkedCli, VALID);
    renameSync(join(linkedCli, 'apps', 'cli'), join(linkedCli, 'apps', 'moved'));
    symlinkSync('moved', join(linkedCli, 'apps', 'cli'));
    expect(readsMovedAttempts(linkedCli, 1)).toBe(false);

    const current = join(linkedApps, 'current');
    symlinkSync(other, current);
    expect(readsMovedAttempts(current, 1)).toBe(true);
  });

  it('answers false when the folder was a link only while the file was opened', () => {
    const other = buildDir();
    writeCapabilities(other, VALID);
    const dir = buildDir();
    writeCapabilities(dir, VALID);
    const cli = join(dir, 'apps', 'cli');
    renameSync(cli, `${cli}-real`);
    symlinkSync(join(other, 'apps', 'cli'), cli);
    fsHook.afterOpen = () => {
      rmSync(cli);
      renameSync(`${cli}-real`, cli);
    };

    expect(readsMovedAttempts(dir, 1)).toBe(false);
    expect(fsHook.afterOpen).toBeNull();
    // With the real folder back in place the same build is read.
    expect(readsMovedAttempts(dir, 1)).toBe(true);
  });

  it('answers false when the path becomes a link right after the file was checked', () => {
    const dir = buildDir();
    // The file at the path is not a capability file; the link that takes its
    // place points at one, so a reader that follows the path after the check
    // would answer true.
    writeCapabilities(dir, 'not a capability file');
    const target = join(dir, 'target.json');
    writeFileSync(target, VALID);
    fsHook.afterCheck = () => {
      rmSync(capabilitiesFile(dir));
      symlinkSync(target, capabilitiesFile(dir));
    };

    expect(readsMovedAttempts(dir, 1)).toBe(false);
    // The hook ran, so the reader did check the file before it read it.
    expect(fsHook.afterCheck).toBeNull();
  });

  it('answers false for an oversized capability file without reading any of it', () => {
    const dir = buildDir();
    writeCapabilities(dir, 'x'.repeat(1_048_576));

    fsHook.bytesRead = 0;
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    expect(fsHook.bytesRead).toBe(0);
  });

  it('answers false for a capability file that grows past the limit after its size was checked', () => {
    const dir = buildDir();
    writeCapabilities(dir, VALID);
    fsHook.afterCheck = () => appendFileSync(capabilitiesFile(dir), ' '.repeat(1_048_576));

    fsHook.bytesRead = 0;
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    expect(fsHook.afterCheck).toBeNull();
    // The limit plus the one byte that tells an over-limit file from one at it.
    expect(fsHook.bytesRead).toBe(BYTE_LIMIT + 1);
  });

  it('the tracked capability file names the schema version the code creates', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'state-capabilities-db-'));
    dirs.push(stateDir);
    const database = openStateDatabase({ filePath: join(stateDir, 'work-execution.db'), create: true });
    let created: number;
    try {
      ensureWorkExecutionSchema(database);
      const row = database.read((statements) => statements.get('PRAGMA user_version'));
      created = (row as { user_version: number }).user_version;
    } finally {
      database.close();
    }

    // src/__tests__/ -> the root that holds apps/cli
    const root = join(import.meta.dirname, '..', '..', '..', '..');
    const tracked = JSON.parse(readFileSync(capabilitiesFile(root), 'utf8')) as unknown;
    expect(tracked).toEqual({ version: 1, databaseStores: ['attempts'], schema: { 'work-execution.db': created } });
    expect(readsMovedAttempts(root, created)).toBe(true);
    expect(readsMovedAttempts(root, created + 1)).toBe(false);
  });
});
