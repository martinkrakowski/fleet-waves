/**
 * Pure parser, source checker and verdict judge for brief-declared
 * named breaks. A named break replaces one exact `find` snippet in an owned
 * non-test source file with `replace`, and proves its named test only when the
 * baseline passed cleanly and the mutated run fails with that named test
 * failed. Pure: zero I/O, never throws, never echoes untrusted input.
 */

export const NAMED_BREAK_MAX_ENTRIES = 32;
export const NAMED_BREAK_MAX_SNIPPET_LENGTH = 4_096;
export const NAMED_BREAK_MAX_TEXT_LENGTH = 262_144;

export interface NamedBreakSpec {
  readonly ownedFile: string;
  readonly find: string;
  readonly replace: string;
  readonly testFile: string;
  readonly testTitle: string;
}

export type NamedBreakRunStatus = 'pass' | 'fail' | 'error' | 'timeout';
export type NamedBreakTestOutcome = 'passed' | 'failed' | 'missing';

export interface NamedBreakRunObservation {
  readonly status: NamedBreakRunStatus;
  readonly namedTestOutcome: NamedBreakTestOutcome;
  readonly otherTestsFailed: boolean;
}

export type NamedBreakVerdict = 'proves' | 'vacuous' | 'inconclusive';

export type NamedBreakReason =
  | 'named-test-flipped'
  | 'named-test-still-passed'
  | 'baseline-not-passed'
  | 'named-test-missing'
  | 'run-error'
  | 'run-timeout'
  | 'other-test-failed';

export interface NamedBreakJudgement {
  readonly verdict: NamedBreakVerdict;
  readonly reason: NamedBreakReason;
}

export type NamedBreakParseFailure =
  | 'invalid-input'
  | 'too-large'
  | 'too-many-entries'
  | 'invalid-section'
  | 'invalid-json'
  | 'invalid-entry'
  | 'unknown-key'
  | 'missing-field'
  | 'invalid-field'
  | 'snippet-too-long'
  | 'invalid-path'
  | 'invalid-test-file'
  | 'empty-find-replace'
  | 'identical-find-replace'
  | 'control-character';

export type NamedBreakParseResult =
  | { readonly ok: true; readonly breaks: readonly NamedBreakSpec[] }
  | { readonly ok: false; readonly reason: NamedBreakParseFailure };

export type NamedBreakSourceFailure = 'file-not-owned' | 'find-not-found' | 'find-ambiguous';

export type NamedBreakSourceResult =
  | { readonly ok: true; readonly sourceText: string }
  | { readonly ok: false; readonly reason: NamedBreakSourceFailure };

const EMPTY_BREAKS: NamedBreakParseResult = { ok: true, breaks: [] };
const INVALID_INPUT: NamedBreakParseResult = { ok: false, reason: 'invalid-input' };
const TOO_LARGE: NamedBreakParseResult = { ok: false, reason: 'too-large' };
const TOO_MANY_ENTRIES: NamedBreakParseResult = { ok: false, reason: 'too-many-entries' };
const INVALID_SECTION: NamedBreakParseResult = { ok: false, reason: 'invalid-section' };
const INVALID_JSON: NamedBreakParseResult = { ok: false, reason: 'invalid-json' };
const INVALID_ENTRY: NamedBreakParseResult = { ok: false, reason: 'invalid-entry' };
const UNKNOWN_KEY: NamedBreakParseResult = { ok: false, reason: 'unknown-key' };
const MISSING_FIELD: NamedBreakParseResult = { ok: false, reason: 'missing-field' };
const INVALID_PATH: NamedBreakParseResult = { ok: false, reason: 'invalid-path' };
const INVALID_TEST_FILE: NamedBreakParseResult = { ok: false, reason: 'invalid-test-file' };
const EMPTY_FIND_REPLACE: NamedBreakParseResult = { ok: false, reason: 'empty-find-replace' };
const IDENTICAL_FIND_REPLACE: NamedBreakParseResult = { ok: false, reason: 'identical-find-replace' };

const FILE_NOT_OWNED: NamedBreakSourceResult = { ok: false, reason: 'file-not-owned' };
const FIND_NOT_FOUND: NamedBreakSourceResult = { ok: false, reason: 'find-not-found' };
const FIND_AMBIGUOUS: NamedBreakSourceResult = { ok: false, reason: 'find-ambiguous' };

