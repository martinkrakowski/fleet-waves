/**
 * Which existing tests a brief's owned source files have and the brief does not own. A test refers to a module of its
 * own package when it imports a specifier ending in the module's file name, or when it is named after it. Entry
 * barrels (`index`) are skipped: nearly every test reaches them. Imports through a barrel are not followed. Pure.
 */

export interface ChangedModule {
  /** The file name without its extension, as an import specifier ends with it. */
  readonly name: string;
  /** The name up to its first dot, as a test file is named after it. */
  readonly stem: string;
  /** `packages/x`, `apps/x`, or the file's own folder. */
  readonly root: string;
  /** The file's own folder; empty at the repository root. */
  readonly folder: string;
}

/** At most this many modules are searched for, and this many tests named. */
export const BRIEF_TEST_MODULES_MAX = 32;
export const BRIEF_TEST_WARNINGS_MAX = 20;
/** Bounds on the brief text and the facts read from it. */
export const BRIEF_TEXT_MAX_CHARS = 65536;
export const REQUIRED_TEST_TITLES_MAX = 64;
export const TEST_TITLE_MAX_CHARS = 300;
export const UNIT_ID_MAX_CHARS = 128;

const SOURCE_FILE = /^(?:.*\/)?([A-Za-z0-9_][A-Za-z0-9_.-]*)\.(?:ts|tsx)$/;
/** TypeScript only: named `.test.` or `.spec.`, or anywhere under `__tests__/`. In each, `*` stands for any text, `/` included. */
export const TEST_FILE_PATTERNS: readonly string[] = ['*.test', '*.spec', '__tests__/*', '*/__tests__/*']
  .flatMap((pattern) => [`${pattern}.ts`, `${pattern}.tsx`]);
const TEST_FILE = new RegExp(
  `^(?:${TEST_FILE_PATTERNS.map((pattern) => pattern.replaceAll('.', String.raw`\.`).replaceAll('*', '.*')).join('|')})$`,
  's',
);

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

function folderOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

function rootOf(path: string): string {
  const parts = path.split('/');
  return (parts[0] === 'packages' || parts[0] === 'apps') && parts.length > 2
    ? `${parts[0]}/${parts[1]}`
    : folderOf(path);
}

/** Whether a path is in the module's package; the package of a root module is the root folder alone. */
export function isInPackageOf(path: string, root: string): boolean {
  return root === '' ? !path.includes('/') : path.startsWith(`${root}/`);
}

/** The owned source files a test can refer to; folders, tests and barrels are left out. */
export function changedModulesOf(ownedPaths: readonly string[]): readonly ChangedModule[] {
  const modules: ChangedModule[] = [];
  for (const path of ownedPaths) {
    const name = SOURCE_FILE.exec(path)?.[1];
    if (name === undefined || name === 'index' || isTestFile(path)) continue;
    modules.push(Object.freeze({ name, stem: name.split('.')[0]!, root: rootOf(path), folder: folderOf(path) }));
  }
  return modules.slice(0, BRIEF_TEST_MODULES_MAX);
}

/** Whether a test file is named after the module, in the module's package. */
export function isNamedAfter(testPath: string, module: Pick<ChangedModule, 'stem' | 'root'>): boolean {
  if (!isInPackageOf(testPath, module.root) || !isTestFile(testPath)) return false;
  const file = testPath.slice(testPath.lastIndexOf('/') + 1);
  return file.startsWith(`${module.stem}.`) || file.startsWith(`${module.stem}-`);
}

/** 0 for a test named after a module, 1 for one in a module's folder or its `__tests__`, 2 for the rest. */
function rankOf(test: string, modules: readonly ChangedModule[]): number {
  if (modules.some((module) => isNamedAfter(test, module))) return 0;
  const folder = folderOf(test).replace(/(?:^|\/)__tests__$/, '');
  return modules.some((module) => module.folder === folder) ? 1 : 2;
}

