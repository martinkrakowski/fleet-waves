import { describe, expect, it } from 'vitest';

import {
  chunkLongLines,
  LONG_LINE_NOTE,
  longLineNoteFor,
  LINE_CONTINUED_MARKER,
  LINE_CONTINUES_MARKER,
  MAX_REVIEW_LINE_CHARS,
} from '../review-input.js';

describe('chunkLongLines (CRI C6)', () => {
  it('returns a normal diff unchanged', () => {
    const diff = 'diff --git a/f b/f\n+one\n-two\n ' + 'x'.repeat(MAX_REVIEW_LINE_CHARS - 1) + '\n';
    expect(chunkLongLines(diff)).toBe(diff);
  });

  it('passes a 3,436-char line whole, in order, as two chunks', () => {
    const line = Array.from({ length: 3436 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    const out = chunkLongLines(`before\n${line}\nafter`);
    const parts = out.split('\n');
    expect(parts[0]).toBe('before');
    expect(parts[2]).toBe(LINE_CONTINUES_MARKER);
    expect(parts[3].startsWith(LINE_CONTINUED_MARKER)).toBe(true);
    expect(parts[4]).toBe('after');
    expect(parts[1].length).toBe(MAX_REVIEW_LINE_CHARS);
    expect(parts[1] + parts[3].slice(LINE_CONTINUED_MARKER.length)).toBe(line);
  });

  it('chunks a very long line into more than two ordered pieces', () => {
    const line = 'ab'.repeat(2500);
    const out = chunkLongLines(line);
    const rebuilt = out
      .split('\n')
      .filter((part) => part !== LINE_CONTINUES_MARKER)
      .map((part) => part.replace(LINE_CONTINUED_MARKER, ''))
      .join('');
    expect(rebuilt).toBe(line);
    expect(out.split(LINE_CONTINUES_MARKER)).toHaveLength(3);
  });

  it('rejects a non-positive limit', () => {
    expect(() => chunkLongLines('a', 0)).toThrow();
  });

  it('adds the continuation note only when a line was split', () => {
    expect(longLineNoteFor('a\nb', chunkLongLines('a\nb'))).toBe('');
    const long = 'x'.repeat(MAX_REVIEW_LINE_CHARS + 1);
    expect(longLineNoteFor(long, chunkLongLines(long))).toBe(LONG_LINE_NOTE);
    expect(LONG_LINE_NOTE).toContain('original line numbers');
  });
});