const PROVES: NamedBreakJudgement = { verdict: 'proves', reason: 'named-test-flipped' };
const VACUOUS: NamedBreakJudgement = { verdict: 'vacuous', reason: 'named-test-still-passed' };
const BASELINE_NOT_PASSED: NamedBreakJudgement = {
  verdict: 'inconclusive',
  reason: 'baseline-not-passed',
};
const NAMED_TEST_MISSING: NamedBreakJudgement = {
  verdict: 'inconclusive',
  reason: 'named-test-missing',
};
const RUN_ERROR: NamedBreakJudgement = { verdict: 'inconclusive', reason: 'run-error' };
const RUN_TIMEOUT: NamedBreakJudgement = { verdict: 'inconclusive', reason: 'run-timeout' };
const OTHER_TEST_FAILED: NamedBreakJudgement = {
  verdict: 'inconclusive',
  reason: 'other-test-failed',
};

const REQUIRED_KEYS: readonly string[] = [
  'ownedFile',
  'find',
  'replace',
  'testFile',
  'testTitle',
];

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * C0 controls, DEL and C1 controls. The line separators U+2028 and U+2029 are
 * ordinary text here, as in the other path and text checks of this context.
 */
function hasControlCharacter(text: string, allowLineBreaks: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      if (allowLineBreaks && (code === 0x0a || code === 0x0d || code === 0x09)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** Any backslash is refused too: another platform reads it as a separator. */
function isUnsafePath(path: string): boolean {
  if (path.startsWith('/') || path.includes('\\')) {
    return true;
  }
  if (/^[A-Za-z]:/.test(path)) {
    return true;
  }
  for (const segment of path.split('/')) {
    if (segment === '..') {
      return true;
    }
  }
  return false;
}

function isTestFilePath(path: string): boolean {
  return path.endsWith('.test.ts') || path.endsWith('.test.tsx');
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
  allowLineBreaks: boolean,
): { ok: true; value: string } | { ok: false; reason: NamedBreakParseFailure } {
  const value = record[key];
  if (typeof value !== 'string') {
    return { ok: false, reason: 'invalid-field' };
  }
  if (value.length === 0) {
    return { ok: false, reason: 'invalid-field' };
  }
  if (value.length > NAMED_BREAK_MAX_SNIPPET_LENGTH) {
    return { ok: false, reason: 'snippet-too-long' };
  }
  if (hasControlCharacter(value, allowLineBreaks)) {
    return { ok: false, reason: 'control-character' };
  }
  return { ok: true, value };
}

function validateEntry(value: unknown): { ok: true; spec: NamedBreakSpec } | NamedBreakParseResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return INVALID_ENTRY;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!REQUIRED_KEYS.includes(key)) {
      return UNKNOWN_KEY;
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return MISSING_FIELD;
    }
  }
  const ownedFile = readStringField(record, 'ownedFile', false);
  if (!ownedFile.ok) {
    return { ok: false, reason: ownedFile.reason };
  }
  const find = readStringField(record, 'find', true);
  if (!find.ok) {
    return { ok: false, reason: find.reason };
  }
  const replace = readStringField(record, 'replace', true);
  if (!replace.ok) {
    return { ok: false, reason: replace.reason };
  }
  const testFile = readStringField(record, 'testFile', false);
  if (!testFile.ok) {
    return { ok: false, reason: testFile.reason };
  }
  const testTitle = readStringField(record, 'testTitle', true);
  if (!testTitle.ok) {
    return { ok: false, reason: testTitle.reason };
  }
  if (isUnsafePath(ownedFile.value) || isUnsafePath(testFile.value)) {
    return INVALID_PATH;
  }
  if (isTestFilePath(ownedFile.value)) {
    return INVALID_TEST_FILE;
  }
  if (!isTestFilePath(testFile.value)) {
    return INVALID_TEST_FILE;
  }
  if (find.value.length === 0 || replace.value.length === 0) {
    return EMPTY_FIND_REPLACE;
  }
  if (find.value === replace.value) {
    return IDENTICAL_FIND_REPLACE;
  }
  return {
    ok: true,
    spec: {
      ownedFile: ownedFile.value,
      find: find.value,
      replace: replace.value,
      testFile: testFile.value,
      testTitle: testTitle.value,
    },
  };
}

/**
 * The JSON reader below exists because domain code adds no `JSON.parse` call
 * (the hostile-input ratchet counts them). It reads the same grammar, but
 * refuses a repeated object key and nesting deeper than `JSON_MAX_DEPTH`.
 */
const JSON_MAX_DEPTH = 64;

interface JsonCursor {
  readonly text: string;
  index: number;
}

