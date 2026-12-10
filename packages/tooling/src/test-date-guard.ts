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

function scanText(text: string, todayDay: number, lastDay: number): readonly RawFinding[] {
  const found: RawFinding[] = [];
  const templateDepths: number[] = [];
  let mode: ScanMode = 'code';
  let line = 1;
  let literal: string[] = [];
  let lineHasCode = false;
  let lineIsOk = false;
  let previousLineIsOkOnly = false;
  let fileSuppressed = false;
  let continued = false;

  const endLine = (): void => {
    const masked = literal.join('');
    if (masked.length > 0) {
      for (const match of masked.matchAll(DATE_PATTERN)) {
        const day = dayNumber(match[1] ?? '', match[2] ?? '', match[3] ?? '');
        if (day !== null && day > todayDay && day <= lastDay) {
          found.push({
            line,
            date: `${match[1]}-${match[2]}-${match[3]}`,
            suppressed: lineIsOk || previousLineIsOkOnly,
          });
        }
      }
    }
    previousLineIsOkOnly = lineIsOk && !lineHasCode;
    literal = [];
    lineHasCode = false;
    lineIsOk = false;
    line += 1;
  };

  const readComment = (body: string): void => {
    const trimmed = body.trimStart();
    if (trimmed.startsWith('date-ok-file:')) {
      if (trimmed.slice('date-ok-file:'.length).trim().length > 0) {
        fileSuppressed = true;
      }
    } else if (trimmed.startsWith('date-ok:')) {
      if (trimmed.slice('date-ok:'.length).trim().length > 0) {
        lineIsOk = true;
      }
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (isLineBreak(ch)) {
      if (ch === '\r' && text[i + 1] === '\n') {
        continue;
      }
      endLine();
      if ((mode === 'single' || mode === 'double') && !continued) {
        mode = 'code';
      }
      continued = false;
      continue;
    }
    if (mode === 'block') {
      if (ch === '*' && text[i + 1] === '/') {
        mode = 'code';
        i += 1;
      }
      continue;
    }
    if (mode === 'code') {
      const startsComment = ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*');
      if (!startsComment && ch.trim().length > 0) {
        lineHasCode = true;
      }
      if (ch === "'") {
        mode = 'single';
        literal.push(' ');
      } else if (ch === '"') {
        mode = 'double';
        literal.push(' ');
      } else if (ch === '`') {
        mode = 'template';
        literal.push(' ');
      } else if (ch === '/' && text[i + 1] === '/') {
        let end = i + 2;
        while (end < text.length && !isLineBreak(text[end] as string)) {
          end += 1;
        }
        readComment(text.slice(i + 2, end));
        i = end - 1;
      } else if (ch === '/' && text[i + 1] === '*') {
        mode = 'block';
        i += 1;
      } else if (templateDepths.length > 0) {
        const top = templateDepths.length - 1;
        if (ch === '{') {
          templateDepths[top] = (templateDepths[top] as number) + 1;
        } else if (ch === '}') {
          if (templateDepths[top] === 0) {
            templateDepths.pop();
            mode = 'template';
            literal.push(' ');
          } else {
            templateDepths[top] = (templateDepths[top] as number) - 1;
          }
        }
      }
      continue;
    }
    if (ch.trim().length > 0) {
      lineHasCode = true;
    }
    if (ch === '\\') {
      literal.push(' ');
      const next = text[i + 1];
      if (next !== undefined && isLineBreak(next)) {
        continued = true;
      } else {
        i += 1;
      }
      continue;
    }
    if (mode === 'single' && ch === "'") {
      mode = 'code';
      literal.push(' ');
    } else if (mode === 'double' && ch === '"') {
      mode = 'code';
      literal.push(' ');
    } else if (mode === 'template' && ch === '`') {
      mode = 'code';
      literal.push(' ');
    } else if (mode === 'template' && ch === '$' && text[i + 1] === '{') {
      templateDepths.push(0);
      mode = 'code';
      literal.push(' ');
      i += 1;
    } else {
      literal.push(ch);
    }
  }
  endLine();
  return fileSuppressed ? [] : found.filter((finding) => !finding.suppressed);
}

function refuse(code: Exclude<TimeBombRefusalCode, 'file-too-large'>): TimeBombResult {
  return { ok: false, code };
}

const lookupGetter = (Object.prototype as unknown as {
  readonly __lookupGetter__: (this: object, key: string) => unknown;
}).__lookupGetter__;

/** Recovery for an over-cap `text` at `files[index]`: reads only `path`, never `text`. */
function recoverTooLargePath(files: unknown, index: number, isProxy: IsProxy): TimeBombResult {
  let candidate: unknown;
  try {
    const slot = (files as readonly unknown[])[index];
    if (typeof slot !== 'object' || slot === null || Array.isArray(slot) || isProxy(slot)) {
      return refuse('snapshot-refused');
    }
    // `__lookupGetter__` reports an accessor without running it, so a getter on `path` is refused unrun.
    if (lookupGetter.call(slot, 'path') !== undefined) {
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
