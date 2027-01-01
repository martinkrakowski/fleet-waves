/** The judgement of the failing tests from their runs on the base and on the head. */
import { describe, expect, it } from 'vitest';

import { judgeAgainstBase } from '../slow-gate-base-update.js';

const judged = (...files: unknown[]) => ({ state: 'judged', files });

describe('judging the failing tests against the base', () => {
  const [X, Y] = ['a > x', 'a > y'];
  const one = (onBase: unknown, onHead: unknown) => judged({ file: 'one', onBase, onHead });
  const same = (file: string) => ({ file, onBase: [X], onHead: [X] });
  it.each([
    ['passes on the base, fails on the head', one([], [X]), 'related'],
    ['the same tests fail', one([X, Y], [Y, X]), 'unrelated'],
    ['fewer tests fail', one([X, Y], [X]), 'unrelated'],
    ['one more test fails', one([X], [X, Y]), 'related'],
    ['another test fails', one([X], [Y]), 'related'],
    ['fails on the base, passes now', one([X], []), 'chance'],
    ['passes on both', one([], []), 'chance'],
    ['the file is new and fails', one('absent', [X]), 'related'],
    ['no list for the base', one(null, [X]), 'unknown'],
    ['no list for the base, passes now', one(null, []), 'unknown'],
    ['no list for the head', one([X], null), 'unknown'],
    ['no list for the head of a new file', one('absent', null), 'unknown'],
    ['absent on the head', one([X], 'absent'), 'unknown'],
    ['an empty name', one([X, ''], [X]), 'unknown'],
    ['a name that is no text', one([X], [7]), 'unknown'],
    ['a missing file', judged(), 'unknown'],
    ['a file twice', judged(same('one'), same('one')), 'unknown'],
    ['a file that was not asked for', judged(same('one'), same('other')), 'unknown'],
    ['a row that is no record', judged(null), 'unknown'],
    ['the state unknown', { state: 'unknown' }, 'unknown'],
    ['another state', { state: 'done', files: [same('one')] }, 'unknown'],
    ['no list of files', { state: 'judged' }, 'unknown'],
    ['no answer', undefined, 'unknown'],
    ['the state pending', { state: 'pending' }, 'pending'],
  ])('judges every combination of base and head results as the table says: %s', (_case, answer, word) => {
    expect(judgeAgainstBase(['one'], answer)).toBe(word);
  });

  it.each([
    ['unrelated', same('two')],
    ['related', { file: 'two', onBase: [], onHead: [X] }, { file: 'three', onBase: null, onHead: [X] }],
    ['unknown', { file: 'two', onBase: null, onHead: [X] }, { file: 'three', onBase: [X], onHead: [] }],
    ['chance', { file: 'two', onBase: [X], onHead: [] }],
  ] as [string, ...{ file: string }[]][])('judges several files together as %s', (word, ...rows) => {
    const files = [same('one'), ...rows];
    expect(judgeAgainstBase(files.map(({ file }) => file), judged(...files))).toBe(word);
  });
});
