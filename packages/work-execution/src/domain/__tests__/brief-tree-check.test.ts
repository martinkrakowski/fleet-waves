import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { briefTreePaths, checkBriefTree } from '../brief-tree-check.js';
import type { BriefTreeEntry, BriefTreeEntryKind } from '../brief-tree-check.js';

const entry = (path: string, kind: BriefTreeEntryKind = 'blob', text = 'one\ntwo\nthree\n'): BriefTreeEntry => ({
  path,
  kind,
  text,
});

const check = (dispatch: string, entries: readonly BriefTreeEntry[], notes = '') =>
  checkBriefTree({ dispatch, notes, entries }, types.isProxy);

const readFirst = (bullet: string) => `## Read First\n\n- ${bullet}\n`;
const files = (bullet: string) => `## Files\n\n- ${bullet}\n`;

const ready = { verdict: 'ready', reason: 'checked', warnings: [] };
const invalid = { verdict: 'unknown', reason: 'invalid-input', warnings: [] };
const filesNotOwned = { verdict: 'format', reason: 'files-not-owned', warnings: [] };
const unreadable = { verdict: 'unknown', reason: 'tree-unreadable', warnings: [] };
const absent = { verdict: 'stale-facts', reason: 'path-absent', warnings: [] };
const pastEnd = { verdict: 'stale-facts', reason: 'line-past-end', warnings: [] };
const outside = { verdict: 'ready', reason: 'citation-outside-range', warnings: ['citation-outside-range'] };

