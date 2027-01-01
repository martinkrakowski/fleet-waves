import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  findTimeBombDates as scanTimeBombs,
  type TimeBombFile,
  type TimeBombResult,
} from '../test-date-guard.js';

// Every date below is far in the past of any real "today", and `today` is
// always passed explicitly, so these tests never depend on the clock.
const TODAY = '2024-03-10';
const DEFAULT_DAYS = 30;
const MAX_TEXT = 2 * 1024 * 1024;

// Every call uses the real `types.isProxy` detector, as production does.
function findTimeBombDates(files: unknown, todayIso: unknown, days: unknown = DEFAULT_DAYS): TimeBombResult {
  return scanTimeBombs(files as TimeBombFile[], todayIso as string, days as number, types.isProxy);
}

function file(text: string, path = 'a.test.ts'): { path: string; text: string } {
  return { path, text };
}

function dates(text: string, today = TODAY, days = DEFAULT_DAYS): string[] {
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
      expect(findTimeBombDates(input, TODAY)).toEqual({ ok: false, code: 'not-array' });
    }
    // an over-long primitive string is still a non-array input, not a snapshot refusal
    expect(findTimeBombDates('x'.repeat(MAX_TEXT + 1), TODAY)).toEqual({ ok: false, code: 'not-array' });
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
  });

  it('refuses array-like objects and over-limit arrays without full traversal', () => {
    expect(findTimeBombDates({ length: 1, 0: file('x') }, TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    expect(findTimeBombDates({ length: 2 ** 32 - 1 }, TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    expect(findTimeBombDates(new Uint8Array(4), TODAY)).toEqual({
      ok: false,
      code: 'not-array',
    });
    const enormous: unknown[] = [];
    enormous.length = 2 ** 32 - 1;
    // Only the length may be read. The watched array is a Proxy, so this one call passes a detector that does not say so.
    const traversals: string[] = [];
    const read = (key: PropertyKey): void => {
      if (key === 'length') return;
      traversals.push(String(key));
      throw new Error('traversed');
    };
    const watched = new Proxy(enormous, {
      ownKeys: () => {
        read('own keys');
        return [];
      },
      has: (target, key) => {
        read(key);
        return Reflect.has(target, key);
      },
      get: (target, key) => {
        read(key);
        return Reflect.get(target, key) as unknown;
      },
      getOwnPropertyDescriptor: (target, key) => {
        read(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(scanTimeBombs(watched as TimeBombFile[], TODAY, DEFAULT_DAYS, () => false)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(traversals).toEqual([]);
    expect(findTimeBombDates(enormous, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });

    // Every slot of an over-limit array is a throwing getter. The length bound
    // is checked before any slot is read, so no getter runs.
    let slotRuns = 0;
    const overLimit: unknown[] = Array.from({ length: 4097 }, () => undefined);
    overLimit.forEach((_, index) => {
      Object.defineProperty(overLimit, index, {
        enumerable: true,
        get() {
          slotRuns += 1;
          throw new Error('boom');
        },
      });
    });
    expect(findTimeBombDates(overLimit, TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(slotRuns).toBe(0);

    const atLimit = Array.from({ length: 4096 }, () => file(''));
    expect(findTimeBombDates(atLimit, TODAY)).toEqual({ ok: true, findings: [] });
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
  });

  it('refuses sparse array holes, throwing getters, and Proxies via snapshotPlainData', () => {
    const sparse: unknown[] = new Array(2);
    sparse[0] = file('x');
    expect(findTimeBombDates(sparse, TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });

    let getterRuns = 0;
    const hostile = { path: 'a' } as Record<string, unknown>;
    Object.defineProperty(hostile, 'text', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(findTimeBombDates([hostile], TODAY)).toEqual({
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
    expect(findTimeBombDates([proxiedRecord], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates(proxiedList, TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(trapRuns).toBe(0);
    // The same valid input is accepted, so the refusals above are about the Proxy.
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
  });

  it('refuses nested values beyond the snapshot limits as snapshot-refused', () => {
    const tooManyKeys: Record<string, unknown> = { path: 'a', text: 'b' };
    for (let i = 0; i < 7; i += 1) {
      tooManyKeys[`k${i}`] = i;
    }
    expect(findTimeBombDates([tooManyKeys], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'a', text: { deep: { deeper: 1 } } }], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    const cycle: Record<string, unknown> = { path: 'a' };
    cycle['text'] = cycle;
    expect(findTimeBombDates([cycle], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(findTimeBombDates([{ path: 'a', text: "'2024-03-11'" }], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a', line: 1, date: '2024-03-11' }],
    });
  });

  it('refuses prototype-polluting keys on file records', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const parsed = JSON.parse(`[{"${key}":1,"path":"a","text":"'2024-03-11'"}]`) as unknown;
      expect(findTimeBombDates(parsed, TODAY)).toEqual({
        ok: false,
        code: 'prototype-polluting-key',
      });
    }
    expect(findTimeBombDates([{ path: 'a', text: "'2024-03-11'" }], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a', line: 1, date: '2024-03-11' }],
    });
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
      expect(findTimeBombDates([element], TODAY)).toEqual({
        ok: false,
        code: 'malformed-record',
      });
    }
    // an `undefined` property value is not plain data at all
    expect(findTimeBombDates([{ path: 'a', text: undefined }], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'a', text: "'2024-03-11'" }], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a', line: 1, date: '2024-03-11' }],
    });
  });

  it('refuses malformed records and invalid todayIso or days inputs', () => {
    expect(findTimeBombDates([{ path: 1, text: 'x' }], TODAY)).toEqual({
      ok: false,
      code: 'malformed-record',
    });
    expect(findTimeBombDates([{ path: 'a', text: 1 }], TODAY)).toEqual({
      ok: false,
      code: 'malformed-record',
    });
    expect(findTimeBombDates([file('x')], 20240310)).toEqual({
      ok: false,
      code: 'invalid-today-iso',
    });
    expect(findTimeBombDates([file('x')], TODAY, '30')).toEqual({
      ok: false,
      code: 'invalid-days',
    });
    expect(findTimeBombDates([file('x')], undefined)).toEqual({
      ok: false,
      code: 'invalid-today-iso',
    });
    expect(findTimeBombDates([file('x')], TODAY, null)).toEqual({
      ok: false,
      code: 'invalid-days',
    });
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY, 30)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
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
      expect(findTimeBombDates([file("'2024-03-11'")], value)).toEqual({ ok: false, code: 'invalid-today-iso' });
    }
    // leap days are real calendar dates: today is 2024-02-29 and the next day is flagged
    expect(dates("'2024-03-01'", '2024-02-29', 1)).toEqual(['2024-03-01']);
    expect(dates("'2024-02-29'", '2024-02-28', 1)).toEqual(['2024-02-29']);
    expect(dates("'2000-02-29'", '2000-02-28', 1)).toEqual(['2000-02-29']);
    expect(dates("'2024-12-31'", '2024-12-30', 1)).toEqual(['2024-12-31']);
  });

  it('refuses invalid days outside 0..3650 or non-integer', () => {
    for (const value of [-1, 3651, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', null, {}]) {
      expect(findTimeBombDates([file("'2024-03-11'")], TODAY, value)).toEqual({
        ok: false,
        code: 'invalid-days',
      });
    }
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY, 0)).toEqual({ ok: true, findings: [] });
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY, 1)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
    expect(findTimeBombDates([file("'2034-03-08'")], TODAY, 3650)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2034-03-08' }],
    });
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
    expect(findTimeBombDates([file(atCap)], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
    // an over-long string that is not a `text` is a snapshot refusal, not file-too-large
    expect(findTimeBombDates([file('x', 'p'.repeat(MAX_TEXT + 1))], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    // an over-cap text whose path cannot be read back within 4096 characters is a snapshot refusal
    expect(findTimeBombDates([file(big, 'p'.repeat(5000))], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    // `path` declared after an over-long `text` is read only through a snapshot,
    // which refuses the accessor without invoking it
    let getterRuns = 0;
    const withGetter: Record<string, unknown> = { text: big };
    Object.defineProperty(withGetter, 'path', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(findTimeBombDates([withGetter], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(getterRuns).toBe(0);
  });

  it('refuses a path accessor on the over-cap record however the slot is shaped', () => {
    const big = 'a'.repeat(MAX_TEXT + 1);

    // null-prototype record with an accessor on `path`: refused, never run
    let nullProtoRuns = 0;
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.text = big;
    Object.defineProperty(nullProto, 'path', {
      enumerable: true,
      get() {
        nullProtoRuns += 1;
        return 'np.ts';
      },
    });
    expect(findTimeBombDates([nullProto], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(nullProtoRuns).toBe(0);

    // null-prototype record with a plain `path`: read safely
    const plainNullProto = Object.create(null) as Record<string, unknown>;
    plainNullProto.text = big;
    plainNullProto.path = 'np.ts';
    expect(findTimeBombDates([plainNullProto], TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'np.ts',
    });

    // own property named `__lookupGetter__` that would hide the accessor if called as a method
    let overrideRuns = 0;
    const override: Record<string, unknown> = {
      text: big,
      __lookupGetter__: () => undefined,
    };
    Object.defineProperty(override, 'path', {
      enumerable: true,
      get() {
        overrideRuns += 1;
        return 'ov.ts';
      },
    });
    expect(findTimeBombDates([override], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(overrideRuns).toBe(0);

    // getter on `path` inherited from the prototype
    let inheritedRuns = 0;
    const proto = {};
    Object.defineProperty(proto, 'path', {
      get() {
        inheritedRuns += 1;
        return 'inh.ts';
      },
    });
    const inherited = Object.create(proto) as Record<string, unknown>;
    inherited.text = big;
    expect(findTimeBombDates([inherited], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(inheritedRuns).toBe(0);
  });

  it('reads the over-cap record alone, so later slots and records are never read', () => {
    const big = 'a'.repeat(MAX_TEXT + 1);

    // a hostile slot after the over-cap record is never read: the first failing
    // slot ends the snapshot, and the recovery reads only the over-cap slot
    let slotGetterRuns = 0;
    const hostileSlot: unknown[] = [file(big, 'big.ts')];
    Object.defineProperty(hostileSlot, 1, {
      enumerable: true,
      get() {
        slotGetterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(findTimeBombDates(hostileSlot, TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'big.ts',
    });
    expect(slotGetterRuns).toBe(0);

    // a hostile record after the over-cap record is refused the same way
    let recordGetterRuns = 0;
    const hostileRecord: Record<string, unknown> = { path: 'later.ts' };
    Object.defineProperty(hostileRecord, 'text', {
      enumerable: true,
      get() {
        recordGetterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(findTimeBombDates([file(big, 'big.ts'), hostileRecord], TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'big.ts',
    });
    expect(recordGetterRuns).toBe(0);

    // an over-cap record with an extra key still reports its file by path
    const padded: Record<string, unknown> = { path: 'padded.ts', text: big, note: 'extra' };
    expect(findTimeBombDates([padded], TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'padded.ts',
    });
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

  it('returns no findings for an empty file list and an empty file, but finds a date in a non-empty one', () => {
    expect(findTimeBombDates([], TODAY)).toEqual({ ok: true, findings: [] });
    expect(findTimeBombDates([file('')], TODAY)).toEqual({ ok: true, findings: [] });
    expect(findTimeBombDates([file("'2024-03-11'")], TODAY)).toEqual({
      ok: true,
      findings: [{ path: 'a.test.ts', line: 1, date: '2024-03-11' }],
    });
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

  it('treats `/` as an ordinary character, so division never hides a quoted date', () => {
    expect(dates("const half = total / 2; const d = '2024-03-11';")).toEqual(['2024-03-11']);
    expect(dates("const value = fn() / '2024-03-11' / 2;")).toEqual(['2024-03-11']);
    expect(dates("const value = fn() / 2 / '2024-03-11';")).toEqual(['2024-03-11']);
    // a `/` followed by `/` is a real comment start, and the date after it is not searched
    expect(dates("const r = a / b // '2024-03-11'")).toEqual([]);
  });

  it('gives `/` no special treatment: the outcome is the plain quote state machine, deterministically', () => {
    // `/` is an ordinary character, so the quote in `/'/` opens a string that the
    // next quote closes; the date then sits in code between two string states and
    // is not searched. This is the plain scanner result, not a regex rule.
    const regexLooking = "const re = /'/; const d = '2024-03-11';";
    expect(dates(regexLooking)).toEqual([]);
    expect(dates(regexLooking)).toEqual(dates(regexLooking));
    // the mirrored division input has no quote after the slash, so the date is a real literal
    const division = "a / b; const d = '2024-03-11';";
    expect(dates(division)).toEqual(['2024-03-11']);
    expect(dates(division)).toEqual(dates(division));
    // a `/` inside a string is opaque text
    expect(dates("const re = '/'; const d = '2024-03-11';")).toEqual(['2024-03-11']);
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

describe('findTimeBombDates over-cap recovery reads only path', () => {
  const big = 'a'.repeat(MAX_TEXT + 1);

  it('never reads text during recovery and refuses hostile records', () => {
    let textReads = 0;
    const record: Record<string, unknown> = { path: 'ok.ts' };
    Object.defineProperty(record, 'text', {
      enumerable: true,
      get() {
        textReads += 1;
        return big;
      },
    });
    expect(findTimeBombDates([record], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });
    expect(textReads).toBe(0);

    const proxied = new Proxy({ text: big, path: 'p.ts' }, {});
    expect(findTimeBombDates([proxied], TODAY)).toEqual({ ok: false, code: 'snapshot-refused' });

    for (const path of [42, null, { a: 1 }, ['x'], undefined]) {
      expect(findTimeBombDates([{ path, text: big } as never], TODAY)).toEqual({
        ok: false,
        code: 'snapshot-refused',
      });
    }
    expect(findTimeBombDates([{ text: big } as never], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'p'.repeat(4097), text: big }], TODAY)).toEqual({
      ok: false,
      code: 'snapshot-refused',
    });
    expect(findTimeBombDates([{ path: 'p'.repeat(4096), text: big }], TODAY)).toEqual({
      ok: false,
      code: 'file-too-large',
      path: 'p'.repeat(4096),
    });
  });

  it('recovers the right path for an over-cap record placed after small ones', () => {
    expect(
      findTimeBombDates([file('x', 'a.ts'), { text: big, path: 'right.ts' }], TODAY),
    ).toEqual({ ok: false, code: 'file-too-large', path: 'right.ts' });
  });
});

describe('findTimeBombDates division and regex slashes', () => {
  it('handles `/` in division and in a regex identically and deterministically', () => {
    const division = "const x = a / b; const s = '2024-03-11';";
    const regex = "const x = /a/g; const s = '2024-03-11';";
    const expected = ['2024-03-11'];
    expect(dates(division)).toEqual(expected);
    expect(dates(regex)).toEqual(expected);
    expect(dates(division)).toEqual(dates(division));
    expect(dates(regex)).toEqual(dates(regex));
  });

  it('catches the 2026-12-16 literal when today is 2026-12-10', () => {
    const r = findTimeBombDates([file("const e = '2026-12-16T00:00:00Z';")], '2026-12-10', 30);
    expect(r).toEqual({ ok: true, findings: [{ path: 'a.test.ts', line: 1, date: '2026-12-16' }] });
  });
});