type JsonValueParse =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

const JSON_PARSE_FAILURE = { ok: false } as const;

function skipJsonWhitespace(cursor: JsonCursor): void {
  while (cursor.index < cursor.text.length) {
    const char = cursor.text[cursor.index];
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor.index += 1;
    } else {
      return;
    }
  }
}

function parseJsonString(cursor: JsonCursor): { ok: true; value: string } | { ok: false } {
  const { text } = cursor;
  if (text[cursor.index] !== '"') {
    return JSON_PARSE_FAILURE;
  }
  cursor.index += 1;
  let value = '';
  while (cursor.index < text.length) {
    const char = text[cursor.index];
    if (char === '"') {
      cursor.index += 1;
      return { ok: true, value };
    }
    if (char.charCodeAt(0) < 0x20) {
      return JSON_PARSE_FAILURE;
    }
    if (char !== '\\') {
      value += char;
      cursor.index += 1;
      continue;
    }
    cursor.index += 1;
    const escape = text[cursor.index];
    if (escape === undefined) {
      return JSON_PARSE_FAILURE;
    }
    cursor.index += 1;
    switch (escape) {
      case '"':
      case '\\':
      case '/':
        value += escape;
        break;
      case 'b':
        value += '\b';
        break;
      case 'f':
        value += '\f';
        break;
      case 'n':
        value += '\n';
        break;
      case 'r':
        value += '\r';
        break;
      case 't':
        value += '\t';
        break;
      case 'u': {
        const hex = text.slice(cursor.index, cursor.index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return JSON_PARSE_FAILURE;
        }
        value += String.fromCharCode(parseInt(hex, 16));
        cursor.index += 4;
        break;
      }
      default:
        return JSON_PARSE_FAILURE;
    }
  }
  return JSON_PARSE_FAILURE;
}

function parseJsonNumber(cursor: JsonCursor): { ok: true; value: number } | { ok: false } {
  const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
    cursor.text.slice(cursor.index),
  );
  if (match === null) {
    return JSON_PARSE_FAILURE;
  }
  cursor.index += match[0].length;
  return { ok: true, value: Number(match[0]) };
}

function parseJsonValue(cursor: JsonCursor, depth: number): JsonValueParse {
  if (depth > JSON_MAX_DEPTH) {
    return JSON_PARSE_FAILURE;
  }
  const { text } = cursor;
  const char = text[cursor.index];
  if (char === '"') {
    return parseJsonString(cursor);
  }
  if (char === '-' || (char !== undefined && char >= '0' && char <= '9')) {
    return parseJsonNumber(cursor);
  }
  if (char === '{') {
    cursor.index += 1;
    const object = Object.create(null) as Record<string, unknown>;
    skipJsonWhitespace(cursor);
    if (text[cursor.index] === '}') {
      cursor.index += 1;
      return { ok: true, value: object };
    }
    for (;;) {
      skipJsonWhitespace(cursor);
      const key = parseJsonString(cursor);
      if (!key.ok || key.value in object) {
        return JSON_PARSE_FAILURE;
      }
      skipJsonWhitespace(cursor);
      if (text[cursor.index] !== ':') {
        return JSON_PARSE_FAILURE;
      }
      cursor.index += 1;
      skipJsonWhitespace(cursor);
      const value = parseJsonValue(cursor, depth + 1);
      if (!value.ok) {
        return JSON_PARSE_FAILURE;
      }
      object[key.value] = value.value;
      skipJsonWhitespace(cursor);
      const separator = text[cursor.index];
      if (separator === '}') {
        cursor.index += 1;
        return { ok: true, value: object };
      }
      if (separator !== ',') {
        return JSON_PARSE_FAILURE;
      }
      cursor.index += 1;
    }
  }
  if (char === '[') {
    cursor.index += 1;
    const array: unknown[] = [];
    skipJsonWhitespace(cursor);
    if (text[cursor.index] === ']') {
      cursor.index += 1;
      return { ok: true, value: array };
    }
    for (;;) {
      skipJsonWhitespace(cursor);
      const value = parseJsonValue(cursor, depth + 1);
      if (!value.ok) {
        return JSON_PARSE_FAILURE;
      }
      array.push(value.value);
      skipJsonWhitespace(cursor);
      const separator = text[cursor.index];
      if (separator === ']') {
        cursor.index += 1;
        return { ok: true, value: array };
      }
      if (separator !== ',') {
        return JSON_PARSE_FAILURE;
      }
      cursor.index += 1;
    }
  }
  if (text.startsWith('true', cursor.index)) {
    cursor.index += 4;
    return { ok: true, value: true };
  }
  if (text.startsWith('false', cursor.index)) {
    cursor.index += 5;
    return { ok: true, value: false };
  }
  if (text.startsWith('null', cursor.index)) {
    cursor.index += 4;
    return { ok: true, value: null };
  }
  return JSON_PARSE_FAILURE;
}

