/**
 * Checks the paths, line references and citations of a brief against the supplied facts of a pinned tree. Pure: no
 * I/O, no git, never throws, never mutates its input. The check input is read once, through `snapshotPlainData`, with
 * an injected proxy detector; every later read is of that snapshot. No input text is echoed in a verdict.
 *
 * Cost: one bounded snapshot of the two texts and at most `MAX_PATHS` entries, one scan of the texts, then one
 * backward scan of a cited blob per distinct citation.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

const MAX_TEXT_LENGTH = 65_536;
const MAX_ENTRY_TEXT_LENGTH = 1024 * 1024;
const MAX_PATHS = 64;
const ENTRY_KINDS = ['blob', 'tree', 'absent', 'unreadable', 'oversized'] as const;

export type BriefTreeEntryKind = (typeof ENTRY_KINDS)[number];

export interface BriefTreeEntry {
  readonly path: string;
  readonly kind: BriefTreeEntryKind;
  readonly text: string;
}

export interface BriefTreeInput {
  readonly dispatch: string;
  readonly notes: string;
  readonly entries: readonly BriefTreeEntry[];
}

export type BriefTreeWarning = 'citation-outside-range';

export interface BriefTreeVerdict {
  readonly verdict: 'ready' | 'stale-facts' | 'format' | 'unknown';
  readonly reason:
    | 'checked'
    | 'citation-outside-range'
    | 'files-not-owned'
    | 'path-absent'
    | 'line-past-end'
    | 'tree-unreadable'
    | 'invalid-input';
  readonly warnings: readonly BriefTreeWarning[];
}

export type BriefTreePaths =
  | { readonly ok: true; readonly paths: readonly string[] }
  | ({ readonly ok: false } & BriefTreeVerdict);

const SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: MAX_PATHS,
  maxNodes: 512,
  maxStringLength: MAX_ENTRY_TEXT_LENGTH,
});

function result(
  verdict: BriefTreeVerdict['verdict'],
  reason: BriefTreeVerdict['reason'],
  warnings: readonly BriefTreeWarning[] = [],
): BriefTreeVerdict {
  return Object.freeze({ verdict, reason, warnings: Object.freeze([...warnings]) });
}

const INVALID = result('unknown', 'invalid-input');
const FILES_NOT_OWNED = result('format', 'files-not-owned');
const UNREADABLE = result('unknown', 'tree-unreadable');
const PATH_ABSENT = result('stale-facts', 'path-absent');
const PAST_END = result('stale-facts', 'line-past-end');
const CHECKED = result('ready', 'checked');
const OUTSIDE = result('ready', 'citation-outside-range', ['citation-outside-range']);

// ---------------------------------------------------------------- text parsing

const FILES_HEADING = /^(?:files|touch only|owned|owned paths)$/i;
const READ_FIRST_HEADING = /^(?:read[- ]first|reading list)\b/i;
const PATH_CHARS = /^[A-Za-z0-9_.@\-/[\]]+$/;
const KNOWN_EXTENSION = /\.(?:ts|tsx|js|mjs|cjs|json|md|yaml|yml|sh|txt|toml|py|css|html|lock)$/;
/** A maximal run of path characters with its optional `:N` or `:N-M` suffix. */
const TOKEN = /([A-Za-z0-9_.@\-/[\]]+)(?::(\d+)(?:\s?[-–]\s?(\d+))?)?/g;
const BACKTICKED = /`([^`]*)`/g;
/** A path then `line N` or `lines N-M`, inside or outside backticks. The separator is bounded. */
const PATH_THEN_LINES =
  /(?<![A-Za-z0-9_.@\-/[\]])([A-Za-z0-9_.@\-/[\]]+)[`\s,:(]{0,8}\blines?\s+(\d+)(?:\s*[-–]\s*(\d+))?/g;
