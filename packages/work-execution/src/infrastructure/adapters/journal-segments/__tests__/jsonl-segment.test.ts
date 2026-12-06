/**
 * JAO1 tests for the JSONL journal segment: one line per append with a single datasync at mode
 * 0600, complete-line reads that ignore a torn tail, a boundary-checked tail truncation and a
 * directory sync, all refusing symlinks (final and parent), FIFOs and bad offsets with a typed error.
 */

import { execFileSync } from 'node:child_process';
import {
  constants as fsConstants,
  promises as fsPromises,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendLine,
  fsyncDirectory,
  JournalSegmentError,
  readSegment,
  readSegmentRange,
  readSegmentRanges,
  truncateTornTail,
  type JournalSegmentErrorCode,
  type JournalSegmentFs,
} from '../jsonl-segment.js';

let dir: string;
let segment: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'jsonl-segment-')));
  segment = join(dir, 'attempt.000001.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Spy {
  readonly fs: JournalSegmentFs;
  readonly calls: { open: number; datasync: number; sync: number; close: number; truncate: number[] };
}

function spyFs(overrides: { write?: (real: FileHandle, buffer: Buffer) => Promise<{ bytesWritten: number }> } = {}): Spy {
  const calls = { open: 0, datasync: 0, sync: 0, close: 0, truncate: [] as number[] };
  const fs: JournalSegmentFs = {
    constants: fsConstants,
    lstat: (path) => fsPromises.lstat(path),
    open: async (path, flags, mode) => {
      calls.open += 1;
      const real = await fsPromises.open(path, flags, mode);
      return new Proxy(real, {
        get(target, property) {
          if (property === 'datasync') {
            return async () => {
              calls.datasync += 1;
              return target.datasync();
            };
          }
          if (property === 'sync') {
            return async () => {
              calls.sync += 1;
              return target.sync();
            };
          }
          if (property === 'close') {
            return async () => {
              calls.close += 1;
              return target.close();
            };
          }
          if (property === 'truncate') {
            return async (length: number) => {
              calls.truncate.push(length);
              return target.truncate(length);
            };
          }
          if (property === 'write' && overrides.write !== undefined) {
            return async (buffer: Buffer) => overrides.write!(target, buffer);
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
  return { fs, calls };
}

async function expectCode(promise: Promise<unknown>, code: JournalSegmentErrorCode): Promise<JournalSegmentError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(JournalSegmentError);
  expect((error as JournalSegmentError).code).toBe(code);
  return error as JournalSegmentError;
}

describe('jsonl-segment', () => {
  it('appends one line per entry and reads the entries back from a boundary', async () => {
    await appendLine(segment, { n: 1 });
    await appendLine(segment, { n: 2, text: 'é\u2028x' });
    expect(readFileSync(segment, 'utf8')).toBe('{"n":1}\n{"n":2,"text":"é\u2028x"}\n');
    const all = await readSegment(segment);
    expect(all.entries).toEqual([{ n: 1 }, { n: 2, text: 'é\u2028x' }]);
    expect(all.scannedBytes).toBe(statSync(segment).size);
    expect(all.tornTailBytes).toBe(0);
    const resumed = await readSegment(segment, 8);
    expect(resumed.entries).toEqual([{ n: 2, text: 'é\u2028x' }]);
    expect(resumed.scannedBytes).toBe(statSync(segment).size);
    expect(await readSegment(segment, statSync(segment).size)).toEqual({
      entries: [],
      scannedBytes: statSync(segment).size,
      tornTailBytes: 0,
      lineByteLengths: [],
    });
  });

  it('refuses undefined and throwing serializations without opening the file', async () => {
    const spy = spyFs();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const throwing = {
      toJSON() {
        throw new Error('no');
      },
    };
    for (const entry of [undefined, () => 1, Symbol('s'), 10n, { n: 10n }, throwing, cyclic]) {
      const error = await expectCode(appendLine(segment, entry, { fs: spy.fs }), 'invalid-entry');
      expect(error.path).toBe(segment);
    }
    expect(spy.calls.open).toBe(0);
    expect(() => statSync(segment)).toThrow();
  });

  it('refuses symlinked segment and directory paths', async () => {
    const target = join(dir, 'target.jsonl');
    writeFileSync(target, '{"a":1}\n');
    const link = join(dir, 'link.jsonl');
    symlinkSync(target, link);
    const realDir = join(dir, 'real');
    mkdirSync(realDir);
    const dirLink = join(dir, 'dirlink');
    symlinkSync(realDir, dirLink);

    await expectCode(appendLine(link, { b: 2 }), 'symlink');
    await expectCode(readSegment(link), 'symlink');
    await expectCode(truncateTornTail(link, 0), 'symlink');
    await expectCode(fsyncDirectory(dirLink), 'symlink');
    expect(readFileSync(target, 'utf8')).toBe('{"a":1}\n');
  });

  it('refuses a symlinked parent directory for every operation', async () => {
    const realDir = join(dir, 'real');
    mkdirSync(join(realDir, 'sub'), { recursive: true });
    writeFileSync(join(realDir, 'seg.jsonl'), '{"a":1}\n');
    const parentLink = join(dir, 'parent-link');
    symlinkSync(realDir, parentLink);

    await expectCode(appendLine(join(parentLink, 'seg.jsonl'), { b: 2 }), 'symlink');
    await expectCode(readSegment(join(parentLink, 'seg.jsonl')), 'symlink');
    await expectCode(truncateTornTail(join(parentLink, 'seg.jsonl'), 0), 'symlink');
    await expectCode(fsyncDirectory(join(parentLink, 'sub')), 'symlink');
    expect(readFileSync(join(realDir, 'seg.jsonl'), 'utf8')).toBe('{"a":1}\n');

    const deepLink = join(dir, 'deep-link');
    symlinkSync(join(realDir, 'sub'), deepLink);
    await expectCode(appendLine(join(deepLink, 'created.jsonl'), { b: 2 }), 'symlink');
    expect(() => statSync(join(realDir, 'sub', 'created.jsonl'))).toThrow();
  });

  it('refuses a FIFO without hanging for append, read, truncate, and fsyncDirectory', async () => {
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    await expectCode(appendLine(fifo, { a: 1 }), 'non-regular-file');
    await expectCode(readSegment(fifo), 'non-regular-file');
    await expectCode(truncateTornTail(fifo, 0), 'non-regular-file');
    await expectCode(fsyncDirectory(fifo), 'non-regular-file');
  });

  it('refuses a regular file as a directory and a directory as a segment', async () => {
    writeFileSync(segment, '{"a":1}\n');
    await expectCode(fsyncDirectory(segment), 'non-regular-file');
    await expectCode(readSegment(dir), 'non-regular-file');
    await expectCode(truncateTornTail(dir, 0), 'io-error');
  });

  it('maps a missing file and a dot-dot path to io-error', async () => {
    await expectCode(readSegment(segment), 'io-error');
    await expectCode(truncateTornTail(segment, 0), 'io-error');
    await expectCode(fsyncDirectory(join(dir, 'missing')), 'io-error');
    await expectCode(appendLine(join(dir, 'missing', 'seg.jsonl'), { a: 1 }), 'io-error');
    await expectCode(readSegment(join(dir, 'real', '..', 'x.jsonl')), 'io-error');
  });

  it('recovers original size and syncs on short write before throwing', async () => {
    writeFileSync(segment, '{"a":1}\n');
    const spy = spyFs({
      write: async (real, buffer) => real.write(buffer, 0, 3),
    });
    await expectCode(appendLine(segment, { b: 2 }, { fs: spy.fs }), 'short-write');
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n');
    expect(spy.calls.truncate).toEqual([8]);
    expect(spy.calls.datasync).toBe(1);
    expect(spy.calls.close).toBe(1);
  });

  it('throws JournalSegmentError on a terminated garbage line', async () => {
    writeFileSync(segment, '{"a":1}\nnot json\n{"b":2}\n');
    await expectCode(readSegment(segment), 'malformed-json');
    writeFileSync(segment, '{"a":1}\n\n');
    await expectCode(readSegment(segment), 'malformed-json');
  });

  it('refuses invalid UTF-8 in a terminated line instead of replacing it', async () => {
    writeFileSync(segment, Buffer.from([0x22, 0xff, 0x22, 0x0a]));
    await expectCode(readSegment(segment), 'malformed-json');
    writeFileSync(segment, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}\n')]));
    await expectCode(readSegment(segment), 'malformed-json');
  });

  it('ignores torn final fragment in readSegment and removes it with truncateTornTail', async () => {
    writeFileSync(segment, '{"a":1}\n{"b":');
    const read = await readSegment(segment);
    expect(read).toEqual({ entries: [{ a: 1 }], scannedBytes: 8, tornTailBytes: 5, lineByteLengths: [8] });
    const spy = spyFs();
    await truncateTornTail(segment, read.scannedBytes, { fs: spy.fs });
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n');
    expect(spy.calls.sync).toBe(1);
    expect(spy.calls.close).toBe(1);
    expect(await readSegment(segment)).toEqual({ entries: [{ a: 1 }], scannedBytes: 8, tornTailBytes: 0, lineByteLengths: [8] });

    writeFileSync(segment, '{"a":1}\n{"b":2}\n{"c"');
    expect(await readSegment(segment, 8)).toEqual({ entries: [{ b: 2 }], scannedBytes: 16, tornTailBytes: 4, lineByteLengths: [8] });
    await truncateTornTail(segment, 0);
    expect(statSync(segment).size).toBe(0);
  });

  it('accepts line-boundary fromByte and refuses mid-line or out-of-range offsets', async () => {
    writeFileSync(segment, '{"a":1}\n{"b":2}\n');
    expect((await readSegment(segment, 8)).entries).toEqual([{ b: 2 }]);
    expect((await readSegment(segment, 16)).entries).toEqual([]);
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3, 7, 9, 17, Number.MAX_SAFE_INTEGER + 1]) {
      await expectCode(readSegment(segment, offset), 'invalid-offset');
    }
    writeFileSync(segment, '{"a":1}\n{"b":');
    await expectCode(readSegment(segment, 13), 'invalid-offset');
  });

  it('refuses validBytes greater than file size without modifying the file', async () => {
    writeFileSync(segment, '{"a":1}\n');
    const spy = spyFs();
    await expectCode(truncateTornTail(segment, 9, { fs: spy.fs }), 'invalid-offset');
    for (const offset of [-1, 1.5, Number.NaN]) {
      await expectCode(truncateTornTail(segment, offset), 'invalid-offset');
    }
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n');
    expect(spy.calls.truncate).toEqual([]);
    expect(spy.calls.sync).toBe(0);
    expect(spy.calls.close).toBe(1);
  });

  it('refuses a mid-line truncation offset without modifying the file', async () => {
    writeFileSync(segment, '{"a":1}\n{"b":2}\n');
    const spy = spyFs();
    await expectCode(truncateTornTail(segment, 3, { fs: spy.fs }), 'invalid-offset');
    await expectCode(truncateTornTail(segment, 15, { fs: spy.fs }), 'invalid-offset');
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n{"b":2}\n');
    expect(spy.calls.truncate).toEqual([]);
    await truncateTornTail(segment, 8);
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n');
  });

  it('refuses to append after an unterminated torn tail and leaves the file unmodified', async () => {
    writeFileSync(segment, '{"a":1}\n{"b":', { mode: 0o644 });
    chmodSync(segment, 0o644);
    const spy = spyFs();
    await expectCode(appendLine(segment, { c: 3 }, { fs: spy.fs }), 'malformed-json');
    expect(readFileSync(segment, 'utf8')).toBe('{"a":1}\n{"b":');
    expect(statSync(segment).mode & 0o777).toBe(0o644);
    expect(spy.calls.datasync).toBe(0);
    expect(spy.calls.close).toBe(1);

    const read = await readSegment(segment);
    await truncateTornTail(segment, read.scannedBytes);
    await appendLine(segment, { c: 3 });
    expect((await readSegment(segment)).entries).toEqual([{ a: 1 }, { c: 3 }]);
  });

  it('calls datasync exactly once per appendLine and enforces mode 0o600', async () => {
    const spy = spyFs();
    await appendLine(segment, { a: 1 }, { fs: spy.fs });
    expect(spy.calls.datasync).toBe(1);
    expect(spy.calls.sync).toBe(0);
    expect(spy.calls.close).toBe(1);
    expect(statSync(segment).mode & 0o777).toBe(0o600);

    chmodSync(segment, 0o644);
    await appendLine(segment, { b: 2 }, { fs: spy.fs });
    expect(spy.calls.datasync).toBe(2);
    expect(spy.calls.close).toBe(2);
    expect(statSync(segment).mode & 0o777).toBe(0o600);
  });

  it('fsyncs a valid directory', async () => {
    const spy = spyFs();
    await fsyncDirectory(dir, { fs: spy.fs });
    expect(spy.calls.sync).toBe(1);
    expect(spy.calls.close).toBe(1);
  });
});

describe('readSegmentRange', () => {
  const first = '{"a":1}\n';
  const second = '{"b":"é\u2028x"}\n';

  it('reads exactly one line by byte range', async () => {
    writeFileSync(segment, first + second);
    expect(await readSegmentRange(segment, 0, Buffer.byteLength(first))).toEqual({ a: 1 });
    expect(await readSegmentRange(segment, Buffer.byteLength(first), Buffer.byteLength(second))).toEqual({ b: 'é\u2028x' });
  });

  it('reads only the requested bytes', async () => {
    writeFileSync(segment, first + second + first);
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
    const offset = Buffer.byteLength(first);
    await readSegmentRange(segment, offset, Buffer.byteLength(second), { fs });
    expect(reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(1 + Buffer.byteLength(second));
    expect(Math.min(...reads.map((read) => read.position))).toBeGreaterThanOrEqual(offset - 1);
  });

  it('refuses invalid offsets and lengths', async () => {
    writeFileSync(segment, first + second);
    const size = statSync(segment).size;
    const cases: [number, number][] = [
      [-1, 8],
      [1.5, 8],
      [Number.NaN, 8],
      [Number.MAX_SAFE_INTEGER + 1, 8],
      [0, 0],
      [0, -8],
      [0, 1.5],
      [0, Number.POSITIVE_INFINITY],
      [0, size + 1],
      [size, 1],
      [1, 7],
      [3, 5],
    ];
    for (const [offset, length] of cases) {
      const error = await expectCode(readSegmentRange(segment, offset, length), 'invalid-offset');
      expect(error.path).toBe(segment);
    }
  });

  it('refuses a range that is not exactly one line', async () => {
    writeFileSync(segment, first + second);
    await expectCode(readSegmentRange(segment, 0, Buffer.byteLength(first) - 1), 'invalid-offset');
    await expectCode(readSegmentRange(segment, 0, Buffer.byteLength(first) + 3), 'invalid-offset');
    await expectCode(readSegmentRange(segment, 0, Buffer.byteLength(first + second)), 'invalid-offset');
    await expectCode(readSegmentRange(segment, 2, Buffer.byteLength(first) - 2), 'invalid-offset');
    writeFileSync(segment, '{"a":1}\n{"b":');
    await expectCode(readSegmentRange(segment, 8, 5), 'invalid-offset');
  });

  it('refuses malformed JSON and invalid UTF-8 in the range', async () => {
    writeFileSync(segment, 'not json\n');
    await expectCode(readSegmentRange(segment, 0, 9), 'malformed-json');
    writeFileSync(segment, Buffer.from([0x22, 0xff, 0x22, 0x0a]));
    await expectCode(readSegmentRange(segment, 0, 4), 'malformed-json');
    writeFileSync(segment, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}\n')]));
    await expectCode(readSegmentRange(segment, 0, 11), 'malformed-json');
    writeFileSync(segment, '\n');
    await expectCode(readSegmentRange(segment, 0, 1), 'malformed-json');
  });

  it('refuses a short read as io-error', async () => {
    writeFileSync(segment, first);
    const fs: JournalSegmentFs = {
      constants: fsConstants,
      lstat: (path) => fsPromises.lstat(path),
      open: async (path, flags, mode) => {
        const real = await fsPromises.open(path, flags, mode);
        return new Proxy(real, {
          get(target, property) {
            if (property === 'read') {
              return async (buffer: Buffer, offset: number, length: number, position: number) =>
                length > 1 ? { bytesRead: 0, buffer } : target.read(buffer, offset, length, position);
            }
            const value = Reflect.get(target, property) as unknown;
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    };
    await expectCode(readSegmentRange(segment, 0, Buffer.byteLength(first), { fs }), 'io-error');
  });

  it('refuses symlinks, FIFOs, directories and missing files', async () => {
    const target = join(dir, 'target.jsonl');
    writeFileSync(target, first);
    symlinkSync(target, segment);
    await expectCode(readSegmentRange(segment, 0, Buffer.byteLength(first)), 'symlink');

    const realDir = join(dir, 'real');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'seg.jsonl'), first);
    symlinkSync(realDir, join(dir, 'parent-link'));
    await expectCode(readSegmentRange(join(dir, 'parent-link', 'seg.jsonl'), 0, Buffer.byteLength(first)), 'symlink');

    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    await expectCode(readSegmentRange(fifo, 0, 1), 'non-regular-file');
    await expectCode(readSegmentRange(dir, 0, 1), 'non-regular-file');
    await expectCode(readSegmentRange(join(dir, 'missing.jsonl'), 0, 1), 'io-error');
  });
});

describe('readSegmentRanges', () => {
  it('returns entries in input order across segments, reusing one handle per segment', async () => {
    writeFileSync(join(dir, 'a.jsonl'), '{"n":1}\n{"n":2}\n{"n":3}\n');
    writeFileSync(join(dir, 'b.jsonl'), '{"n":4}\n{"n":5}\n');
    const spy = spyFs();
    const entries = await readSegmentRanges(
      dir,
      [
        { segment: 'b.jsonl', offset: 8, length: 8 },
        { segment: 'a.jsonl', offset: 16, length: 8 },
        { segment: 'a.jsonl', offset: 0, length: 8 },
        { segment: 'b.jsonl', offset: 0, length: 8 },
        { segment: 'a.jsonl', offset: 16, length: 8 },
      ],
      { fs: spy.fs },
    );
    expect(entries).toEqual([{ n: 5 }, { n: 3 }, { n: 1 }, { n: 4 }, { n: 3 }]);
    expect(spy.calls.open).toBe(2);
    expect(spy.calls.close).toBe(2);
    expect(await readSegmentRanges(dir, [])).toEqual([]);
  });

  it('refuses a segment that is not a plain file name before opening anything', async () => {
    writeFileSync(join(dir, 'a.jsonl'), '{"n":1}\n');
    for (const name of ['', '.', '..', 'sub/a.jsonl', '../a.jsonl', 'sub\\a.jsonl', 'a.jsonl\0']) {
      const spy = spyFs();
      await expectCode(
        readSegmentRanges(
          dir,
          [
            { segment: 'a.jsonl', offset: 0, length: 8 },
            { segment: name, offset: 0, length: 8 },
          ],
          { fs: spy.fs },
        ),
        'io-error',
      );
      expect(spy.calls.open).toBe(0);
    }
  });

  it('refuses an invalid range, and a bad range in any segment fails the whole read', async () => {
    writeFileSync(join(dir, 'a.jsonl'), '{"n":1}\n{"n":2}\n');
    await expectCode(readSegmentRanges(dir, [{ segment: 'a.jsonl', offset: 0, length: 0 }]), 'invalid-offset');
    await expectCode(readSegmentRanges(dir, [{ segment: 'a.jsonl', offset: -1, length: 8 }]), 'invalid-offset');
    await expectCode(
      readSegmentRanges(dir, [
        { segment: 'a.jsonl', offset: 0, length: 8 },
        { segment: 'a.jsonl', offset: 4, length: 8 },
      ]),
      'invalid-offset',
    );
    await expectCode(
      readSegmentRanges(dir, [
        { segment: 'a.jsonl', offset: 0, length: 8 },
        { segment: 'missing.jsonl', offset: 0, length: 8 },
      ]),
      'io-error',
    );
  });

  it('refuses a symlinked segment', async () => {
    writeFileSync(join(dir, 'real.jsonl'), '{"n":1}\n');
    symlinkSync(join(dir, 'real.jsonl'), join(dir, 'link.jsonl'));
    await expectCode(readSegmentRanges(dir, [{ segment: 'link.jsonl', offset: 0, length: 8 }]), 'symlink');
  });
});