function parseJsonArray(body: string): NamedBreakParseResult {
  let parsed: unknown;
  try {
    const cursor: JsonCursor = { text: body, index: 0 };
    skipJsonWhitespace(cursor);
    const result = parseJsonValue(cursor, 0);
    if (!result.ok) {
      return INVALID_JSON;
    }
    skipJsonWhitespace(cursor);
    if (cursor.index !== body.length) {
      return INVALID_JSON;
    }
    parsed = result.value;
  } catch {
    return INVALID_JSON;
  }
  if (!Array.isArray(parsed)) {
    return INVALID_ENTRY;
  }
  if (parsed.length === 0) {
    // A present section declares its breaks. An empty array is a section
    // without breaks, not a section answering an empty list: only an absent
    // section may answer one.
    return INVALID_SECTION;
  }
  if (parsed.length > NAMED_BREAK_MAX_ENTRIES) {
    return TOO_MANY_ENTRIES;
  }
  const specs: NamedBreakSpec[] = [];
  for (const entry of parsed) {
    const result = validateEntry(entry);
    if (!result.ok) {
      return result;
    }
    if (!('spec' in result)) {
      return INVALID_ENTRY;
    }
    specs.push(result.spec);
  }
  return { ok: true, breaks: specs };
}

interface FencedBlock {
  readonly info: string;
  readonly body: string;
}

interface SectionScan {
  /** Whether the markdown carries a `## Named breaks` heading. */
  readonly found: boolean;
  /** The fenced blocks inside that section, in document order. */
  readonly blocks: readonly FencedBlock[];
}

/**
 * Extract the `## Named breaks` section's fenced blocks. `null` means the
 * markdown is malformed (unterminated fence or a repeated heading); a scan
 * without a section reports `found: false` and no blocks.
 */
function extractSectionBlocks(markdown: string): SectionScan | null {
  const lines = markdown.split('\n');
  let inSection = false;
  let foundSection = false;
  const blocks: FencedBlock[] = [];
  let fenceMarker: string | null = null;
  let fenceInfo = '';
  let fenceLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (fenceMarker !== null) {
      const trimmed = line.trim();
      if (trimmed === fenceMarker) {
        if (inSection) {
          blocks.push({ info: fenceInfo, body: fenceLines.join('\n') });
        }
        fenceMarker = null;
        fenceInfo = '';
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }
    if (line.startsWith('```') || line.startsWith('~~~')) {
      const marker = line.slice(0, 3);
      const rest = line.slice(3).trim();
      // Opening fence info must not contain fence characters.
      if (rest.includes('`') || rest.includes('~')) {
        return null;
      }
      fenceMarker = marker;
      fenceInfo = rest;
      fenceLines = [];
      continue;
    }
    if (line.startsWith('## ')) {
      const heading = line.trimEnd();
      if (heading === '## Named breaks') {
        if (foundSection) {
          return null;
        }
        foundSection = true;
        inSection = true;
      } else if (inSection) {
        inSection = false;
      }
    } else if (line.startsWith('# ')) {
      inSection = false;
    }
  }
  if (fenceMarker !== null) {
    return null;
  }
  return { found: foundSection, blocks };
}

/**
 * Parse `## Named breaks` from untrusted markdown. Only an absent section
 * answers an empty list: a section that is present must hold exactly one
 * `named-breaks` block declaring at least one break, so an empty section is a
 * typed refusal like every other malformed or unsafe input. No refusal ever
 * echoes the input.
 */
export function parseNamedBreaks(markdown: unknown): NamedBreakParseResult {
  if (typeof markdown !== 'string') {
    return INVALID_INPUT;
  }
  if (markdown.length > NAMED_BREAK_MAX_TEXT_LENGTH) {
    return TOO_LARGE;
  }
  if (byteLength(markdown) > NAMED_BREAK_MAX_TEXT_LENGTH) {
    return TOO_LARGE;
  }
  const scan = extractSectionBlocks(markdown);
  if (scan === null) {
    return INVALID_SECTION;
  }
  if (!scan.found) {
    return EMPTY_BREAKS;
  }
  const namedBlocks = scan.blocks.filter((block) => block.info === 'named-breaks');
  if (namedBlocks.length !== 1) {
    return INVALID_SECTION;
  }
  return parseJsonArray(namedBlocks[0].body);
}

