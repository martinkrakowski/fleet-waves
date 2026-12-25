import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { checkBriefDepends } from '../brief-depends-check.js';
import type { BriefDependsCheckInput } from '../brief-depends-check.js';

const input = (over: Partial<BriefDependsCheckInput> = {}): BriefDependsCheckInput => ({
  notes: 'DEPENDS: BA-1',
  dispatch: 'DEPENDS: BA-1',
  batch: [],
  lookup: { 'BA-1': 'mentioned' },
  ...over,
});
const both = (line: string, over: Partial<BriefDependsCheckInput> = {}) => input({ notes: line, dispatch: line, ...over });
const run = (value: unknown) => checkBriefDepends(value, types.isProxy);

const invalid = { verdict: 'unknown', reason: 'invalid-input' };
const missing = { verdict: 'format', reason: 'depends-missing' };
const disagree = { verdict: 'format', reason: 'depends-disagree' };
const resolved = { verdict: 'ready', reason: 'depends-resolved' };
const unresolved = { verdict: 'stale-facts', reason: 'dependency-unresolved' };
const idList = (count: number) => Array.from({ length: count }, (_value, index) => `AB-${index}`);

describe('checkBriefDepends', () => {
  it('notes with no depends line return format', () => {
    expect(run(input({ notes: 'TIER: 1' }))).toEqual(missing);
    expect(run(input({ notes: '  DEPENDS: BA-1' }))).toEqual(missing);
  });

  it('disagreeing depends lines return format', () => {
    expect(run(input({ notes: 'DEPENDS: BA-1, BA-2' }))).toEqual(disagree);
    expect(run(input({ dispatch: 'DEPENDS: BA-2' }))).toEqual(disagree);
  });

  it('an unresolved dependency returns stale-facts', () => {
    expect(run(input({ lookup: { 'BA-1': 'not-mentioned' } }))).toEqual(unresolved);
  });

  it('an unreadable commit search returns unknown', () => {
    const unreadable = { verdict: 'unknown', reason: 'depends-unreadable' };
    expect(run(input({ lookup: { 'BA-1': 'unreadable' } }))).toEqual(unreadable);
    const mixed = both('DEPENDS: BA-1, BA-2', { lookup: { 'BA-1': 'not-mentioned', 'BA-2': 'unreadable' } });
    expect(run(mixed)).toEqual(unreadable);
    expect(run(input({ lookup: {} }))).toEqual(unreadable);
  });

  it('depends none returns ready', () => {
    const none = { verdict: 'ready', reason: 'depends-none' };
    expect(run(both('DEPENDS: none'))).toEqual(none);
    expect(run(input({ notes: 'DEPENDS: None (after BA-9)', dispatch: 'DEPENDS: NONE' }))).toEqual(none);
  });

  it('ids on a none line are ignored on both sides', () => {
    const none = { verdict: 'ready', reason: 'depends-none' };
    expect(run(both('DEPENDS: none (after BA-9)'))).toEqual(none);
    expect(run(input({ notes: 'DEPENDS: none', dispatch: 'DEPENDS: none, was BA-9' }))).toEqual(none);
  });

  it('none on either side with ids anywhere returns format', () => {
    const pairs = [
      ['DEPENDS: none', 'DEPENDS: BA-1'],
      ['DEPENDS: BA-1', 'DEPENDS: none (BA-1)'],
      ['DEPENDS: none\nDEPENDS: BA-1', 'DEPENDS: BA-1'],
      ['DEPENDS: BA-1', 'DEPENDS: BA-1\nDEPENDS: none'],
      ['DEPENDS: none', 'DEPENDS: none\nSee DEPENDS: of BA-1'],
    ];
    for (const [notes, dispatch] of pairs) {
      expect(run(input({ notes, dispatch }))).toEqual(disagree);
    }
  });

  it('none needs a boundary after it', () => {
    expect(run(input({ notes: 'DEPENDS: nonetheless BA-1' }))).toEqual(resolved);
    for (const line of ['DEPENDS: nonesuch', 'DEPENDS: none-yet', 'DEPENDS: none2']) {
      expect(run(both(line))).toEqual(missing);
    }
  });

  it('a dispatch without a declaration is not ready when the notes say none', () => {
    expect(run(input({ notes: 'DEPENDS: none', dispatch: 'no declaration' }))).toEqual(missing);
  });

  it('ids named only in dispatch prose are never ready', () => {
    for (const dispatch of ['no declaration', 'See `DEPENDS:` of BA-1.']) {
      expect(run(input({ dispatch }))).toEqual(missing);
      expect(run(input({ dispatch, batch: ['BA-1'] }))).toEqual(missing);
    }
  });

  it('a value with no id and no none, or ending in a comma, returns format', () => {
    for (const line of ['DEPENDS:', 'DEPENDS: the earlier unit', 'DEPENDS: ba-1', 'DEPENDS: BA-1,']) {
      expect(run(input({ notes: line }))).toEqual(missing);
      expect(run(input({ notes: 'DEPENDS: none', dispatch: line }))).toEqual(missing);
    }
  });

  it('a dependency named in the batch stays ready', () => {
    expect(run(input({ batch: ['BA-1'], lookup: {} }))).toEqual(resolved);
    expect(run(input({ batch: ['BA-10', 'ba-1'], lookup: { 'BA-1': 'not-mentioned' } }))).toEqual(unresolved);
  });

  it('a dependency mentioned on the base stays ready', () => {
    expect(run(input())).toEqual(resolved);
  });

  it('dispatch ids are read from every line that names the field', () => {
    const value = input({ dispatch: 'DEPENDS: BA-1\nSee `DEPENDS:` of BA-2.' });
    expect(run(value)).toEqual(disagree);
    expect(run(input({ dispatch: 'DEPENDS: BA-1\nThe `DEPENDS:` field.' }))).toEqual(resolved);
  });

  it('a line inside a fence is ignored', () => {
    for (const fence of ['```', '~~~']) {
      const hidden = `DEPENDS: BA-1\n${fence}\nDEPENDS: BA-2\n${fence}`;
      expect(run(both(hidden))).toEqual(resolved);
    }
  });

  it('a fence is closed only by its own marker', () => {
    for (const [open, other] of [['```', '~~~'], ['~~~', '```']]) {
      const hidden = `DEPENDS: BA-1\n${open}\n${other}\nDEPENDS: BA-2\n${other}\n${open}`;
      expect(run(both(hidden))).toEqual(resolved);
    }
  });

  it('an unclosed fence returns format', () => {
    const open = { verdict: 'format', reason: 'open-fence' };
    expect(run(input({ notes: 'DEPENDS: BA-1\n```\n~~~' }))).toEqual(open);
    expect(run(input({ dispatch: 'DEPENDS: BA-1\n~~~\n```' }))).toEqual(open);
  });

  it('accepts 32 ids and refuses 33 that agree', () => {
    const line = (count: number) => `DEPENDS: ${idList(count).join(', ')}`;
    expect(run(both(line(32), { batch: idList(32) }))).toEqual(resolved);
    expect(run(both(line(33), { batch: idList(33) }))).toEqual(invalid);
    expect(run(input({ notes: line(33) }))).toEqual(disagree);
  });

  it('refuses text over 65536 characters and accepts text of that length', () => {
    const padded = (length: number) => 'DEPENDS: BA-1\n'.padEnd(length, 'x');
    expect(run(input({ notes: padded(65_536) }))).toEqual(resolved);
    expect(run(input({ notes: padded(65_537) }))).toEqual(invalid);
    expect(run(input({ dispatch: padded(65_537) }))).toEqual(invalid);
  });

  it('refuses a missing, null or wrongly typed value', () => {
    const { notes, dispatch, batch } = input();
    const partial = { notes, dispatch, batch };
    const values = [null, undefined, 'text', 7, [], partial];
    const fields = [
      { notes: null },
      { notes: 1 },
      { dispatch: 1 },
      { batch: 'BA-1' },
      { batch: 3 },
      { batch: [1] },
      { batch: { length: 1e9, 0: 'BA-1' } },
      { batch: new Array(1) },
      { lookup: null },
      { lookup: ['mentioned'] },
      { lookup: { 'BA-1': 'yes' } },
      { lookup: { 'BA-1': 1 } },
    ];
    for (const value of [...values, ...fields.map((field) => ({ ...input(), ...field }))]) {
      expect(run(value)).toEqual(invalid);
    }
  });

  it('refuses unknown and reserved keys', () => {
    expect(run({ ...input(), extra: 1 })).toEqual(invalid);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const keyed = JSON.parse(`{"${key}":"mentioned"}`) as Record<string, unknown>;
      expect(run({ ...input(), lookup: keyed })).toEqual(invalid);
      expect(run(Object.assign(JSON.parse(`{"${key}":1}`) as object, input()))).toEqual(invalid);
      expect(run(Object.defineProperty({ ...input() }, key, { value: 1, enumerable: true }))).toEqual(invalid);
    }
  });

  it('refuses a proxy and a throwing getter', () => {
    const hostile = Object.defineProperty({ ...input() }, 'notes', {
      enumerable: true,
      get() {
        throw new Error('read');
      },
    });
    expect(run(new Proxy(input(), {}))).toEqual(invalid);
    expect(run(hostile)).toEqual(invalid);
  });
});