/** One warning per referring test outside the owned paths, the likeliest first, and bounded. */
export function unlistedTestWarnings(
  found: readonly string[],
  ownedPaths: readonly string[],
  modules: readonly ChangedModule[],
): readonly string[] {
  const unlisted = [...new Set(found)]
    .filter((test) => !ownedPaths.some((owned) => test === owned || test.startsWith(`${owned}/`)))
    .sort()
    .map((test) => ({ test, rank: rankOf(test, modules) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ test }) => test);
  const named = unlisted.slice(0, BRIEF_TEST_WARNINGS_MAX).map((test) => `test-not-listed: ${test}`);
  const more = unlisted.length - named.length;
  return more > 0 ? [...named, `test-not-listed: ${more} more`] : named;
}

const REQUIRED_TITLES_HEADING = /^## Required Test Titles\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
const LIST_ITEM = /^\s*[-*+]\s+(.*)$/;
const CODE_FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const UNIT_ID = /^[A-Z][A-Za-z0-9-]*[0-9][A-Za-z0-9-]*$/;

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

/** The brief's lines, read once at the boundary; null for non-text or overlong input. */
function boundedLinesOf(brief: unknown): readonly string[] | null {
  if (typeof brief !== 'string' || brief.length > BRIEF_TEXT_MAX_CHARS) {
    return null;
  }
  return brief.split(/\r?\n/);
}

/** The marker that opens a fence on this line; a backtick fence has no backtick after its marker. */
function openedFence(line: string): string | null {
  const [, marker = '', rest = ''] = CODE_FENCE.exec(line) ?? [];
  return marker === '' || (marker.startsWith('`') && rest.includes('`')) ? null : marker;
}

/** Whether the line ends the open fence: the same kind of marker, at least as long, and nothing after it. */
function closesFence(line: string, open: string): boolean {
  const [, marker = '', rest = ''] = CODE_FENCE.exec(line) ?? [];
  return marker.startsWith(open) && rest.trim() === '';
}

/** The lines with every fenced one, markers included, emptied. */
function withoutFencedLines(lines: readonly string[]): readonly string[] {
  let open: string | null = null;
  return lines.map((line) => {
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      return '';
    }
    open = openedFence(line);
    return open === null ? line : '';
  });
}

/** The first code span as markdown reads it: a run of backticks closes at the next run of the same length. */
const CODE_SPAN = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/;

/** The text of the first code span; null when none is closed. One space on each side goes, as markdown drops it. */
function firstCodeSpan(text: string): string | null {
  const content = CODE_SPAN.exec(text)?.[2];
  if (content === undefined) return null;
  return content.trim() !== '' && content.startsWith(' ') && content.endsWith(' ') ? content.slice(1, -1) : content;
}

/** The titles of one section's list items, each the item's first code span; null when any title is malformed or too many. */
function titlesInSection(lines: readonly string[], start: number): readonly string[] | null {
  const titles: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line)) break;
    const item = LIST_ITEM.exec(line)?.[1];
    if (item === undefined) continue;
    const title = firstCodeSpan(item);
    if (title === null || title.length > TEST_TITLE_MAX_CHARS || hasControlCharacter(title)) return null;
    titles.push(title);
    if (titles.length > REQUIRED_TEST_TITLES_MAX) return null;
  }
  return [...new Set(titles)];
}

/**
 * The quoted titles listed under `## Required Test Titles`, deduplicated in order. An empty list when that section is
 * missing or stands more than once; null when the brief is not bounded text or a title is malformed or too many. Pure.
 */
export function requiredTestTitlesOf(brief: unknown): readonly string[] | null {
  const bounded = boundedLinesOf(brief);
  if (bounded === null) return null;
  const lines = withoutFencedLines(bounded);
  const sections = lines.flatMap((line, index) => (REQUIRED_TITLES_HEADING.test(line) ? [index] : []));
  return sections.length === 1 ? titlesInSection(lines, sections[0]!) : [];
}

