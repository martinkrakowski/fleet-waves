import { describe, expect, it } from 'vitest';
import { isArtifactName, splitStream } from './stream-chunker.js';

const shape = (chunks: ReturnType<typeof splitStream>) => chunks.map((c) => [c.offset, c.data.byteLength, c.final]);

describe('splitStream', () => {
  it('splits exactly at the limit with running offsets and final only on the last slice', () => {
    expect(shape(splitStream(new Uint8Array(10), 0, 4, false))).toEqual([
      [0, 4, false],
      [4, 4, false],
      [8, 2, true],
    ]);
    expect(shape(splitStream(new Uint8Array(8), 100, 4, false))).toEqual([
      [100, 4, false],
      [104, 4, true],
    ]);
    expect(shape(splitStream(new Uint8Array(3), 7, 4, false))).toEqual([[7, 3, true]]);
  });

  it('slices are views of the input in order and never overlap or skip', () => {
    const bytes = Uint8Array.from({ length: 11 }, (_, i) => i);
    const chunks = splitStream(bytes, 5, 3, false);
    expect(Array.from(chunks.flatMap((c) => Array.from(c.data)))).toEqual(Array.from(bytes));
    let next = 5;
    for (const c of chunks) {
      expect(c.offset).toBe(next);
      next += c.data.byteLength;
    }
  });

  it('an empty input yields nothing, or one empty final slice when asked', () => {
    expect(splitStream(new Uint8Array(0), 9, 4, false)).toEqual([]);
    expect(shape(splitStream(new Uint8Array(0), 9, 4, true))).toEqual([[9, 0, true]]);
  });

  it('refuses a non-positive limit or a negative offset', () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) expect(() => splitStream(new Uint8Array(1), 0, limit, false)).toThrow(RangeError);
    expect(() => splitStream(new Uint8Array(1), -1, 4, false)).toThrow(RangeError);
  });
});

describe('isArtifactName', () => {
  it('accepts relative slash names and refuses the rest', () => {
    expect(isArtifactName('a/b.txt', 256)).toBe(true);
    for (const bad of ['', '/a', 'a/', 'a//b', './a', 'a/..', 'a\\b', 'a\nb', 'x'.repeat(257), 5, null]) {
      expect(isArtifactName(bad, 256)).toBe(false);
    }
  });
});
