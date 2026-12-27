/**
 * The code symbol names a brief relies on: the backticked names it names, less the ones it declares as new or as
 * borrowed from another unit. Pure: no I/O, no clock, never throws, never mutates its input.
 *
 * Each text is read once, line by line, in linear time. A fenced block, a `Commands` section, a `Run` section and a
 * `Required test titles` section name no symbol; neither do a path, a flag or a `FLEET_` variable name. A brief
 * relying on more than `BRIEF_SYMBOLS_MAX` unique symbols is refused, never truncated.
 */

export type BriefSymbolsResult =
  | { readonly outcome: 'ok'; readonly symbols: readonly string[] }
  | { readonly outcome: 'too-many' };

/** The most unique symbols a brief may rely on; more is refused. */
export const BRIEF_SYMBOLS_MAX = 200;

/** The shortest name that may name a symbol. */
const MIN_NAME_LENGTH = 6;
/** The prefix of the environment variables a brief sets; they name no symbol. */
const ENV_PREFIX = 'FLEET_';
/** The sections whose lines name no symbol. */
const SKIPPED_SECTION = /^(?:commands|run|required test titles)$/i;
/** The section whose names are declared, so they are relied on nowhere. */
const DECLARED_SECTION = /^new symbols$/i;
/** The marker that declares a name as new, and the one that names the unit it comes from. */
const DECLARED_NEW = /\(new\)/iy;
const DECLARED_FROM = /\(from[ \t]+(?=[A-Za-z0-9-]*[0-9])[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*[ \t]*\)/iy;
/** The fence a block opens with: three or more backticks or tildes at the start of a line. */
const FENCE = /^(`{3,}|~{3,})/;

const TOO_MANY: BriefSymbolsResult = Object.freeze({ outcome: 'too-many' });

/** The names one text holds: the ones found and the ones the brief declares. */
interface Names {
  /** The unique names found so far, in the order they were first seen. */
  readonly found: Set<string>;
  /** The names the brief declares, which it relies on nowhere. */
  readonly declared: Set<string>;
}

/** Which section a line lies in. */
type Section = 'none' | 'skipped' | 'declared';

// ---------------------------------------------------------------- names

function isLowerLetter(char: string): boolean {
  return char >= 'a' && char <= 'z';
}

function isUpperLetter(char: string): boolean {
  return char >= 'A' && char <= 'Z';
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isIdentifierStart(char: string): boolean {
  return isLowerLetter(char) || isUpperLetter(char) || char === '_' || char === '$';
}

function isIdentifierPart(char: string): boolean {
  return isIdentifierStart(char) || isDigit(char);
}

/** Whether a name is one identifier, and nothing else. */
function isIdentifier(name: string): boolean {
  if (name.length === 0 || !isIdentifierStart(name.charAt(0))) {
    return false;
  }
  for (let index = 1; index < name.length; index += 1) {
    if (!isIdentifierPart(name.charAt(index))) {
      return false;
    }
  }
  return true;
}

/** The index of the parenthesis that opens the last balanced group of the text, or -1. */
function openingOf(text: string): number {
  if (!text.endsWith(')')) {
    return -1;
  }
  let depth = 0;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const char = text.charAt(index);
    if (char === ')') {
      depth += 1;
    } else if (char === '(') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

/** The name a backticked span holds: its identifier, without the parentheses of a trailing call. */
function nameOf(content: string): string | null {
  const text = content.trim();
  const open = openingOf(text);
  const name = (open === -1 ? text : text.slice(0, open)).trim();
  return isIdentifier(name) ? name : null;
}

/** How many upper-case letters a name holds. */
function capitalsOf(name: string): number {
  let capitals = 0;
  for (let index = 0; index < name.length; index += 1) {
    if (isUpperLetter(name.charAt(index))) {
      capitals += 1;
    }
  }
  return capitals;
}

/** Whether a name is upper case with digits and at least one underscore, as `MAX_PATHS` is. */
function isUpperSnake(name: string, capitals: number): boolean {
  if (capitals < 1) {
    return false;
  }
  let underscore = false;
  for (let index = 0; index < name.length; index += 1) {
    const char = name.charAt(index);
    if (char === '_') {
      underscore = true;
    } else if (!isUpperLetter(char) && !isDigit(char)) {
      return false;
    }
  }
  return underscore;
}

/**
 * Whether a name may be a symbol: long enough, not an environment variable of the platform, and written in
 * camelCase, in PascalCase with two capitals or in upper case with an underscore.
 */
function isSymbolName(name: string): boolean {
  if (name.length < MIN_NAME_LENGTH || name.startsWith(ENV_PREFIX)) {
    return false;
  }
  const capitals = capitalsOf(name);
  const first = name.charAt(0);
  if (isLowerLetter(first)) {
    return capitals >= 1;
  }
  if (isUpperLetter(first)) {
    return capitals >= 2 || isUpperSnake(name, capitals);
  }
  return false;
}

// ---------------------------------------------------------------- lines

/** Whether the text after a span declares the name the span holds. */
function isDeclaredAfter(line: string, index: number): boolean {
  let at = index;
  while (at < line.length && (line.charAt(at) === ' ' || line.charAt(at) === '\t')) {
    at += 1;
  }
  DECLARED_NEW.lastIndex = at;
  if (DECLARED_NEW.test(line)) {
    return true;
  }
  DECLARED_FROM.lastIndex = at;
  return DECLARED_FROM.test(line);
}

/** The names one line holds: the backticked spans it declares and the ones it relies on. */
function readLine(line: string, declares: boolean, names: Names): void {
  let start = line.indexOf('`');
  while (start !== -1) {
    const close = line.indexOf('`', start + 1);
    if (close === -1) {
      return;
    }
    const name = nameOf(line.slice(start + 1, close));
    if (name !== null) {
      if (declares || isDeclaredAfter(line, close + 1)) {
        names.declared.add(name);
      } else if (isSymbolName(name) && !names.found.has(name)) {
        names.found.add(name);
      }
    }
    start = line.indexOf('`', close + 1);
  }
}

/** The title of a level-two heading, or null for any other line. */
function headingOf(line: string): string | null {
  if (!line.startsWith('##')) {
    return null;
  }
  const rest = line.slice(2);
  if (!rest.startsWith(' ') && !rest.startsWith('\t')) {
    return null;
  }
  return rest.trim();
}

/** The section a heading opens. */
function sectionOf(title: string): Section {
  if (SKIPPED_SECTION.test(title)) {
    return 'skipped';
  }
  if (DECLARED_SECTION.test(title)) {
    return 'declared';
  }
  return 'none';
}

/** Whether a line closes the open fence: the same marker, at least as long, alone on its line. */
function closesFence(line: string, fence: string): boolean {
  const trimmed = line.trim();
  const marker = fence.charAt(0);
  let length = 0;
  while (trimmed.charAt(length) === marker) {
    length += 1;
  }
  return length >= fence.length && trimmed.slice(length).trim().length === 0;
}

// ---------------------------------------------------------------- texts

/** The names one text holds, read line by line: a fenced block and a skipped section hold none. */
function scanText(text: string, names: Names): void {
  let fence = '';
  let section: Section = 'none';
  for (const line of text.split('\n')) {
    if (fence !== '') {
      if (closesFence(line, fence)) {
        fence = '';
      }
      continue;
    }
    const opened = FENCE.exec(line.trimStart())?.[1] ?? '';
    if (opened !== '') {
      fence = opened;
      continue;
    }
    const heading = headingOf(line);
    if (heading !== null) {
      section = sectionOf(heading);
      continue;
    }
    if (section === 'skipped') {
      continue;
    }
    readLine(line, section === 'declared', names);
  }
}

/**
 * The symbols a brief relies on: the unique backticked names of its dispatch and of its notes, in the order they
 * first appear, less the names the brief declares as new or as borrowed from another unit. A brief relying on more
 * than `BRIEF_SYMBOLS_MAX` unique symbols is refused with `{ outcome: 'too-many' }`; it is never truncated, and the
 * call never throws.
 */
export function briefSymbolsOf(dispatch: string, notes?: string): BriefSymbolsResult {
  const names: Names = { found: new Set<string>(), declared: new Set<string>() };
  if (typeof dispatch === 'string') {
    scanText(dispatch, names);
  }
  if (typeof notes === 'string') {
    scanText(notes, names);
  }
  const symbols = [...names.found].filter((name) => !names.declared.has(name));
  if (symbols.length > BRIEF_SYMBOLS_MAX) {
    return TOO_MANY;
  }
  return Object.freeze({ outcome: 'ok', symbols: Object.freeze(symbols) });
}
