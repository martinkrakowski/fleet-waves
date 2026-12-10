/**
 * Test-date guard: finds hard-coded calendar dates in source text that will
 * start to matter within the next `days` days (a time bomb for a test that
 * pins "a date in the future" as a literal).
 *
 * Pure module: no filesystem, subprocess, network, clock, randomness or
 * `console` use. The caller supplies today's date. The untrusted `files`
 * input is read ONCE through `snapshotPlainData` with the caller-supplied
 * positional `isProxy` detector; every later read uses the frozen snapshot.
 * Every failure is a typed refusal (never a throw) that never echoes file
 * text.
 *
 * Scanner: a single linear lexical pass over each file. Only the contents of
 * string and template literals are searched for `YYYY-MM-DD` dates, so a date
 * in a comment or in code is ignored. A date `D` is flagged only when it is a
 * real calendar date and `today < D <= today + days`. The scanner tracks
 * quotes, multiline template literals (including `${...}` nesting) and block
 * comments. Regular-expression literals are not detected: a `/` is an ordinary
 * character outside comments. Single and double quoted strings end at an
 * unescaped line break.
 *
 * Suppression, only through a real `//` line comment (never text inside a
 * string or template literal) with a non-empty reason:
 * - `// date-ok: <reason>` on the same line, or alone on the line directly
 *   above, suppresses the dates on that line.
 * - `// date-ok-file: <reason>` anywhere in the file suppresses the file.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

const MAX_TEXT_LENGTH = 2 * 1024 * 1024;
const MIN_DAYS = 0;
const MAX_DAYS = 3650;

/**
 * `maxDepth: 2` covers the array and its records; `maxKeys: 8` leaves room for
 * a closed `{ path, text }` record with a few extra keys to be reported as
 * `malformed-record` rather than refused by the snapshot.
 */
const FILES_SNAPSHOT_LIMITS: PlainDataLimits = {
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 4096,
  maxNodes: 16_384,
  maxStringLength: MAX_TEXT_LENGTH,
};

/**
 * Over-cap recovery design: `files[index]` holds `path` and an oversized `text`,
 * so the record itself is never traversed and `text` is never read. Only the
 * `path` property is read and re-wrapped as a one-key object, which the bounded
 * reader checks with these tight limits (a string of at most 4096 characters).
 */
const PATH_SNAPSHOT_LIMITS: PlainDataLimits = {
  maxDepth: 1,
  maxKeys: 1,
  maxArrayLength: 1,
  maxNodes: 2,
  maxStringLength: 4096,
};

const TEXT_PATH_PATTERN = /^\[(\d+)\]\.text$/;
const TODAY_ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_PATTERN = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;

const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export interface TimeBombFile {
  readonly path: string;
  readonly text: string;
}

export interface TimeBombFinding {
  readonly path: string;
  readonly line: number;
  readonly date: string;
}

export type TimeBombRefusalCode =
  | 'invalid-today-iso'
  | 'invalid-days'
  | 'snapshot-refused'
  | 'not-array'
  | 'prototype-polluting-key'
  | 'malformed-record'
  | 'file-too-large';

