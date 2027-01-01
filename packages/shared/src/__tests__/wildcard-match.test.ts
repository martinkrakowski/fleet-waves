import { describe, expect, it } from 'vitest';

import {
  foldWildcardCase,
  matchesWildcard,
  WILDCARD_WORK_LIMIT,
  wildcardWorkWithinLimit,
  type WildcardOptions,
} from '../wildcard-match.js';

type Options = WildcardOptions & { readonly ignoreCase?: boolean };

const ANY_CASE: Options = { ignoreCase: true };
const LINES: WildcardOptions = { matchLineEnds: true };

const CASES: readonly (readonly [string, string, boolean, Options?])[] = [
  ['', '', true],
  ['', 'a', false],
  ['*', '', true],
  ['**', 'abc', true],
  ['?', '', false],
  ['a*', 'a', true],
  ['*a', 'ba', true],
  ['*a', 'ab', false],
  ['a*b*c', 'axxbyybzc', true],
  ['a*b*c', 'acb', false],
  ['*ab', 'aab', true],
  ['*ab*ab*', 'xaby', false],
  ['*ab*ab*', 'abab', true],
  ['a?c', 'abc', true],
  ['a?c', 'ac', false],
  ['?', '\u{1f600}', false],
  ['??', '\u{1f600}', true],
  ['*\u{1f600}', 'x\u{1f600}', true],
  ['a.b', 'axb', false],
  ['[a](b){1}+^$|\\', '[a](b){1}+^$|\\', true],
  ['?', '*', true],
  ['abc', 'ABC', false],
  ['abc', 'ABC', true, ANY_CASE],
  ['k', '\u212a', false, ANY_CASE],
  ['\u212a', '\u212a', true, ANY_CASE],
  ['s', '\u017f', false, ANY_CASE],
  ['\u00df', '\u1e9e', false, ANY_CASE],
  ['\u00df', 'SS', false, ANY_CASE],
  ['i', '\u0131', false, ANY_CASE],
  ['\u0390', '\u1fd3', false, ANY_CASE],
  ['\u03c3', '\u03a3', true, ANY_CASE],
  ['\u03c2', '\u03c3', true, ANY_CASE],
  ['a?b', 'a\nb', false],
  ['a*b', 'a\rb', false],
  ['*', '\u2028', false],
  ['?', '\u2029', false],
  ['a\n*', 'a\nbc', true],
  ['a*b', 'a\n\u2028b', true, LINES],
  ['a?b', 'a\rb', true, LINES],
];

/** As a caller that ignores case does it: both sides folded once. */
function matches(pattern: string, text: string, options: Options = {}): boolean {
  if (options.ignoreCase !== true) return matchesWildcard(pattern, text, options);
  return matchesWildcard(foldWildcardCase(pattern), foldWildcardCase(text), options);
}

/** The expression this matcher stands in for, safe to run on the short random patterns below. */
function expressionOf(pattern: string, options: Options): RegExp {
  const source = [...pattern]
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const flags = `${options.ignoreCase === true ? 'i' : ''}${options.matchLineEnds === true ? 's' : ''}`;
  return new RegExp(`^${source}$`, flags);
}

const ALPHABET = [
  '*', '*', '*', '?', '?', 'a', 'A', 'b', 'k', 'K', '\u212a', 's', 'S', '\u017f', '\u00df', '\u1e9e', 'i', 'I', '\u0130',
  '\u0131', '\u03c3', '\u03c2', '\u03a3', '.', '+', '(', '[', '\\', '/', '\n', '\r', '\u2028', '\u2029', '\u{1f600}', '\ud83d',
];

describe('matchesWildcard', () => {
  for (const [pattern, text, expected, options = {}] of CASES) {
    it(`matches ${JSON.stringify(pattern)} against ${JSON.stringify(text)} ${JSON.stringify(options)}: ${expected}`, () => {
      expect(matches(pattern, text, options)).toBe(expected);
      expect(expressionOf(pattern, options).test(text)).toBe(expected);
    });
  }

  it('answers as the regular expression does on random short patterns and texts', () => {
    let seed = 20261224;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 0x1_0000_0000) * bound);
    };
    // Half of the draws come from a few characters, so that matches are common.
    const word = (): string =>
      Array.from({ length: next(7) }, () => ALPHABET[next(next(2) === 0 ? 7 : ALPHABET.length)]!).join('');
    // A text made from the pattern, at times one unit short, so that near misses are common too.
    const near = (pattern: string): string => {
      const text = pattern.replace(/[*?]/g, (c) => (c === '*' ? word().slice(0, next(3)) : 'a'));
      const cut = next(2) === 0 ? next(text.length + 1) : text.length;
      return text.slice(0, cut) + text.slice(cut + 1);
    };
    const differing: unknown[] = [];
    // Building an expression is the slow part, so each one meets ten texts.
    for (let round = 0; round < 2_000; round += 1) {
      const pattern = word();
      const options: Options = { ignoreCase: next(2) === 0, matchLineEnds: next(2) === 0 };
      const expression = expressionOf(pattern, options);
      for (let nth = 0; nth < 10; nth += 1) {
        const text = nth % 2 === 0 ? word() : near(pattern);
        if (matches(pattern, text, options) !== expression.test(text)) {
          differing.push({ pattern, text, options });
        }
      }
    }
    expect(differing).toEqual([]);
  }, 30_000);

  it('finishes quickly on many stars that do not match', () => {
    const started = performance.now();
    expect(matches(`${'*a'.repeat(200)}b`, 'a'.repeat(5_000), ANY_CASE)).toBe(false);
    expect(matchesWildcard(`${'*'.repeat(5_000)}b`, 'a'.repeat(5_000), LINES)).toBe(false);
    // Takes milliseconds; a matcher that tries every split between the stars takes minutes.
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);
});

describe('wildcardWorkWithinLimit', () => {
  // Lengths count one more each: 10,000 times 20,000 is the limit itself.
  const pattern = 'a'.repeat(9_999);

  it('takes on the limit and refuses one unit more', () => {
    expect(WILDCARD_WORK_LIMIT).toBe(200_000_000);
    expect(wildcardWorkWithinLimit([pattern], ['a'.repeat(19_999)])).toBe(true);
    expect(wildcardWorkWithinLimit([pattern], ['a'.repeat(20_000)])).toBe(false);
  });

  it('adds up every pair, empty strings too', () => {
    expect(wildcardWorkWithinLimit(Array(1_000).fill('a'.repeat(51)), Array(700).fill('a'.repeat(110)))).toBe(false);
    expect(wildcardWorkWithinLimit(Array(20_000).fill(''), Array(20_000).fill(''))).toBe(false);
  });

  it('refuses a value that is not a string, and has nothing to do without a pattern', () => {
    expect(wildcardWorkWithinLimit([7], ['a'])).toBe(false);
    expect(wildcardWorkWithinLimit([['a']], [])).toBe(false);
    expect(wildcardWorkWithinLimit([], [7])).toBe(true);
  });
});
