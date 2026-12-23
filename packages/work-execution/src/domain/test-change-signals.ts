/**
 * A pure report of the places in a diff where test strength may have changed: assertions, matchers, skips, timeouts,
 * concurrency, loop bounds, and names a guard looks for that are reached other than by a direct call. It reads line
 * text only, it never parses, so a signal is a place to look at and not a verdict. Nothing calls it yet.
 *
 * The argument is read exactly once, through `snapshotPlainData`; every later read is of that frozen snapshot. Cost:
 * linear in the total text, bounded up front by the limits below, plus the sort of the signals. Every refusal is the
 * fixed result `{ ok: false, reason: 'invalid-input' }`; no value of the argument is echoed, and a signal never
 * carries line text.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

export const TEST_CHANGE_MAX_FILES = 512;
export const TEST_CHANGE_MAX_LINES = 10_000;
export const TEST_CHANGE_MAX_LINE_LENGTH = 4096;
export const TEST_CHANGE_MAX_GUARDED_NAMES = 64;
export const TEST_CHANGE_MAX_PATH_LENGTH = 512;

export type TestChangeRule =
  | 'assertion-removed'
  | 'concurrency-reduced'
  | 'guarded-call-indirect'
  | 'iterations-reduced'
  | 'matcher-weakened'
  | 'test-deleted'
  | 'test-skipped'
  | 'timeout-raised';

export interface TestChangeSignal {
  readonly path: string;
  readonly line: number;
  readonly rule: TestChangeRule;
}

export type TestChangeResult =
  | { readonly ok: true; readonly signals: readonly TestChangeSignal[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

// Envelope, files, file, list, entry. The nodes are the envelope and its two lists, the guarded names, five per file
// (itself, path, status and two lists) and three per line (itself, number and text).
const SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 4,
  maxArrayLength: TEST_CHANGE_MAX_LINES,
  maxNodes: 3 + TEST_CHANGE_MAX_GUARDED_NAMES + 5 * TEST_CHANGE_MAX_FILES + 3 * TEST_CHANGE_MAX_LINES,
  maxStringLength: TEST_CHANGE_MAX_LINE_LENGTH,
});

const INVALID: TestChangeResult = Object.freeze({ ok: false, reason: 'invalid-input' });

const STATUSES: ReadonlySet<unknown> = new Set(['added', 'modified', 'deleted', 'renamed']);
const GUARDED_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

interface ChangedLine {
  readonly line: number;
  readonly text: string;
}

interface ChangedFile {
  readonly path: string;
  readonly deleted: boolean;
  readonly removed: readonly ChangedLine[];
  readonly added: readonly ChangedLine[];
}

function asExactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const own = Object.keys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Every item of a list of at most `cap` items through `read`, or null when it is no such list or an item is refused. */
function readList<T>(value: unknown, cap: number, read: (item: unknown) => T | null): readonly T[] | null {
  if (!Array.isArray(value) || value.length > cap) {
    return null;
  }
  const out: T[] = [];
  for (const raw of value as readonly unknown[]) {
    const item = read(raw);
    if (item === null) {
      return null;
    }
    out.push(item);
  }
  return out;
}

function readGuardedName(value: unknown): string | null {
  return typeof value === 'string' && GUARDED_NAME.test(value) ? value : null;
}

function readPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > TEST_CHANGE_MAX_PATH_LENGTH) {
    return null;
  }
  return value.startsWith('/') || value.split('/').includes('..') ? null : value;
}

function readLine(value: unknown): ChangedLine | null {
  const record = asExactRecord(value, ['line', 'text']);
  if (record === null) {
    return null;
  }
  const { line, text } = record;
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1 || typeof text !== 'string') {
    return null;
  }
  return { line, text };
}

