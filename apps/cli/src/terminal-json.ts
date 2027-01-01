/**
 * The JSON a terminal receives: the characters a terminal acts on are
 * escaped, so a stored control or direction character cannot change what the
 * printed line shows. The escaped forms stand only inside a JSON string, so
 * the parsed value is the one `JSON.stringify` produced.
 */

import { isForbiddenTextCodePoint, isPlainText } from '@fleet/work-execution';

function isDirectionMark(codePoint: number): boolean {
  return codePoint === 0x061c || codePoint === 0x200e || codePoint === 0x200f;
}

/**
 * A text, safe to print on one line of a terminal: every line break, control and direction character is written as its
 * JSON escape. It is for reading, not for parsing: a backslash of the text itself stays as it is.
 */
export function terminalText(text: string): string {
  const parts: string[] = [];
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    parts.push(
      isForbiddenTextCodePoint(codePoint) || isDirectionMark(codePoint)
        ? `\\u${codePoint.toString(16).padStart(4, '0')}`
        : character,
    );
  }
  return parts.join('');
}

export function printableText(text: string): string {
  return isPlainText(text) ? terminalText(text) : '(unprintable)';
}

/** The JSON of a value, safe to print on a terminal. */
export function terminalJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined) return 'null';
  return terminalText(json);
}