describe('checkBriefTree paths', () => {
  it('an absent read-first path returns stale-facts', () => {
    expect(check(readFirst('`src/a.ts`'), [entry('src/a.ts', 'absent', '')])).toEqual(absent);
    expect(check(readFirst('`src/a.ts`'), [entry('src/a.ts')])).toEqual(ready);
  });

  it('an owned path whose parent is absent returns stale-facts', () => {
    const entries = [entry('src/new/a.ts', 'absent', ''), entry('src/new', 'absent', '')];
    expect(check(files('`src/new/a.ts`'), entries)).toEqual(absent);
  });

  it('an owned path whose parent exists stays ready', () => {
    const entries = [entry('src/a.ts', 'absent', ''), entry('src', 'tree', '')];
    expect(check(files('`src/a.ts`'), entries)).toEqual(ready);
  });

  it('a path marked new may be absent', () => {
    const entries = [entry('gone/a.ts', 'absent', '')];
    expect(check(files('`gone/a.ts` (new), see gone/a.ts:9'), entries)).toEqual(ready);
    expect(check(files('`gone/a.ts`'), [...entries, entry('gone', 'absent', '')])).toEqual(absent);
  });

  it('an unreadable path returns unknown', () => {
    expect(check(readFirst('`src/a.ts`'), [entry('src/a.ts', 'unreadable', '')])).toEqual(unreadable);
    expect(check(readFirst('`src/a.ts`'), [])).toEqual(unreadable);
  });

  it('an oversized blob returns unknown', () => {
    expect(check(readFirst('`src/a.ts`'), [entry('src/a.ts', 'oversized', '')])).toEqual(unreadable);
  });

  it('an absent owned path with no parent entry returns unknown', () => {
    expect(check(files('`src/a.ts`'), [entry('src/a.ts', 'absent', '')])).toEqual(unreadable);
  });

  it('takes owned paths from the OWNED line of the notes in place of the Files section', () => {
    const dispatch = files('`src/a.ts`');
    expect(briefTreePaths(dispatch, 'OWNED: ./src/a.ts, , `lib/c.ts`, src/*.ts')).toEqual({
      ok: true,
      paths: ['src/a.ts', 'lib/c.ts', 'src', 'lib'],
    });
  });

  it('refuses a brief when a path under Files is missing from the notes OWNED list', () => {
    const dispatch = files('`other/b.ts`');
    const notes = 'OWNED: src/a.ts';
    expect(briefTreePaths(dispatch, notes)).toEqual({ ok: false, ...filesNotOwned });
    expect(check(dispatch, [entry('src/a.ts'), entry('other/b.ts')], notes)).toEqual(filesNotOwned);
  });

  it('refuses a new path under Files and an empty OWNED line when notes declare OWNED', () => {
    const added = files('`other/b.ts` (new)');
    expect(briefTreePaths(added, 'OWNED: src/a.ts')).toEqual({ ok: false, ...filesNotOwned });
    expect(check(added, [entry('src/a.ts'), entry('src', 'tree', '')], 'OWNED: src/a.ts')).toEqual(filesNotOwned);
    const empty = files('`other/b.ts`');
    expect(briefTreePaths(empty, 'OWNED:')).toEqual({ ok: false, ...filesNotOwned });
    expect(check(empty, [entry('other/b.ts'), entry('other', 'tree', '')], 'OWNED:')).toEqual(filesNotOwned);
  });

  it('refuses a path under Files when notes OWNED lists only a parent directory', () => {
    const dispatch = files('`src/a.ts`');
    const notes = 'OWNED: src';
    expect(briefTreePaths(dispatch, notes)).toEqual({ ok: false, ...filesNotOwned });
    expect(check(dispatch, [entry('src/a.ts'), entry('src', 'tree', '')], notes)).toEqual(filesNotOwned);
  });

  it('accepts when every path under Files is covered by the normalized notes OWNED list', () => {
    const notes = 'OWNED: src/a.ts, lib/c.ts';
    expect(briefTreePaths(files('`./src/a.ts`'), 'OWNED: src/a.ts/')).toEqual({
      ok: true,
      paths: ['src/a.ts', 'src'],
    });
    expect(briefTreePaths(files('`src/a.ts`'), notes)).toEqual({
      ok: true,
      paths: ['src/a.ts', 'lib/c.ts', 'src', 'lib'],
    });
    expect(check(files('`./src/a.ts`'), [entry('src/a.ts'), entry('src', 'tree', '')], 'OWNED: src/a.ts/')).toEqual(
      ready,
    );
    expect(briefTreePaths('', notes)).toEqual({ ok: true, paths: ['src/a.ts', 'lib/c.ts', 'src', 'lib'] });
  });

  it('checks every Files heading alias against OWNED and ignores fenced sections', () => {
    for (const heading of ['Files', 'files:', 'Touch only', 'Owned', 'Owned paths']) {
      const dispatch = `## ${heading}\n\n- \`other/b.ts\`\n`;
      const notes = 'OWNED: src/a.ts';
      expect(briefTreePaths(dispatch, notes)).toEqual({ ok: false, ...filesNotOwned });
      expect(check(dispatch, [entry('src/a.ts'), entry('other/b.ts')], notes)).toEqual(filesNotOwned);
    }
    const fenced = '## Files\n\n```\n- `other/b.ts`\n```\n';
    expect(briefTreePaths(fenced, 'OWNED: src/a.ts')).toEqual({ ok: true, paths: ['src/a.ts', 'src'] });
    expect(check(fenced, [entry('src/a.ts'), entry('src', 'tree', '')], 'OWNED: src/a.ts')).toEqual(ready);
    const fencedNotes = '```\nOWNED: src/a.ts\n```';
    expect(briefTreePaths(files('`other/b.ts`'), fencedNotes)).toEqual({ ok: true, paths: ['other/b.ts', 'other'] });
    expect(check(files('`other/b.ts`'), [entry('other/b.ts'), entry('other', 'tree', '')], fencedNotes)).toEqual(
      ready,
    );
  });

  it('keeps invalid-input before files-not-owned and files-not-owned before tree-unreadable', () => {
    const dispatch = files('`other/b.ts`');
    const notes = 'OWNED: src/a.ts';
    for (const bad of [null, undefined, 1, {}, 'x'.repeat(65_537)]) {
      expect(briefTreePaths(bad, notes)).toEqual({ ok: false, ...invalid });
      expect(briefTreePaths(dispatch, bad)).toEqual({ ok: false, ...invalid });
      expect(checkBriefTree({ dispatch, notes, entries: [], extra: bad }, types.isProxy)).toEqual(invalid);
    }
    const tooMany = `${readFirst(Array.from({ length: 65 }, (_, i) => `\`f${i}.ts\``).join(' '))}${dispatch}`;
    expect(briefTreePaths(tooMany, notes)).toEqual({ ok: false, ...invalid });
    expect(check(tooMany, [], notes)).toEqual(invalid);

    expect(check(dispatch, [], notes)).toEqual(filesNotOwned);
    expect(check(dispatch, [entry('src/a.ts', 'unreadable', '')], notes)).toEqual(filesNotOwned);
    expect(
      check(dispatch, [entry('src/a.ts', 'absent', ''), entry('other/b.ts', 'absent', '')], notes),
    ).toEqual(filesNotOwned);
  });

  it('ignores tokens that cannot name a repository path, in every place a path is read', () => {
    for (const token of ['/', './', '.', '/etc/x.ts', '../x.ts', 'a/../b.ts', 'a//b.ts', 'a/./b.ts']) {
      const dispatch = `${readFirst(`\`${token}\``)}${files(`\`${token}\``)}${token}:3 \`laterName\``;
      expect(briefTreePaths(dispatch, '')).toEqual({ ok: true, paths: [] });
      expect(briefTreePaths('', `OWNED: ${token}`)).toEqual({ ok: true, paths: [] });
      expect(check(dispatch, [])).toEqual(ready);
    }
  });

  it('skips fenced lines, glob paths and backticked names that are not paths', () => {
    const dispatch = `${readFirst('`src/a.ts` (lines 1-2): `GIT_PREFIX` `src/<id>.ts` `src/*.ts`')}\n~~~\n- \`fenced/x.ts\`\n~~~\n`;
    expect(briefTreePaths(dispatch, '```\nfenced/y.ts:3\n```')).toEqual({ ok: true, paths: ['src/a.ts'] });
  });

  it('a tilde line inside a backtick block does not close it', () => {
    const dispatch = '```\n~~~\nsrc/a.ts:9\n```\n';
    expect(briefTreePaths(dispatch, '')).toEqual({ ok: true, paths: [] });
    expect(check(dispatch, [entry('src/a.ts')])).toEqual(ready);
  });

  it('a backtick line inside a tilde block does not close it', () => {
    const dispatch = '~~~\n```\nsrc/a.ts:9\n~~~\n';
    expect(briefTreePaths(dispatch, '')).toEqual({ ok: true, paths: [] });
    expect(check(dispatch, [entry('src/a.ts')])).toEqual(ready);
  });

  it('a shorter marker does not close a longer block', () => {
    const dispatch = '````\n```\nsrc/a.ts:9\n````\n';
    expect(briefTreePaths(dispatch, '')).toEqual({ ok: true, paths: [] });
    expect(check(dispatch, [entry('src/a.ts')])).toEqual(ready);
  });

  it('a line after the matching marker is checked again', () => {
    const dispatch = '````\n```\nsrc/a.ts:9\n````\nsrc/a.ts:9\n';
    expect(briefTreePaths(dispatch, '')).toEqual({ ok: true, paths: ['src/a.ts'] });
    expect(check(dispatch, [entry('src/a.ts')])).toEqual(pastEnd);
  });
});

describe('checkBriefTree line references', () => {
  it('a line past the end of the file returns stale-facts', () => {
    const entries = [entry('src/a.ts')];
    for (const reference of ['src/a.ts:4', 'src/a.ts:2-4', '`src/a.ts` (lines 2-4)', '`src/a.ts:4`']) {
      expect(check(reference, entries)).toEqual(pastEnd);
    }
    expect(check('src/a.ts:3 and `src/a.ts` lines 1-3', entries)).toEqual(ready);
  });

  it('returns stale-facts for a line reference into an absent file, even an owned one in an existing directory', () => {
    const entries = [entry('src/a.ts', 'absent', ''), entry('src', 'tree', '')];
    expect(check(files('`src/a.ts`'), entries)).toEqual(ready);
    expect(check(`${files('`src/a.ts`')}src/a.ts:1`, entries)).toEqual(absent);
  });

  it('checks a range written inside backticks', () => {
    const entries = [entry('src/a.ts')];
    for (const reference of [
      '`src/a.ts lines 2-4`',
      '`src/a.ts (lines 2-4)`',
      '`src/a.ts, line 4`',
      '`src/a.ts` `lines 2-4`',
      '`src/a.ts:2 - 4`',
      '`src/a.ts:2–4`',
    ]) {
      expect(check(reference, entries)).toEqual(pastEnd);
      expect(check(readFirst(reference), entries)).toEqual(pastEnd);
    }
    expect(check(readFirst('`src/a.ts (lines 1-3)`'), entries)).toEqual(ready);
    expect(briefTreePaths(readFirst('`src/a.ts (lines 1-3)`'), '')).toEqual({ ok: true, paths: ['src/a.ts'] });
  });

  it('exempts only the path that (new) marks', () => {
    const entries = [entry('a.ts', 'absent', ''), entry('b.ts', 'absent', '')];
    const bullet = files('`a.ts` (new), used by `b.ts`');
    expect(check(`${bullet}a.ts:1`, entries)).toEqual(ready);
    expect(check(`${bullet}b.ts:1`, entries)).toEqual(absent);
    expect(check(`${readFirst('`b.ts`')}${bullet}`, entries)).toEqual(absent);
  });

  it('a trailing newline counts as one awk line', () => {
    const counts: readonly [string, number][] = [['', 0], ['a\n', 1], ['a', 1], ['a\nb', 2]];
    for (const [text, count] of counts) {
      const entries = [entry('src/a.ts', 'blob', text)];
      expect(check(`src/a.ts:${count}`, entries)).toEqual(ready);
      expect(check(`src/a.ts:${count + 1}`, entries)).toEqual(pastEnd);
    }
  });
});

describe('checkBriefTree citations', () => {
  const blob = [
    'function outer_scope() {', // 1
    '  const first = 1;', // 2
    '',
    '}: Options) {', // 4
    '  return first;', // 5
    '}', // 6
    'const laterName = 2;', // 7
    '',
  ].join('\n');
  const entries = [entry('src/a.ts', 'blob', blob)];

  it('a citation outside the range stays ready', () => {
    expect(check('`src/a.ts` (lines 1-2): the `laterName`', entries)).toEqual(outside);
    expect(check('src/a.ts:7 `outer_scope`', entries)).toEqual(outside);
  });

  it('a citation inside the range has no warning', () => {
    expect(check('`src/a.ts` (lines 6-7): `laterName`', entries)).toEqual(ready);
    expect(check('`src/a.ts:5` `outer_scope`', entries)).toEqual(ready);
    expect(check('src/a.ts:8 `laterName`', [entry('src/a.ts', 'blob', `${'x\n'.repeat(8)}laterName`)])).toEqual(outside);
  });

  it('searches a file with a trailing newline for the symbol of a range ending on its last awk line', () => {
    const ended = [entry('src/a.ts', 'blob', 'laterName\nx\n')];
    expect(check('src/a.ts:2 `laterName`', ended)).toEqual(outside);
    expect(check('src/a.ts:1-2 `laterName`', ended)).toEqual(ready);
    expect(check('src/a.ts:3 `laterName`', ended)).toEqual(pastEnd);
  });

  it('does not judge a line that is not one path, one range and one following symbol', () => {
    for (const line of [
      'src/a.ts:1 `laterName` `outer_scope`',
      'src/a.ts:1 lines 2-2 `laterName`',
      'src/a.ts:1 and src/a.ts `laterName`',
      'src/a.ts:1 unrelated `laterName`',
      '`laterName` is at src/a.ts:1',
      'src/a.ts:1 `missingName`',
    ]) {
      expect(check(line, entries)).toEqual(ready);
    }
  });
});

describe('checkBriefTree input', () => {
  const good = { dispatch: '', notes: '', entries: [] as unknown[] };
  const run = (input: unknown) => checkBriefTree(input, types.isProxy);
  const goodEntry = { path: 'a.ts', kind: 'blob', text: '' };

  it('accepts the well-formed base input that the refusals below vary', () => {
    expect(run({ ...good, entries: [goodEntry] })).toEqual(ready);
  });

  it('returns invalid-input for null, undefined, missing fields and wrong types', () => {
    const inputs = [
      null,
      undefined,
      'text',
      { dispatch: '', notes: '' },
      { ...good, dispatch: 1 },
      { ...good, notes: null },
      { ...good, entries: {} },
      { ...good, entries: [null] },
      { ...good, entries: [{ ...goodEntry, path: 1 }] },
      { ...good, entries: [{ ...goodEntry, text: 1 }] },
      { ...good, entries: [{ ...goodEntry, kind: 'other' }] },
      { ...good, entries: [{ path: 'a.ts', kind: 'blob' }] },
      { ...good, entries: [goodEntry, goodEntry] },
    ];
    for (const input of inputs) expect(run(input)).toEqual(invalid);
    expect(checkBriefTree(good)).toEqual(invalid);
  });

  it('returns invalid-input for unknown and reserved keys', () => {
    for (const key of ['extra', '__proto__', 'constructor', 'prototype']) {
      const hostile = JSON.parse(`{"${key}":1,"dispatch":"","notes":"","entries":[]}`) as unknown;
      expect(run(hostile)).toEqual(invalid);
      const nested = JSON.parse(`{"${key}":1,"path":"a.ts","kind":"blob","text":""}`) as unknown;
      expect(run({ ...good, entries: [nested] })).toEqual(invalid);
    }
  });

  it('returns invalid-input for sparse, array-like, getter and proxy values', () => {
    const sparse = new Array<unknown>(2);
    sparse[1] = goodEntry;
    const getter = { ...good };
    Object.defineProperty(getter, 'notes', {
      enumerable: true,
      get: () => {
        throw new Error('read');
      },
    });
    for (const input of [
      { ...good, entries: sparse },
      { ...good, entries: { length: 2 ** 53, 0: goodEntry } },
      getter,
      new Proxy({ ...good }, {}),
    ]) {
      expect(run(input)).toEqual(invalid);
    }
  });

  it('accepts 64 entries and refuses 65', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => ({ ...goodEntry, path: `f${index}.ts` }));
    expect(run({ ...good, entries: many(64) })).toEqual(ready);
    expect(run({ ...good, entries: many(65) })).toEqual(invalid);
  });

  it('accepts a text of 65536 characters and refuses one more', () => {
    const full = 'x'.repeat(65_536);
    expect(run({ ...good, dispatch: full })).toEqual(ready);
    expect(run({ ...good, dispatch: `${full}x` })).toEqual(invalid);
    expect(run({ ...good, notes: `${full}x` })).toEqual(invalid);
  });
});

describe('briefTreePaths', () => {
  it('returns invalid-input for a text that is not a bounded string', () => {
    for (const bad of [null, undefined, 1, {}, 'x'.repeat(65_537)]) {
      expect(briefTreePaths(bad, '')).toEqual({ ok: false, ...invalid });
      expect(briefTreePaths('', bad)).toEqual({ ok: false, ...invalid });
    }
  });

  it('refuses more than 64 needed paths', () => {
    const text = (count: number) => readFirst(Array.from({ length: count }, (_, i) => `\`f${i}.ts\``).join(' '));
    expect(briefTreePaths(text(64), '')).toMatchObject({ ok: true });
    expect(briefTreePaths(text(65), '')).toEqual({ ok: false, ...invalid });
    expect(check(text(65), [])).toEqual(invalid);
  });
});
