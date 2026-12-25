/**
 * Compares the dependency ids of the notes and the dispatch text, then judges each id against the supplied batch and
 * commit-search answers. Pure: no I/O, no port, no store, never throws.
 *
 * The input is read once, through `snapshotPlainData`; every later read is of that snapshot. No input text is echoed
 * in a result. `isProxy` is injected (production: `types.isProxy`). Cost: one bounded snapshot, one pass over each
 * text, then one pass over at most 32 ids.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import type { AdmissionVerdict } from './brief-admission.js';

export type BriefDependsCheckAnswer = 'mentioned' | 'not-mentioned' | 'unreadable';

export interface BriefDependsCheckInput {
  readonly notes: string;
  readonly dispatch: string;
  /** Ids supplied by the caller, matched exactly. */
  readonly batch: readonly string[];
  /** The commit-search answer of each id that is not in the batch. */
  readonly lookup: Readonly<Record<string, BriefDependsCheckAnswer>>;
}

export type BriefDependsCheckReason =
  | 'invalid-input'
  | 'open-fence'
  | 'depends-missing'
  | 'depends-disagree'
  | 'depends-none'
  | 'depends-unreadable'
  | 'dependency-unresolved'
  | 'depends-resolved';

export interface BriefDependsCheckResult {
  readonly verdict: AdmissionVerdict;
  readonly reason: BriefDependsCheckReason;
}

const MAX_IDS = 32;

const SNAPSHOT_LIMITS: Partial<PlainDataLimits> = Object.freeze({
  maxDepth: 2,
  maxKeys: 128,
  maxArrayLength: 1024,
  maxNodes: 2048,
  maxStringLength: 65_536,
});

const INPUT_KEYS = ['notes', 'dispatch', 'batch', 'lookup'] as const;
const ANSWERS: readonly unknown[] = ['mentioned', 'not-mentioned', 'unreadable'];
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** The fence marker is captured; a backtick fence takes no backtick after it. */
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;
const WORD = /[A-Za-z0-9-]+/g;
/** `[A-Z][A-Z0-9-]*[0-9]...` over a word; the two classes are disjoint, so matching is linear. */
const ID = /^[A-Z][A-Z-]*[0-9]/;
const NONE = /^none(?![A-Za-z0-9-])/i;
const NOTES_FIELD = 'DEPENDS:';
/** A dispatch line that declares dependencies, as opposed to prose that names the field. */
const DISPATCH_DECLARATION = /^[ \t>*-]*DEPENDS:/;

function result(verdict: AdmissionVerdict, reason: BriefDependsCheckReason): BriefDependsCheckResult {
  return Object.freeze({ verdict, reason });
}

/** The lines outside fences, or null when a fence is never closed. A fence closes only on its own marker. */
function unfencedLines(text: string): readonly string[] | null {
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
  return fence === '' ? kept : null;
}

function idsIn(text: string): readonly string[] {
  return (text.match(WORD) ?? []).filter((word) => ID.test(word));
}

/** The ids of one declared value; null when it neither says `none` nor names an id, or ends mid-list. */
function declaredIds(value: string): readonly string[] | null {
  const trimmed = value.trim();
  const ids = idsIn(trimmed);
  return ids.length === 0 || trimmed.endsWith(',') ? null : ids;
}

function isNone(value: string): boolean {
  return NONE.test(value.trim());
}

interface Side {
  readonly ids: ReadonlySet<string>;
  /** True when a declaration exists. */
  readonly declared: boolean;
  /** True when a declaration says `none`; the ids on that line are ignored. */
  readonly saysNone: boolean;
}

/** The declarations and the other ids of one side, or null when a declaration cannot be read. */
function readSide(values: readonly string[], others: readonly string[]): Side | null {
  const read = values.filter((value) => !isNone(value)).map(declaredIds);
  const usable = read.filter((ids) => ids !== null);
  if (usable.length !== read.length) {
    return null;
  }
  const ids = new Set([...usable.flat(), ...others.flatMap(idsIn)]);
  return { ids, declared: values.length > 0, saysNone: values.some(isNone) };
}

