import { describe, expect, it } from 'vitest';

import { DEFAULT_MAX_BUFFER_BYTES } from '../spawn-run.js';
import { parsePorcelainStatus, unquotePorcelainPath } from '../WorktreeInspectVerb.helper.js';

describe('porcelain C-quoted paths', () => {
  it('decodes octal bytes of a non-ASCII name', () => {
    expect(unquotePorcelainPath('"caf\\303\\251.txt"')).toBe('café.txt');
    expect(unquotePorcelainPath('"\\342\\202\\254"')).toBe('€');
    expect(unquotePorcelainPath('"\\360\\237\\230\\200"')).toBe('😀');
    // An unescaped non-ASCII character beside escaped bytes is kept.
    expect(unquotePorcelainPath('"caf\\303\\251-é.txt"')).toBe('café-é.txt');
    expect(unquotePorcelainPath('"caf\\303\\251\\""')).toBe('café"');
    // A leading escaped UTF-8 BOM is part of the name and is preserved.
    expect(unquotePorcelainPath('"\\357\\273\\277name.txt"')).toBe('\uFEFFname.txt');
    expect(parsePorcelainStatus(' M "caf\\303\\251.txt"\n?? "\\342\\202\\254.txt"\n')).toEqual({
      uncommittedPaths: ['café.txt'],
      untrackedPaths: ['€.txt'],
    });
  });

  it('decodes the single-character escapes', () => {
    expect(unquotePorcelainPath('"a\\ab\\bf\\fn\\rr\\tt\\vv\\"w\\\\z"')).toBe(
      'a\u0007b\bf\fn\rr\tt\u000bv"w\\z',
    );
    expect(parsePorcelainStatus('?? "a\\tb\\"c\\\\d"\n')).toEqual({
      uncommittedPaths: [],
      untrackedPaths: ['a\tb"c\\d'],
    });
  });

  it('returns a malformed quoted text unchanged', () => {
    const malformed = [
      '"caf\\q.txt"',
      '"caf\\303\\251\\',
      '"a" -> "b"',
      '"a" "b"',
      '"a"b"',
      '"\\400"',
      '"\\777"',
      '"\\378"',
      '"\\377"',
      '"\\303\\""',
      '"abc\\"',
      '"\\200"',
      '"\\303\\251\\377"',
      '"\\303é"',
    ];
    for (const text of malformed) {
      expect(unquotePorcelainPath(text)).toBe(text);
    }
    expect(parsePorcelainStatus('R  "a" -> "b"\n?? "caf\\q.txt"\n')).toEqual({
      uncommittedPaths: ['"a" -> "b"'],
      untrackedPaths: ['"caf\\q.txt"'],
    });
  });

  it('skips an empty path', () => {
    expect(unquotePorcelainPath('""')).toBe('');
    expect(parsePorcelainStatus('')).toEqual({ uncommittedPaths: [], untrackedPaths: [] });
    expect(parsePorcelainStatus('\n')).toEqual({ uncommittedPaths: [], untrackedPaths: [] });
    expect(parsePorcelainStatus('?? ""\n M ""\n?? "caf\\303\\251.txt"\n')).toEqual({
      uncommittedPaths: [],
      untrackedPaths: ['café.txt'],
    });
    expect(parsePorcelainStatus('M\n??\n')).toEqual({
      uncommittedPaths: [],
      untrackedPaths: [],
    });
  });

  it('keeps reserved names, null bytes and decoded names as typed array elements', () => {
    const result = parsePorcelainStatus(
      '?? __proto__\n?? constructor\n?? prototype\n?? "a\\000b"\n?? n\0ul\n M "caf\\303\\251.txt"\n',
    );
    expect(result).toEqual({
      uncommittedPaths: ['café.txt'],
      untrackedPaths: ['__proto__', 'constructor', 'prototype', 'a\0b', 'n\0ul'],
    });
    expect(Object.keys(result).sort()).toEqual(['uncommittedPaths', 'untrackedPaths']);
    expect(Array.isArray(result.uncommittedPaths)).toBe(true);
    expect(Array.isArray(result.untrackedPaths)).toBe(true);
  });

  it('keeps the executor output bound and decodes a long path within it', () => {
    expect(DEFAULT_MAX_BUFFER_BYTES).toBe(64 * 1024 * 1024);
    const suffix = 'x'.repeat(100_000);
    expect(parsePorcelainStatus(`?? "caf\\303\\251/${suffix}"\n`)).toEqual({
      uncommittedPaths: [],
      untrackedPaths: [`café/${suffix}`],
    });
  });
});
