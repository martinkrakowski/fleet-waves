/**
 * Unit tests for the RV5 review-answer schema (F153): the plain-record
 * reader, the safe-path check, the secret screen, the strict answer
 * validator, and the single-trailing-```json fence extractor. Pure domain —
 * no I/O, no subprocesses.
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_FINDING_FILE_LENGTH,
  MAX_FINDING_SUMMARY_LENGTH,
  MAX_REVIEW_REPLY_LENGTH,
  MAX_STRUCTURED_FINDINGS,
  classifyUnreadableReviewAnswer,
  containsReviewSecretShape,
  extractSingleTrailingJsonFence,
  extractUnclosedTrailingJsonBody,
  isSafeRelativeFilePath,
  readPlainRecord,
  validateReviewAnswerObject,
} from '../review-answer-schema.js';

const pass = (findings: readonly unknown[] = []): unknown => ({ verdict: 'PASS', findings });
const fail = (findings: readonly unknown[]): unknown => ({ verdict: 'FAIL', findings });
const finding = (
  severity: 'blocker' | 'major' | 'minor' | 'nit',
  file: string,
  line: number | null,
  summary: string,
): unknown => ({ severity, file, line, summary });

describe('readPlainRecord', () => {
  it('snapshots own enumerable string data properties onto a null-prototype record', () => {
    const record = readPlainRecord({ a: 1, b: 'x' });
    expect(record).not.toBeNull();
    expect(record!.a).toBe(1);
    expect(record!.b).toBe('x');
    expect(Object.getPrototypeOf(record)).toBeNull();
    expect(Object.isFrozen(record)).toBe(false);
  });

  it('keeps "__proto__" as an own key and never mutates a prototype', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":true},"verdict":"PASS"}') as Record<string, unknown>;
    const record = readPlainRecord(hostile);
    expect(record).not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(record, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects null, primitives, arrays, and non-plain objects', () => {
    for (const bad of [null, undefined, 42, 'x', true, [], new Date(), new Map()]) {
      expect(readPlainRecord(bad)).toBeNull();
    }
  });

  it('reads a null-prototype object', () => {
    const raw = Object.create(null) as Record<string, unknown>;
    raw.verdict = 'PASS';
    expect(readPlainRecord(raw)).not.toBeNull();
  });

  it('reads as null when a getter throws (robustness 1)', () => {
    const hostile = Object.defineProperty({}, 'verdict', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(readPlainRecord(hostile)).toBeNull();
  });
});

describe('containsReviewSecretShape', () => {
  it('is false for plain text with no secret shape', () => {
    expect(containsReviewSecretShape('a wording nit in README.md')).toBe(false);
    expect(containsReviewSecretShape('')).toBe(false);
  });

  it('detects secret-shaped text built at runtime, raw or whitespace-collapsed (robustness 5)', () => {
    const shapes = [
      'sk-' + 'a'.repeat(24),
      'ghp_' + 'b'.repeat(24),
      'AKIA' + '0'.repeat(16),
      'github_pat_' + 'c'.repeat(24),
      'xoxb-' + 'd'.repeat(12),
      'ya29.' + 'e'.repeat(24),
      'AIza' + 'f'.repeat(32),
      'sk-or-v1-' + '0123456789abcdef0123',
      '-----BEGIN ' + 'RSA PRIVATE KEY-----',
      'ssh-ed25519 AAAA' + 'g'.repeat(24),
      'OPENCODE_' + 'SERVER_PASSWORD=' + 'hunter' + '2',
      'antigravity-' + 'oauth-token',
      '/home/al' + 'ice/.ssh/id_ed25519',
      'password: "sup' + 'ersecretvalue"',
      'token: "ABCdef' + '0123456789abcdef"',
      'https://user:sec' + 'retpass@host.example/x',
      'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12),
    ];
    for (const shape of shapes) {
      expect(containsReviewSecretShape(shape), shape).toBe(true);
      // Whitespace-collapsed text cannot sneak past for single-token shapes
      // (patterns needing literal spaces — the private-key block and the ssh
      // key header — are asserted raw only).
      if (!shape.startsWith('-----BEGIN') && !shape.startsWith('ssh-')) {
        expect(containsReviewSecretShape(shape.split('').join(' ')), shape).toBe(true);
      }
    }
  });

  it('is true for a non-string', () => {
    expect(containsReviewSecretShape(42)).toBe(true);
  });

  it('keeps existing secret pattern matches unchanged', () => {
    const tail = '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12);
    const shortToken = 'eyJ' + 'a'.repeat(12) + tail;
    const longToken = 'eyJ' + 'a'.repeat(24) + tail;
    const matching = [
      '-----BEGIN ' + 'RSA PRIVATE KEY-----',
      'BEGIN ' + 'EC PRIVATE KEY',
      'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12),
      'eyJ' + 'a'.repeat(24) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12),
      'BEGIN ' + 'A'.repeat(60) + ' PRIVATE KEY',
      'BEGIN BEGIN ' + 'PRIVATE KEY',
      ...['-', '--', 'a-', '_-', '.', '..', '=', 'eyJ-'].map((before) => before + shortToken),
      ...['-', '_', '--', 'a', '9', 'a-', '.', '=', 'eyJ'].map((before) => before + longToken),
      shortToken + '-',
      longToken + '-----------',
      'x'.repeat(12) + '.' + shortToken,
      shortToken.split('').join(' '),
    ];
    for (const value of matching) {
      expect(containsReviewSecretShape(value), value).toBe(true);
    }

    const nonMatching = [
      'ordinary review prose',
      '-----BEGIN RSA PUBLIC KEY-----',
      'BEGIN' + ' PRIVATE KEY'.toLowerCase(),
      'BEGIN PRIVATE' + 'KEY',
      'PRIVATE KEY ' + 'BEGIN ',
      'eyJshort.short.short',
      'x' + shortToken,
      '_' + shortToken,
      'eyJ' + 'a'.repeat(9) + tail,
      'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(9) + '.' + 'c'.repeat(12),
      'eyJ' + 'a'.repeat(24) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(9),
      'eyJ' + 'a'.repeat(12) + '..' + 'b'.repeat(12) + '.' + 'c'.repeat(12),
      'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(9) + '-'.repeat(9),
    ];
    for (const value of nonMatching) {
      expect(containsReviewSecretShape(value), value).toBe(false);
    }
  });

  it('gives the same answer as the reference patterns on generated text', () => {
    const token = '[A-Za-z0-9_-]';
    const reference = [
      new RegExp('BEGIN [A-Z ]*' + 'PRIVATE KEY'),
      new RegExp(`\\beyJ${token}{10,}\\.${token}{10,}\\.${token}{10,}\\b`),
      new RegExp(`eyJ${token}{20,}\\.${token}{10,}\\.${token}{10,}`),
    ];
    const pieces = [
      'eyJ', 'eyJ', '.', '.', '.', '-', '_', 'a', 'é', '=', ' ', '\n', '-'.repeat(9), 'b'.repeat(9),
      'c'.repeat(10), 'D'.repeat(20), 'BEGIN ', 'BEGIN', 'PRIVATE KEY', 'PRIVATE ', 'KEY', 'X'.repeat(45),
    ];
    // A fixed linear congruential sequence: every run reads the same texts.
    let state = 1;
    const next = (bound: number): number => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 16) % bound;
    };
    const texts = new Set<string>();
    for (let round = 0; round < 20_000; round += 1) {
      texts.add(Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)]).join(''));
    }
    // One assertion over all texts: an assertion per text costs more than the
    // work it checks and can pass the time limit on a slow machine.
    let matches = 0;
    const different: string[] = [];
    for (const text of texts) {
      const collapsed = text.replace(/\s+/g, '');
      const expected = reference.some((pattern) => pattern.test(text) || pattern.test(collapsed));
      matches += expected ? 1 : 0;
      if (containsReviewSecretShape(text) !== expected) {
        different.push(JSON.stringify(text));
      }
    }
    expect(different).toEqual([]);
    expect(matches).toBeGreaterThan(300);
  });

  // The limit is far above the linear cost (milliseconds) and far below the
  // quadratic one, so a busy machine does not change the outcome.
  it('completes long non-matching secret lines in bounded time', () => {
    for (const piece of ['BEGIN ', 'eyJ', '-eyJ', 'eyJa.', '_eyJ', 'eyJ-.']) {
      const value = piece.repeat(Math.ceil(200_000 / piece.length));
      const started = performance.now();
      expect(containsReviewSecretShape(value), piece).toBe(false);
      expect(performance.now() - started, piece).toBeLessThan(5_000);
    }
  });
});

describe('isSafeRelativeFilePath', () => {
  it('accepts repo-relative paths including nested ones', () => {
    for (const path of ['a.ts', 'src/a.ts', '.lane/brief.md', 'packages/x/src/deep/y.spec.ts']) {
      expect(isSafeRelativeFilePath(path), path).toBe(true);
    }
  });

  it('rejects unsafe shapes', () => {
    for (const path of [
      '', ' ', ' a.ts', 'a.ts ', '-', '/etc/passwd', '../a.ts', './a.ts', 'a/../b.ts',
      'a//b.ts', 'a\\b.ts', '~/a.ts', 'C:/a.ts', 'https://x/a.ts', 'a/', '.',
      '..', '/'.repeat(1),
    ]) {
      expect(isSafeRelativeFilePath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it('rejects control characters and backslashes', () => {
    expect(isSafeRelativeFilePath('a\u0000b')).toBe(false);
    expect(isSafeRelativeFilePath('a\u0007b')).toBe(false);
  });

  it('rejects an overlong path', () => {
    expect(isSafeRelativeFilePath('a'.repeat(MAX_FINDING_FILE_LENGTH + 1))).toBe(false);
    expect(isSafeRelativeFilePath('a'.repeat(MAX_FINDING_FILE_LENGTH))).toBe(true);
  });

  it('rejects secret-shaped paths (robustness 5)', () => {
    expect(isSafeRelativeFilePath('sk-' + 'a'.repeat(24))).toBe(false);
    expect(isSafeRelativeFilePath('secrets/ghp_' + 'b'.repeat(24) + '.txt')).toBe(false);
  });
});

describe('validateReviewAnswerObject', () => {
  it('accepts valid PASS and FAIL objects', () => {
    const clean = validateReviewAnswerObject(pass());
    expect(clean).toEqual({ ok: true, value: { verdict: 'PASS', findings: [] } });
    const failing = validateReviewAnswerObject(fail([finding('blocker', 'src/a.ts', 3, 'broken')]));
    expect(failing).toEqual({
      ok: true,
      value: { verdict: 'FAIL', findings: [finding('blocker', 'src/a.ts', 3, 'broken')] },
    });
  });

  it('accepts exact boundary values', () => {
    const manyFindings = Array.from(
      { length: MAX_STRUCTURED_FINDINGS },
      (_, index) => finding('nit', `src/f${index}.ts`, index + 1, `note ${index}`),
    );
    expect(validateReviewAnswerObject(fail(manyFindings)).ok).toBe(true);
    expect(validateReviewAnswerObject(fail([finding('nit', 'src/a.ts', 1, 'z'.repeat(MAX_FINDING_SUMMARY_LENGTH))])).ok).toBe(true);
    expect(validateReviewAnswerObject(fail([finding('nit', 'a'.repeat(MAX_FINDING_FILE_LENGTH), null, 'note')])).ok).toBe(true);
  });

  it('rejects unknown or missing keys (top level and per finding)', () => {
    for (const bad of [
      { verdict: 'PASS', findings: [], extra: 1 },
      { verdict: 'PASS' },
      { findings: [] },
      fail([{ severity: 'minor', file: 'a.ts', line: 1 }]),
    ]) {
      expect(validateReviewAnswerObject(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    const extraFindingKey = { severity: 'minor', file: 'a.ts', line: 1, summary: 'note', why: 'x' };
    expect(validateReviewAnswerObject(fail([extraFindingKey])).ok).toBe(false);
    const missingFindingKey = { severity: 'minor', file: 'a.ts', line: 1 };
    expect(validateReviewAnswerObject(fail([missingFindingKey])).ok).toBe(false);
  });

  it('rejects a "__proto__" own key', () => {
    const hostile = JSON.parse('{"__proto__":{},"verdict":"PASS","findings":[]}') as unknown;
    expect(validateReviewAnswerObject(hostile).ok).toBe(false);
  });

  it('rejects null, primitive, and array inputs', () => {
    for (const bad of [null, undefined, 42, 'x', true, [], new Date()]) {
      expect(validateReviewAnswerObject(bad)).toEqual({ ok: false, reason: 'unparseable-verdict' });
    }
  });

  it('rejects invalid verdicts', () => {
    for (const verdict of ['pass', 'FAIL ', 'FIX FIRST', '', null, 1]) {
      expect(validateReviewAnswerObject({ verdict, findings: [] }).ok, String(verdict)).toBe(false);
    }
  });

  it('rejects invalid severities', () => {
    for (const severity of ['BLOCKER', 'warning', 'critical', '']) {
      expect(validateReviewAnswerObject(fail([finding(severity as never, 'a.ts', 1, 'note')])).ok).toBe(false);
    }
  });

  it('rejects unsafe file paths', () => {
    for (const file of ['', '-', '/etc/passwd', '../a.ts', './a.ts', 'a/../b.ts', 'a//b.ts', 'a\\b.ts', '~/a.ts', 'C:/a.ts']) {
      expect(validateReviewAnswerObject(fail([finding('minor', file, 1, 'note')])).ok, file).toBe(false);
    }
  });

  it('rejects invalid line numbers', () => {
    for (const line of [0, -1, 1.5, '1', NaN, Infinity]) {
      expect(validateReviewAnswerObject(fail([finding('minor', 'a.ts', line as never, 'note')])).ok, String(line)).toBe(false);
    }
  });

  it('rejects placeholder and empty summaries', () => {
    for (const summary of ['TBD', 'none', ' ', 'TODO', 'n/a']) {
      expect(validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, summary)])).ok, summary).toBe(false);
    }
  });

  it('rejects an oversized summary', () => {
    expect(validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, 'z'.repeat(301))])).ok).toBe(false);
  });

  it('rejects a summary with a NUL', () => {
    expect(validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, 'bad\u0000summary')])).ok).toBe(false);
  });

  describe('disallowed control characters in summary and file (RV5 fix 2)', () => {
    it('rejects finding summary containing C0 controls', () => {
      for (const ctrl of ['\u0000', '\u0009', '\u001f']) {
        const res = validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, `bad${ctrl}summary`)]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });

    it('rejects finding summary containing DEL (U+007F)', () => {
      const res = validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, 'bad\u007Fsummary')]));
      expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
    });

    it('rejects finding summary containing C1 controls (U+0080-U+009F)', () => {
      for (const ctrl of ['\u0080', '\u0085', '\u009F']) {
        const res = validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, `bad${ctrl}summary`)]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });

    it('rejects finding summary containing bidi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F)', () => {
      for (const ctrl of ['\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069']) {
        const res = validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, `bad${ctrl}summary`)]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });

    it('rejects file path containing C0 controls', () => {
      for (const ctrl of ['\u0000', '\u0009', '\u001f']) {
        const res = validateReviewAnswerObject(fail([finding('minor', `src/${ctrl}a.ts`, 1, 'note')]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });

    it('rejects file path containing DEL (U+007F)', () => {
      const res = validateReviewAnswerObject(fail([finding('minor', 'src/\u007Fa.ts', 1, 'note')]));
      expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
    });

    it('rejects file path containing C1 controls (U+0080-U+009F)', () => {
      for (const ctrl of ['\u0080', '\u0085', '\u009F']) {
        const res = validateReviewAnswerObject(fail([finding('minor', `src/${ctrl}a.ts`, 1, 'note')]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });

    it('rejects file path containing bidi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F)', () => {
      for (const ctrl of ['\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069']) {
        const res = validateReviewAnswerObject(fail([finding('minor', `src/${ctrl}a.ts`, 1, 'note')]));
        expect(res).toEqual({ ok: false, reason: 'unparseable-verdict' });
      }
    });
  });

  it('rejects secret-shaped summaries or file paths built at runtime (robustness 5)', () => {
    for (const shape of ['sk-' + 'a'.repeat(24), 'ghp_' + 'b'.repeat(24), 'AKIA' + '0'.repeat(16), 'github_pat_' + 'c'.repeat(24)]) {
      expect(validateReviewAnswerObject(fail([finding('minor', 'a.ts', 1, `leak ${shape}`)])).ok, 'summary').toBe(false);
      expect(validateReviewAnswerObject(fail([finding('minor', `keys/${shape}.txt`, 1, 'note')])).ok, 'file').toBe(false);
    }
  });

  it('rejects sparse findings arrays and findings beyond the cap', () => {
    const sparse: unknown[] = new Array(3);
    sparse[0] = finding('minor', 'a.ts', 1, 'one');
    sparse[2] = finding('minor', 'b.ts', 2, 'two');
    expect(validateReviewAnswerObject(fail(sparse)).ok).toBe(false);
    const tooMany = Array.from({ length: MAX_STRUCTURED_FINDINGS + 1 }, (_, index) =>
      finding('nit', `src/f${index}.ts`, index + 1, `note ${index}`),
    );
    expect(validateReviewAnswerObject(fail(tooMany)).ok).toBe(false);
  });

  it('never throws on hostile inputs (robustness 1)', () => {
    const throwing = Object.defineProperty({}, 'verdict', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    const throwingFindings = Object.defineProperty({}, 'findings', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    for (const bad of [throwing, throwingFindings, { verdict: 'PASS', findings: [throwing] }]) {
      expect(validateReviewAnswerObject(bad)).toEqual({ ok: false, reason: 'unparseable-verdict' });
    }
  });
});

describe('extractUnclosedTrailingJsonBody', () => {
  it('returns the body of the only json block when its closing fence is missing or too short', () => {
    for (const close of ['', '\n', '`', '``\n', '\n`', '\n  ``  \n', '\n    ```']) {
      expect(extractUnclosedTrailingJsonBody('Notes.\n```json\n{"a":1}' + close), JSON.stringify(close)).toBe('{"a":1}');
    }
    expect(extractUnclosedTrailingJsonBody('````json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('returns null for a closed block, no block, and a block that is not a json block opened with backticks', () => {
    for (const text of ['```json\n{"a":1}\n```', '```json\n{"a":1}```', '{"a":1}', '```ts\n{"a":1}`', '```JSON\n{"a":1}`', '```jsonc\n{"a":1}`', '~~~json\n{"a":1}`']) {
      expect(extractUnclosedTrailingJsonBody(text), text).toBeNull();
    }
  });

  it('returns null when an earlier json block was closed, and ignores an earlier block of another kind', () => {
    expect(extractUnclosedTrailingJsonBody('```json\n{}\n```\n```json\n{"a":1}`')).toBeNull();
    expect(extractUnclosedTrailingJsonBody('```ts\nx\n```\n```json\n{"a":1}`')).toBe('{"a":1}');
  });

  it('returns null for a text over the reply limit and for a value that is not a string', () => {
    expect(extractUnclosedTrailingJsonBody('```json\n' + 'x'.repeat(MAX_REVIEW_REPLY_LENGTH))).toBeNull();
    expect(extractUnclosedTrailingJsonBody(null as unknown as string)).toBeNull();
  });
});

describe('extractSingleTrailingJsonFence', () => {
  it('returns none for a reply with zero json fences', () => {
    expect(extractSingleTrailingJsonFence('Just prose.\nAnd more prose.')).toEqual({ kind: 'none' });
    expect(extractSingleTrailingJsonFence('```ts\nconst x = 1;\n```\n')).toEqual({ kind: 'none' });
  });

  it('returns the body of exactly one trailing json fence', () => {
    const stripped = 'Preamble.\n```json\n{"verdict":"PASS","findings":[]}\n```\n';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({
      kind: 'single',
      jsonText: '{"verdict":"PASS","findings":[]}',
    });
  });

  it('returns invalid for two json fences', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}\n```\n```json\n{"verdict":"FAIL","findings":[]}\n```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid when prose follows the closing fence', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}\n```\nReview inconclusive.';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for an unclosed fence', () => {
    expect(extractSingleTrailingJsonFence('```json\n{"verdict":"PASS","findings":[]}\n')).toEqual({ kind: 'invalid' });
    expect(extractSingleTrailingJsonFence('```ts\nconst x = 1;\n')).toEqual({ kind: 'invalid' });
  });

  it('treats ```jsonc as no json fence and ```JSON as not the exact json info string', () => {
    expect(extractSingleTrailingJsonFence('```jsonc\n{"verdict":"PASS"}\n```')).toEqual({ kind: 'none' });
    expect(extractSingleTrailingJsonFence('```JSON\n{"verdict":"PASS"}\n```')).toEqual({ kind: 'invalid' });
  });

  it('accepts up to three leading spaces on the fences and trailing blank lines', () => {
    const stripped = '  ```json\n{"verdict":"PASS","findings":[]}\n  ```\n\n';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({
      kind: 'single',
      jsonText: '{"verdict":"PASS","findings":[]}',
    });
  });

  it('does not close a fence on a line that mixes markers and leaves it unclosed (invalid)', () => {
    const mixed = '~~~text\n~~~```\n```json\n{"verdict":"PASS","findings":[]}\n```';
    expect(extractSingleTrailingJsonFence(mixed)).toEqual({ kind: 'invalid' });
  });

  it('a tilde-fenced text block closed with ~~~, followed by a valid trailing json block, still passes', () => {
    const stripped = '~~~text\nsome notes\n~~~\n```json\n{"verdict":"PASS","findings":[]}\n```\n';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({
      kind: 'single',
      jsonText: '{"verdict":"PASS","findings":[]}',
    });
  });

  it("Fable's exact input (space + ```json PASS block, then ```diff, prose, ```json with a FAIL/blocker block, then ```) gives invalid", () => {
    const fableInput = [
      ' ```json',
      '{"verdict":"PASS","findings":[]}',
      '```',
      '```diff',
      'some diff prose',
      '```json',
      '{"verdict":"FAIL","findings":[{"severity":"blocker","file":"src/a.ts","line":1,"summary":"s"}]}',
      '```',
    ].join('\n');
    // Fable's true input (Luna, RV5 round-2 re-check): no extra closing fence after the FAIL block.
    expect(extractSingleTrailingJsonFence(fableInput)).toEqual({ kind: 'invalid' });
  });

  it('a json block followed by trailing prose gives invalid', () => {
    const trailingProse = '```json\n{"verdict":"PASS","findings":[]}\n```\nsome trailing notes';
    expect(extractSingleTrailingJsonFence(trailingProse)).toEqual({ kind: 'invalid' });
  });

  it('two json blocks give invalid, whatever lies between them', () => {
    const betweenProse = '```json\n{"verdict":"PASS","findings":[]}\n```\nprose between\n```json\n{"verdict":"FAIL","findings":[]}\n```';
    expect(extractSingleTrailingJsonFence(betweenProse)).toEqual({ kind: 'invalid' });
    const betweenFence = '```json\n{"verdict":"PASS","findings":[]}\n```\n```diff\n+foo\n```\n```json\n{"verdict":"PASS","findings":[]}\n```';
    expect(extractSingleTrailingJsonFence(betweenFence)).toEqual({ kind: 'invalid' });
  });

  it('tabs or four or more spaces mean the line is not a fence (CommonMark ^ {0,3})', () => {
    const tabFence = '\t```json\n{"verdict":"PASS","findings":[]}\n\t```\n';
    expect(extractSingleTrailingJsonFence(tabFence)).toEqual({ kind: 'none' });
    const fourSpaceFence = '    ```json\n{"verdict":"PASS","findings":[]}\n    ```\n';
    expect(extractSingleTrailingJsonFence(fourSpaceFence)).toEqual({ kind: 'none' });
    const threeSpaceFence = '   ```json\n{"verdict":"PASS","findings":[]}\n   ```\n';
    expect(extractSingleTrailingJsonFence(threeSpaceFence)).toEqual({
      kind: 'single',
      jsonText: '{"verdict":"PASS","findings":[]}',
    });
  });
});

describe('extractSingleTrailingJsonFence: glued closing fence (RV1)', () => {
  it('closes a glued fence on the live PASS reply and validates its object', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}```';
    const extracted = extractSingleTrailingJsonFence(stripped);
    expect(extracted.kind).toBe('single');
    if (extracted.kind !== 'single') {
      throw new Error('expected single trailing json fence');
    }
    expect(extracted).toEqual({
      kind: 'single',
      jsonText: '{"verdict":"PASS","findings":[]}',
    });
    expect(validateReviewAnswerObject(JSON.parse(extracted.jsonText)))
      .toEqual({ ok: true, value: { verdict: 'PASS', findings: [] } });
  });

  it('closes a glued fence on the live FAIL reply with findings and trailing whitespace', () => {
    const stripped =
      '```json\n{"verdict":"FAIL","findings":[{"severity":"blocker","file":"src/a.ts","line":1,"summary":"broken"}]}``` \n';
    const extracted = extractSingleTrailingJsonFence(stripped);
    expect(extracted.kind).toBe('single');
    if (extracted.kind !== 'single') {
      return;
    }
    expect(extracted.jsonText).toBe(
      '{"verdict":"FAIL","findings":[{"severity":"blocker","file":"src/a.ts","line":1,"summary":"broken"}]}',
    );
    expect(validateReviewAnswerObject(JSON.parse(extracted.jsonText))).toEqual({
      ok: true,
      value: {
        verdict: 'FAIL',
        findings: [finding('blocker', 'src/a.ts', 1, 'broken')],
      },
    });
  });

  it('closes a glued fence when the body carries interior lines and blank lines follow', () => {
    const stripped = '```json\n{\n"verdict":"PASS",\n"findings":[]\n}```\n\n';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({
      kind: 'single',
      jsonText: '{\n"verdict":"PASS",\n"findings":[]\n}',
    });
  });

  it('returns invalid when text follows a glued closing fence on the same line', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}``` extra';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid when a non-blank line follows the glued closing fence line', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}```\ntrailing prose';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid when the glued closing backtick run is shorter than the opening fence', () => {
    const stripped = '````json\n{"verdict":"PASS","findings":[]}```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for a tilde json fence with glued backticks', () => {
    const stripped = '~~~json\n{"verdict":"PASS","findings":[]}```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for a non-json fence with glued backticks', () => {
    const stripped = '```ts\nconst x = 1;```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for two json fences even when the second has a glued close', () => {
    const stripped =
      '```json\n{"verdict":"PASS","findings":[]}\n```\n```json\n{"verdict":"FAIL","findings":[]}```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for a standalone four-space-indented closing fence', () => {
    const stripped = '```json\n{"verdict":"PASS","findings":[]}\n    ```';
    expect(extractSingleTrailingJsonFence(stripped)).toEqual({ kind: 'invalid' });
  });

  it('returns invalid for non-string hostile reply inputs without throwing', () => {
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      true,
      {},
      // eslint-disable-next-line no-sparse-arrays -- the array-hole input is the point of the test
      [, 'a'],
      { length: 2, 0: 'a', 1: 'b' },
      Object.defineProperty({}, 'length', {
        get() {
          throw new Error('boom');
        },
        enumerable: true,
      }),
    ];
    for (const bad of hostile) {
      expect(() => extractSingleTrailingJsonFence(bad as never), typeof bad).not.toThrow();
      expect(extractSingleTrailingJsonFence(bad as never)).toEqual({ kind: 'invalid' });
    }
  });

  it('returns invalid when the reply length exceeds MAX_REVIEW_REPLY_LENGTH', () => {
    const oversized = '```json\n{"verdict":"PASS","findings":[]}```' + 'x'.repeat(MAX_REVIEW_REPLY_LENGTH);
    expect(extractSingleTrailingJsonFence(oversized)).toEqual({ kind: 'invalid' });
  });

  it('refuses a "__proto__" key parsed from a glued fence without mutating Object.prototype', () => {
    const stripped = '```json\n{"__proto__":{},"verdict":"PASS","findings":[]}```';
    const extracted = extractSingleTrailingJsonFence(stripped);
    expect(extracted.kind).toBe('single');
    if (extracted.kind !== 'single') {
      return;
    }
    expect(validateReviewAnswerObject(JSON.parse(extracted.jsonText))).toEqual({
      ok: false,
      reason: 'unparseable-verdict',
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('classifyUnreadableReviewAnswer', () => {
  const jsonReplyText = (verdict: string, findings: string = '[]'): string =>
    `\`\`\`json\n{"verdict":"${verdict}","findings":${findings}}\n\`\`\``;

  it('returns empty for blank or whitespace-only replies', () => {
    expect(classifyUnreadableReviewAnswer('')).toBe('empty');
    expect(classifyUnreadableReviewAnswer('   \t\r\n  ')).toBe('empty');
    // Distinct labels are distinct: this input is not `no-json`.
    expect(classifyUnreadableReviewAnswer('prose about the diff')).not.toBe('empty');
  });

  it('returns no-json for plain prose without JSON or fences', () => {
    expect(classifyUnreadableReviewAnswer('Found nothing specific to report.')).toBe('no-json');
    expect(classifyUnreadableReviewAnswer('Nothing. \nAlso nothing.')).toBe('no-json');
    // Distinct labels: prose is not `no-fence`.
    expect(classifyUnreadableReviewAnswer('{"verdict":"PASS"}')).toBe('no-fence');
  });

  it('returns no-fence for unfenced JSON or non-json fence', () => {
    expect(classifyUnreadableReviewAnswer('{"verdict":"PASS","findings":[]}')).toBe('no-fence');
    expect(classifyUnreadableReviewAnswer('[1, 2]')).toBe('no-fence');
    expect(
      classifyUnreadableReviewAnswer('~~~text\nnotes\n~~~\n{"verdict":"PASS","findings":[]}'),
    ).toBe('no-fence');
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":[]}\n```\nextra'),
    ).not.toBe('no-fence');
  });

  it('returns multiple-fences when more than one json fence is present', () => {
    const text = `${jsonReplyText('PASS')}\n${jsonReplyText('FAIL')}`;
    expect(classifyUnreadableReviewAnswer(text)).toBe('multiple-fences');
    expect(classifyUnreadableReviewAnswer('notes')).toBe('no-json');
  });

  it('returns duplicate-keys when JSON contains repeated keys', () => {
    const text =
      '```json\n{"verdict":"PASS","verdict":"FAIL","findings":[]}\n```';
    expect(classifyUnreadableReviewAnswer(text)).toBe('duplicate-keys');
    // Distinct labels: a unique-key reply with an extra key is not this label.
    expect(classifyUnreadableReviewAnswer(jsonReplyText('PASS', '[]'))).toBe('other');
  });

  it('returns extra-keys for unexpected keys at top level or in findings', () => {
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[],"extra":1}\n```',
      ),
    ).toBe('extra-keys');
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"__proto__":{},"verdict":"PASS","findings":[]}\n```',
      ),
    ).toBe('extra-keys');
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[{"severity":"nit","file":"a.ts","line":1,"summary":"s","why":"x"}]}\n```',
      ),
    ).toBe('extra-keys');
  });

  it('returns bad-verdict-word when verdict is not PASS or FAIL', () => {
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"pass","findings":[]}\n```'),
    ).toBe('bad-verdict-word');
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":1,"findings":[]}\n```'),
    ).toBe('bad-verdict-word');
    // Distinct labels: a bad findings array is not this label.
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":{}}\n```'),
    ).toBe('bad-findings');
  });

  it('returns bad-findings when findings fail schema validation', () => {
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":{}}\n```'),
    ).toBe('bad-findings');
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[{"severity":"warning","file":"a.ts","line":1,"summary":"s"}]}\n```',
      ),
    ).toBe('bad-findings');
    expect(
      classifyUnreadableReviewAnswer(
        `\`\`\`json\n{"verdict":"PASS","findings":[${Array.from(
          { length: 101 },
          () => '{"severity":"nit","file":"a.ts","line":1,"summary":"s"}',
        ).join(',')}]}\n\`\`\``,
      ),
    ).toBe('bad-findings');
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":[null]}\n```'),
    ).toBe('bad-findings');
  });

  it('returns extra-keys when a later finding carries an unexpected key after a non-record entry', () => {
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[null,{"severity":"nit","file":"a.ts","line":1,"summary":"s","extra":1}]}\n```',
      ),
    ).toBe('extra-keys');
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[1,"x",{"severity":"nit","file":"a.ts","line":1,"summary":"s","extra":1}]}\n```',
      ),
    ).toBe('extra-keys');
    // No entry carries an extra key: the non-record entry stays bad-findings.
    expect(
      classifyUnreadableReviewAnswer(
        '```json\n{"verdict":"PASS","findings":[{"severity":"nit","file":"a.ts","line":1,"summary":"s"},null]}\n```',
      ),
    ).toBe('bad-findings');
  });

  it('returns truncated for unclosed fences or truncated JSON', () => {
    expect(classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":[]}')).toBe(
      'truncated',
    );
    expect(
      classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS","findings":\n```'),
    ).toBe('truncated');
    // An unclosed untrusted echo block is a malformed answer too.
    expect(
      classifyUnreadableReviewAnswer(
        '<<<UNTRUSTED nonce=0123456789abcdef0123456789abcdef0123456789abcdef label="d">>>\nprose',
      ),
    ).toBe('truncated');
    expect(classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS"}\n```\nmore')).toBe('other');
  });

  it('returns other for trailing prose after a fence, non-record JSON, and unusable bodies', () => {
    expect(classifyUnreadableReviewAnswer('```json\n{"verdict":"PASS"}\n```\nmore')).toBe('other');
    expect(classifyUnreadableReviewAnswer('```json\n"just a string"\n```')).toBe('other');
    expect(classifyUnreadableReviewAnswer('```json\n{}\n```')).toBe('other');
    expect(classifyUnreadableReviewAnswer('```json\n   \n```')).toBe('no-json');
  });

  it('returns other for non-string hostile inputs without throwing or running getters', () => {
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      true,
      {},
      [],
    ];
    // The array-hole input is the point of the test: build the sparse array
    // without a sparse-array literal so no lint suppression is needed.
    const withHole: unknown[] = ['a', 'a'];
    delete withHole[0];
    hostile.push(withHole);
    hostile.push({ length: 2, 0: 'a', 1: 'b' });
    for (const bad of hostile) {
      expect(() => classifyUnreadableReviewAnswer(bad), typeof bad).not.toThrow();
      expect(classifyUnreadableReviewAnswer(bad)).toBe('other');
    }
    // Non-constant: strings classify, so a constant implementation fails.
    expect(classifyUnreadableReviewAnswer('')).toBe('empty');
    expect(classifyUnreadableReviewAnswer('prose')).toBe('no-json');
  });

  it('returns other for hostile Proxy and throwing getter inputs without running getters', () => {
    const lengthReads: number[] = [];
    const counting = new Proxy(
      {},
      {
        get(target, key) {
          if (key === 'length') {
            lengthReads.push(1);
            throw new Error('boom');
          }
          throw new Error('trap');
        },
        has() {
          throw new Error('trap');
        },
        ownKeys() {
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      },
    );
    expect(classifyUnreadableReviewAnswer(counting)).toBe('other');
    expect(lengthReads).toEqual([]);
    const getterHits: number[] = [];
    const throwingGetter = Object.defineProperty({}, 'length', {
      get() {
        getterHits.push(1);
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(classifyUnreadableReviewAnswer(throwingGetter)).toBe('other');
    const throwingToString = Object.defineProperty(Object.create(null), 'toString', {
      get() {
        getterHits.push(1);
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(classifyUnreadableReviewAnswer(throwingToString)).toBe('other');
    expect(getterHits).toEqual([]);
  });

  it('returns other in O(1) when input exceeds MAX_REVIEW_REPLY_LENGTH', () => {
    const oversized = 'a'.repeat(MAX_REVIEW_REPLY_LENGTH + 1);
    expect(classifyUnreadableReviewAnswer(oversized)).toBe('other');
  });
});
