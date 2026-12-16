/**
 * Review input rules (CRI C6). Two pure rules for the text a reviewer is given:
 * a long line is split into ordered chunks with continuation markers so the
 * reviewer reads the whole line instead of a truncated one, and the typed reason
 * a review is refused when the workspace base differs from the run's recorded base.
 */

/** The longest line a reviewer is shown unsplit. */
export const MAX_REVIEW_LINE_CHARS = 2000;

/** The fixed reason a review is refused when the workspace base is not the run's recorded base. */
export const REVIEW_BASE_MISMATCH_REASON = 'review-base-mismatch';

/** Ends every chunk of a split line except the last. */
export const LINE_CONTINUES_MARKER = '[continues]';

/** Starts every chunk of a split line except the first. */
export const LINE_CONTINUED_MARKER = '[continued] ';

/**
 * Split every line over `maxChars` into chunks of at most `maxChars` characters,
 * in order. A chunk other than the last is followed by a marker line, and a chunk
 * other than the first starts with a marker prefix, so the original line is the
 * chunks joined with the markers removed. Lines at or under the limit, and a text
 * with no long line, come back unchanged.
 */
export function chunkLongLines(text: string, maxChars: number = MAX_REVIEW_LINE_CHARS): string {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error('chunkLongLines: maxChars must be a positive integer');
  }
  const lines = text.split('\n');
  if (!lines.some((line) => line.length > maxChars)) {
    return text;
  }
  const out: string[] = [];
  for (const line of lines) {
    if (line.length <= maxChars) {
      out.push(line);
      continue;
    }
    // Split on code points so a chunk boundary never cuts a surrogate pair.
    const points = Array.from(line);
    let index = 0;
    let first = true;
    while (index < points.length) {
      const piece = points.slice(index, index + maxChars).join('');
      index += maxChars;
      out.push(first ? piece : LINE_CONTINUED_MARKER + piece);
      if (index < points.length) {
        out.push(LINE_CONTINUES_MARKER);
      }
      first = false;
    }
  }
  return out.join('\n');
}

/**
 * The one sentence that tells the reviewer how a split line reads. Empty when no line was split, so
 * a normal prompt is unchanged.
 */
export const LONG_LINE_NOTE =
  'Lines over 2000 characters are split: a chunk followed by "[continues]" carries on after the next "[continued] " prefix, and the two are one line. Cite original line numbers, not chunk positions.';

/** The note to place after a diff section, or '' when `chunked` is `original` unchanged. */
export function longLineNoteFor(original: string, chunked: string): string {
  return chunked === original ? '' : LONG_LINE_NOTE;
}