function readFile(value: unknown): ChangedFile | null {
  const record = asExactRecord(value, ['path', 'status', 'removed', 'added']);
  if (record === null || !STATUSES.has(record.status)) {
    return null;
  }
  const path = readPath(record.path);
  const removed = readList(record.removed, TEST_CHANGE_MAX_LINES, readLine);
  const added = readList(record.added, TEST_CHANGE_MAX_LINES, readLine);
  if (path === null || removed === null || added === null) {
    return null;
  }
  return { path, deleted: record.status === 'deleted', removed, added };
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_NAME = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_DIRECTORY = /(?:^|\/)(?:__tests__|tests)\//;

/** The `TEST_FILE` pattern of `scripts/check-matcherless-expect.mjs`, in parts so that no part can backtrack. */
function isTestFile(path: string): boolean {
  if (TEST_NAME.test(path)) {
    return true;
  }
  const directory = TEST_DIRECTORY.exec(path);
  const extension = SOURCE_FILE.exec(path);
  // At least one character stands between the directory and the extension.
  return directory !== null && extension !== null && extension.index > directory.index + directory[0].length;
}

type LineTest = (text: string) => boolean;

function holdsAny(needles: readonly string[]): LineTest {
  return (text) => needles.some((needle) => text.includes(needle));
}

const holdsAssertion = holdsAny(['expect(', 'assert']);
const holdsExactMatcher = holdsAny(['.toBe(', '.toEqual(', '.toStrictEqual(', '.toThrow(']);
const holdsWeakMatcher = holdsAny(['.toBeTruthy(', '.toBeDefined(', '.toBeFalsy(', 'expect.anything(']);
const holdsSkipMember = holdsAny(['.skip(', '.skipIf(', '.todo(', '.only(']);
const LOOP = 'for (';
const holdsLoop = holdsAny([LOOP]);

// The boundary keeps `exit(` out.
const SKIPPED_TEST = /\bxit\(/;
const CONCURRENCY = /Promise\.(?:all|allSettled|race)\(|\.concurrent/g;
const TIMEOUT = /\b(?:timeout|testTimeout|hookTimeout)\b["']?\s*[:=]\s*(\d[\d_]*)/g;
const LOOP_BOUND = /<\s*(\d[\d_]*)/g;

function linesWhere(lines: readonly ChangedLine[], test: LineTest): number[] {
  return lines.filter(({ text }) => test(text)).map(({ line }) => line);
}

/** The largest number `pattern` captures in `text`, or null when it captures none. */
function largestIn(text: string, pattern: RegExp): number | null {
  let largest: number | null = null;
  for (const match of text.matchAll(pattern)) {
    const value = Number((match[1] ?? '').replaceAll('_', ''));
    largest = largest === null ? value : Math.max(largest, value);
  }
  return largest;
}

function largestOf(lines: readonly ChangedLine[], pattern: RegExp): number | null {
  const found = lines.map(({ text }) => largestIn(text, pattern)).filter((value) => value !== null);
  return found.length === 0 ? null : found.reduce((left, right) => Math.max(left, right), 0);
}

/** The index of the `close` that ends the pair opened just before `from`, or the end of the text when none does. */
function closingIndex(text: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (let index = from; index < text.length; index += 1) {
    if (text[index] === open) {
      depth += 1;
    } else if (text[index] === close) {
      depth -= 1;
    }
    if (depth === 0) {
      return index;
    }
  }
  return text.length;
}

/** The text inside each pair that `opener` opens; the search goes on after each pair, so the text is read once. */
function enclosedParts(text: string, opener: string, close: string): readonly string[] {
  const parts: string[] = [];
  let start = text.indexOf(opener);
  while (start !== -1) {
    const from = start + opener.length;
    const end = closingIndex(text, from, opener.slice(-1), close);
    parts.push(text.slice(from, end));
    start = text.indexOf(opener, end);
  }
  return parts;
}

function assertionRemoved(file: ChangedFile): number[] {
  const removed = linesWhere(file.removed, holdsAssertion);
  const added = linesWhere(file.added, holdsAssertion);
  return !file.deleted && removed.length > added.length ? removed.slice(0, 1) : [];
}

function matcherWeakened(file: ChangedFile): number[] {
  return file.removed.some(({ text }) => holdsExactMatcher(text)) ? linesWhere(file.added, holdsWeakMatcher) : [];
}

function testSkipped(file: ChangedFile): number[] {
  return linesWhere(file.added, (text) => holdsSkipMember(text) || SKIPPED_TEST.test(text));
}

function timeoutRaised(file: ChangedFile): number[] {
  const before = largestOf(file.removed, TIMEOUT);
  return linesWhere(file.added, (text) => {
    const value = largestIn(text, TIMEOUT);
    return value !== null && (before === null || value > before);
  });
}

function countConcurrency(text: string): number {
  return Array.from(text.matchAll(CONCURRENCY)).length;
}

function concurrencyReduced(file: ChangedFile): number[] {
  const total = (lines: readonly ChangedLine[]): number =>
    lines.reduce((sum, { text }) => sum + countConcurrency(text), 0);
  if (total(file.removed) <= total(file.added)) {
    return [];
  }
  return linesWhere(file.removed, (text) => countConcurrency(text) > 0).slice(0, 1);
}

function iterationsReduced(file: ChangedFile): number[] {
  const headers = (lines: readonly ChangedLine[]): readonly ChangedLine[] =>
    lines.flatMap(({ line, text }) => enclosedParts(text, LOOP, ')').map((part) => ({ line, text: part })));
  const before = largestOf(headers(file.removed), LOOP_BOUND);
  const after = largestOf(headers(file.added), LOOP_BOUND);
  return before !== null && after !== null && before > after ? linesWhere(file.added, holdsLoop).slice(0, 1) : [];
}

const DESTRUCTURING = 'const {';
const IDENTIFIER = /[\w$]+/g;
const STRING_KEY = /\['([\w$]+)'\]|\["([\w$]+)"\]/g;
// An assigned member chain, and the parenthesis when it is called. A comparison is not an assignment.
const ASSIGNED_CHAIN = /(?<![=!<>])=\s*([\w$#.?!]+)(\s*\()?/g;

function isDestructured(text: string, guarded: ReadonlySet<string>): boolean {
  return enclosedParts(text, DESTRUCTURING, '}').some((part) =>
    (part.match(IDENTIFIER) ?? []).some((name) => guarded.has(name)));
}

function isReachedByKey(text: string, guarded: ReadonlySet<string>): boolean {
  return Array.from(text.matchAll(STRING_KEY)).some((match) => guarded.has(match[1] ?? match[2] ?? ''));
}

function isAssigned(text: string, guarded: ReadonlySet<string>): boolean {
  return Array.from(text.matchAll(ASSIGNED_CHAIN)).some((match) => {
    const members = (match[1] ?? '').split(/[.?!]+/).filter((name) => name !== '').slice(1);
    const notCalled = match[2] === undefined ? members : members.slice(0, -1);
    return notCalled.some((name) => guarded.has(name));
  });
}

function guardedCallIndirect(file: ChangedFile, guarded: ReadonlySet<string>): number[] {
  return linesWhere(
    file.added,
    (text) => isDestructured(text, guarded) || isReachedByKey(text, guarded) || isAssigned(text, guarded),
  );
}

const TEST_RULES: readonly (readonly [TestChangeRule, (file: ChangedFile) => number[]])[] = [
  ['test-deleted', (file) => (file.deleted ? [1] : [])],
  ['assertion-removed', assertionRemoved],
  ['matcher-weakened', matcherWeakened],
  ['test-skipped', testSkipped],
  ['timeout-raised', timeoutRaised],
  ['concurrency-reduced', concurrencyReduced],
  ['iterations-reduced', iterationsReduced],
];

function signalsOf(file: ChangedFile, guarded: ReadonlySet<string>): TestChangeSignal[] {
  if (!SOURCE_FILE.test(file.path)) {
    return [];
  }
  const at = (rule: TestChangeRule, lines: readonly number[]): TestChangeSignal[] =>
    lines.map((line) => Object.freeze({ path: file.path, line, rule }));
  const testSignals = isTestFile(file.path) ? TEST_RULES.flatMap(([rule, find]) => at(rule, find(file))) : [];
  return [...testSignals, ...at('guarded-call-indirect', guardedCallIndirect(file, guarded))];
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * The signals of `input`, sorted by path, then line, then rule; a change that touches no rule has none. A malformed,
 * hostile or over-limit argument is refused with `invalid-input`, never a throw.
 *
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the domain may not import
 * it); a value that is not a function, or a detector that throws, is a refusal too.
 */
export function detectTestChangeSignals(input: unknown, isProxy: IsProxy): TestChangeResult {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  const envelope = snapshot.ok ? asExactRecord(snapshot.value, ['files', 'guardedNames']) : null;
  if (envelope === null) {
    return INVALID;
  }
  const files = readList(envelope.files, TEST_CHANGE_MAX_FILES, readFile);
  const guardedNames = readList(envelope.guardedNames, TEST_CHANGE_MAX_GUARDED_NAMES, readGuardedName);
  if (files === null || guardedNames === null) {
    return INVALID;
  }
  if (files.reduce((sum, file) => sum + file.removed.length + file.added.length, 0) > TEST_CHANGE_MAX_LINES) {
    return INVALID;
  }
  const guarded = new Set(guardedNames);
  const signals = files.flatMap((file) => signalsOf(file, guarded));
  signals.sort((left, right) =>
    compareText(left.path, right.path) || left.line - right.line || compareText(left.rule, right.rule));
  return Object.freeze({ ok: true, signals: Object.freeze(signals) });
}