const LINES_PHRASE = /\blines?\s+\d+/g;
/** What may follow the path inside one backticked span. */
const SPAN_RANGE = /^(?:\( ?)?lines? \d+(?: ?[-–] ?\d+)? ?\)?$/;
const SYMBOL = /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/;
const FILLER = new Set(['the', 'for', 'of', 'how', 'see', 'current', 'existing', 'exported', 'type', 'function', 'const']);
/** A fence marker captured at its opening; a backtick fence takes no backtick after it. */
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;

interface LineRef {
  readonly path: string;
  readonly from: number;
  readonly to: number;
  /** Offset in its line just past the range. */
  readonly end: number;
}

interface Citation {
  readonly path: string;
  readonly from: number;
  readonly to: number;
  readonly symbol: string;
}

interface OwnedPaths {
  readonly owned: readonly string[];
  readonly hasUnownedFile: boolean;
}

interface Parsed extends OwnedPaths {
  readonly readFirst: readonly string[];
  readonly added: ReadonlySet<string>;
  readonly refs: readonly LineRef[];
  readonly citations: readonly Citation[];
}

/** The lines outside fences; a block closes only on a marker of the same character and at least as long. */
function unfencedLines(text: string): readonly string[] {
  const kept: string[] = [];
  let fence = '';
  for (const line of text.split('\n')) {
    if (fence === '') {
      fence = FENCE_OPEN.exec(line)?.[1] ?? '';
      if (fence === '') kept.push(line);
    } else if (FENCE_CLOSE.exec(line)?.[1]?.startsWith(fence) === true) {
      fence = '';
    }
  }
  return kept;
}

function headingOf(line: string): { readonly level: number; readonly title: string } | null {
  const marks = /^#{1,6}(?=\s)/.exec(line);
  if (marks === null) {
    return null;
  }
  const level = marks[0].length;
  const title = line.slice(level).trim();
  return { level, title: title.endsWith(':') ? title.slice(0, -1).trim() : title };
}

/** The lines under each heading that matches, up to the next heading of the same or a higher level. */
function sectionLines(lines: readonly string[], wanted: RegExp): readonly string[] {
  const kept: string[] = [];
  let open = 0;
  for (const line of lines) {
    const heading = headingOf(line);
    if (heading === null) {
      if (open > 0) kept.push(line);
    } else if (wanted.test(heading.title)) {
      open = heading.level;
    } else if (heading.level <= open) {
      open = 0;
    }
  }
  return kept;
}

/**
 * A token without a leading `./` or a trailing `/`, or null when what is left cannot name a repository path: empty,
 * other characters, a leading `/`, any `..`, or an empty or `.` segment.
 */
function cleanPath(raw: string): string | null {
  let path = raw.startsWith('./') ? raw.slice(2) : raw;
  if (path.endsWith('/')) path = path.slice(0, -1);
  if (!PATH_CHARS.test(path) || path.includes('..')) {
    return null;
  }
  return path.split('/').some((segment) => segment === '' || segment === '.') ? null : path;
}

/** The repository path a token names, when it looks like one: it has a `/` or a common file extension. */
function repoPath(raw: string): string | null {
  return raw.includes('/') || KNOWN_EXTENSION.test(raw) ? cleanPath(raw) : null;
}

/** The path named by one backticked span, without its line suffix, or null. */
function spanPath(content: string): string | null {
  const [head = '', ...rest] = content.trim().split(/\s+/);
  const tail = rest.join(' ');
  if (tail.length > 0 && !SPAN_RANGE.test(tail) && !/^[-–] ?\d+$/.test(tail)) {
    return null;
  }
  const bare = head.replace(/[,:]$/, '').replace(/:\d+(?:[-–]\d*)?$/, '');
  return repoPath(bare);
}

function backtickedPaths(line: string): readonly string[] {
  return [...line.matchAll(BACKTICKED)].map((match) => spanPath(match[1] ?? '')).filter((path) => path !== null);
}

function ownedLine(notes: readonly string[]): readonly string[] | null {
  const line = notes.find((candidate) => candidate.startsWith('OWNED:'));
  if (line === undefined) {
    return null;
  }
  return line
    .slice('OWNED:'.length)
    .split(',')
    .map((item) => cleanPath(item.replaceAll('`', '').trim()))
    .filter((item) => item !== null);
}

