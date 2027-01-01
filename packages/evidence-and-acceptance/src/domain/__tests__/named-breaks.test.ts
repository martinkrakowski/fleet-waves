import { describe, expect, it } from 'vitest';

import {
  checkNamedBreakAgainstSource,
  judgeNamedBreak,
  NAMED_BREAK_MAX_ENTRIES,
  NAMED_BREAK_MAX_TEXT_LENGTH,
  parseNamedBreaks,
  type NamedBreakRunObservation,
  type NamedBreakSpec,
} from '../named-breaks.js';

function spec(overrides: Partial<NamedBreakSpec> = {}): NamedBreakSpec {
  return {
    ownedFile: 'packages/a/src/thing.ts',
    find: 'return value;',
    replace: 'return value + 1;',
    testFile: 'packages/a/src/__tests__/thing.test.ts',
    testTitle: 'adds one',
    ...overrides,
  };
}

function markdownWith(entries: unknown): string {
  return [
    '# Brief',
    '',
    'Some prose.',
    '',
    '## Named breaks',
    '',
    '```named-breaks',
    JSON.stringify(entries),
    '```',
    '',
  ].join('\n');
}

function cleanBefore(overrides: Partial<NamedBreakRunObservation> = {}): NamedBreakRunObservation {
  return { status: 'pass', namedTestOutcome: 'passed', otherTestsFailed: false, ...overrides };
}

/** A two-byte and a three-byte UTF-8 character, for the byte-limit tests. */
const TWO_BYTE_CHAR = 'é';
const THREE_BYTE_CHAR = '€';

/** Prose of exactly `bytes` UTF-8 bytes, without touching the code-unit count. */
function paddingOfBytes(bytes: number): string {
  if (bytes === 0) {
    return '';
  }
  if (bytes < 2) {
    throw new Error('paddingOfBytes: at least two bytes are needed');
  }
  if (bytes % 2 === 0) {
    return TWO_BYTE_CHAR.repeat(bytes / 2);
  }
  return THREE_BYTE_CHAR + TWO_BYTE_CHAR.repeat((bytes - 3) / 2);
}

/**
 * A valid brief whose UTF-8 length is exactly `bytes`: the padding is prose
 * before the section, so the document still parses when it is small enough.
 */
function validDocumentOfBytes(bytes: number): string {
  const base = markdownWith([spec()]);
  const heading = '## Named breaks';
  const at = base.indexOf(heading);
  // The inserted newline between the padding and the heading costs one byte.
  const padding = paddingOfBytes(bytes - base.length - 1);
  const document = `${base.slice(0, at)}${padding}\n${base.slice(at)}`;
  expect(new TextEncoder().encode(document).length).toBe(bytes);
  return document;
}

