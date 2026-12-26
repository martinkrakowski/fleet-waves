/**
 * JAO3m tests for the segmented journal facade: hostile-input sentinel detection, every
 * `detectJournalMode` state (a)-(h) with its refusal, single-writer append with duplicate and torn
 * tail handling, lock-free per-attempt listing over sealed + active segments, and closed failure on
 * malformed, unknown-version and unreadable state.
 */

import { promises as fsPromises, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { StateFileUnknownVersionError, type VersionedRecordParseResult } from '../../file-store.js';
import { appendLine, JournalSegmentError } from '../jsonl-segment.js';
import { writeManifest, type JournalManifest, type SealedSegmentRef } from '../manifest.js';
import {
  readSealedIndex,
  SealedIndexUnreadableError,
  SegmentIndex,
  writeSealedIndex,
  type SealedSegmentIndex,
  type SegmentRange,
} from '../segment-index.js';
import {
  appendSegmentedEntry,
  detectJournalMode,
  isJournalSentinelBytes,
  JOURNAL_SENTINEL_MAX_BYTES,
  JOURNAL_SENTINEL_SCHEMA_VERSION,
  listSegmentedEntriesForAttempt,
  scanSegmentedEntries,
} from '../segmented-journal.js';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'segmented-journal-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface TestRecord {
  readonly id: string;
  readonly attemptId: string;
}

function entry(id: string, attemptId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, attemptId, workOrderId: 'wo-1', action: 'dispatch', status: 'completed', ...extra };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function parseRecord(raw: unknown): VersionedRecordParseResult<TestRecord> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && typeof (raw as { id?: unknown }).id === 'string') {
    return { status: 'ok', record: raw as TestRecord, schemaVersion: 1 };
  }
  return { status: 'invalid' };
}

function parseRecordAlways(status: 'unknown-version' | 'invalid'): () => VersionedRecordParseResult<TestRecord> {
  return () => (status === 'unknown-version' ? { status: 'unknown-version' } : { status: 'invalid' });
}

function manifest(sealed: readonly SealedSegmentRef[] = []): JournalManifest {
  return { schemaVersion: 1, generation: 1, active: 'active-1.jsonl', sealed: [...sealed] };
}

/** Create `<dir>/journal/` with an empty active segment and a valid manifest. */
async function writeSegmentedLayout(sealed: readonly SealedSegmentRef[] = []): Promise<string> {
  const journalDir = join(dir, 'journal');
  await fsPromises.mkdir(journalDir, { recursive: true });
  writeFileSync(join(journalDir, 'active-1.jsonl'), '');
  await writeManifest(join(journalDir, 'MANIFEST.json'), manifest(sealed));
  writeFileSync(join(dir, 'journal.json'), JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]));
  return journalDir;
}

/** Write a sealed segment and its index; returns the manifest reference. */
async function sealSegment(n: number, entries: readonly Record<string, unknown>[]): Promise<SealedSegmentRef> {
  const journalDir = join(dir, 'journal');
  await fsPromises.mkdir(journalDir, { recursive: true });
  const file = `sealed-${n}.jsonl`;
  const idxFile = `sealed-${n}.idx.json`;
  let offset = 0;
  const byAttempt: Record<string, SegmentRange[]> = {};
  for (const sealedEntry of entries) {
    const length = Buffer.byteLength(line(sealedEntry));
    (byAttempt[sealedEntry.attemptId as string] ??= []).push({ segment: file, offset, length });
    offset += length;
  }
  writeFileSync(join(journalDir, file), entries.map(line).join(''));
  const index: SealedSegmentIndex = { schemaVersion: 1, ids: entries.map((e) => e.id as string).sort(), byAttempt };
  await writeSealedIndex(join(journalDir, idxFile), index);
  return { file, idxFile, entryCount: entries.length, byteLength: offset };
}

function appendOptions(journalDir: string, sealed: readonly SealedSegmentRef[] = [], index = new SegmentIndex()) {
  return {
    journalDir,
    manifest: manifest(sealed),
    index,
    parseRecord: parseRecord as (raw: unknown) => VersionedRecordParseResult<TestRecord>,
  };
}

function listOptions(
  journalDir: string,
  attemptId: string,
  sealed: readonly SealedSegmentRef[] = [],
  index = new SegmentIndex(),
) {
  return {
    journalDir,
    manifest: manifest(sealed),
    index,
    attemptId,
    parseRecord: parseRecord as (raw: unknown) => VersionedRecordParseResult<TestRecord>,
  };
}

