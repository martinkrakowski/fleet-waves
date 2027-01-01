import { describe, expect, it } from 'vitest';

import {
  BASE_OVERLAP_MAX_FILES,
  evaluateBaseOverlap,
  type BaseOverlapInput,
  type BaseOverlapUndecidedReason,
  type MergeRuleChangedFile,
} from '../merge-rule-base-overlap.js';

const file = (path: string, status = 'modified', previousPath: string | null = null): MergeRuleChangedFile => ({
  path,
  status,
  previousPath,
});

const numbered = (prefix: string, count: number): MergeRuleChangedFile[] =>
  Array.from({ length: count }, (_, index) => file(`${prefix}/${index}.ts`));

/** The answer for a head that does not contain the base tip, unless an override says otherwise. */
const evaluate = (
  own: BaseOverlapInput['own'],
  base: BaseOverlapInput['base'],
  over: Partial<Pick<BaseOverlapInput, 'headContainsBaseTip' | 'generatedPaths'>> = {},
) => evaluateBaseOverlap({ headContainsBaseTip: false, generatedPaths: new Set(), own, base, ...over });

const PASS = { outcome: 'pass' };
const refusal = (...paths: readonly string[]) => ({ outcome: 'refuse', reason: 'changed-on-base', paths });
const undecided = (reason: BaseOverlapUndecidedReason) => ({ outcome: 'undecided', reason });

describe('evaluateBaseOverlap', () => {
  it('passes when the two lists share no path', () => {
    expect(evaluate([file('a')], [file('b')])).toEqual(PASS);
    expect(evaluate([file('a')], [])).toEqual(PASS);
  });

  it('refuses when only the last own file changed on the base', () => {
    expect(evaluate([file('a'), file('b')], [file('b')])).toEqual(refusal('b'));
  });

  it('passes a head that contains the base tip without looking at renames or at the base list', () => {
    const upToDate = { headContainsBaseTip: true };
    expect(evaluate([file('a', 'renamed', 'old-a')], null, upToDate)).toEqual(PASS);
    expect(evaluate([], numbered('base', BASE_OVERLAP_MAX_FILES), upToDate)).toEqual(PASS);
  });

  it('does not pass the same lists when the head lacks the base tip', () => {
    expect(evaluate([file('a', 'renamed', 'old-a')], null)).toEqual(undecided('files-unreadable'));
    expect(evaluate([file('a', 'renamed', 'old-a')], [])).toEqual(undecided('renamed-file'));
    expect(evaluate([], numbered('base', BASE_OVERLAP_MAX_FILES))).toEqual(undecided('no-own-files'));
  });

  it('is undecided for an unreadable or cut own list even when the head contains the base tip', () => {
    const upToDate = { headContainsBaseTip: true };
    expect(evaluate(null, [file('b')], upToDate)).toEqual(undecided('files-unreadable'));
    expect(evaluate(numbered('own', BASE_OVERLAP_MAX_FILES), [file('b')], upToDate)).toEqual(undecided('files-may-be-cut'));
  });

  it('refuses a shared path and names each shared path once in sorted order', () => {
    const own = [file('b'), file('yarn.lock'), file('a'), file('b'), file('c')];
    const base = [file('a', 'removed'), file('yarn.lock'), file('b')];
    expect(evaluate(own, base)).toEqual(refusal('a', 'b', 'yarn.lock'));
  });

  it('sorts the shared paths by code units, so capitals come first', () => {
    const lists = [file('b'), file('a'), file('B'), file('é')];
    expect(evaluate(lists, lists)).toEqual(refusal('B', 'a', 'b', 'é'));
  });

  it('leaves out a generated path only when both sides modified it', () => {
    const path = 'g/index.ts';
    const generated = { generatedPaths: new Set([path]) };
    expect(evaluate([file(path)], [file(path)], generated)).toEqual(PASS);
    expect(evaluate([file(path, 'added')], [file(path)], generated)).toEqual(refusal(path));
    expect(evaluate([file(path)], [file(path, 'removed')], generated)).toEqual(refusal(path));
    expect(evaluate([file(path)], [file(path)])).toEqual(refusal(path));
  });

  it('still refuses the other shared paths beside a generated one', () => {
    const lists = [file('g/index.ts'), file('a')];
    expect(evaluate(lists, lists, { generatedPaths: new Set(['g/index.ts']) })).toEqual(refusal('a'));
  });

  it('is undecided when either list could not be read', () => {
    expect(evaluate(null, [file('b')])).toEqual(undecided('files-unreadable'));
    expect(evaluate([file('a')], null)).toEqual(undecided('files-unreadable'));
  });

  it('is undecided from 300 files on either side and decides at 299', () => {
    expect(evaluate(numbered('own', 300), [file('b')])).toEqual(undecided('files-may-be-cut'));
    expect(evaluate([file('a')], numbered('base', 300))).toEqual(undecided('files-may-be-cut'));
    expect(evaluate(numbered('own', 299), [file('b')])).toEqual(PASS);
    expect(evaluate([file('a')], numbered('base', 299))).toEqual(PASS);
  });

  it('is undecided when a file was renamed on either side', () => {
    for (const renamed of [file('a', 'renamed'), file('a', 'modified', 'old-a')]) {
      expect(evaluate([renamed], [file('z')])).toEqual(undecided('renamed-file'));
      expect(evaluate([file('z')], [renamed])).toEqual(undecided('renamed-file'));
    }
  });

  it('is undecided when the pull request lists no file', () => {
    expect(evaluate([], [file('b')])).toEqual(undecided('no-own-files'));
  });
});