function makeRef(path: string, first: string, last: string | undefined, end: number): LineRef {
  const from = Number(first);
  return { path, from, to: last === undefined ? from : Number(last), end };
}

function lineRefs(line: string): readonly LineRef[] {
  const refs: LineRef[] = [];
  for (const match of line.matchAll(TOKEN)) {
    const [whole, token = '', first, last] = match;
    const path = repoPath(token);
    if (first !== undefined && path !== null) {
      refs.push(makeRef(path, first, last, match.index + whole.length));
    }
  }
  for (const match of line.matchAll(PATH_THEN_LINES)) {
    const path = repoPath(match[1] ?? '');
    if (path !== null) {
      refs.push(makeRef(path, match[2] ?? '0', match[3], match.index + match[0].length));
    }
  }
  return refs;
}

/** The paths a line marks as new: each backticked path directly followed by `(new)`. */
function markedNewPaths(line: string): readonly string[] {
  return [...line.matchAll(BACKTICKED)]
    .filter((span) => line.slice(span.index + span[0].length).trimStart().startsWith('(new)'))
    .map((span) => spanPath(span[1] ?? ''))
    .filter((path) => path !== null);
}

/** True when only punctuation and filler words lie between the range and the symbol. */
function isFillerOnly(between: string): boolean {
  return (between.match(/[\p{L}\p{N}_$]+/gu) ?? []).every((word) => FILLER.has(word));
}

function isSymbol(value: string): boolean {
  return SYMBOL.test(value) && /[A-Z_]/.test(value);
}

/** The citation of a line with one repo path, one line range and then exactly one backticked symbol. */
function citationOf(line: string, refs: readonly LineRef[]): Citation | null {
  const [ref] = refs;
  const paths = [...line.matchAll(TOKEN)].filter((match) => repoPath(match[1] ?? '') !== null);
  const phrases = line.match(LINES_PHRASE)?.length ?? 0;
  const colonRanges = paths.filter((match) => match[2] !== undefined).length;
  if (ref === undefined || refs.length !== 1 || paths.length !== 1 || phrases + colonRanges !== 1) {
    return null;
  }
  const symbols = [...line.matchAll(BACKTICKED)].filter((span) => span.index >= ref.end && isSymbol(span[1] ?? ''));
  const [symbol] = symbols;
  if (symbol === undefined || symbols.length !== 1) {
    return null;
  }
  const between = line.slice(ref.end, symbol.index).replaceAll('`', '');
  return isFillerOnly(between) ? { path: ref.path, from: ref.from, to: ref.to, symbol: symbol[1] ?? '' } : null;
}

function readOwned(dispatch: readonly string[], notes: readonly string[]): OwnedPaths {
  const files = sectionLines(dispatch, FILES_HEADING).flatMap(backtickedPaths);
  const listed = ownedLine(notes);
  if (listed === null) {
    return { owned: files, hasUnownedFile: false };
  }
  const allowed = new Set(listed);
  return { owned: listed, hasUnownedFile: files.some((path) => !allowed.has(path)) };
}

function parseTexts(dispatchText: string, notesText: string): Parsed {
  const dispatch = unfencedLines(dispatchText);
  const notes = unfencedLines(notesText);
  const added = sectionLines(dispatch, FILES_HEADING).flatMap(markedNewPaths);
  const refs: LineRef[] = [];
  const citations: Citation[] = [];
  for (const line of [...dispatch, ...notes]) {
    const found = lineRefs(line);
    refs.push(...found);
    const citation = citationOf(line, found);
    if (citation !== null) citations.push(citation);
  }
  return {
    ...readOwned(dispatch, notes),
    readFirst: sectionLines(dispatch, READ_FIRST_HEADING).flatMap(backtickedPaths),
    added: new Set(added),
    refs,
    citations,
  };
}

/** The parent directory; empty for a path at the root, which is always a tree. */
function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