describe('parseNamedBreaks', () => {
  it('parses valid entries', () => {
    const result = parseNamedBreaks(markdownWith([spec()]));
    expect(result).toEqual({ ok: true, breaks: [spec()] });
  });

  it('allows multiline find and replace through JSON', () => {
    const entry = spec({ find: 'line one\nline two', replace: 'changed\n$&' });
    const result = parseNamedBreaks(markdownWith([entry]));
    expect(result).toEqual({ ok: true, breaks: [entry] });
  });

  it('answers an empty list when the heading is absent', () => {
    expect(parseNamedBreaks('# Brief\n\nNo breaks here.\n')).toEqual({ ok: true, breaks: [] });
  });

  it('refuses an empty section, because only an absent section answers an empty list', () => {
    expect(parseNamedBreaks('## Named breaks\n\nNothing.\n')).toEqual({
      ok: false,
      reason: 'invalid-section',
    });
    expect(parseNamedBreaks('## Named breaks\n')).toEqual({ ok: false, reason: 'invalid-section' });
  });

  it('refuses a section whose block declares no break', () => {
    expect(parseNamedBreaks(markdownWith([]))).toEqual({ ok: false, reason: 'invalid-section' });
  });

  it('refuses a section without a named-breaks block', () => {
    const md = '## Named breaks\n\n```json\n[]\n```\n';
    expect(parseNamedBreaks(md)).toEqual({ ok: false, reason: 'invalid-section' });
  });

  it('refuses two named-breaks blocks', () => {
    const md = [
      '## Named breaks',
      '```named-breaks',
      JSON.stringify([spec()]),
      '```',
      '```named-breaks',
      JSON.stringify([spec()]),
      '```',
    ].join('\n');
    expect(parseNamedBreaks(md)).toEqual({ ok: false, reason: 'invalid-section' });
  });

  it('refuses invalid JSON', () => {
    const md = '## Named breaks\n```named-breaks\n[{]\n```\n';
    expect(parseNamedBreaks(md)).toEqual({ ok: false, reason: 'invalid-json' });
  });

  it('refuses a repeated key at any depth, also when one is written as an escape', () => {
    const entry = JSON.stringify(spec());
    const block = (json: string) => `## Named breaks\n\`\`\`named-breaks\n${json}\n\`\`\`\n`;
    expect(parseNamedBreaks(block(`[${entry}]`))).toEqual({ ok: true, breaks: [spec()] });
    for (const repeated of ['"find":"return value;"', '"\\u0066ind":"return value;"']) {
      expect(parseNamedBreaks(block(`[${entry.slice(0, -1)},${repeated}}]`))).toEqual({
        ok: false,
        reason: 'invalid-json',
      });
    }
    expect(parseNamedBreaks(block(`[${entry.slice(0, -1)},"extra":{"a":1,"a":1}}]`))).toEqual({
      ok: false,
      reason: 'invalid-json',
    });
  });

  it('refuses JSON nested past the depth limit', () => {
    const nested = (levels: number) =>
      `## Named breaks\n\`\`\`named-breaks\n${'['.repeat(levels)}${']'.repeat(levels)}\n\`\`\`\n`;
    // Within the limit the text is read, and refused only for what the entry is.
    expect(parseNamedBreaks(nested(65))).toEqual({ ok: false, reason: 'invalid-entry' });
    expect(parseNamedBreaks(nested(66))).toEqual({ ok: false, reason: 'invalid-json' });
    expect(parseNamedBreaks(nested(100_000))).toEqual({ ok: false, reason: 'invalid-json' });
  });

  it('refuses a missing field', () => {
    const bad = { ...spec() } as Record<string, unknown>;
    delete bad.testTitle;
    expect(parseNamedBreaks(markdownWith([bad]))).toEqual({
      ok: false,
      reason: 'missing-field',
    });
  });

  it('refuses an unknown key', () => {
    const bad = { ...spec(), extra: 'x' };
    expect(parseNamedBreaks(markdownWith([bad]))).toEqual({ ok: false, reason: 'unknown-key' });
  });

  it('refuses identical find and replace', () => {
    const bad = spec({ replace: 'return value;' });
    expect(parseNamedBreaks(markdownWith([bad]))).toEqual({
      ok: false,
      reason: 'identical-find-replace',
    });
  });

  it('refuses empty find or replace', () => {
    expect(parseNamedBreaks(markdownWith([spec({ find: '' })]))).toEqual({
      ok: false,
      reason: 'invalid-field',
    });
    expect(parseNamedBreaks(markdownWith([spec({ replace: '' })]))).toEqual({
      ok: false,
      reason: 'invalid-field',
    });
  });

  it('refuses a .. path, an absolute path and a NUL/control character', () => {
    expect(parseNamedBreaks(markdownWith([spec({ ownedFile: 'packages/../thing.ts' })]))).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(parseNamedBreaks(markdownWith([spec({ ownedFile: '/etc/passwd' })]))).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(parseNamedBreaks(markdownWith([spec({ ownedFile: 'packages/a.ts\u0000' })]))).toEqual({
      ok: false,
      reason: 'control-character',
    });
  });

  it('refuses a backslash anywhere in either path', () => {
    for (const path of ['pkg\\..\\outside', 'packages/a\\thing', '\\thing']) {
      for (const bad of [spec({ ownedFile: `${path}.ts` }), spec({ testFile: `${path}.test.ts` })]) {
        expect(parseNamedBreaks(markdownWith([bad]))).toEqual({ ok: false, reason: 'invalid-path' });
      }
    }
  });

  it('refuses DEL and the C1 controls in every field and accepts their neighbours', () => {
    const fields = ['ownedFile', 'find', 'replace', 'testFile', 'testTitle'] as const;
    for (const field of fields) {
      const withCharacter = (character: string) => spec({ [field]: `a${character}${spec()[field]}` });
      for (const character of ['\u007f', '\u0080', '\u0085', '\u009f']) {
        expect(parseNamedBreaks(markdownWith([withCharacter(character)]))).toEqual({
          ok: false,
          reason: 'control-character',
        });
      }
      for (const character of ['~', '\u00a0', '\u2028', '\u2029']) {
        const entry = withCharacter(character);
        expect(parseNamedBreaks(markdownWith([entry]))).toEqual({ ok: true, breaks: [entry] });
      }
    }
  });

  it('refuses an owned test file and a testFile that is not a test', () => {
    expect(
      parseNamedBreaks(markdownWith([spec({ ownedFile: 'packages/a/src/thing.test.ts' })])),
    ).toEqual({ ok: false, reason: 'invalid-test-file' });
    expect(
      parseNamedBreaks(markdownWith([spec({ testFile: 'packages/a/src/thing.ts' })])),
    ).toEqual({ ok: false, reason: 'invalid-test-file' });
    expect(
      parseNamedBreaks(markdownWith([spec({ testFile: 'packages/a/src/thing.test.tsx' })])),
    ).toEqual({ ok: true, breaks: [spec({ testFile: 'packages/a/src/thing.test.tsx' })] });
  });

  it('refuses over-cap entries', () => {
    const entries = Array.from({ length: NAMED_BREAK_MAX_ENTRIES + 1 }, () => spec());
    expect(parseNamedBreaks(markdownWith(entries))).toEqual({
      ok: false,
      reason: 'too-many-entries',
    });
  });

  it('refuses an over-long snippet', () => {
    const bad = spec({ find: 'x'.repeat(4_097) });
    expect(parseNamedBreaks(markdownWith([bad]))).toEqual({
      ok: false,
      reason: 'snippet-too-long',
    });
  });

  it('refuses oversized input', () => {
    const md = `${'a'.repeat(NAMED_BREAK_MAX_TEXT_LENGTH + 1)}`;
    expect(parseNamedBreaks(md)).toEqual({ ok: false, reason: 'too-large' });
  });

  it('accepts a valid document of exactly the byte limit', () => {
    const document = validDocumentOfBytes(NAMED_BREAK_MAX_TEXT_LENGTH);
    expect(parseNamedBreaks(document)).toEqual({ ok: true, breaks: [spec()] });
  });

  it('refuses a valid document one byte over the UTF-8 limit', () => {
    const document = validDocumentOfBytes(NAMED_BREAK_MAX_TEXT_LENGTH + 1);
    expect(document.length).toBeLessThan(NAMED_BREAK_MAX_TEXT_LENGTH);
    expect(parseNamedBreaks(document)).toEqual({ ok: false, reason: 'too-large' });
  });

  it('refuses non-string input without throwing', () => {
    expect(parseNamedBreaks(null)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(parseNamedBreaks(42)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(parseNamedBreaks({})).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('checkNamedBreakAgainstSource', () => {
  it('replaces a single exact match and inserts $& literally', () => {
    const result = checkNamedBreakAgainstSource(
      spec({ find: 'return value;', replace: 'return value + "$&";' }),
      ['packages/a/src/thing.ts'],
      'function f() {\n  return value;\n}\n',
    );
    expect(result).toEqual({
      ok: true,
      sourceText: 'function f() {\n  return value + "$&";\n}\n',
    });
  });

  it('handles a find spanning two lines', () => {
    const result = checkNamedBreakAgainstSource(
      spec({ find: 'const a = 1;\nconst b = 2;', replace: 'const a = 3;' }),
      ['packages/a/src/thing.ts'],
      'const a = 1;\nconst b = 2;\nconst c = 3;\n',
    );
    expect(result).toEqual({ ok: true, sourceText: 'const a = 3;\nconst c = 3;\n' });
  });

  it('reports find-not-found for zero matches', () => {
    expect(
      checkNamedBreakAgainstSource(spec(), ['packages/a/src/thing.ts'], 'nothing here'),
    ).toEqual({ ok: false, reason: 'find-not-found' });
  });

  it('reports find-ambiguous for two matches including overlapping ones', () => {
    expect(
      checkNamedBreakAgainstSource(
        spec(),
        ['packages/a/src/thing.ts'],
        'return value; return value;',
      ),
    ).toEqual({ ok: false, reason: 'find-ambiguous' });
    expect(
      checkNamedBreakAgainstSource(spec({ find: 'aa', replace: 'b' }), ['packages/a/src/thing.ts'], 'aaa'),
    ).toEqual({ ok: false, reason: 'find-ambiguous' });
  });

  it('reports file-not-owned when the file is outside ownedPaths', () => {
    expect(
      checkNamedBreakAgainstSource(spec(), ['packages/a/src/other.ts'], 'return value;'),
    ).toEqual({ ok: false, reason: 'file-not-owned' });
  });

  it('accepts a file under an owned folder and refuses a sibling or a parent segment', () => {
    const check = (ownedFile: string, owned: string) =>
      checkNamedBreakAgainstSource(spec({ ownedFile }), [owned], 'return value;').ok;
    for (const owned of ['packages/a', 'packages/a/', 'packages/a/**']) {
      expect(check('packages/a/src/thing.ts', owned)).toBe(true);
      expect(check('packages/ab/thing.ts', owned)).toBe(false);
      expect(check('packages/a/../b/thing.ts', owned)).toBe(false);
    }
    expect(check('packages/a/src/thing.ts', '/')).toBe(false);
  });

  it('never mutates inputs', () => {
    const owned = ['packages/a/src/thing.ts'];
    const input = spec();
    checkNamedBreakAgainstSource(input, owned, 'return value;');
    expect(owned).toEqual(['packages/a/src/thing.ts']);
    expect(input).toEqual(spec());
  });
});

describe('judgeNamedBreak', () => {
  const afterProves = (overrides: Partial<NamedBreakRunObservation> = {}) => ({
    status: 'fail' as const,
    namedTestOutcome: 'failed' as const,
    otherTestsFailed: false,
    ...overrides,
  });

  it('proves when the baseline passed cleanly and the named test flips to failed', () => {
    expect(judgeNamedBreak(cleanBefore(), afterProves())).toEqual({
      verdict: 'proves',
      reason: 'named-test-flipped',
    });
  });

  it('still proves when another test fails beside the named one', () => {
    expect(judgeNamedBreak(cleanBefore(), afterProves({ otherTestsFailed: true }))).toEqual({
      verdict: 'proves',
      reason: 'named-test-flipped',
    });
  });

  it('is vacuous when the named test still passes cleanly', () => {
    expect(judgeNamedBreak(cleanBefore(), cleanBefore())).toEqual({
      verdict: 'vacuous',
      reason: 'named-test-still-passed',
    });
  });

  it('is inconclusive when the baseline failed', () => {
    expect(judgeNamedBreak(cleanBefore({ status: 'fail', namedTestOutcome: 'failed' }), afterProves()))
      .toEqual({ verdict: 'inconclusive', reason: 'baseline-not-passed' });
    expect(judgeNamedBreak(cleanBefore({ otherTestsFailed: true }), afterProves())).toEqual({
      verdict: 'inconclusive',
      reason: 'baseline-not-passed',
    });
  });

  it('is inconclusive when the named test is missing before or after', () => {
    expect(judgeNamedBreak(cleanBefore({ namedTestOutcome: 'missing' }), afterProves())).toEqual({
      verdict: 'inconclusive',
      reason: 'named-test-missing',
    });
    expect(judgeNamedBreak(cleanBefore(), afterProves({ namedTestOutcome: 'missing' }))).toEqual({
      verdict: 'inconclusive',
      reason: 'named-test-missing',
    });
  });

  it('is inconclusive on build error or timeout', () => {
    expect(judgeNamedBreak(cleanBefore(), afterProves({ status: 'error' }))).toEqual({
      verdict: 'inconclusive',
      reason: 'run-error',
    });
    expect(judgeNamedBreak(cleanBefore(), afterProves({ status: 'timeout' }))).toEqual({
      verdict: 'inconclusive',
      reason: 'run-timeout',
    });
    expect(judgeNamedBreak(cleanBefore({ status: 'error' }), afterProves())).toEqual({
      verdict: 'inconclusive',
      reason: 'run-error',
    });
    expect(judgeNamedBreak(cleanBefore({ status: 'timeout' }), afterProves())).toEqual({
      verdict: 'inconclusive',
      reason: 'run-timeout',
    });
  });

  it('is inconclusive when another test fails instead of the named one', () => {
    expect(
      judgeNamedBreak(
        cleanBefore(),
        cleanBefore({ status: 'fail', otherTestsFailed: true }),
      ),
    ).toEqual({ verdict: 'inconclusive', reason: 'other-test-failed' });
  });

  it('reports a run error when the mutated run contradicts itself or is malformed', () => {
    const runError = { verdict: 'inconclusive', reason: 'run-error' };
    expect(judgeNamedBreak(cleanBefore(), cleanBefore({ namedTestOutcome: 'failed' }))).toEqual(runError);
    expect(
      judgeNamedBreak(cleanBefore(), cleanBefore({ namedTestOutcome: 'failed', otherTestsFailed: true })),
    ).toEqual(runError);
    expect(judgeNamedBreak(cleanBefore(), cleanBefore({ status: 'fail' }))).toEqual(runError);
    expect(judgeNamedBreak(cleanBefore(), null as unknown as NamedBreakRunObservation)).toEqual(runError);
  });

  it('never mutates observations', () => {
    const before = cleanBefore();
    const after = afterProves();
    judgeNamedBreak(before, after);
    expect(before).toEqual(cleanBefore());
    expect(after).toEqual(afterProves());
  });
});
