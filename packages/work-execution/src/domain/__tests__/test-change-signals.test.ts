import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { detectTestChangeSignals } from '../test-change-signals.js';

const INVALID = { ok: false, reason: 'invalid-input' };
const TEST_PATH = 'packages/a/src/__tests__/port.test.ts';
const SOURCE_PATH = 'packages/a/src/port.ts';
const GUARDED = ['removeThing'];

type Entry = Record<string, unknown>;

/** Consecutive diff lines starting at `from`. */
function lines(from: number, ...texts: string[]): Entry[] {
  return texts.map((text, index) => ({ line: from + index, text }));
}

function file(overrides: Entry = {}): Entry {
  return { path: TEST_PATH, status: 'modified', removed: [], added: [], ...overrides };
}

function detect(input: unknown): ReturnType<typeof detectTestChangeSignals> {
  return detectTestChangeSignals(input, types.isProxy);
}

function signalsOf(files: Entry[], guardedNames: string[] = GUARDED): readonly unknown[] {
  const result = detect({ files, guardedNames });
  if (!result.ok) {
    throw new Error('this input must not be refused');
  }
  return result.signals;
}

/** The `line:rule` pairs of a change to one test file: removed lines count from 1, added lines from 101. */
function hits(removed: string[], added: string[], overrides: Entry = {}): string[] {
  const change = file({ removed: lines(1, ...removed), added: lines(101, ...added), ...overrides });
  return signalsOf([change]).map((signal) => {
    const { line, rule } = signal as { line: number; rule: string };
    return `${line}:${rule}`;
  });
}

type Row = [label: string, removed: string[], added: string[], expected: string[]];

function expectRows(rows: Row[]): void {
  for (const [label, removed, added, expected] of rows) {
    expect(hits(removed, added), label).toEqual(expected);
  }
}