export type TimeBombResult =
  | { readonly ok: true; readonly findings: readonly TimeBombFinding[] }
  | { readonly ok: false; readonly code: Exclude<TimeBombRefusalCode, 'file-too-large'> }
  | { readonly ok: false; readonly code: 'file-too-large'; readonly path: string };

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Days since 1970-01-01 of a proleptic Gregorian date, or `null` when it is not a real date. */
function dayNumber(yearText: string, monthText: string, dayText: string): number | null {
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(shiftedYear / 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

type ScanMode = 'code' | 'single' | 'double' | 'template' | 'block';

interface RawFinding {
  readonly line: number;
  readonly date: string;
  readonly suppressed: boolean;
}

function isLineBreak(ch: string): boolean {
  return ch === '\n' || ch === '\r';
}

interface ScanState {
  readonly text: string;
  readonly todayDay: number;
  readonly lastDay: number;
  readonly found: RawFinding[];
  readonly templateDepths: number[];
  mode: ScanMode;
  line: number;
  literal: string[];
  lineHasCode: boolean;
  lineIsOk: boolean;
  previousLineIsOkOnly: boolean;
  fileSuppressed: boolean;
  continued: boolean;
}

function endLine(s: ScanState): void {
  const masked = s.literal.join('');
  if (masked.length > 0) {
    for (const match of masked.matchAll(DATE_PATTERN)) {
      const day = dayNumber(match[1] ?? '', match[2] ?? '', match[3] ?? '');
      if (day !== null && day > s.todayDay && day <= s.lastDay) {
        s.found.push({
          line: s.line,
          date: `${match[1]}-${match[2]}-${match[3]}`,
          suppressed: s.lineIsOk || s.previousLineIsOkOnly,
        });
      }
    }
  }
  s.previousLineIsOkOnly = s.lineIsOk && !s.lineHasCode;
  s.literal = [];
  s.lineHasCode = false;
  s.lineIsOk = false;
  s.line += 1;
}

function readComment(s: ScanState, body: string): void {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('date-ok-file:')) {
    if (trimmed.slice('date-ok-file:'.length).trim().length > 0) {
      s.fileSuppressed = true;
    }
  } else if (trimmed.startsWith('date-ok:')) {
    if (trimmed.slice('date-ok:'.length).trim().length > 0) {
      s.lineIsOk = true;
    }
  }
}

/** Handles a line break at `i`; returns the index to continue from (the loop adds one). */
function stepLineBreak(s: ScanState, i: number): void {
  const ch = s.text[i] as string;
  if (ch === '\r' && s.text[i + 1] === '\n') {
    return;
  }
  endLine(s);
  if ((s.mode === 'single' || s.mode === 'double') && !s.continued) {
    s.mode = 'code';
  }
  s.continued = false;
}

/** Block comment: returns the index of the last character consumed. */
function stepBlock(s: ScanState, i: number): number {
  if (s.text[i] === '*' && s.text[i + 1] === '/') {
    s.mode = 'code';
    return i + 1;
  }
  return i;
}

/** A `//` comment starting at `i`: returns the index of its last character. */
function stepLineComment(s: ScanState, i: number): number {
  let end = i + 2;
  while (end < s.text.length && !isLineBreak(s.text[end] as string)) {
    end += 1;
  }
  readComment(s, s.text.slice(i + 2, end));
  return end - 1;
}

/** Brace tracking inside a `${...}` substitution. */
function stepTemplateBrace(s: ScanState, ch: string): void {
  const top = s.templateDepths.length - 1;
  const depth = s.templateDepths[top] as number;
  if (ch === '{') {
    s.templateDepths[top] = depth + 1;
  } else if (ch === '}') {
    if (depth === 0) {
      s.templateDepths.pop();
      s.mode = 'template';
      s.literal.push(' ');
    } else {
      s.templateDepths[top] = depth - 1;
    }
  }
}

const OPENING_QUOTES: Readonly<Record<string, ScanMode>> = {
  "'": 'single',
  '"': 'double',
  '`': 'template',
};

/** Code state: returns the index of the last character consumed. */
function stepCode(s: ScanState, i: number): number {
  const ch = s.text[i] as string;
  const next = s.text[i + 1];
  const startsComment = ch === '/' && (next === '/' || next === '*');
  if (!startsComment && ch.trim().length > 0) {
    s.lineHasCode = true;
  }
  const opened = OPENING_QUOTES[ch];
  if (opened !== undefined) {
    s.mode = opened;
    s.literal.push(' ');
    return i;
  }
  if (ch === '/' && next === '/') {
    return stepLineComment(s, i);
  }
  if (ch === '/' && next === '*') {
    s.mode = 'block';
    return i + 1;
  }
  if (s.templateDepths.length > 0) {
    stepTemplateBrace(s, ch);
  }
  return i;
}

/** Whether `ch` closes the string mode `mode`. */
function closesString(mode: ScanMode, ch: string): boolean {
  return (
    (mode === 'single' && ch === "'") ||
    (mode === 'double' && ch === '"') ||
    (mode === 'template' && ch === '`')
  );
}

/** String or template state: returns the index of the last character consumed. */
function stepString(s: ScanState, i: number): number {
  const ch = s.text[i] as string;
  if (ch.trim().length > 0) {
    s.lineHasCode = true;
  }
  if (ch === '\\') {
    s.literal.push(' ');
    const next = s.text[i + 1];
    if (next !== undefined && isLineBreak(next)) {
      s.continued = true;
      return i;
    }
    return i + 1;
  }
  if (closesString(s.mode, ch)) {
    s.mode = 'code';
    s.literal.push(' ');
    return i;
  }
  if (s.mode === 'template' && ch === '$' && s.text[i + 1] === '{') {
    s.templateDepths.push(0);
    s.mode = 'code';
    s.literal.push(' ');
    return i + 1;
  }
  s.literal.push(ch);
  return i;
}

function scanText(text: string, todayDay: number, lastDay: number): readonly RawFinding[] {
  const s: ScanState = {
    text,
    todayDay,
    lastDay,
    found: [],
    templateDepths: [],
    mode: 'code',
    line: 1,
    literal: [],
    lineHasCode: false,
    lineIsOk: false,
    previousLineIsOkOnly: false,
    fileSuppressed: false,
    continued: false,
  };
  for (let i = 0; i < text.length; i += 1) {
    if (isLineBreak(text[i] as string)) {
      stepLineBreak(s, i);
    } else if (s.mode === 'block') {
      i = stepBlock(s, i);
    } else if (s.mode === 'code') {
      i = stepCode(s, i);
    } else {
      i = stepString(s, i);
    }
  }
  endLine(s);
  return s.fileSuppressed ? [] : s.found.filter((finding) => !finding.suppressed);
}

function refuse(code: Exclude<TimeBombRefusalCode, 'file-too-large'>): TimeBombResult {
  return { ok: false, code };
}

const lookupGetter = (Object.prototype as unknown as {
  readonly __lookupGetter__: (this: object, key: string) => unknown;
}).__lookupGetter__;

/**
 * Reports whether `slot` has an accessor on `key` without running it. Always
 * called through `Object.prototype.__lookupGetter__.call`, never as a method of
 * the slot, which a null-prototype or hostile object can lack or override.
 */
function hasAccessor(slot: object, key: string): boolean {
  return lookupGetter.call(slot, key) !== undefined;
}

/** Recovery for an over-cap `text` at `files[index]`: reads only `path`, never `text`. */
function recoverTooLargePath(files: unknown, index: number, isProxy: IsProxy): TimeBombResult {
  let candidate: unknown;
  try {
    const slot = (files as readonly unknown[])[index];
    if (typeof slot !== 'object' || slot === null || Array.isArray(slot) || isProxy(slot)) {
      return refuse('snapshot-refused');
    }
    // `__lookupGetter__` reports an accessor without running it, so a getter on `path` is refused unrun.
    if (hasAccessor(slot, 'path')) {
      return refuse('snapshot-refused');
    }
    candidate = (slot as { readonly path?: unknown }).path;
  } catch {
    return refuse('snapshot-refused');
  }
  const snap = snapshotPlainData({ path: candidate }, isProxy, PATH_SNAPSHOT_LIMITS);
  const value = snap.ok ? (snap.value as { readonly path?: unknown }).path : undefined;
  return typeof value === 'string'
    ? { ok: false, code: 'file-too-large', path: value }
    : refuse('snapshot-refused');
}

export function findTimeBombDates(
  files: readonly TimeBombFile[],
  todayIso: string,
  days: number,
  isProxy: IsProxy,
): TimeBombResult {
  const todayMatch = typeof todayIso === 'string' ? TODAY_ISO_PATTERN.exec(todayIso) : null;
  const todayDay = todayMatch === null
    ? null
    : dayNumber(todayMatch[1] ?? '', todayMatch[2] ?? '', todayMatch[3] ?? '');
  if (todayDay === null) {
    return refuse('invalid-today-iso');
  }
  if (typeof days !== 'number' || !Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
    return refuse('invalid-days');
  }
  if (typeof files !== 'object' || files === null) {
    return refuse('not-array');
  }

  const snapshot = snapshotPlainData(files, isProxy, FILES_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    if (snapshot.path === null && (snapshot.reason === 'unsupported-type' || snapshot.reason === 'not-plain')) {
      return refuse('not-array');
    }
    if (snapshot.reason === 'too-long' && snapshot.path !== null) {
      const match = TEXT_PATH_PATTERN.exec(snapshot.path);
      if (match !== null) {
        return recoverTooLargePath(files, Number(match[1]), isProxy);
      }
    }
    return refuse('snapshot-refused');
  }
  const list = snapshot.value;
  if (!Array.isArray(list)) {
    return refuse('not-array');
  }

  const records: TimeBombFile[] = [];
  for (const element of list as unknown[]) {
    if (typeof element !== 'object' || element === null || Array.isArray(element)) {
      return refuse('malformed-record');
    }
    const keys = Object.keys(element);
    if (keys.some((key) => PROTOTYPE_POLLUTING_KEYS.has(key))) {
      return refuse('prototype-polluting-key');
    }
    const record = element as Record<string, unknown>;
    if (keys.length !== 2 || !keys.includes('path') || !keys.includes('text')) {
      return refuse('malformed-record');
    }
    const { path, text } = record;
    if (typeof path !== 'string' || typeof text !== 'string') {
      return refuse('malformed-record');
    }
    if (text.length > MAX_TEXT_LENGTH) {
      return { ok: false, code: 'file-too-large', path };
    }
    records.push({ path, text });
  }

  const lastDay = todayDay + days;
  const findings: TimeBombFinding[] = [];
  for (const record of records) {
    for (const raw of scanText(record.text, todayDay, lastDay)) {
      findings.push({ path: record.path, line: raw.line, date: raw.date });
    }
  }
  return { ok: true, findings };
}