// ---------------------------------------------------------------- runs of the own program

/** What the real-command check needs of one read entry; the tree check's entries fit as they are. */
export interface CommandCheckEntry {
  readonly path: string;
  readonly kind: 'blob' | 'tree' | 'absent' | 'unreadable' | 'oversized';
  readonly text: string;
}

/** The words that name this repository's own program: its entry file or a program path setting. */
const PROGRAM_WORDS = [/\bbin\.js\b/, /\bcliPath\b/, /\bcliArgv\b/] as const;
/** The words that name a way to start a process. */
const PROCESS_WORDS = [
  /\bnode:child_process\b/,
  /\bCommandExecutorPort\b/,
  /\bspawn\b/,
  /\bexecFile\b/,
  /\bcliArgv\b/,
] as const;

/**
 * The text with its line and block comments removed, one linear pass. A quote holds its own markers, so a
 * slash pair inside a quoted string (an address, for example) starts no comment. Regular expressions and nested
 * templates are not told apart: a wrong answer there only adds or omits advice.
 */
function withoutComments(text: string): string {
  let out = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== '') {
      out += char;
      if (char === '\\') {
        out += text[index + 1] ?? '';
        index += 1;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = (end === -1 ? text.length : end) - 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(index, stop).replaceAll(/[^\n]/g, ' ');
      index = stop - 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** Whether a text, outside its comments, names the program's entry file or path setting and a way to start a process. Pure. */
export function startsOwnCommand(text: string): boolean {
  const code = withoutComments(text);
  return PROGRAM_WORDS.some((word) => word.test(code)) && PROCESS_WORDS.some((word) => word.test(code));
}

/** Whether a title names a run of the real command: the whole word `real` or `built`, then `command`, `CLI` or `program`. */
export function namesRealCommandRun(title: string): boolean {
  const openers = /\b(?:real|built)\b/ig;
  for (let match = openers.exec(title); match !== null; match = openers.exec(title)) {
    if (/\b(?:command|cli|program)\b/i.test(title.slice(match.index + match[0].length))) {
      return true;
    }
  }
  return false;
}

/**
 * `real-command-not-tested: <path>` for each owned source file that starts this repository's own program while no
 * required title names a run of it, and `real-command-check-unreadable: <path>` for one that could not be read;
 * `absent` and `tree` entries give nothing, and at most `BRIEF_TEST_WARNINGS_MAX` warnings are given. No titles, or
 * one that names a run, gives none. Pure, and a typed result: never a named error.
 */
export function realCommandWarnings(
  entries: readonly CommandCheckEntry[],
  titles: readonly string[] | null,
): readonly string[] {
  if (titles === null || titles.length === 0 || titles.some(namesRealCommandRun)) {
    return [];
  }
  const warnings: string[] = [];
  for (const entry of entries) {
    const name = SOURCE_FILE.exec(entry.path)?.[1];
    if (name === undefined || isTestFile(entry.path)) {
      continue;
    }
    if (entry.kind === 'unreadable' || entry.kind === 'oversized') {
      warnings.push(`real-command-check-unreadable: ${entry.path}`);
    } else if (entry.kind === 'blob' && startsOwnCommand(entry.text)) {
      warnings.push(`real-command-not-tested: ${entry.path}`);
    }
  }
  return warnings.slice(0, BRIEF_TEST_WARNINGS_MAX);
}

/** The unit id after `# ` up to the colon of the first line; null when malformed or not bounded text. Pure. */
export function unitIdOf(brief: unknown): string | null {
  const lines = boundedLinesOf(brief);
  if (lines === null) return null;
  const first = lines[0];
  if (first === undefined || !first.startsWith('# ')) return null;
  const colon = first.indexOf(':', 2);
  if (colon < 0) return null;
  const id = first.slice(2, colon).trim();
  if (id.length === 0 || id.length > UNIT_ID_MAX_CHARS || !UNIT_ID.test(id)) {
    return null;
  }
  return id;
}