describe('isJournalSentinelBytes', () => {
  it('accepts the exact sentinel shape', () => {
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":99}]', 'utf8'))).toBe(true);
    expect(
      isJournalSentinelBytes(Buffer.from('[ { "schemaVersion" : 99 } ]', 'utf8')),
    ).toBe(true);
  });

  it('refuses non-arrays and wrong lengths', () => {
    expect(isJournalSentinelBytes(Buffer.from('{"schemaVersion":99}', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('"[{\\"schemaVersion\\":99}]"', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('99', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('null', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":99},{"schemaVersion":99}]', 'utf8'))).toBe(false);
  });

  it('refuses non-object, null, array and wrong-version elements', () => {
    expect(isJournalSentinelBytes(Buffer.from('[null]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[[]]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[[{"schemaVersion":99}]]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[99]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{}]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":98}]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":"99"}]', 'utf8'))).toBe(false);
  });

  it('refuses prototype-polluting keys, malformed UTF-8 and invalid JSON without throwing', () => {
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":99,"__proto__":{}}]', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from([0x5b, 0xff, 0x5d]))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{"schemaVersion":99', 'utf8'))).toBe(false);
    expect(isJournalSentinelBytes(Buffer.from('[{schemaVersion:99}]', 'utf8'))).toBe(false);
  });

  it('returns false for hostile non-buffer input (Proxy, throwing getter) without throwing', () => {
    expect(isJournalSentinelBytes(new Proxy(new Uint8Array(4), {}))).toBe(false);
    const hostile = { length: 1, get 0(): number { throw new Error('no read'); } };
    expect(isJournalSentinelBytes(hostile as unknown as Uint8Array)).toBe(false);
  });
});

describe('detectJournalMode', () => {
  it('(a) detects a valid segmented layout', async () => {
    const journalDir = await writeSegmentedLayout();
    expect(await detectJournalMode(dir)).toEqual({ kind: 'segmented', journalDir, manifest: manifest() });
  });

  it('(a) refuses a manifest whose active segment is missing or symlinked', async () => {
    await writeSegmentedLayout();
    await fsPromises.unlink(join(dir, 'journal', 'active-1.jsonl'));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ name: 'JournalModeError', code: 'manifest-without-active' });

    await writeSegmentedLayout();
    await fsPromises.rename(join(dir, 'journal', 'active-1.jsonl'), join(dir, 'real-active.jsonl'));
    symlinkSync(join(dir, 'real-active.jsonl'), join(dir, 'journal', 'active-1.jsonl'));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'manifest-without-active' });
  });

  it('(a) refuses missing, non-sentinel and symlinked journal.json beside a valid manifest', async () => {
    await writeSegmentedLayout();
    await fsPromises.unlink(join(dir, 'journal.json'));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'legacy-file-beside-manifest' });

    writeFileSync(join(dir, 'journal.json'), line(entry('legacy-1', 'x')));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'legacy-file-beside-manifest' });

    await fsPromises.unlink(join(dir, 'journal.json'));
    symlinkSync('/etc/hostname', join(dir, 'journal.json'));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'legacy-file-beside-manifest' });
  });

  it('(a) refuses an oversized journal.json beside a valid manifest without reading past the cap', async () => {
    await writeSegmentedLayout();
    const oversized = `[${JSON.stringify({ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION })},${'9'.repeat(4 * JOURNAL_SENTINEL_MAX_BYTES)}]`;
    writeFileSync(join(dir, 'journal.json'), oversized);
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'legacy-file-beside-manifest' });
    expect(statSync(join(dir, 'journal.json')).size).toBeGreaterThan(JOURNAL_SENTINEL_MAX_BYTES);
  });

  it('(b) refuses unreadable, unknown-version and invalid manifests, never falling back to legacy', async () => {
    const journalDir = join(dir, 'journal');
    await fsPromises.mkdir(journalDir);
    writeFileSync(join(journalDir, 'active-1.jsonl'), '');
    writeFileSync(join(dir, 'journal.json'), '[{"schemaVersion":99}]');

    writeFileSync(join(journalDir, 'MANIFEST.json'), 'not json at all');
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'manifest-invalid' });

    writeFileSync(
      join(journalDir, 'MANIFEST.json'),
      JSON.stringify({ ...manifest(), schemaVersion: 2 }),
    );
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'manifest-invalid' });

    writeFileSync(join(journalDir, 'MANIFEST.json'), JSON.stringify({ schemaVersion: 1 }));
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'manifest-invalid' });
  });

  it('(c) refuses journal/ without manifest and without legacy journal.json', async () => {
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal', 'active-1.jsonl'), '');
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'dir-without-manifest-or-legacy' });
  });

  it('(d)+(e) refuse a sentinel journal.json without a manifest, with or without journal/', async () => {
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal.json'), '[{"schemaVersion":99}]');
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'sentinel-without-manifest' });

    await fsPromises.rm(join(dir, 'journal'), { recursive: true });
    await expect(detectJournalMode(dir)).rejects.toMatchObject({ code: 'sentinel-without-manifest' });
  });

  it('(f) returns legacy for a normal journal.json beside an unmanifested journal/ directory', async () => {
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal', 'active-1.jsonl'), '');
    writeFileSync(join(dir, 'journal.json'), line(entry('legacy-1', 'x')));
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
  });

  it('(f) returns legacy for an oversized journal.json beside journal/ without reading it in full', async () => {
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal.json'), 'x'.repeat(4 * JOURNAL_SENTINEL_MAX_BYTES));
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
  });

  it('(g) returns legacy when neither journal/ nor journal.json exists', async () => {
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
  });

  it('(h) returns legacy for a legacy journal.json with no journal/ directory and no manifest', async () => {
    writeFileSync(join(dir, 'journal.json'), line(entry('legacy-1', 'x')));
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
  });

  it('(h) returns legacy for an oversized journal.json with no journal/ directory and no manifest', async () => {
    writeFileSync(join(dir, 'journal.json'), 'y'.repeat(4 * JOURNAL_SENTINEL_MAX_BYTES));
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
  });

  it('never caches the mode: it re-reads the disk on every call', async () => {
    expect(await detectJournalMode(dir)).toEqual({ kind: 'legacy' });
    await writeSegmentedLayout();
    writeFileSync(join(dir, 'journal.json'), '[{"schemaVersion":99}]');
    const journalDir = join(dir, 'journal');
    expect(await detectJournalMode(dir)).toEqual({ kind: 'segmented', journalDir, manifest: manifest() });
  });
});

