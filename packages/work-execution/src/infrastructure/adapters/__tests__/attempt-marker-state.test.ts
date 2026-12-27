import { mkdtempSync, promises as fs, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  formatStoreMarker,
  STATE_DATABASE_FILE_NAME,
  STORE_MARKER_MAX_BYTES,
} from '../../state-database/store-marker.js';
import { inspectAttemptStoreMarker, readAttemptStoreMarker } from '../state-files.js';

const dirs: string[] = [];
const GENERATION = 'a'.repeat(32);

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-marker-state-'));
  dirs.push(dir);
  return dir;
}

async function writeAttempts(dir: string, content: string | Buffer): Promise<void> {
  await fs.writeFile(join(dir, 'attempts.json'), content);
}

const markerEntry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 'database',
  database: STATE_DATABASE_FILE_NAME,
  store: 'attempts',
  generation: GENERATION,
  ...over,
});

/** Raw JSON text so `__proto__` is an own data key rather than a literal prototype setter. */
function markerTextWithExtraKey(key: string): string {
  const fields = Object.entries(markerEntry())
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`)
    .join(',');
  return `[{${JSON.stringify(key)}:1,${fields}}]`;
}

describe('inspectAttemptStoreMarker', () => {
  it('reads an exact marker and agrees with the existing marker reader', async () => {
    const dir = stateDir();
    await writeAttempts(dir, formatStoreMarker('attempts', GENERATION));
    expect(await inspectAttemptStoreMarker(dir)).toEqual({ kind: 'marker', generation: GENERATION });
    expect(await readAttemptStoreMarker(dir)).toBe(GENERATION);

    const other = stateDir();
    const generation = '0123456789abcdef'.repeat(2);
    await writeAttempts(other, formatStoreMarker('attempts', generation));
    expect(await inspectAttemptStoreMarker(other)).toEqual({ kind: 'marker', generation });
    expect(await readAttemptStoreMarker(other)).toBe(generation);
  });

  it('tells an unreadable marker from a missing one', async () => {
    const absent = stateDir();
    expect(await inspectAttemptStoreMarker(absent)).toEqual({ kind: 'none' });
    expect(await readAttemptStoreMarker(absent)).toBeUndefined();

    const exact = formatStoreMarker('attempts', GENERATION).toString('utf8');
    const entry = markerEntry();
    const unreadableTexts: readonly string[] = [
      '',
      '   ',
      'not json',
      '{}',
      JSON.stringify({ '0': entry, length: 1 }),
      JSON.stringify([markerEntry({ generation: undefined })]),
      JSON.stringify([{ schemaVersion: 'database', database: STATE_DATABASE_FILE_NAME, store: 'attempts' }]),
      JSON.stringify([markerEntry({ generation: null })]),
      JSON.stringify([markerEntry({ generation: 42 })]),
      JSON.stringify([markerEntry({ database: null })]),
      JSON.stringify([markerEntry({ store: 'runs' })]),
      JSON.stringify([markerEntry({ generation: 'A'.repeat(32) })]),
      JSON.stringify([markerEntry({ generation: 'a'.repeat(31) })]),
      JSON.stringify([markerEntry({ extra: 1 })]),
      markerTextWithExtraKey('__proto__'),
      markerTextWithExtraKey('constructor'),
      markerTextWithExtraKey('prototype'),
      JSON.stringify([entry, { schemaVersion: 1 }]),
      '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' +
        GENERATION +
        '","generation":"' +
        GENERATION +
        '"}]',
      '[{"schemaVersion":1,"__proto__":{"polluted":true}}]',
    ];
    for (const text of unreadableTexts) {
      const dir = stateDir();
      await writeAttempts(dir, text);
      expect(await inspectAttemptStoreMarker(dir), text.slice(0, 80)).toEqual({ kind: 'unreadable' });
    }

    const linkDir = stateDir();
    const target = stateDir();
    await writeAttempts(target, exact);
    await symlinkSync(join(target, 'attempts.json'), join(linkDir, 'attempts.json'));
    expect(await inspectAttemptStoreMarker(linkDir)).toEqual({ kind: 'unreadable' });

    const dangling = stateDir();
    await symlinkSync('nowhere', join(dangling, 'attempts.json'));
    expect(await inspectAttemptStoreMarker(dangling)).toEqual({ kind: 'unreadable' });

    const folder = stateDir();
    await fs.mkdir(join(folder, 'attempts.json'));
    expect(await inspectAttemptStoreMarker(folder)).toEqual({ kind: 'unreadable' });

    const invalidUtf8 = stateDir();
    await writeAttempts(invalidUtf8, Buffer.concat([Buffer.from(exact), Buffer.from([0xff])]));
    expect(await inspectAttemptStoreMarker(invalidUtf8)).toEqual({ kind: 'unreadable' });
  });

  it('reads a small, an empty-list and a large record list as no marker', async () => {
    const small = stateDir();
    await writeAttempts(small, '[{"schemaVersion":1,"id":"a-1"}]\n');
    expect(await inspectAttemptStoreMarker(small)).toEqual({ kind: 'none' });
    expect(await readAttemptStoreMarker(small)).toBeUndefined();

    const stringVersion = stateDir();
    await writeAttempts(stringVersion, '[{"schemaVersion":"records","id":"a-1"}]\n');
    expect(await inspectAttemptStoreMarker(stringVersion)).toEqual({ kind: 'none' });

    // A record that carries a marker's own keys is still a record: only the schema version makes a marker.
    const markerKeys = stateDir();
    await writeAttempts(markerKeys, `${JSON.stringify([markerEntry({ schemaVersion: 1 })])}\n`);
    expect(await inspectAttemptStoreMarker(markerKeys)).toEqual({ kind: 'none' });
    expect(await readAttemptStoreMarker(markerKeys)).toBeUndefined();

    const nullVersion = stateDir();
    await writeAttempts(nullVersion, `${JSON.stringify([markerEntry({ schemaVersion: null })])}\n`);
    expect(await inspectAttemptStoreMarker(nullVersion)).toEqual({ kind: 'none' });

    const empty = stateDir();
    await writeAttempts(empty, '[]\n');
    expect(await inspectAttemptStoreMarker(empty)).toEqual({ kind: 'none' });

    const large = stateDir();
    const records = Array.from({ length: 20 }, (_, index) => ({
      schemaVersion: 1,
      id: `a-${index}`,
      workOrderId: 'wo-1',
      note: 'x'.repeat(20),
    }));
    const bytes = Buffer.from(JSON.stringify(records) + '\n', 'utf8');
    expect(bytes.length).toBeGreaterThan(STORE_MARKER_MAX_BYTES);
    await writeAttempts(large, bytes);
    expect(await inspectAttemptStoreMarker(large)).toEqual({ kind: 'none' });
    expect(await readAttemptStoreMarker(large)).toBeUndefined();

    // Above the marker byte limit a regular file is a record list, never read as a marker.
    const overLimit = stateDir();
    await writeAttempts(overLimit, formatStoreMarker('attempts', GENERATION).toString('utf8') + ' '.repeat(STORE_MARKER_MAX_BYTES));
    expect(await inspectAttemptStoreMarker(overLimit)).toEqual({ kind: 'none' });
  });
});
