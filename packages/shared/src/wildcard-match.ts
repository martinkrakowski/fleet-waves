/**
 * Whole-string wildcard matching in bounded time: at most `pattern.length * text.length` comparisons for one pair.
 * `*` is any run, `?` is one UTF-16 code unit, every other character is itself. A caller that matches many patterns
 * against many texts bounds the whole check with `wildcardWorkWithinLimit`.
 */

export interface WildcardOptions {
  /** Let `*` and `?` take line ends too, as the `s` flag does. */
  readonly matchLineEnds?: boolean;
}

/** The largest sum of pattern length times text length, over all pairs, that one check takes on. */
export const WILDCARD_WORK_LIMIT = 200_000_000;

/** Every length counts one more than it is, so that many empty strings are work too. */
function totalLength(values: readonly unknown[]): number {
  return values.reduce<number>((sum, value) => sum + (typeof value === 'string' ? value.length + 1 : Infinity), 0);
}

/**
 * True when matching every pattern against every text stays within `WILDCARD_WORK_LIMIT`. False past it, and for a
 * value that is not a string: the caller then refuses, and never leaves a pair unchecked.
 */
export function wildcardWorkWithinLimit(patterns: readonly unknown[], texts: readonly unknown[]): boolean {
  return patterns.length === 0 || totalLength(patterns) * totalLength(texts) <= WILDCARD_WORK_LIMIT;
}

/**
 * The ECMAScript case folding of one code unit without `u`: its upper case, unless that is longer than one unit
 * or would take a non-ASCII unit into ASCII.
 */
function foldUnit(unit: string): string {
  const upper = unit.toUpperCase();
  if (upper.length !== 1 || (unit.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128)) return unit;
  return upper;
}

/**
 * A pattern or a text folded for a match that ignores case as a regular expression with the `i` flag and without
 * `u` does. Fold each string once, then match the folded ones.
 */
export function foldWildcardCase(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(value)) return value.toUpperCase();
  return value.split('').map(foldUnit).join('');
}

const STAR = 0x2a;
const ANY = 0x3f;

const LINE_END = /[\n\r\u2028\u2029]/;

function isLineEnd(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/** Unit by unit, with one backtrack point: for a pattern with `?`, and for a text whose line ends `*` must not take. */
function matchesByUnit(pattern: string, text: string, lineEnds: boolean): boolean {
  const takes = (code: number): boolean => lineEnds || !isLineEnd(code);
  let p = 0;
  let t = 0;
  // The one backtrack point: the last `*` met, and where the text it has not taken starts.
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    // NaN past the end of the pattern, which equals nothing.
    const wanted = pattern.charCodeAt(p);
    const found = text.charCodeAt(t);
    if (wanted === STAR) {
      star = p;
      resume = t;
      p += 1;
    } else if (wanted === found || (wanted === ANY && takes(found))) {
      p += 1;
      t += 1;
    } else if (star >= 0 && takes(text.charCodeAt(resume))) {
      resume += 1;
      t = resume;
      p = star + 1;
    } else {
      return false;
    }
  }
  while (pattern.charCodeAt(p) === STAR) p += 1;
  return p === pattern.length;
}

/**
 * The pieces between the stars, found with the native string search: the first at the start, the last at the end,
 * each one between them at its first place after the one before.
 */
function matchesByPiece(pieces: readonly string[], text: string): boolean {
  const first = pieces[0]!;
  if (pieces.length === 1) return text === first;
  const last = pieces[pieces.length - 1]!;
  const end = text.length - last.length;
  let from = first.length;
  if (from > end || !text.startsWith(first) || !text.endsWith(last)) return false;
  for (let index = 1; index < pieces.length - 1; index += 1) {
    const piece = pieces[index]!;
    const at = text.indexOf(piece, from);
    if (at < 0 || at + piece.length > end) return false;
    from = at + piece.length;
  }
  return true;
}

/** A matcher that reads its pattern once. */
export function wildcardMatcher(pattern: string, options: WildcardOptions = {}): (text: string) => boolean {
  const lineEnds = options.matchLineEnds === true;
  const pieces = pattern.includes('?') ? null : pattern.split('*');
  return (text) =>
    pieces !== null && (lineEnds || !LINE_END.test(text))
      ? matchesByPiece(pieces, text)
      : matchesByUnit(pattern, text, lineEnds);
}

export function matchesWildcard(pattern: string, text: string, options: WildcardOptions = {}): boolean {
  return wildcardMatcher(pattern, options)(text);
}