describe('appendSegmentedEntry', () => {
  it('appends to the active segment and reports duplicates without writing', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');

    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry('a', 'x') })).toEqual({ outcome: 'appended' });
    expect(readFileSync(active, 'utf8')).toBe(line(entry('a', 'x')));
    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry('b', 'y') })).toEqual({ outcome: 'appended' });
    expect(readFileSync(active, 'utf8')).toBe(line(entry('a', 'x')) + line(entry('b', 'y')));

    const sizeBefore = statSync(active).size;
    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry('a', 'x') })).toEqual({ outcome: 'duplicate' });
    expect(statSync(active).size).toBe(sizeBefore);
  });

  it('derives the entry id through parseRecord', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const seen: unknown[] = [];
    const spying = {
      ...appendOptions(journalDir, [], index),
      entry: entry('spied', 'x'),
      parseRecord: (raw: unknown): VersionedRecordParseResult<TestRecord> => {
        seen.push(raw);
        return parseRecord(raw);
      },
    };
    expect(await appendSegmentedEntry(spying)).toEqual({ outcome: 'appended' });
    expect(seen).toEqual([entry('spied', 'x')]);
    expect(readFileSync(join(journalDir, 'active-1.jsonl'), 'utf8')).toBe(line(entry('spied', 'x')));
  });

  it('refuses an unknown-version entry with StateFileUnknownVersionError before any write', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');
    await expect(
      appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry('a', 'x'), parseRecord: parseRecordAlways('unknown-version') }),
    ).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    expect(readFileSync(active, 'utf8')).toBe('');
  });

  it('refuses an invalid entry with JournalSegmentError(invalid-entry) before any write', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');
    const error = await appendSegmentedEntry({
      ...appendOptions(journalDir, [], index),
      entry: entry('a', 'x'),
      parseRecord: parseRecordAlways('invalid'),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JournalSegmentError);
    expect((error as JournalSegmentError).code).toBe('invalid-entry');
    expect((error as JournalSegmentError).path).toBe(active);
    expect(readFileSync(active, 'utf8')).toBe('');
  });

  it('refuses a duplicate id that lives in a sealed segment without writing', async () => {
    const sealed = await sealSegment(1, [entry('s1', 'x'), entry('s2', 'y')]);
    const journalDir = await writeSegmentedLayout([sealed]);
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');
    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [sealed], index), entry: entry('s1', 'x') })).toEqual({ outcome: 'duplicate' });
    expect(readFileSync(active, 'utf8')).toBe('');
    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [sealed], index), entry: entry('new', 'z') })).toEqual({ outcome: 'appended' });
  });

  it('truncates the torn tail via index.tornTailBytes + index.scannedBytes before appending', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');
    writeFileSync(active, '{"id":"torn","attemptId":"x"'); // unterminated fragment
    expect(await appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry('a', 'x') })).toEqual({ outcome: 'appended' });
    expect(readFileSync(active, 'utf8')).toBe(line(entry('a', 'x')));
    expect(readFileSync(active, 'utf8')).not.toContain('torn');
  });

  it('refuses a serialized entry exceeding MAX_RECORD_BYTES without modifying the segment', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');
    const huge = entry('big', 'x', { padding: 'p'.repeat(17 * 1024 * 1024) });
    await expect(appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: huge })).rejects.toMatchObject({
      name: 'JournalSegmentError',
      code: 'record-too-large',
    });
    expect(readFileSync(active, 'utf8')).toBe('');
  });
});

