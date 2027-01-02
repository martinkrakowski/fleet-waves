/**
 * A reviewer's answer whose ```json block is closed but whose JSON breaks off
 * right behind a whole finding: the end of the list is missing (`…}`) or
 * garbled (`…],"}`). Every finding in it is complete; only the closing
 * characters are wrong. Pure domain: no I/O.
 */

/** The start of an answer as the reply contract asks for it: the verdict, then the findings list. */
const ANSWER_START = /^\s*\{\s*"verdict"\s*:\s*"(?:PASS|FAIL)"\s*,\s*"findings"\s*:\s*\[/;

/** What may stand behind the last whole finding: closing characters only, never a letter or digit of a lost finding. */
const CLOSING_CHARACTERS = /^[\s\]},"]*$/;

/** The index just behind the last whole object of the list that starts at `start`, or `start` when there is none. */
function endOfLastWholeObject(text: string, start: number): number {
  let end = start;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      // Outside an object a quote opens no finding: it belongs to the broken end.
      if (depth === 0) {
        return end;
      }
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      if (depth === 0) {
        return end;
      }
      depth -= 1;
      end = depth === 0 ? index + 1 : end;
    }
  }
  return end;
}

/**
 * The same answer with its end put right, or `null` when the text does not
 * start like an answer, holds no whole finding, or has anything but closing
 * characters behind the last one.
 *
 * This is NOT a readable answer by itself: a caller must parse and validate the
 * result like any other answer, and may use it only to block, never to pass,
 * because a finding behind the break would be unknown.
 *
 * Cost bound: linear in the text, which the reply length cap bounds.
 */
export function answerWithClosedEnd(jsonText: string): string | null {
  const start = ANSWER_START.exec(jsonText)?.[0].length;
  if (start === undefined) {
    return null;
  }
  const end = endOfLastWholeObject(jsonText, start);
  return end > start && CLOSING_CHARACTERS.test(jsonText.slice(end)) ? `${jsonText.slice(0, end)}]}` : null;
}