/** Every path the checker may look up, or null when there are more than `MAX_PATHS`. */
function neededPaths(parsed: Parsed): readonly string[] | null {
  const parents = parsed.owned.filter((path) => !parsed.added.has(path)).map(parentOf);
  const all = [...parsed.owned, ...parsed.readFirst, ...parsed.refs.map((ref) => ref.path), ...parents];
  const distinct = [...new Set(all.filter((path) => path.length > 0))];
  return distinct.length > MAX_PATHS ? null : distinct;
}

function isBoundedText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH;
}

/** The paths to read for the two texts, or the verdict when the texts themselves are not usable. */
export function briefTreePaths(dispatch: unknown, notes: unknown): BriefTreePaths {
  if (!isBoundedText(dispatch) || !isBoundedText(notes)) {
    return Object.freeze({ ok: false, ...INVALID });
  }
  const parsed = parseTexts(dispatch, notes);
  const paths = neededPaths(parsed);
  if (paths === null) {
    return Object.freeze({ ok: false, ...INVALID });
  }
  return parsed.hasUnownedFile
    ? Object.freeze({ ok: false, ...FILES_NOT_OWNED })
    : Object.freeze({ ok: true, paths: Object.freeze(paths) });
}

/** The paths the brief owns, as the tree check reads them; empty for texts it would not read. */
export function briefOwnedPaths(dispatch: unknown, notes: unknown): readonly string[] {
  return isBoundedText(dispatch) && isBoundedText(notes) ? Object.freeze([...parseTexts(dispatch, notes).owned]) : [];
}

// ---------------------------------------------------------------- input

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

function readEntry(value: unknown): BriefTreeEntry | null {
  const record = asExactRecord(value, ['path', 'kind', 'text']);
  if (record === null) {
    return null;
  }
  const { path, kind, text } = record;
  const known = (ENTRY_KINDS as readonly unknown[]).includes(kind);
  if (typeof path !== 'string' || typeof text !== 'string' || !known) {
    return null;
  }
  return { path, kind: kind as BriefTreeEntryKind, text };
}

function readEntries(value: unknown): ReadonlyMap<string, BriefTreeEntry> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const entries = new Map<string, BriefTreeEntry>();
  for (const item of value) {
    const entry = readEntry(item);
    if (entry === null || entries.has(entry.path)) {
      return null;
    }
    entries.set(entry.path, entry);
  }
  return entries;
}

interface CheckInput {
  readonly dispatch: string;
  readonly notes: string;
  readonly entries: ReadonlyMap<string, BriefTreeEntry>;
}

function readInput(input: unknown, isProxy: IsProxy | undefined): CheckInput | null {
  if (typeof isProxy !== 'function') {
    return null;
  }
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  const record = snapshot.ok ? asExactRecord(snapshot.value, ['dispatch', 'notes', 'entries']) : null;
  if (record === null) {
    return null;
  }
  const { dispatch, notes } = record;
  const entries = readEntries(record.entries);
  if (!isBoundedText(dispatch) || !isBoundedText(notes) || entries === null) {
    return null;
  }
  return { dispatch, notes, entries };
}

// ---------------------------------------------------------------- tree facts

type Entries = ReadonlyMap<string, BriefTreeEntry>;

function isUnreadable(entry: BriefTreeEntry | undefined): boolean {
  return entry === undefined || entry.kind === 'unreadable' || entry.kind === 'oversized';
}

function isAbsent(entries: Entries, path: string): boolean {
  return entries.get(path)?.kind === 'absent';
}

/** True when a path the verdict depends on has no usable entry. */
function hasUnreadable(parsed: Parsed, entries: Entries): boolean {
  const direct = [...parsed.owned, ...parsed.readFirst, ...parsed.refs.map((ref) => ref.path)];
  const parents = parsed.owned
    .filter((path) => !parsed.added.has(path) && isAbsent(entries, path))
    .map(parentOf)
    .filter((path) => path.length > 0);
  return [...direct, ...parents].some((path) => isUnreadable(entries.get(path)));
}

/** For an owned path only: not there yet, inside a directory that is. */
function isCreatable(entries: Entries, path: string): boolean {
  const parent = parentOf(path);
  return parent.length === 0 || entries.get(parent)?.kind === 'tree';
}