describe('listSegmentedEntriesForAttempt', () => {
  it('lists sealed segments first, then the active segment, in journal order', async () => {
    const sealed = await sealSegment(1, [entry('s1', 'x'), entry('s2', 'y'), entry('s3', 'x')]);
    const journalDir = await writeSegmentedLayout([sealed]);
    const active = join(journalDir, 'active-1.jsonl');
    await appendLine(active, entry('a1', 'y'));
    await appendLine(active, entry('a2', 'x'));

    const index = new SegmentIndex();
    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [sealed], index))).map((r) => r.id)).toEqual(['s1', 's3', 'a2']);
    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'y', [sealed], index))).map((r) => r.id)).toEqual(['s2', 'a1']);
    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'z', [sealed], index)))).toEqual([]);
  });

  it('ignores a torn tail on the active segment without modifying the file', async () => {
    const journalDir = await writeSegmentedLayout();
    const active = join(journalDir, 'active-1.jsonl');
    await appendLine(active, entry('a1', 'x'));
    const before = readFileSync(active);
    writeFileSync(active, Buffer.concat([before, Buffer.from('{"id":"torn"')]));
    const bytesBefore = readFileSync(active);

    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'x'))).map((r) => r.id)).toEqual(['a1']);
    expect(readFileSync(active).equals(bytesBefore)).toBe(true);
  });

  it('fails closed with StateFileUnknownVersionError on an unknown-version record', async () => {
    const journalDir = await writeSegmentedLayout();
    await appendLine(join(journalDir, 'active-1.jsonl'), entry('a1', 'x'));
    const error = await listSegmentedEntriesForAttempt({
      ...listOptions(journalDir, 'x'),
      parseRecord: (raw: unknown): VersionedRecordParseResult<TestRecord> =>
        raw !== null && typeof raw === 'object' && (raw as { id?: unknown }).id === 'a1'
          ? { status: 'unknown-version' }
          : parseRecord(raw),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileUnknownVersionError);
    expect((error as StateFileUnknownVersionError).filePath).toBe(join(journalDir, 'active-1.jsonl'));
    expect((error as StateFileUnknownVersionError).recordIndex).toBe(0);
  });

  it('fails closed with an Error on an invalid record, quarantining or skipping nothing', async () => {
    const journalDir = await writeSegmentedLayout();
    await appendLine(join(journalDir, 'active-1.jsonl'), entry('a1', 'x'));
    await expect(
      listSegmentedEntriesForAttempt({ ...listOptions(journalDir, 'x'), parseRecord: parseRecordAlways('invalid') }),
    ).rejects.toThrow(/invalid/);
  });

  it('fails closed with JournalSegmentError(malformed-json) on terminated garbage, never an empty list', async () => {
    const journalDir = await writeSegmentedLayout();
    writeFileSync(join(journalDir, 'active-1.jsonl'), 'not json at all\n');
    await expect(listSegmentedEntriesForAttempt(listOptions(journalDir, 'x'))).rejects.toMatchObject({
      name: 'JournalSegmentError',
      code: 'malformed-json',
    });
  });

  it('fails closed with SealedIndexUnreadableError when a declared sealed index cannot be read', async () => {
    const sealed = await sealSegment(1, [entry('s1', 'x')]);
    const journalDir = await writeSegmentedLayout([sealed]);
    await fsPromises.unlink(join(journalDir, 'sealed-1.idx.json'));
    await expect(listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [sealed]))).rejects.toBeInstanceOf(SealedIndexUnreadableError);
  });

  it('serializes concurrent catch-up + listing on one shared SegmentIndex: every list sees a consistent prefix', async () => {
    const journalDir = await writeSegmentedLayout();
    const index = new SegmentIndex();
    const active = join(journalDir, 'active-1.jsonl');

    // The writer is single-writer by contract (one caller at a time, under the journal lock), so the
    // appends run as one sequential writer while the lock-free listings run concurrently with it.
    // Listings are started (not awaited) after every append, so they overlap later appends and
    // observe histories of many different lengths.
    const pending: Array<Promise<TestRecord[]>> = [];
    const outcomes: Array<{ readonly outcome: string }> = [];
    for (let n = 0; n < 12; n += 1) {
      outcomes.push(await appendSegmentedEntry({ ...appendOptions(journalDir, [], index), entry: entry(`id-${n}`, 'x') }));
      pending.push(listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [], index)) as Promise<TestRecord[]>);
      pending.push(listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [], index)) as Promise<TestRecord[]>);
    }
    const listings = await Promise.all(pending);

    expect(outcomes.every((result) => result.outcome === 'appended')).toBe(true);
    const listedIds = listings.map((records) => records.map((record) => record.id));
    // A listing after the writer finishes sees the whole history, in append order.
    const full = (await listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [], index))).map((record) => record.id);
    expect(full).toEqual(Array.from({ length: 12 }, (_, n) => `id-${n}`));
    for (const ids of listedIds) {
      // Every concurrent listing is a journal-ordered prefix of the full history.
      expect(ids).toEqual(full.slice(0, ids.length));
    }
    // The listings really overlapped the writer: several were multi-entry, with distinct lengths.
    expect(listedIds.some((ids) => ids.length > 1)).toBe(true);
    expect(new Set(listedIds.map((ids) => ids.length)).size).toBeGreaterThanOrEqual(3);
    expect(readFileSync(active, 'utf8')).toBe(Array.from({ length: 12 }, (_, n) => line(entry(`id-${n}`, 'x'))).join(''));
  });

  it('keeps working after a rotation reset on the shared index (catch-up clearing byAttempt never corrupts a listing)', async () => {
    const sealed = await sealSegment(1, [entry('s1', 'x')]);
    const journalDir = await writeSegmentedLayout([sealed]);
    await appendLine(join(journalDir, 'active-1.jsonl'), entry('a1', 'x'));
    const index = new SegmentIndex();

    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [sealed], index))).map((r) => r.id)).toEqual(['s1', 'a1']);
    // A rotation reset happens when catchUp sees a different active segment name.
    await index.catchUp(join(journalDir, 'active-1.jsonl'), 'active-2.jsonl');
    expect((await listSegmentedEntriesForAttempt(listOptions(journalDir, 'x', [sealed], index))).map((r) => r.id)).toEqual(['s1', 'a1']);
    expect(await readSealedIndex(join(journalDir, 'sealed-1.idx.json'))).toMatchObject({ schemaVersion: 1 });
  });
});

