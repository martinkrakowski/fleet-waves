import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readsMovedAttempts } from '../release-state-capabilities.js';

const dirs: string[] = [];

afterEach(() => {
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
    symlinkSync(VALID, join(dir, 'linked.json'));
    symlinkSync('linked.json', capabilitiesFile(dir));
    expect(readsMovedAttempts(dir, 1)).toBe(false);
    rmSync(capabilitiesFile(dir));

    // More than 4096 bytes are refused before parsing.
    writeCapabilities(dir, `{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}${' '.repeat(4096)}`);
    expect(readsMovedAttempts(dir, 1)).toBe(false);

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
      '{"version":1,"databaseStores":[1],"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":{"0":"attempts","length":1},"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":[1]}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":"1"}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1.5}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":null}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"runs.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1,"runs.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"extra":true}',
      '{"version":1,"databaseStores":["attempts"],"runs":["x"],"schema":{"work-execution.db":1}}',
      '{"__proto__":{},"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"constructor":1,"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}',
      '{"version":1,"databaseStores":["attempts"],"schema":{"__proto__":1,"work-execution.db":1}}',
    ];
    for (const text of refusals) {
      writeCapabilities(dir, text);
      expect(readsMovedAttempts(dir, 1)).toBe(false);
    }

    // The two reserved keys inside `schema` alone.
    for (const key of ['constructor', 'prototype']) {
      writeCapabilities(dir, `{"version":1,"databaseStores":["attempts"],"schema":{"${key}":1,"work-execution.db":1}}`);
      expect(readsMovedAttempts(dir, 1)).toBe(false);
    }
  });

  it('the tracked capability file names the schema version the code creates', () => {
    // src/__tests__/ -> apps/cli
    const tracked = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'state-capabilities.json'), 'utf8'),
    ) as unknown;
    expect(tracked).toEqual({ version: 1, databaseStores: ['attempts'], schema: { 'work-execution.db': 1 } });

    const dir = buildDir();
    writeCapabilities(dir, JSON.stringify(tracked));
    expect(readsMovedAttempts(dir, 1)).toBe(true);
    expect(readsMovedAttempts(dir, 2)).toBe(false);
  });
});
