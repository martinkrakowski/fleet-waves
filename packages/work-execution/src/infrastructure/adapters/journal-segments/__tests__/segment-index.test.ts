/**
 * JAO2 tests for the segment index: incremental active-segment catch-up that reads only new
 * bytes, duplicate-id and per-attempt listing across sealed and active segments, and closed
 * failure for every unreadable or malformed sealed index.
 */

import { constants as fsConstants, promises as fsPromises, appendFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { appendLine, JournalSegmentError, type JournalSegmentFs } from '../jsonl-segment.js';
import type { SealedSegmentRef } from '../manifest.js';
import {
  readSealedIndex,
  SealedIndexUnreadableError,
  SegmentIndex,
  SegmentIndexError,
  verifySealedSegmentIndex,
  writeSealedIndex,
  type SealedSegmentIndex,
  type SegmentRange,
} from '../segment-index.js';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'segment-index-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(id: string, attemptId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, attemptId, workOrderId: 'wo-1', action: 'dispatch', status: 'completed', ...extra };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** Write a sealed segment and its index; returns the manifest reference. */
async function sealSegment(n: number, entries: readonly Record<string, unknown>[]): Promise<SealedSegmentRef> {
  const file = `sealed-${n}.jsonl`;
  const idxFile = `sealed-${n}.idx.json`;
  let offset = 0;
  const byAttempt: Record<string, SegmentRange[]> = {};
  for (const sealedEntry of entries) {
    const length = Buffer.byteLength(line(sealedEntry));
    (byAttempt[sealedEntry.attemptId as string] ??= []).push({ segment: file, offset, length });
    offset += length;
  }
  writeFileSync(join(dir, file), entries.map(line).join(''));
  const index: SealedSegmentIndex = { schemaVersion: 1, ids: entries.map((e) => e.id as string).sort(), byAttempt };
  await writeSealedIndex(join(dir, idxFile), index);
  return { file, idxFile, entryCount: entries.length, byteLength: offset };
}

function readSpyFs(): { fs: JournalSegmentFs; reads: { position: number; bytesRead: number }[] } {
  const reads: { position: number; bytesRead: number }[] = [];
  const fs: JournalSegmentFs = {
    constants: fsConstants,
    lstat: (path) => fsPromises.lstat(path),
    open: async (path, flags, mode) => {
      const real = await fsPromises.open(path, flags, mode);
      return new Proxy(real, {
        get(target, property) {
          if (property === 'read') {
            return async (buffer: Buffer, offset: number, length: number, position: number) => {
              const result = await target.read(buffer, offset, length, position);
              reads.push({ position, bytesRead: result.bytesRead });
              return result;
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
  return { fs, reads };
}

describe('segment-index', () => {
  it('catches up a 50k-entry active segment, then reads only the new bytes', async () => {
    const active = join(dir, 'active-1.jsonl');
    const lines: string[] = [];
    for (let n = 0; n < 50_000; n += 1) {
      lines.push(line(entry(`id-${n}`, `attempt-${n % 100}`)));
    }
    writeFileSync(active, lines.join(''));
    const index = new SegmentIndex();
    expect(await index.catchUp(active, 'active-1.jsonl')).toBe(50_000);
    expect(index.ids.size).toBe(50_000);
    expect(index.byAttempt.size).toBe(100);
    expect(index.scannedBytes).toBe(statSync(active).size);

    const before = index.scannedBytes;
    for (let n = 0; n < 5; n += 1) {
      await appendLine(active, entry(`new-${n}`, 'attempt-7'));
    }
    const spy = readSpyFs();
    expect(await index.catchUp(active, 'active-1.jsonl', { fs: spy.fs })).toBe(5);
    expect(index.scannedBytes).toBe(statSync(active).size);
    expect(Math.min(...spy.reads.map((read) => read.position))).toBeGreaterThanOrEqual(before - 1);
    expect(spy.reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(statSync(active).size - before + 1);
    expect(index.ids.size).toBe(50_005);

    const idle = readSpyFs();
    expect(await index.catchUp(active, 'active-1.jsonl', { fs: idle.fs })).toBe(0);
    expect(idle.reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(1);

    const ranges = await index.listForAttempt('attempt-7', [], dir);
    const bytes = await fsPromises.readFile(active);
    const ids = ranges.map((range) => (JSON.parse(bytes.subarray(range.offset, range.offset + range.length).toString('utf8')) as { id: string }).id);
    expect(ids).toHaveLength(505);
    expect(ids.slice(-6)).toEqual(['id-49907', 'new-0', 'new-1', 'new-2', 'new-3', 'new-4']);
  });

  it('indexes ranges from the original bytes, tolerating insignificant JSON whitespace', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, '{"id":"a","attemptId":"x" }\n{ "id":"b", "attemptId":"x"}\n');
    const index = new SegmentIndex();
    expect(await index.catchUp(active, 'active-1.jsonl')).toBe(2);
    const bytes = await fsPromises.readFile(active);
    const ranges = index.byAttempt.get('x') as SegmentRange[];
    expect(ranges.map((range) => (JSON.parse(bytes.subarray(range.offset, range.offset + range.length).toString('utf8')) as { id: string }).id)).toEqual(['a', 'b']);
    expect(ranges[0]?.offset).toBe(0);
    expect(ranges[0]?.length).toBe(bytes.indexOf(0x0a) + 1);
    expect((ranges[0]?.offset ?? 0) + (ranges[0]?.length ?? 0)).toBe(ranges[1]?.offset);
    expect(ranges[1] && ranges[1].offset + ranges[1].length).toBe(bytes.length);
    expect(index.scannedBytes).toBe(bytes.length);
  });

  it('indexes ranges that address exactly one line each', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x', { detail: 'é\u2028€' })) + line(entry('b', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-1.jsonl');
    const bytes = await fsPromises.readFile(active);
    const ranges = index.byAttempt.get('x') as SegmentRange[];
    expect(ranges.map((range) => range.segment)).toEqual(['active-1.jsonl', 'active-1.jsonl']);
    expect(ranges.map((range) => (JSON.parse(bytes.subarray(range.offset, range.offset + range.length).toString('utf8')) as { id: string }).id)).toEqual(['a', 'b']);
    expect(ranges[0]?.offset).toBe(0);
    expect((ranges[0]?.length ?? 0) + (ranges[1]?.length ?? 0)).toBe(bytes.length);
  });

  it('indexes forge entries under entry.attemptId, never under entry.id', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(
      active,
      line(entry('forge:action-9:completed:2', 'attempt-A', { action: 'forge' })) +
        line(entry('forge:attempt-B:completed:1', 'attempt-C', { action: 'forge' })),
    );
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-1.jsonl');
    expect([...index.byAttempt.keys()].sort()).toEqual(['attempt-A', 'attempt-C']);
    expect(index.ids.has('forge:action-9:completed:2')).toBe(true);
    expect(await index.listForAttempt('action-9', [], dir)).toEqual([]);
    expect(await index.listForAttempt('attempt-B', [], dir)).toEqual([]);
    expect(await index.listForAttempt('attempt-A', [], dir)).toHaveLength(1);
  });

  it('ignores torn tail bytes without advancing scannedBytes past last newline', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')));
    const complete = statSync(active).size;
    appendFileSync(active, '{"id":"b","attemptId":"x","sta');
    const index = new SegmentIndex();
    expect(await index.catchUp(active, 'active-1.jsonl')).toBe(1);
    expect(index.scannedBytes).toBe(complete);
    expect(index.ids.has('b')).toBe(false);
    expect(await index.catchUp(active, 'active-1.jsonl')).toBe(0);
    expect(index.scannedBytes).toBe(complete);

    appendFileSync(active, 'tus":"completed"}\n');
    expect(await index.catchUp(active, 'active-1.jsonl')).toBe(1);
    expect(index.scannedBytes).toBe(statSync(active).size);
    expect(index.ids.has('b')).toBe(true);
  });

  it('refuses a malformed, id-less or repeated entry and indexes nothing', async () => {
    const active = join(dir, 'active-1.jsonl');
    const cases: [string, string, string | undefined][] = [
      ['corrupt line', `${line(entry('a', 'x'))}not json\n`, undefined],
      ['no attemptId', line({ id: 'a' }), 'invalid-entry'],
      ['no id', line({ attemptId: 'x' }), 'invalid-entry'],
      ['empty id', line(entry('', 'x')), 'invalid-entry'],
      ['non-string id', line({ id: 4, attemptId: 'x' }), 'invalid-entry'],
      ['not an object', line([1, 2]), 'invalid-entry'],
      ['null entry', line(null), 'invalid-entry'],
      ['repeated id', line(entry('a', 'x')) + line(entry('a', 'y')), 'duplicate-id'],
    ];
    for (const [name, content, code] of cases) {
      writeFileSync(active, content);
      const index = new SegmentIndex();
      const error = await index.catchUp(active, 'active-1.jsonl').then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error, name).toBeInstanceOf(code === undefined ? JournalSegmentError : SegmentIndexError);
      if (code !== undefined) {
        expect((error as SegmentIndexError).code).toBe(code);
      }
      expect(index.ids.size, name).toBe(0);
      expect(index.byAttempt.size, name).toBe(0);
      expect(index.scannedBytes, name).toBe(0);
    }
  });

  it('refuses a repeated id across two catch-ups', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-1.jsonl');
    const scanned = index.scannedBytes;
    appendFileSync(active, line(entry('a', 'x')));
    await expect(index.catchUp(active, 'active-1.jsonl')).rejects.toMatchObject({ code: 'duplicate-id' });
    expect(index.scannedBytes).toBe(scanned);
    expect(index.byAttempt.get('x')).toHaveLength(1);
  });

  it('refuses when the active segment shrank below scannedBytes', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')) + line(entry('b', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')));
    await expect(index.catchUp(active, 'active-1.jsonl')).rejects.toBeInstanceOf(JournalSegmentError);
  });

  it('starts over when the active segment name changes', async () => {
    const first = join(dir, 'active-1.jsonl');
    const second = join(dir, 'active-2.jsonl');
    writeFileSync(first, line(entry('a', 'x')));
    writeFileSync(second, line(entry('a', 'x')) + line(entry('c', 'z')));
    const index = new SegmentIndex();
    await index.catchUp(first, 'active-1.jsonl');
    expect(await index.catchUp(second, 'active-2.jsonl')).toBe(2);
    expect([...index.ids].sort()).toEqual(['a', 'c']);
    expect(index.byAttempt.get('x')?.[0]?.segment).toBe('active-2.jsonl');
    expect(index.scannedBytes).toBe(statSync(second).size);
  });

  it('refuses a duplicate id present only in a sealed idx', async () => {
    const sealed = [await sealSegment(1, [entry('old-1', 'x'), entry('old-2', 'y')]), await sealSegment(2, [entry('old-3', 'x')])];
    const active = join(dir, 'active-3.jsonl');
    writeFileSync(active, line(entry('new-1', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-3.jsonl');
    expect(index.ids.has('old-3')).toBe(false);
    expect(await index.isDuplicate('old-3', sealed, dir)).toBe(true);
    expect(await index.isDuplicate('old-1', sealed, dir)).toBe(true);
    expect(await index.isDuplicate('new-1', sealed, dir)).toBe(true);
    expect(await index.isDuplicate('fresh', sealed, dir)).toBe(false);
    expect(await index.isDuplicate('old-3', [], dir)).toBe(false);
  });

  it('lists an attempt split across sealed and active segments in order', async () => {
    const sealed = [
      await sealSegment(1, [entry('s1-a', 'x'), entry('s1-b', 'y'), entry('s1-c', 'x')]),
      await sealSegment(2, [entry('s2-a', 'y'), entry('s2-b', 'x')]),
      await sealSegment(3, [entry('s3-a', 'z')]),
    ];
    const active = join(dir, 'active-4.jsonl');
    writeFileSync(active, line(entry('act-a', 'x')) + line(entry('act-b', 'y')) + line(entry('act-c', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-4.jsonl');

    const ranges = await index.listForAttempt('x', sealed, dir);
    const ids: string[] = [];
    for (const range of ranges) {
      const bytes = await fsPromises.readFile(join(dir, range.segment));
      ids.push((JSON.parse(bytes.subarray(range.offset, range.offset + range.length).toString('utf8')) as { id: string }).id);
    }
    expect(ids).toEqual(['s1-a', 's1-c', 's2-b', 'act-a', 'act-c']);
    expect(ranges.map((range) => range.segment)).toEqual([
      'sealed-1.jsonl',
      'sealed-1.jsonl',
      'sealed-2.jsonl',
      'active-4.jsonl',
      'active-4.jsonl',
    ]);

    expect((await index.listForAttempt('z', sealed, dir)).map((range) => range.segment)).toEqual(['sealed-3.jsonl']);
    expect((await index.listForAttempt('y', [sealed[1] as SealedSegmentRef], dir)).map((range) => range.segment)).toEqual([
      'sealed-2.jsonl',
      'active-4.jsonl',
    ]);
    expect(await index.listForAttempt('absent', sealed, dir)).toEqual([]);
    expect(await index.listForAttempt('__proto__', sealed, dir)).toEqual([]);
    expect(await index.listForAttempt('constructor', sealed, dir)).toEqual([]);
  });

  it('lists sealed ranges even when the attempt also has active entries', async () => {
    const sealed = [await sealSegment(1, [entry('old', 'x')])];
    const active = join(dir, 'active-2.jsonl');
    writeFileSync(active, line(entry('new', 'x')));
    const index = new SegmentIndex();
    await index.catchUp(active, 'active-2.jsonl');
    expect((await index.listForAttempt('x', sealed, dir)).map((range) => range.segment)).toEqual(['sealed-1.jsonl', 'active-2.jsonl']);
  });

  it('loads each sealed index once and caches it', async () => {
    const sealed = [await sealSegment(1, [entry('old', 'x')])];
    const index = new SegmentIndex();
    expect(await index.isDuplicate('old', sealed, dir)).toBe(true);
    rmSync(join(dir, 'sealed-1.idx.json'));
    expect(await index.isDuplicate('old', sealed, dir)).toBe(true);
    expect(await index.listForAttempt('x', sealed, dir)).toHaveLength(1);
  });

  it('revalidates a cached sealed index against a changed manifest reference', async () => {
    const [ref] = [await sealSegment(1, [entry('old', 'x')])];
    const index = new SegmentIndex();
    expect(await index.isDuplicate('old', [ref as SealedSegmentRef], dir)).toBe(true);
    const changed = { ...(ref as SealedSegmentRef), entryCount: 2 };
    await expect(index.isDuplicate('old', [changed], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
  });

  it('serialises overlapping catch-ups so an entry is indexed once', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')) + line(entry('b', 'x')));
    const index = new SegmentIndex();
    const counts = await Promise.all([index.catchUp(active, 'active-1.jsonl'), index.catchUp(active, 'active-1.jsonl')]);
    expect(counts).toEqual([2, 0]);
    expect(index.byAttempt.get('x')).toHaveLength(2);
  });

  it('fails closed when a sealed index file is missing or unreadable', async () => {
    const sealed = [await sealSegment(1, [entry('old', 'x')]), await sealSegment(2, [entry('older', 'x')])];
    const index = new SegmentIndex();

    rmSync(join(dir, 'sealed-2.idx.json'));
    await expect(index.isDuplicate('absent', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(index.listForAttempt('x', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    expect(await index.isDuplicate('old', sealed, dir)).toBe(true);

    writeFileSync(join(dir, 'sealed-2.idx.json'), 'not json');
    await expect(index.isDuplicate('absent', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);

    rmSync(join(dir, 'sealed-2.idx.json'));
    await fsPromises.mkdir(join(dir, 'sealed-2.idx.json'));
    await expect(index.listForAttempt('x', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);

    const failing = new SegmentIndex({
      open: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await expect(failing.isDuplicate('old', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(failing.listForAttempt('x', sealed, dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
  });

  it('refuses a sealed index that lists the same range under two attempts', async () => {
    const file = 'sealed-1.jsonl';
    writeFileSync(join(dir, file), line(entry('a', 'x')));
    const length = Buffer.byteLength(line(entry('a', 'x')));
    writeFileSync(
      join(dir, 'sealed-1.idx.json'),
      JSON.stringify({
        schemaVersion: 1,
        ids: ['a', 'b'],
        byAttempt: {
          x: [{ segment: file, offset: 0, length }],
          y: [{ segment: file, offset: 0, length }],
        },
      }),
    );
    const index = new SegmentIndex();
    const ref: SealedSegmentRef = { file, idxFile: 'sealed-1.idx.json', entryCount: 2, byteLength: length };
    await expect(index.isDuplicate('a', [ref], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(index.listForAttempt('x', [ref], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
  });

  it('refuses a sealed index that disagrees with its manifest reference', async () => {
    const ref = await sealSegment(1, [entry('a', 'x'), entry('b', 'x')]);
    const index = new SegmentIndex();
    await expect(index.isDuplicate('q', [{ ...ref, entryCount: 3 }], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(index.isDuplicate('q', [{ ...ref, byteLength: 10 }], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(index.isDuplicate('q', [{ ...ref, file: 'sealed-9.jsonl' }], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    await expect(index.isDuplicate('q', [{ ...ref, idxFile: '../sealed-1.idx.json' }], dir)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    expect(await index.isDuplicate('q', [ref], dir)).toBe(false);
  });

  it('exposes the torn tail bytes of the last successful catch-up', async () => {
    const active = join(dir, 'active-1.jsonl');
    writeFileSync(active, line(entry('a', 'x')) + '{"id":"b"');
    const index = new SegmentIndex();
    expect(index.tornTailBytes).toBe(0);
    await index.catchUp(active, 'active-1.jsonl');
    expect(index.tornTailBytes).toBe(Buffer.byteLength('{"id":"b"'));

    appendFileSync(active, ',"attemptId":"x"}\n');
    await index.catchUp(active, 'active-1.jsonl');
    expect(index.tornTailBytes).toBe(0);

    appendFileSync(active, '{"id"');
    await index.catchUp(active, 'active-1.jsonl');
    expect(index.tornTailBytes).toBe(5);
    const text = await fsPromises.readFile(active, 'utf8');
    writeFileSync(active, text.slice(0, -5) + line(entry('a', 'x')));
    await expect(index.catchUp(active, 'active-1.jsonl')).rejects.toBeInstanceOf(SegmentIndexError);
    expect(index.tornTailBytes).toBe(5);
  });

  describe('catchUpAndListForAttempt', () => {
    it('catches up and lists sealed ranges before the active ranges', async () => {
      const sealed = [await sealSegment(1, [entry('s-a', 'x'), entry('s-b', 'y')])];
      const active = join(dir, 'active-2.jsonl');
      writeFileSync(active, line(entry('act-a', 'x')) + line(entry('act-b', 'y')));
      const index = new SegmentIndex();
      const ranges = await index.catchUpAndListForAttempt(active, 'active-2.jsonl', 'x', sealed, dir);
      expect(ranges.map((range) => range.segment)).toEqual(['sealed-1.jsonl', 'active-2.jsonl']);
      expect(ranges).toEqual(await index.listForAttempt('x', sealed, dir));

      await appendLine(active, entry('act-c', 'x'));
      await appendLine(active, entry('act-d', 'y'));
      const again = await index.catchUpAndListForAttempt(active, 'active-2.jsonl', 'x', sealed, dir);
      expect(again).toHaveLength(3);
      expect(index.ids.has('act-d')).toBe(true);
      expect(await index.catchUpAndListForAttempt(active, 'active-2.jsonl', 'absent', sealed, dir)).toEqual([]);
    });

    it('rejects, and stays usable, when the catch-up or the listing is refused', async () => {
      const sealed = [await sealSegment(1, [entry('s-a', 'x')])];
      const active = join(dir, 'active-2.jsonl');
      writeFileSync(active, line(entry('a', 'x')));
      const index = new SegmentIndex();
      await expect(index.catchUpAndListForAttempt(join(dir, 'missing.jsonl'), 'active-2.jsonl', 'x', sealed, dir)).rejects.toBeInstanceOf(
        JournalSegmentError,
      );
      await expect(index.catchUpAndListForAttempt(active, '../active-2.jsonl', 'x', sealed, dir)).rejects.toBeInstanceOf(SegmentIndexError);
      rmSync(join(dir, 'sealed-1.idx.json'));
      await expect(index.catchUpAndListForAttempt(active, 'active-2.jsonl', 'x', sealed, dir)).rejects.toBeInstanceOf(
        SealedIndexUnreadableError,
      );
      expect((await index.catchUpAndListForAttempt(active, 'active-2.jsonl', 'x', [], dir)).map((range) => range.segment)).toEqual([
        'active-2.jsonl',
      ]);
    });

    it('lists the state of its own catch-up, never a half-rotated one, against a concurrent rotating catchUp', async () => {
      const sealed = [await sealSegment(1, [entry('s-a', 'x')])];
      const first = join(dir, 'active-2.jsonl');
      const second = join(dir, 'active-3.jsonl');
      writeFileSync(first, line(entry('a-1', 'x')) + line(entry('a-2', 'x')));
      writeFileSync(second, line(entry('b-1', 'x')));
      const index = new SegmentIndex();
      await index.catchUp(first, 'active-2.jsonl');

      // The rotation is queued after the first listing and before the second one.
      const [listedBefore, rotated, listedAfter] = await Promise.all([
        index.catchUpAndListForAttempt(first, 'active-2.jsonl', 'x', sealed, dir),
        index.catchUp(second, 'active-3.jsonl'),
        index.catchUpAndListForAttempt(second, 'active-3.jsonl', 'x', sealed, dir),
      ]);
      expect(listedBefore.map((range) => range.segment)).toEqual(['sealed-1.jsonl', 'active-2.jsonl', 'active-2.jsonl']);
      expect(rotated).toBe(1);
      expect(listedAfter.map((range) => range.segment)).toEqual(['sealed-1.jsonl', 'active-3.jsonl']);
      expect(index.scannedBytes).toBe(statSync(second).size);
    });

    it('runs queued tasks in call order even when an earlier one is slow', async () => {
      const active = join(dir, 'active-1.jsonl');
      writeFileSync(active, line(entry('a', 'x')));
      const order: string[] = [];
      const slow: JournalSegmentFs = {
        constants: fsConstants,
        lstat: (path) => fsPromises.lstat(path),
        open: async (path, flags, mode) => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return fsPromises.open(path, flags, mode);
        },
      };
      const index = new SegmentIndex();
      const slowRun = index.catchUpAndListForAttempt(active, 'active-1.jsonl', 'x', [], dir, { fs: slow }).then((ranges) => {
        order.push('list');
        return ranges;
      });
      const fastRun = index.catchUp(active, 'active-1.jsonl').then((count) => {
        order.push('catchUp');
        return count;
      });
      const [ranges, count] = await Promise.all([slowRun, fastRun]);
      expect(order).toEqual(['list', 'catchUp']);
      expect(ranges).toHaveLength(1);
      expect(count).toBe(0);
    });
  });

  describe('verifySealedSegmentIndex', () => {
    const entries = (): Record<string, unknown>[] => [entry('b', 'x'), entry('a', 'y'), entry('c', 'x')];

    async function sealed(): Promise<{ ref: SealedSegmentRef; index: SealedSegmentIndex; path: string }> {
      const ref = await sealSegment(1, entries());
      const index = await readSealedIndex(join(dir, ref.idxFile));
      return { ref, index, path: join(dir, ref.file) };
    }

    async function refuses(promise: Promise<void>): Promise<void> {
      await expect(promise).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    }

    it('accepts an index that matches its sealed segment', async () => {
      const { ref, index, path } = await sealed();
      await expect(verifySealedSegmentIndex(path, index, ref)).resolves.toBeUndefined();
      const empty = await sealSegment(2, []);
      await expect(
        verifySealedSegmentIndex(join(dir, empty.file), await readSealedIndex(join(dir, empty.idxFile)), empty),
      ).resolves.toBeUndefined();
    });

    it('refuses a torn tail', async () => {
      const { ref, index, path } = await sealed();
      appendFileSync(path, '{"id":"d"');
      await refuses(verifySealedSegmentIndex(path, index, ref));
      await refuses(verifySealedSegmentIndex(path, index, { ...ref, byteLength: ref.byteLength + 9 }));
    });

    it('refuses an entryCount or byteLength that differs from the segment', async () => {
      const { ref, index, path } = await sealed();
      await refuses(verifySealedSegmentIndex(path, index, { ...ref, entryCount: ref.entryCount + 1 }));
      await refuses(verifySealedSegmentIndex(path, index, { ...ref, entryCount: ref.entryCount - 1 }));
      await refuses(verifySealedSegmentIndex(path, index, { ...ref, byteLength: ref.byteLength + 1 }));
      await refuses(verifySealedSegmentIndex(path, index, { ...ref, byteLength: ref.byteLength - 1 }));
    });

    it('refuses ids that differ from the segment entries', async () => {
      const { ref, index, path } = await sealed();
      await refuses(verifySealedSegmentIndex(path, { ...index, ids: ['a', 'b', 'z'] }, ref));
      await refuses(verifySealedSegmentIndex(path, { ...index, ids: ['a', 'b'] }, ref));
      await refuses(verifySealedSegmentIndex(path, { ...index, ids: ['a', 'b', 'c', 'd'] }, ref));
      await refuses(verifySealedSegmentIndex(path, { ...index, ids: ['c', 'b', 'a'] }, ref));
    });

    it('refuses a byAttempt that differs from the segment entries', async () => {
      const { ref, index, path } = await sealed();
      const x = index.byAttempt.x as readonly SegmentRange[];
      const y = index.byAttempt.y as readonly SegmentRange[];
      const first = x[0] as SegmentRange;
      const second = x[1] as SegmentRange;
      const variants: Record<string, readonly SegmentRange[]>[] = [
        { x: [{ ...first, offset: first.offset + 1 }, second], y },
        { x: [{ ...first, length: first.length - 1 }, second], y },
        { x: [{ ...first, segment: 'sealed-9.jsonl' }, second], y },
        { x: [first], y },
        { x: [second, first], y },
        { x, y: [...y, first] },
        { x, y: x },
        { x },
        { x, y, z: y },
        { x: y, y: x },
        { x, z: y },
      ];
      for (const byAttempt of variants) {
        await refuses(verifySealedSegmentIndex(path, { ...index, byAttempt }, ref));
      }
    });

    it('refuses entries without an id or attemptId and repeated ids with a SegmentIndexError', async () => {
      const ref = await sealSegment(1, [entry('a', 'x')]);
      const index = await readSealedIndex(join(dir, ref.idxFile));
      const path = join(dir, ref.file);

      writeFileSync(path, line(entry('a', 'x')) + line(entry('a', 'x')));
      const repeated = await verifySealedSegmentIndex(path, index, { ...ref, entryCount: 2, byteLength: statSync(path).size }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(repeated).toBeInstanceOf(SegmentIndexError);
      expect((repeated as SegmentIndexError).code).toBe('duplicate-id');

      writeFileSync(path, line({ attemptId: 'x' }));
      await expect(verifySealedSegmentIndex(path, index, { ...ref, byteLength: statSync(path).size })).rejects.toBeInstanceOf(SegmentIndexError);
      writeFileSync(path, line({ id: 'a' }));
      await expect(verifySealedSegmentIndex(path, index, { ...ref, byteLength: statSync(path).size })).rejects.toBeInstanceOf(SegmentIndexError);
    });

    it('refuses an unreadable or malformed segment without swallowing the read error', async () => {
      const { ref, index, path } = await sealed();
      writeFileSync(path, 'not json\n');
      await expect(verifySealedSegmentIndex(path, index, ref)).rejects.toBeInstanceOf(JournalSegmentError);
      rmSync(path);
      await expect(verifySealedSegmentIndex(path, index, ref)).rejects.toBeInstanceOf(JournalSegmentError);
    });
  });

  describe('sealed index files', () => {
    const range = (offset: number): SegmentRange => ({ segment: 'sealed-1.jsonl', offset, length: 10 });
    const good = (): Record<string, unknown> => ({ schemaVersion: 1, ids: ['a', 'b'], byAttempt: { x: [range(0), range(10)] } });

    async function refuses(raw: unknown): Promise<void> {
      const path = join(dir, 'sealed-1.idx.json');
      writeFileSync(path, typeof raw === 'string' ? raw : JSON.stringify(raw));
      await expect(readSealedIndex(path)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    }

    it('round-trips through writeSealedIndex and readSealedIndex', async () => {
      const path = join(dir, 'sealed-1.idx.json');
      const index = good() as unknown as SealedSegmentIndex;
      await writeSealedIndex(path, index);
      expect(await readSealedIndex(path)).toEqual(index);
      expect(readdirSync(dir)).toEqual(['sealed-1.idx.json']);
    });

    it('refuses corrupt JSON, unknown schemaVersion and malformed fields', async () => {
      await refuses('{"schemaVersion":1,');
      await refuses({ ...good(), schemaVersion: 2 });
      await refuses({ ...good(), schemaVersion: '1' });
      await refuses({ ...good(), extra: 1 });
      await refuses({ schemaVersion: 1, ids: ['a'] });
      await refuses({ ...good(), ids: ['b', 'a'] });
      await refuses({ ...good(), ids: ['a', 'a'] });
      await refuses({ ...good(), ids: ['a', ''] });
      await refuses({ ...good(), ids: ['a', 3] });
      await refuses({ ...good(), byAttempt: { x: [range(0)] } });
      await refuses({ ...good(), byAttempt: { x: [range(0)], y: [range(0), range(10)] } });
      await refuses({ ...good(), byAttempt: { x: [range(0)], y: [range(5)] } });
      await refuses({ ...good(), byAttempt: { x: [range(10), range(0)] } });
      await refuses({ ...good(), byAttempt: { x: [{ ...range(0), length: 0 }, range(10)] } });
      await refuses({ ...good(), byAttempt: { x: [{ ...range(0), offset: -1 }, range(10)] } });
      await refuses({ ...good(), byAttempt: { x: [{ ...range(0), extra: 1 }, range(10)] } });
      await refuses({ ...good(), byAttempt: { x: 'nope' } });
      await refuses([]);
      await refuses('null');
    });

    it('refuses non-array and sparse ids', async () => {
      await refuses({ ...good(), ids: 'a' });
      await refuses({ ...good(), ids: { 0: 'a' } });
      await refuses({ ...good(), ids: null });
      const sparse: unknown[] = ['a'];
      sparse.length = 2;
      await expect(writeSealedIndex(join(dir, 'x.idx.json'), { ...good(), ids: sparse } as unknown as SealedSegmentIndex)).rejects.toBeInstanceOf(
        SealedIndexUnreadableError,
      );
      expect(readdirSync(dir)).not.toContain('x.idx.json');
    });

    it('refuses prototype-polluting keys, Proxy and getter inputs without writing', async () => {
      await refuses(`{"schemaVersion":1,"ids":["a"],"byAttempt":{"__proto__":[{"segment":"s.jsonl","offset":0,"length":1}]}}`);
      await refuses(`{"schemaVersion":1,"ids":["a"],"byAttempt":{"constructor":[{"segment":"s.jsonl","offset":0,"length":1}]}}`);
      await refuses(`{"__proto__":{},"schemaVersion":1,"ids":[],"byAttempt":{}}`);

      const target = join(dir, 'never.idx.json');
      let getterCalls = 0;
      const withGetter = { schemaVersion: 1, byAttempt: {} };
      Object.defineProperty(withGetter, 'ids', {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error('getter must not run');
        },
      });
      for (const input of [null, undefined, 'x', new Proxy(good(), {}), withGetter, { ...good(), byAttempt: new Proxy({}, {}) }]) {
        await expect(writeSealedIndex(target, input as unknown as SealedSegmentIndex)).rejects.toBeInstanceOf(SealedIndexUnreadableError);
      }
      expect(getterCalls).toBe(0);
      expect(readdirSync(dir)).not.toContain('never.idx.json');
    });

    it('reports a missing index as unreadable', async () => {
      await expect(readSealedIndex(join(dir, 'absent.idx.json'))).rejects.toBeInstanceOf(SealedIndexUnreadableError);
    });
  });
});