describe('scanSegmentedEntries', () => {
  async function scan(sealed: readonly SealedSegmentRef[], wanted: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    await scanSegmentedEntries({
      journalDir: join(dir, 'journal'),
      manifest: manifest(sealed),
      attemptIds: new Set(wanted),
      parseRecord,
      visit: (record) => ids.push(record.id),
    });
    return ids;
  }

  it('visits the wanted attempts over sealed and active segments, ignoring the torn tail', async () => {
    const ref = await sealSegment(1, [entry('s1', 'a'), entry('s2', 'b')]);
    const journalDir = await writeSegmentedLayout([ref]);
    writeFileSync(join(journalDir, 'active-1.jsonl'), line(entry('a1', 'a')) + line(entry('a2', 'c')) + '{"id":"torn"');
    expect(await scan([ref], ['a', 'c'])).toEqual(['s1', 'a1', 'a2']);
  });

  it('refuses a sealed segment shorter than its manifest reference', async () => {
    const ref = await sealSegment(1, [entry('s1', 'a'), entry('s2', 'a')]);
    const journalDir = await writeSegmentedLayout([ref]);
    writeFileSync(join(journalDir, ref.file), line(entry('s1', 'a')));
    await expect(scan([ref], ['a'])).rejects.toBeInstanceOf(JournalSegmentError);
  });

  it('refuses an entry without an attempt and an invalid record of a wanted attempt, never a shorter list', async () => {
    const journalDir = await writeSegmentedLayout();
    writeFileSync(join(journalDir, 'active-1.jsonl'), line({ id: 'x' }));
    await expect(scan([], ['a'])).rejects.toBeInstanceOf(JournalSegmentError);
    writeFileSync(join(journalDir, 'active-1.jsonl'), line({ attemptId: 'a' }));
    await expect(scan([], ['a'])).rejects.toBeInstanceOf(JournalSegmentError);
    expect(await scan([], ['b'])).toEqual([]);
  });
});
