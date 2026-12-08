import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { findTimeBombDates } from '../test-date-guard.js';

// Every date below is far in the past of any real "today", and `today` is
// always passed explicitly, so these tests never depend on the clock.
const TODAY = '2024-03-10';
const MAX_TEXT = 2 * 1024 * 1024;

function file(text: string, path = 'a.test.ts'): { path: string; text: string } {
  return { path, text };
}

function dates(text: string, today = TODAY, days = 30): string[] {
  const result = findTimeBombDates([file(text)], today, days);
  if (!result.ok) {
    throw new Error(`unexpected refusal ${result.code}`);
  }
  return result.findings.map((finding) => finding.date);
}

describe('findTimeBombDates input refusals', () => {
  it('refuses null, undefined, and non-array files input with not-array', () => {
    const bad: unknown[] = [
      null,
      undefined,
      {},
      42,
      'text',
      true,
      () => [],
      { path: 'a', text: 'b' },
    ];
    for (const input of bad) {
      expect(findTimeBombDates(input as never, TODAY)).toEqual({ ok: false, code: 'not-array' });
    }
  });

  it('refuses array-like objects and over-limit arrays without full traversal', () => {
    expect(findTimeBombDates({ length: 1, 0: file('x') } as never, TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    expect(findTimeBombDates({ length: 2 ** 32 - 1 } as never, TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    expect(findTimeBombDates(new Uint8Array(4) as never, TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    const enormous: unknown[] = [];
    enormous.length = 2 ** 32 - 1;
    const startedAt = Date.now();
    expect(findTimeBombDates(enormous as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    const overLimit = Array.from({ length: 4097 }, () => file(''));
    expect(findTimeBombDates(overLimit, TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    const atLimit = Array.from({ length: 4096 }, () => file(''));
    expect(findTimeBombDates(atLimit, TODAY)).toEqual({ ok: true, findings: [] });
  });

  it('refuses sparse array holes, throwing getters, and Proxies via snapshotPlainData', () => {
    const sparse: unknown[] = new Array(2);
    sparse[0] = file('x');
    expect(findTimeBombDates(sparse as never, TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });

    let getterRuns = 0;
    const hostile = { path: 'a' } as Record<string, unknown>;
    Object.defineProperty(hostile, 'text', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(findTimeBombDates([hostile] as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(getterRuns).toBe(0);

    let trapRuns = 0;
    const trap = (): never => {
      trapRuns += 1;
      throw new Error('trap');
    };
    const handler: ProxyHandler<object> = {
      get: trap,
      getOwnPropertyDescriptor: trap,
      ownKeys: trap,
      getPrototypeOf: trap,
      has: trap,
    };
    const proxiedRecord = new Proxy<object>(file('x'), handler);
    const proxiedList = new Proxy<object>([file('x')], handler);
    expect(findTimeBombDates([proxiedRecord] as never, TODAY, 30, types.isProxy)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates(proxiedList as never, TODAY, 30, types.isProxy)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(trapRuns).toBe(0);
    // The same valid input is accepted, so the refusals above are about the Proxy.
    expect(findTimeBombDates([file('x')], TODAY, 30, types.isProxy)).toEqual({
      ok: true,
      findings: [],
    });
  });

  it('refuses nested values beyond the snapshot limits as snapshot-refused', () => {
    const tooManyKeys: Record<string, unknown> = { path: 'a', text: 'b' };
    for (let i = 0; i < 7; i += 1) {
      tooManyKeys[`k${i}`] = i;
    }
    expect(findTimeBombDates([tooManyKeys] as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'a', text: { deep: { deeper: 1 } } }] as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    const cycle: Record<string, unknown> = { path: 'a' };
    cycle['text'] = cycle;
    expect(findTimeBombDates([cycle] as never, TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
  });

  it('refuses prototype-polluting keys on file records', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const parsed = JSON.parse(`[{"${key}":1,"path":"a","text":"b"}]`) as unknown;
      expect(findTimeBombDates(parsed as never, TODAY)).toEqual({
        ok: false,
        code: 'prototype-polluting-key',
      });
    }
    expect(findTimeBombDates([{ path: 'a', text: 'b' }], TODAY)).toEqual({ ok: true, findings: [] });
  });

  it('refuses malformed records and unknown keys', () => {
    const malformed: unknown[] = [
      'text',
      null,
      7,
      [],
      {},
      { path: 'a' },
      { text: 'b' },
      { path: 'a', text: 'b', extra: 1 },
      { path: 'a', other: 'b' },
      { path: 1, text: 'b' },
      { path: 'a', text: 2 },
      { path: null, text: 'b' },
    ];
    for (const element of malformed) {
      expect(findTimeBombDates([element] as never, TODAY)).toEqual({
        ok: false,
        code: 'malformed-record',
      });
    }
    // an `undefined` property value is not plain data at all
    expect(findTimeBombDates([{ path: 'a', text: undefined }] as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'a', text: 'b' }], TODAY)).toEqual({ ok: true, findings: [] });
  });

  it('refuses malformed records and invalid todayIso or days inputs', () => {
    expect(findTimeBombDates([{ path: 1, text: 'x' }] as never, TODAY)).toEqual({
      ok: false,
      code: 'malformed-record',
    });
    expect(findTimeBombDates([{ path: 'a', text: 1 }] as never, TODAY)).toEqual({
      ok: false,
      code: 'malformed-record',
    });
    expect(findTimeBombDates([file('x')], 20240310 as never)).toEqual({
      ok: false,
      code: 'invalid-today-iso',
    });
    expect(findTimeBombDates([file('x')], TODAY, '30' as never)).toEqual({
      ok: false,
      code: 'invalid-days',
    });
    expect(findTimeBombDates([file('x')], undefined as never)).toEqual({
      ok: false,
      code: 'invalid-today-iso',
    });
    expect(findTimeBombDates([file('x')], TODAY, null as never)).toEqual({
      ok: false,
      code: 'invalid-days',
    });
  });

  it('refuses invalid todayIso formats and impossible calendar dates while accepting leap days', () => {
    const invalid = [
      '',
      '2024-3-10',
      '2024-03-10T00:00:00Z',
      ' 2024-03-10',
      '2024/03/10',
      '24-03-10',
      '2024-00-10',
      '2024-13-10',
      '2024-03-00',
      '2024-03-32',
      '2024-04-31',
      '2026-02-30',
      '2025-02-29',
      '1900-02-29',
      '2100-02-29',
      '2024-02-30',
    ];
    for (const value of invalid) {
      expect(findTimeBombDates([file('x')], value)).toEqual({ ok: false, code: 'invalid-today-iso' });
    }
    for (const value of ['2024-02-29', '2000-02-29', '2023-02-28', '2024-12-31']) {
      expect(findTimeBombDates([file('x')], value)).toEqual({ ok: true, findings: [] });
    }
  });

  it('refuses invalid days outside 0..3650 or non-integer', () => {
    for (const value of [-1, 3651, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', null, {}]) {
      expect(findTimeBombDates([file('x')], TODAY, value as never)).toEqual({
        ok: false,
        code: 'invalid-days',
      });
    }
    for (const value of [0, 1, 3650]) {
      expect(findTimeBombDates([file('x')], TODAY, value)).toEqual({ ok: true, findings: [] });
    }
  });

  it('refuses an over-cap file (> 2 MB) rather than skipping it', () => {
    const big = 'a'.repeat(MAX_TEXT + 1);
    expect(findTimeBombDates([file(big, 'big.test.ts')], TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'big.test.ts',
    });
    // the path reported is that of the offending file, not the first one
    expect(
      findTimeBombDates([file('ok', 'small.ts'), file(big, 'second-big.ts')], TODAY),
    ).toEqual({ ok: false, code: 'file-too-large', path: 'second-big.ts' });
    // exactly at the cap is scanned
    const atCap = `'2024-03-11'${'a'.repeat(MAX_TEXT - 12)}`;
    expect(atCap.length).toBe(MAX_TEXT);
    const accepted = findTimeBombDates([file(atCap)], TODAY);
    expect(accepted).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
    // an over-long string that is not a `text` is a snapshot refusal, not file-too-large
    expect(findTimeBombDates([file('x', 'p'.repeat(MAX_TEXT + 1))], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    // an over-cap text whose path cannot be read back safely is a snapshot refusal
    expect(findTimeBombDates([file(big, 'p'.repeat(5000))], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    let getterRuns = 0;
    const withGetter: Record<string, unknown> = { text: big };
    Object.defineProperty(withGetter, 'path', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return 'leaked';
      },
    });
    expect(findTimeBombDates([withGetter] as never, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(getterRuns).toBe(0);
  });
});

describe('findTimeBombDates date window', () => {
  it('flags only dates with today < D <= today + days', () => {
    // today 2024-03-10, days 30 -> window 2024-03-11 .. 2024-04-09
    expect(dates("'2024-03-09'")).toEqual([]);
    expect(dates("'2024-03-10'")).toEqual([]);
    expect(dates("'2024-03-11'")).toEqual(['2024-03-11']);
    expect(dates("'2024-04-09'")).toEqual(['2024-04-09']);
    expect(dates("'2024-04-10'")).toEqual([]);
  });

  it('honours the days argument at its extremes', () => {
    expect(dates("'2024-03-11'", TODAY, 0)).toEqual([]);
    expect(dates("'2024-03-11'", TODAY, 1)).toEqual(['2024-03-11']);
    expect(dates("'2024-03-12'", TODAY, 1)).toEqual([]);
    // two leap days fall in the window, so 3650 days from 2024-03-10 is 2034-03-08
    expect(dates("'2034-03-08'", TODAY, 3650)).toEqual(['2034-03-08']);
    expect(dates("'2034-03-09'", TODAY, 3650)).toEqual([]);
    // days defaults to 30
    const defaulted = findTimeBombDates([file("'2024-04-09' '2024-04-10'")], TODAY);
    expect(defaulted).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-04-09' }],
    });
  });

  it('handles leap days and year boundaries', () => {
    expect(dates("'2024-02-29' '2024-03-01'", '2024-02-27', 2)).toEqual(['2024-02-29']);
    expect(dates("'2024-02-29'", '2024-02-27', 1)).toEqual([]);
    expect(dates("'2023-02-29' '2023-03-01'", '2023-02-27', 2)).toEqual(['2023-03-01']);
    expect(dates("'2025-01-01' '2025-01-02'", '2024-12-31', 1)).toEqual(['2025-01-01']);
    expect(dates("'1900-02-29' '1900-03-01'", '1900-02-27', 3)).toEqual(['1900-03-01']);
    expect(dates("'2000-02-29'", '2000-02-28', 1)).toEqual(['2000-02-29']);
  });

  it('ignores impossible calendar dates and digit-adjacent lookalikes', () => {
    expect(dates("'2024-02-30' '2024-13-01' '2024-03-00' '2024-04-31'", '2024-01-01', 365)).toEqual([]);
    expect(dates("'12024-03-11' '2024-03-110' '2024-3-11' '2024-03-1'")).toEqual([]);
    expect(dates("'2024-03-11T00:00:00Z' 'v2024-03-12'")).toEqual(['2024-03-11', '2024-03-12']);
  });

  it('reports every finding with its file path, line and date and nothing else', () => {
    const result = findTimeBombDates(
      [
        file("const a = 1;\nconst b = '2024-03-11';\n", 'one.ts'),
        file('nothing here', 'two.ts'),
        file("x('2024-03-12'); y('2024-03-13')", 'three.ts'),
      ],
      TODAY,
    );
    expect(result).toEqual({
      ok: true,
      findings: [
        { path: 'one.ts', line: 2, date: '2024-03-11' },
        { path: 'three.ts', line: 1, date: '2024-03-12' },
        { path: 'three.ts', line: 1, date: '2024-03-13' },
      ],
    });
  });

  it('returns no findings for an empty file list and an empty file', () => {
    expect(findTimeBombDates([], TODAY)).toEqual({ ok: true, findings: [] });
    expect(findTimeBombDates([file('')], TODAY)).toEqual({ ok: true, findings: [] });
  });
});

describe('findTimeBombDates lexical scanner', () => {
  it('searches string and template literal contents but not code or comments', () => {
    expect(dates("const x = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates('const x = "2024-03-11";')).toEqual(['2024-03-11']);
    expect(dates('const x = `2024-03-11`;')).toEqual(['2024-03-11']);
    expect(dates('// see 2024-03-11 for context')).toEqual([]);
    expect(dates('/* 2024-03-11 */ const x = 1;')).toEqual([]);
    expect(dates('const n = 2024-03-11;')).toEqual([]);
  });

  it('carries multiline template-literal state across lines', () => {
    const text = ['const a = `first', '2024-03-11', "still ' inside", '`;', "const b = '2024-03-12';"].join('\n');
    const result = findTimeBombDates([file(text)], TODAY);
    expect(result).toEqual({
      ok: true,
      findings: [
        { path: 'a.test.ts', line: 2, date: '2024-03-11' },
        { path: 'a.test.ts', line: 5, date: '2024-03-12' },
      ],
    });
  });

  it('ends single and double quoted strings at an unescaped line break', () => {
    expect(dates("const a = 'oops\nconst b = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("const a = 'line one \\\n2024-03-11';")).toEqual(['2024-03-11']);
    // an escaped quote does not end the string, so the date after it is still literal text
    expect(dates("const a = '\\'2024-03-11\\'';")).toEqual(['2024-03-11']);
    expect(dates("const a = 'it\\'s' + 2024-03-11 + 'x';")).toEqual([]);
  });

  it('keeps template expressions out of the literal text and resumes the template after them', () => {
    expect(dates('const a = `x ${f({ k: 1 }, "2024-03-11")} 2024-03-12 ${g(`2024-03-13`)} y`;')).toEqual([
      '2024-03-11',
      '2024-03-12',
      '2024-03-13',
    ]);
    expect(dates('const a = `${2024 - 3 - 11} // not a comment` + "2024-03-14";')).toEqual(['2024-03-14']);
  });

  it('does not treat comment markers inside strings as comments', () => {
    expect(dates("const url = 'http://x'; const d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("const a = '// not a comment'; const d = '2024-03-11';")).toEqual(['2024-03-11']);
  });

  it('suppresses a date with a real same-line `// date-ok: <reason>` comment', () => {
    expect(dates("const d = '2024-03-11'; // date-ok: pinned fixture")).toEqual([]);
    expect(dates("const d = '2024-03-11'; //date-ok: pinned fixture")).toEqual([]);
    expect(dates("const d = '2024-03-11'; // date-ok: pinned fixture\nconst e = '2024-03-12';")).toEqual([
      '2024-03-12',
    ]);
  });

  it('suppresses with a `// date-ok:` comment alone on the line directly above only', () => {
    expect(dates("// date-ok: pinned fixture\nconst d = '2024-03-11';")).toEqual([]);
    expect(dates("// date-ok: pinned fixture\n\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("// date-ok: pinned fixture\nconst a = 1;\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("const a = 1; // date-ok: pinned fixture\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("const d = '2024-03-11';\n// date-ok: pinned fixture")).toEqual(['2024-03-11']);
  });

  it('never suppresses with an empty reason', () => {
    expect(dates("const d = '2024-03-11'; // date-ok:")).toEqual(['2024-03-11']);
    expect(dates("const d = '2024-03-11'; // date-ok:    ")).toEqual(['2024-03-11']);
    expect(dates("// date-ok:\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("// date-ok-file:\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("// date-ok-file:   \nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
  });

  it('never suppresses with `// date-ok:` text inside a string, template literal or block comment', () => {
    expect(dates("const d = '2024-03-11 // date-ok: nope';")).toEqual(['2024-03-11']);
    expect(dates("const s = '// date-ok: nope'; const d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates('const s = `\n// date-ok: nope\n`;\nconst d = \'2024-03-11\';')).toEqual(['2024-03-11']);
    expect(dates('const s = `// date-ok-file: nope`;\nconst d = "2024-03-11";')).toEqual(['2024-03-11']);
    expect(dates("/* // date-ok: nope */\nconst d = '2024-03-11';")).toEqual(['2024-03-11']);
  });

  it('suppresses the whole file with `// date-ok-file: <reason>` anywhere in it', () => {
    expect(dates("// date-ok-file: fixture corpus\nconst a = '2024-03-11'; const b = '2024-03-12';")).toEqual([]);
    expect(dates("const a = '2024-03-11';\nconst b = 1;\n// date-ok-file: fixture corpus")).toEqual([]);
    const mixed = findTimeBombDates(
      [file("// date-ok-file: why\n'2024-03-11'", 'ok.ts'), file("'2024-03-11'", 'bad.ts')],
      TODAY,
    );
    expect(mixed).toEqual({ ok: true, findings: [{ path: 'bad.ts', line: 1, date: '2024-03-11' }] });
  });

  it('handles CRLF and lone CR line breaks and a final line without a newline', () => {
    const crlf = findTimeBombDates([file("a\r\n'2024-03-11'\r\nb '2024-03-12'")], TODAY);
    expect(crlf).toEqual({
      ok: true,
      findings: [
        { path: 'a.test.ts', line: 2, date: '2024-03-11' },
        { path: 'a.test.ts', line: 3, date: '2024-03-12' },
      ],
    });
    const cr = findTimeBombDates([file("a\r'2024-03-11'")], TODAY);
    expect(cr).toEqual({ ok: true, findings: [{ path: 'a.test.ts', line: 2, date: '2024-03-11' }] });
  });

  it('scans a large file in one pass', () => {
    const line = "const filler = 'no dates here, just words';\n";
    const text = `${line.repeat(Math.floor(MAX_TEXT / line.length) - 1)}const d = '2024-03-11';\n`;
    const startedAt = Date.now();
    const result = findTimeBombDates([file(text)], TODAY);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.line).toBe(Math.floor(MAX_TEXT / line.length));
    }
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });
});
