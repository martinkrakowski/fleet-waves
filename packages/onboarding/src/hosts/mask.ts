/**
 * Masking of the installation salt in text that is shown to a person: the two
 * sides of a candidate diff. `policy.telemetry.salt` is never printed, logged
 * or sent, so the string or number under a `salt` key is masked at any depth,
 * and everything inside `policy.telemetry.salt`.
 *
 * The text is not re-rendered: only tokens are replaced, never a line break,
 * so line `i` of the result is line `i` of the input, and duplicate keys,
 * escapes and formatting stay as they are.
 */

/** What a masked token is shown as. */
export const MASKED_SALT = '"[salt not shown]"';

/**
 * How the tokens of one value are treated. `value`: strings and numbers are
 * masked, also as array elements. `all`: every key and scalar inside is masked.
 */
type Mask = 'none' | 'value' | 'all';

interface Frame {
  readonly isObject: boolean;
  readonly mask: Mask;
  /** How many keys of `policy.telemetry.salt` lead here; -1 off that path. */
  readonly matched: number;
  /** The decoded key whose value comes next, in an object. */
  key?: string;
}

const SALT_PATH = ['policy', 'telemetry', 'salt'] as const;

/** Strings, punctuation and bare scalars of a text `JSON.parse` accepted. */
const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

function matchedBelow(parent: Frame | undefined): number {
  if (parent === undefined) return 0;
  if (parent.matched < 0 || parent.key !== SALT_PATH[parent.matched]) return -1;
  return parent.matched + 1;
}

function maskOfValue(parent: Frame | undefined, isContainer: boolean): Mask {
  if (parent === undefined) return 'none';
  if (parent.mask === 'all') return 'all';
  if (!parent.isObject) return parent.mask;
  if (parent.key !== 'salt') return 'none';
  return isContainer && matchedBelow(parent) === SALT_PATH.length
    ? 'all'
    : 'value';
}

function isMaskedScalar(mask: Mask, token: string): boolean {
  if (mask === 'all') return true;
  return mask === 'value' && !['true', 'false', 'null'].includes(token);
}

/** Handle one token; returns what the token is shown as. */
function step(stack: Frame[], token: string): string {
  const top = stack.at(-1);
  if (token === '{' || token === '[') {
    stack.push({
      isObject: token === '{',
      mask: maskOfValue(top, true),
      matched: matchedBelow(top),
    });
    return token;
  }
  if (token === '}' || token === ']') {
    stack.pop();
    if (stack.length > 0) delete stack[stack.length - 1]!.key;
    return token;
  }
  if (token === ':' || token === ',') return token;
  if (top?.isObject === true && top.key === undefined) {
    top.key = JSON.parse(token) as string;
    return top.mask === 'all' ? MASKED_SALT : token;
  }
  const masked = isMaskedScalar(maskOfValue(top, false), token);
  if (top !== undefined) delete top.key;
  return masked ? MASKED_SALT : token;
}

/**
 * The text with every salt value masked, or `undefined` when the text is not
 * JSON and therefore cannot be shown.
 */
export function maskSaltValues(text: string): string | undefined {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  const stack: Frame[] = [];
  return text.replace(TOKEN, (token) => step(stack, token));
}