function hasAbsentPath(parsed: Parsed, entries: Entries): boolean {
  const missing = (path: string): boolean => !parsed.added.has(path) && isAbsent(entries, path);
  if (parsed.readFirst.some(missing) || parsed.refs.some((ref) => missing(ref.path))) {
    return true;
  }
  return parsed.owned.some((path) => missing(path) && !isCreatable(entries, path));
}

/** The number of records awk reads: a final partial line counts, a trailing newline adds none. */
function awkLineCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

function hasLinePastEnd(parsed: Parsed, entries: Entries): boolean {
  return parsed.refs.some((ref) => {
    const entry = entries.get(ref.path);
    if (parsed.added.has(ref.path) || entry === undefined || entry.kind === 'absent') {
      return false;
    }
    const count = entry.kind === 'blob' ? awkLineCount(entry.text) : 0;
    return Math.max(ref.from, ref.to) > count;
  });
}

// ---------------------------------------------------------------- citations

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Blank lines and a closing-then-opening line such as `}) {` never end a block. */
function keepsBlockOpen(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return /^[)}]/.test(trimmed) && /[{(]$/.test(trimmed);
}

/** Whether a match before line `from` opens a block that still holds it; one backward pass. */
function isHeldByEarlierBlock(lines: readonly string[], word: RegExp, from: number): boolean {
  if (from > lines.length) {
    return false;
  }
  let shallowest = Number.POSITIVE_INFINITY;
  for (let number = from; number >= 1; number -= 1) {
    const line = lines[number - 1] ?? '';
    if (number < from && indentOf(line) < shallowest && word.test(line)) {
      return true;
    }
    if (!keepsBlockOpen(line)) {
      shallowest = Math.min(shallowest, indentOf(line));
    }
  }
  return false;
}

function isOutsideRange(lines: readonly string[], citation: Citation): boolean {
  const { from, to } = citation;
  const escaped = citation.symbol.replaceAll('$', '\\$');
  const word = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
  if (lines.slice(Math.max(from - 1, 0), to).some((line) => word.test(line))) {
    return false;
  }
  return lines.some((line) => word.test(line)) && !isHeldByEarlierBlock(lines, word, from);
}

function hasOutsideCitation(parsed: Parsed, entries: Entries): boolean {
  const split = new Map<string, readonly string[]>();
  return parsed.citations.some((citation) => {
    const entry = entries.get(citation.path);
    if (entry?.kind !== 'blob') {
      return false;
    }
    const lines = split.get(citation.path) ?? entry.text.split('\n');
    split.set(citation.path, lines);
    return isOutsideRange(lines, citation);
  });
}

function pickVerdict(parsed: Parsed, entries: Entries): BriefTreeVerdict {
  if (hasUnreadable(parsed, entries)) {
    return UNREADABLE;
  }
  if (hasAbsentPath(parsed, entries)) {
    return PATH_ABSENT;
  }
  if (hasLinePastEnd(parsed, entries)) {
    return PAST_END;
  }
  return hasOutsideCitation(parsed, entries) ? OUTSIDE : CHECKED;
}

/**
 * The verdict for `{ dispatch, notes, entries }`, first match wins: a refused or misshapen input is
 * `unknown`/`invalid-input`; a `Files` path missing from the notes' `OWNED:` line is `format`/`files-not-owned`;
 * a needed path without a usable entry is `unknown`; an absent path, then a line past the end of a file, is
 * `stale-facts`; otherwise `ready`, with a warning when a cited symbol lies outside its range.
 */
export function checkBriefTree(input: unknown, isProxy?: IsProxy): BriefTreeVerdict {
  const read = readInput(input, isProxy);
  if (read === null) {
    return INVALID;
  }
  const parsed = parseTexts(read.dispatch, read.notes);
  if (neededPaths(parsed) === null) {
    return INVALID;
  }
  return parsed.hasUnownedFile ? FILES_NOT_OWNED : pickVerdict(parsed, read.entries);
}