/** Whether `file` is an owned path or lies under an owned folder (`dir`, `dir/` or `dir/**`). */
function isCoveredBy(file: string, ownedPaths: readonly string[]): boolean {
  if (isUnsafePath(file)) {
    return false;
  }
  return ownedPaths.some((owned) => {
    if (typeof owned !== 'string') {
      return false;
    }
    const root = owned.replace(/\/(?:\*\*)?$/, '');
    return root.length > 0 && (file === root || file.startsWith(`${root}/`));
  });
}

/**
 * Check a spec against the owned paths and source text. `find` must occur
 * exactly once (overlapping occurrences count); `replace` is inserted literally
 * by position.
 */
export function checkNamedBreakAgainstSource(
  spec: NamedBreakSpec,
  ownedPaths: readonly string[],
  sourceText: string,
): NamedBreakSourceResult {
  if (
    typeof spec !== 'object' ||
    spec === null ||
    typeof spec.ownedFile !== 'string' ||
    typeof spec.find !== 'string' ||
    typeof spec.replace !== 'string'
  ) {
    return FILE_NOT_OWNED;
  }
  if (typeof sourceText !== 'string') {
    return FIND_NOT_FOUND;
  }
  if (!Array.isArray(ownedPaths) || !isCoveredBy(spec.ownedFile, ownedPaths)) {
    return FILE_NOT_OWNED;
  }
  if (spec.find.length === 0) {
    return FIND_NOT_FOUND;
  }
  const first = sourceText.indexOf(spec.find);
  if (first === -1) {
    return FIND_NOT_FOUND;
  }
  const second = sourceText.indexOf(spec.find, first + 1);
  if (second !== -1) {
    return FIND_AMBIGUOUS;
  }
  return {
    ok: true,
    sourceText:
      sourceText.slice(0, first) +
      spec.replace +
      sourceText.slice(first + spec.find.length),
  };
}

const VALID_STATUS: readonly string[] = ['pass', 'fail', 'error', 'timeout'];
const VALID_OUTCOME: readonly string[] = ['passed', 'failed', 'missing'];

function isObservation(value: unknown): value is NamedBreakRunObservation {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.status === 'string' &&
    VALID_STATUS.includes(record.status) &&
    typeof record.namedTestOutcome === 'string' &&
    VALID_OUTCOME.includes(record.namedTestOutcome) &&
    typeof record.otherTestsFailed === 'boolean'
  );
}

function judgeBefore(before: NamedBreakRunObservation): NamedBreakJudgement | null {
  if (before.namedTestOutcome === 'missing') {
    return NAMED_TEST_MISSING;
  }
  if (before.status === 'error') {
    return RUN_ERROR;
  }
  if (before.status === 'timeout') {
    return RUN_TIMEOUT;
  }
  if (
    before.status !== 'pass' ||
    before.namedTestOutcome !== 'passed' ||
    before.otherTestsFailed
  ) {
    return BASELINE_NOT_PASSED;
  }
  return null;
}

/**
 * Judge two runs of one named break. Only a clean baseline pass followed by a
 * failing run whose named test failed proves the break.
 */
export function judgeNamedBreak(
  before: NamedBreakRunObservation,
  after: NamedBreakRunObservation,
): NamedBreakJudgement {
  if (!isObservation(before)) {
    return BASELINE_NOT_PASSED;
  }
  const beforeFailure = judgeBefore(before);
  if (beforeFailure !== null) {
    return beforeFailure;
  }
  if (!isObservation(after)) {
    return RUN_ERROR;
  }
  if (after.namedTestOutcome === 'missing') {
    return NAMED_TEST_MISSING;
  }
  if (after.status === 'error') {
    return RUN_ERROR;
  }
  if (after.status === 'timeout') {
    return RUN_TIMEOUT;
  }
  if (after.namedTestOutcome === 'failed') {
    // A run that passed with a failed test contradicts itself.
    return after.status === 'fail' ? PROVES : RUN_ERROR;
  }
  // The named test passed in the mutated run.
  if (after.otherTestsFailed) {
    return OTHER_TEST_FAILED;
  }
  // A failed run without any failed test is a runner fault, not a test result.
  return after.status === 'pass' ? VACUOUS : RUN_ERROR;
}