/** The column-0 `DEPENDS` lines. */
function notesSide(lines: readonly string[]): Side | null {
  const values = lines.filter((line) => line.startsWith(NOTES_FIELD)).map((line) => line.slice(NOTES_FIELD.length));
  return readSide(values, []);
}

/** Every line that names the field: a declaration, or prose whose ids count too. */
function dispatchSide(lines: readonly string[]): Side | null {
  const naming = lines.filter((line) => line.includes(NOTES_FIELD));
  const values = naming
    .filter((line) => DISPATCH_DECLARATION.test(line))
    .map((line) => line.replace(DISPATCH_DECLARATION, ''));
  return readSide(values, naming.filter((line) => !DISPATCH_DECLARATION.test(line)));
}

/** Unequal id sets, or `none` on either side while either side names an id. */
function disagrees(notes: Side, dispatch: Side): boolean {
  const none = notes.saysNone || dispatch.saysNone;
  return !sameIds(notes.ids, dispatch.ids) || (none && notes.ids.size > 0);
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function isBatch(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((id) => typeof id === 'string');
}

function isLookup(value: unknown): value is Readonly<Record<string, BriefDependsCheckAnswer>> {
  const record = asRecord(value);
  return (
    record !== null &&
    Object.keys(record).every((key) => !RESERVED_KEYS.includes(key) && ANSWERS.includes(record[key]))
  );
}

function readInput(input: unknown, isProxy: IsProxy): BriefDependsCheckInput | null {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  const record = snapshot.ok ? asRecord(snapshot.value) : null;
  if (record === null) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.length !== INPUT_KEYS.length || !INPUT_KEYS.every((key) => keys.includes(key))) {
    return null;
  }
  const { notes, dispatch, batch, lookup } = record;
  if (typeof notes !== 'string' || typeof dispatch !== 'string' || !isBatch(batch) || !isLookup(lookup)) {
    return null;
  }
  return { notes, dispatch, batch, lookup };
}

/** An unreadable or unanswered search wins over an unresolved id. */
function judge(ids: ReadonlySet<string>, input: BriefDependsCheckInput): BriefDependsCheckResult {
  const batch = new Set(input.batch);
  const answers = [...ids]
    .filter((id) => !batch.has(id))
    .map((id) => (Object.hasOwn(input.lookup, id) ? input.lookup[id] : 'unreadable'));
  if (answers.includes('unreadable')) {
    return result('unknown', 'depends-unreadable');
  }
  return answers.includes('not-mentioned')
    ? result('stale-facts', 'dependency-unresolved')
    : result('ready', 'depends-resolved');
}

function compare(notes: readonly string[], dispatch: readonly string[], input: BriefDependsCheckInput): BriefDependsCheckResult {
  const noted = notesSide(notes);
  const sent = dispatchSide(dispatch);
  if (noted === null || !noted.declared || sent === null) {
    return result('format', 'depends-missing');
  }
  if (disagrees(noted, sent)) {
    return result('format', 'depends-disagree');
  }
  const wanted = noted.ids;
  if (wanted.size > MAX_IDS) {
    return result('unknown', 'invalid-input');
  }
  if (wanted.size > 0) {
    return judge(wanted, input);
  }
  return sent.declared ? result('ready', 'depends-none') : result('format', 'depends-missing');
}

/**
 * First match wins: a refused or misshapen input is `unknown`/`invalid-input`; then `format` for an unclosed fence, a
 * missing or unreadable declaration, or unequal id sets; `unknown` for more than 32 ids; `unknown` for an unreadable
 * search; `stale-facts` for an id neither in the batch nor mentioned; only then `ready`.
 */
export function checkBriefDepends(input: unknown, isProxy: IsProxy): BriefDependsCheckResult {
  const read = readInput(input, isProxy);
  if (read === null) {
    return result('unknown', 'invalid-input');
  }
  const notes = unfencedLines(read.notes);
  const dispatch = unfencedLines(read.dispatch);
  return notes === null || dispatch === null ? result('format', 'open-fence') : compare(notes, dispatch, read);
}