describe('detectTestChangeSignals', () => {
  it('reports a deleted test file', () => {
    const removed = ['it("works", () => {', '  expect(run()).toBe(1);', '});'];
    expect(hits(removed, [], { status: 'deleted' })).toEqual(['1:test-deleted']);
    expect(hits([], [], { status: 'modified' })).toEqual([]);
    expect(hits(removed, [], { status: 'deleted', path: SOURCE_PATH })).toEqual([]);
  });

  it('reports removed assertions and not moved ones', () => {
    expectRows([
      ['one removed', ['const a = 1;', 'expect(a).toBe(1);'], [], ['2:assertion-removed']],
      ['two removed, one added', ['assert.ok(a);', 'expect(b).toBe(2);'], ['expect(b).toBe(2);'], ['1:assertion-removed']],
      ['moved', ['expect(a).toBe(1);'], ['  expect(a).toBe(1);'], []],
      ['more added than removed', ['expect(a).toBe(1);'], ['expect(a).toBe(1);', 'assert(b);'], []],
      ['no assertion touched', ['const a = 1;'], ['const a = 2;'], []],
    ]);
  });

  it('reports a weaker matcher that replaces an exact one', () => {
    const exact = ['toBe(1)', 'toEqual([1])', 'toStrictEqual([1])', 'toThrow("x")'];
    const weak = ['expect(a).toBeTruthy();', 'expect(a).toBeDefined();', 'expect(a).toBeFalsy();', 'expect(a).toEqual(expect.anything());'];
    for (const matcher of exact) {
      for (const line of weak) {
        expect(hits([`expect(a).${matcher};`], [line]), `${matcher} to ${line}`).toEqual(['101:matcher-weakened']);
      }
    }
    expectRows([
      ['each added line', ['expect(a).toBe(1);', 'expect(b).toBe(1);'], weak.slice(0, 2), ['101:matcher-weakened', '102:matcher-weakened']],
      ['exact to exact', ['expect(a).toBe(1);'], ['expect(a).toEqual(1);'], []],
      ['weak to weak', ['expect(a).toBeTruthy();'], ['expect(a).toBeDefined();'], []],
      ['weak only added', [], ['expect(a).toBeTruthy();'], []],
    ]);
  });

  it('reports added skip and only markers', () => {
    const markers = ['it.skip("a", f);', 'it.skipIf(slow)("a", f);', 'it.todo("a");', 'describe.only("a", f);', 'xit("a", f);'];
    expectRows([
      ['every marker', [], markers, markers.map((_, index) => `${101 + index}:test-skipped`)],
      ['marker removed', markers, [], []],
      ['no marker', [], ['process.exit(1);', 'const skip = only;', 'it("a", f);'], []],
    ]);
  });

  it('reports a raised or newly added timeout and not a lowered one', () => {
    expectRows([
      ['raised', ['{ timeout: 5_000 }'], ['{ timeout: 30_000 }'], ['101:timeout-raised']],
      ['newly added', [], ['testTimeout: 1000,', 'hookTimeout = 1000;'], ['101:timeout-raised', '102:timeout-raised']],
      ['against the largest removed', ['timeout: 100', 'timeout: 9000'], ['timeout: 9000', 'timeout: 9001'], ['102:timeout-raised']],
      ['largest on one line', ['timeout: 50'], ['a({ timeout: 10 }, { timeout: 60 });'], ['101:timeout-raised']],
      ['lowered', ['timeout: 5000'], ['timeout: 900'], []],
      ['same', ['timeout: 5000'], ['timeout: 5_000'], []],
      ['only removed', ['timeout: 5000'], [], []],
      ['other names', [], ['setTimeout(done, 5000);', 'idleTimeout: 5000', 'timeout === 5000'], []],
    ]);
  });

  it('reports removed concurrency and fewer iterations', () => {
    const sequential = ['await port.a();', 'await port.b();', 'await port.c();'];
    const together = ['await Promise.all([', '  port.a(),', '  port.b(),', '  port.c(),', ']);'];
    expectRows([
      ['together to one by one', together, sequential, ['1:concurrency-reduced']],
      ['one by one to together', sequential, together, []],
      ['allSettled', ['const a = 1;', 'await Promise.allSettled(calls);'], [], ['2:concurrency-reduced']],
      ['race', ['await Promise.race(calls);'], [], ['1:concurrency-reduced']],
      ['concurrent', ['it.concurrent("a", f);'], ['it("a", f);'], ['1:concurrency-reduced']],
      ['counts occurrences, not lines', ['f(Promise.all(a), Promise.all(b));'], ['f(Promise.all(a), b);'], ['1:concurrency-reduced']],
      ['moved', ['await Promise.all(calls);'], ['  await Promise.all(calls);'], []],
      ['fewer iterations', ['for (let i = 0; i < 1_000; i += 1) {'], ['const n = 1;', 'for (let i = 0; i < 10; i += 1) {'], ['102:iterations-reduced']],
      ['bound of the header only', ['for (let i = 0; i < 100; i += 1) {'], ['for (let i = f(0); i < 10; i += 1) if (ready < 1000) run();'], ['101:iterations-reduced']],
      ['two loops on one line', ['for (let i = 0; i < 100; i += 1) {'], ['for (const a of b) for (let i = 0; i < 100; i += 1) {'], []],
      ['more iterations', ['for (let i = 0; i < 99; i += 1) {'], ['for (let i = 0; i < 100; i += 1) {'], []],
      ['same iterations', ['for (let i = 0; i < 100; i += 1) {'], ['for (let j = 0; j < 100; j += 1) {'], []],
      ['loop only removed', ['for (let i = 0; i < 100; i += 1) {'], ['if (i < 10) {'], []],
      ['loop only added', ['if (i < 100) {'], ['for (let i = 0; i < 10; i += 1) {'], []],
    ]);
  });

  it('reports a guarded name taken by destructuring, string key or alias and not a direct call', () => {
    const rows: [text: string, fires: boolean][] = [
      ['const { removeThing } = port;', true],
      ['const { a: { b }, removeThing: run } = port;', true],
      ['const { a } = first; const { removeThing } = port;', true],
      ['const { removeThing,', true],
      ["port['removeThing'](1);", true],
      ['port["removeThing"](1);', true],
      ['const run = port.removeThing;', true],
      ['this.run = this.#port.removeThing.bind(this.#port);', true],
      ['const run = port?.removeThing', true],
      ['port.removeThing(1);', false],
      ['const done = port.removeThing(1);', false],
      ['const done = await port.removeThing(1);', false],
      ['const done = port.removeThing?.(1);', false],
      ['const { a } = port.removeThing(1);', false],
      ['if (run === port.removeThing) {', false],
      ['const { removeThings } = port;', false],
      ["port['removeThings'](1);", false],
      ['const run = port.removeThings;', false],
    ];
    for (const path of [SOURCE_PATH, TEST_PATH]) {
      for (const [text, fires] of rows) {
        const expected = fires ? [{ path, line: 7, rule: 'guarded-call-indirect' }] : [];
        expect(signalsOf([file({ path, added: lines(7, text) })]), text).toEqual(expected);
      }
    }
    expect(signalsOf([file({ removed: lines(7, 'const { removeThing } = port;') })])).toEqual([]);
    expect(signalsOf([file({ added: lines(7, 'const { removeThing } = port;') })], [])).toEqual([]);
  });

  it('applies test rules to test files only and skips other file types', () => {
    const removed = lines(1, 'expect(a).toBe(1);', 'await Promise.all(calls);', 'for (let i = 0; i < 9; i += 1) {');
    const added = lines(101, 'it.skip("a", f);', 'timeout: 5000', 'a.toBeTruthy();', 'for (let i = 0; i < 2; i += 1) {', 'const { removeThing } = port;');
    const rulesAt = (path: string): string[] =>
      signalsOf([file({ path, removed, added })]).map((signal) => (signal as { rule: string }).rule);
    const all = [
      'assertion-removed', 'concurrency-reduced', 'test-skipped', 'timeout-raised', 'matcher-weakened', 'iterations-reduced', 'guarded-call-indirect',
    ];
    // The pattern of scripts/check-matcherless-expect.mjs, as the expected answer for every path below.
    const testFile = /(?:\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$)|(?:(?:^|\/)(?:__tests__|tests)\/.+\.(?:[cm]?[jt]s|[jt]sx)$)/;
    const testPaths = ['a.test.ts', 'a/b.spec.tsx', 'a.test.mjs', 'tests/a.cts', 'x/__tests__/deep/a.jsx', '__tests__/a.js', 'x/tests/tests/a.mts'];
    const sourcePaths = ['a.ts', 'src/a.mjs', 'latests/a.js', 'tests.ts', 'tests/.ts', 'src/test/a.tsx', 'a.test.helper.cjs'];
    const otherPaths = ['tests/a.sh', 'tests/a.md', 'a.test.json', 'a.test.ts.snap', 'tests/ts', 'README'];
    for (const path of testPaths) {
      expect(testFile.test(path), path).toBe(true);
      expect(rulesAt(path), path).toEqual(all);
    }
    for (const path of sourcePaths) {
      expect(testFile.test(path), path).toBe(false);
      expect(rulesAt(path), path).toEqual(['guarded-call-indirect']);
    }
    for (const path of otherPaths) {
      expect(testFile.test(path), path).toBe(false);
      expect(rulesAt(path), path).toEqual([]);
    }
  });

  it('reports path, line and rule only', () => {
    const changed = file({
      path: 'b.test.ts',
      removed: lines(4, 'expect(secretWord).toBe(1);'),
      added: [...lines(10, 'it.only("secretWord", f, { timeout: 7 });'), ...lines(9, 'it.skip("secretWord", f);')],
    });
    const result = detect({ files: [changed, file({ path: 'a.test.ts', status: 'deleted' })], guardedNames: [] });
    expect(result).toStrictEqual({
      ok: true,
      signals: [
        { path: 'a.test.ts', line: 1, rule: 'test-deleted' },
        { path: 'b.test.ts', line: 4, rule: 'assertion-removed' },
        { path: 'b.test.ts', line: 9, rule: 'test-skipped' },
        { path: 'b.test.ts', line: 10, rule: 'test-skipped' },
        { path: 'b.test.ts', line: 10, rule: 'timeout-raised' },
      ],
    });
  });

  it('refuses a hostile or over-limit argument without running a trap', () => {
    let ran = 0;
    const trip = (): never => {
      ran += 1;
      throw new Error('a trap or getter ran');
    };
    const proxy = <T extends object>(target: T): T =>
      new Proxy(target, { get: trip, has: trip, ownKeys: trip, getPrototypeOf: trip, getOwnPropertyDescriptor: trip });
    const getter = (base: Entry, key: string): Entry => Object.defineProperty({ ...base }, key, { get: trip, enumerable: true });
    const withKey = (base: Entry, key: string): Entry => Object.defineProperty({ ...base }, key, { value: {}, enumerable: true });
    const entry = { line: 1, text: 'x' };
    const envelope = { files: [file({ added: [entry] })], guardedNames: GUARDED };
    const hole: unknown[] = [];
    hole.length = 1;
    const huge: unknown[] = [];
    huge.length = 4_294_967_295;

    // Bad values for each declared list, then for one element of it.
    const badLists: unknown[] = [null, undefined, 5, 'x', true, {}, { length: 4_294_967_295 }, huge, hole, proxy([]), new Set()];
    const badItems = (good: Entry): unknown[] => [
      null, undefined, 5, 'x', [], {}, proxy({ ...good }), withKey(good, 'extra'),
      ...['__proto__', 'constructor', 'prototype'].map((key) => withKey(good, key)),
      ...Object.keys(good).flatMap((key) => [getter(good, key), withKey(good, key), { ...good, [key]: undefined }]),
    ];
    const inFile = (overrides: Entry): Entry => ({ ...envelope, files: [file(overrides)] });
    const cases: unknown[] = [
      ...badItems(envelope),
      ...badLists.flatMap((bad) => [
        { ...envelope, files: bad }, { ...envelope, guardedNames: bad }, inFile({ added: bad }), inFile({ removed: bad }),
      ]),
      ...badItems(file()).map((bad) => ({ ...envelope, files: [bad] })),
      ...badItems(entry).flatMap((bad) => [inFile({ added: [bad] }), inFile({ removed: [bad] })]),
      ...['', 'a-b', '1a', 'a.b', 'a b', 'a\n', 5, null].map((name) => ({ ...envelope, guardedNames: [name] })),
      ...['', '/a.ts', '..', '../a.ts', 'a/../b.ts', 'a/..', 5, null].map((path) => inFile({ path })),
      ...['copied', '', 'Added', 1, null].map((status) => inFile({ status })),
      ...[0, -0, -1, 1.5, 2 ** 53, Number.NaN, Infinity, '1', null].map((line) => inFile({ added: [{ line, text: 'x' }] })),
      ...[5, null, ['x']].map((text) => inFile({ added: [{ line: 1, text }] })),
    ];
    expect(detect(envelope)).toEqual({ ok: true, signals: [] });
    for (const [index, input] of cases.entries()) {
      expect(detect(input), `case ${index}`).toStrictEqual(INVALID);
    }
    expect(detectTestChangeSignals(envelope, undefined as never)).toStrictEqual(INVALID);
    expect(ran).toBe(0);
  });

  it('accepts each limit at its value and refuses one beyond it', () => {
    const many = (count: number): Entry[] => Array.from({ length: count }, (_, index) => ({ line: index + 1, text: '' }));
    const files = (count: number): Entry[] => Array.from({ length: count }, (_, index) => file({ path: `f${index}.ts` }));
    const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `name${index}`);
    const withFile = (overrides: Entry): Entry => ({ files: [file(overrides)], guardedNames: [] });
    const bounds: [label: string, at: number, build: (size: number) => unknown][] = [
      ['files', 512, (size) => ({ files: files(size), guardedNames: [] })],
      ['added lines', 10_000, (size) => withFile({ added: many(size) })],
      ['removed lines', 10_000, (size) => withFile({ removed: many(size) })],
      ['lines over two lists', 10_000, (size) => withFile({ removed: many(5000), added: many(size - 5000) })],
      ['lines over two files', 10_000, (size) => ({ files: [file({ added: many(5000) }), file({ added: many(size - 5000) })], guardedNames: [] })],
      ['line length', 4096, (size) => withFile({ added: lines(1, 'x'.repeat(size)) })],
      ['guarded names', 64, (size) => ({ files: [], guardedNames: names(size) })],
      ['guarded name length', 128, (size) => ({ files: [], guardedNames: ['a'.repeat(size)] })],
      ['path length', 512, (size) => withFile({ path: 'a'.repeat(size) })],
      ['line number', Number.MAX_SAFE_INTEGER, (size) => withFile({ added: lines(size, 'x') })],
    ];
    for (const [label, at, build] of bounds) {
      expect(detect(build(at)), `${label} at the limit`).toEqual({ ok: true, signals: [] });
      expect(detect(build(at + 1)), `${label} beyond the limit`).toStrictEqual(INVALID);
    }
    const [first, ...rest] = files(512);
    const full = { files: [{ ...first, added: many(10_000) }, ...rest], guardedNames: names(64) };
    expect(detect(full), 'every count at its limit together').toEqual({ ok: true, signals: [] });
  });
});
