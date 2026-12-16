/**
 * ADV12: curated, read-only past-incident retrieval for the Lane Doctor, keyed by exactly
 * `(invariantId, reasonCode)`.
 *
 * The corpus is a bounded JSON array or JSONL file (or an in-memory list for tests). It is loaded
 * without following links, parsed, validated entry by entry and screened for secret shapes and
 * client content before anything is matched: one bad entry refuses the whole corpus, because a
 * file that holds a secret is not a curated file. What comes back is bounded by item count, bytes
 * per item and bytes in total, and every item is marked `dataOnly: true`: it is evidence to read,
 * never an instruction to follow.
 *
 * Every failure is a typed result with no incidents. Nothing throws, and no rejected content is
 * ever echoed into a result.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { types } from 'node:util';

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataSnapshot,
} from '@fleet/shared';

import { INVARIANT_IDS, type InvariantId } from '../../domain/invariant-checks.js';

export const DEFAULT_MAX_INCIDENTS = 3;
export const DEFAULT_MAX_ITEM_BYTES = 512;
export const DEFAULT_MAX_TOTAL_BYTES = 2048;
export const DEFAULT_MAX_CORPUS_BYTES = 262_144;
export const DEFAULT_MAX_CORPUS_ENTRIES = 500;
/** Hard ceilings on the `maxCorpusBytes` and `maxCorpusEntries` overrides: a caller can only go up to these. */
export const CEILING_MAX_CORPUS_BYTES = 1_048_576;
export const CEILING_MAX_CORPUS_ENTRIES = 2000;

const MAX_ID_BYTES = 64;
const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENTRY_KEYS: readonly string[] = ['id', 'invariantId', 'reasonCode', 'summary', 'confirmedCause'];
const QUERY_REQUIRED_KEYS: readonly string[] = ['invariantId', 'reasonCode'];
const QUERY_OPTIONAL_KEYS: readonly string[] = ['maxItems', 'maxItemBytes', 'maxTotalBytes'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const QUERY_LIMITS: Partial<PlainDataLimits> = {
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 8,
  maxNodes: 32,
  maxStringLength: 128,
};
const ENTRY_MAX_DEPTH = 4;
const ENTRY_MAX_KEYS = 16;
const ENTRY_MAX_STRING_LENGTH = 4096;

const ENCODER = new TextEncoder();

const DIFF_HEADER = /^(?:diff --git |--- [ab]\/|\+\+\+ [ab]\/|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m;
const FENCED_CODE_BLOCK = /```|~~~/;
const WORKTREE_SEGMENT = /(?:^|[^A-Za-z0-9._-])\.worktrees\/|(?:^|[^A-Za-z0-9._-])worktrees\/[A-Za-z0-9._-]+/;

export interface IncidentRecord {
  readonly id: string;
  readonly invariantId: InvariantId;
  readonly reasonCode: string;
  readonly summary: string;
  readonly confirmedCause: string;
}

/** One returned incident. `dataOnly` marks its text as evidence to read, never an instruction. */
export interface RetrievedIncident extends IncidentRecord {
  readonly dataOnly: true;
}

export interface IncidentRetrievalQuery {
  readonly invariantId: InvariantId;
  readonly reasonCode: string;
  readonly maxItems?: number;
  readonly maxItemBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface IncidentRetrievalOptions {
  /** Absolute path of the JSON/JSONL corpus. Omitted means there is no corpus. */
  readonly corpusPath?: string;
  /** An in-memory corpus, for tests; it takes precedence over `corpusPath`. */
  readonly entries?: unknown;
  readonly isProxy?: IsProxy;
  readonly maxCorpusBytes?: number;
  readonly maxCorpusEntries?: number;
}

export type IncidentRetrievalRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'corpus-unreadable'
  | 'corpus-too-large'
  | 'malformed-corpus'
  | 'secret-detected'
  | 'client-content-detected';

export type IncidentRetrievalResult =
  | { readonly outcome: 'retrieved'; readonly incidents: readonly RetrievedIncident[]; readonly totalBytes: number }
  | {
      readonly outcome: 'empty';
      readonly incidents: readonly [];
      readonly reasonCode: 'no-match' | 'corpus-absent';
    }
  | {
      readonly outcome: 'refused';
      readonly incidents: readonly [];
      readonly reasonCode: IncidentRetrievalRefusalReason;
    };

interface ResolvedQuery {
  readonly invariantId: InvariantId;
  readonly reasonCode: string;
  readonly maxItems: number;
  readonly maxItemBytes: number;
  readonly maxTotalBytes: number;
}

type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly result: IncidentRetrievalResult };

type CorpusBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array };

function refused(reasonCode: IncidentRetrievalRefusalReason): IncidentRetrievalResult {
  return { outcome: 'refused', incidents: [], reasonCode };
}

function empty(reasonCode: 'no-match' | 'corpus-absent'): IncidentRetrievalResult {
  return { outcome: 'empty', incidents: [], reasonCode };
}

function fail<T>(result: IncidentRetrievalResult): Step<T> {
  return { ok: false, result };
}

function succeed<T>(value: T): Step<T> {
  return { ok: true, value };
}

function isHostileSnapshot(snapshot: Extract<PlainDataSnapshot, { ok: false }>): boolean {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return true;
    default:
      return false;
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function byteLength(text: string): number {
  return ENCODER.encode(text).length;
}

/** The longest prefix of `text` that fits `maxBytes` of UTF-8, cut on a code-point boundary. */
function cutToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const char of text) {
    const size = ENCODER.encode(char).length;
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    out += char;
  }
  return out;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function resolveQuery(query: unknown, isProxy: IsProxy): Step<ResolvedQuery> {
  const snapshot = snapshotPlainData(query, isProxy, QUERY_LIMITS);
  if (!snapshot.ok) {
    return fail(refused(isHostileSnapshot(snapshot) ? 'hostile-input' : 'invalid-input'));
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(refused('invalid-input'));
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (POLLUTING_KEYS.includes(key)) {
      return fail(refused('hostile-input'));
    }
    if (!QUERY_REQUIRED_KEYS.includes(key) && !QUERY_OPTIONAL_KEYS.includes(key)) {
      return fail(refused('invalid-input'));
    }
  }
  const { invariantId, reasonCode } = record;
  if (typeof invariantId !== 'string' || !(INVARIANT_IDS as readonly string[]).includes(invariantId)) {
    return fail(refused('invalid-input'));
  }
  if (typeof reasonCode !== 'string' || !REASON_CODE_PATTERN.test(reasonCode)) {
    return fail(refused('invalid-input'));
  }
  const bounds = [
    ['maxItems', DEFAULT_MAX_INCIDENTS],
    ['maxItemBytes', DEFAULT_MAX_ITEM_BYTES],
    ['maxTotalBytes', DEFAULT_MAX_TOTAL_BYTES],
  ] as const;
  const resolved: Record<string, number> = {};
  for (const [name, ceiling] of bounds) {
    const supplied = record[name];
    if (!keys.includes(name)) {
      resolved[name] = ceiling;
    } else if (isPositiveInteger(supplied) && supplied <= ceiling) {
      resolved[name] = supplied;
    } else {
      return fail(refused('invalid-input'));
    }
  }
  return succeed({
    invariantId: invariantId as InvariantId,
    reasonCode,
    maxItems: resolved.maxItems ?? DEFAULT_MAX_INCIDENTS,
    maxItemBytes: resolved.maxItemBytes ?? DEFAULT_MAX_ITEM_BYTES,
    maxTotalBytes: resolved.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
  });
}

/**
 * The file's bytes within the size bound. A symlink is refused at open (O_NOFOLLOW), a non-regular
 * file after fstat on the same handle, and the read takes at most the cap plus one byte, so a file
 * that grows after the open cannot make it unbounded. Absence is `absent`; every other failure
 * throws and is reported by the caller as unreadable.
 */
async function readBounded(target: string, maxBytes: number): Promise<CorpusBytes> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('incident corpus is not a regular file');
    }
    if (stat.size > maxBytes) {
      return { kind: 'too-large' };
    }
    // The limit is the cap plus one, never the pre-read stat size: a file that grows between
    // stat and read (a newline and then a secret-bearing row) must be seen, not truncated at
    // the old size, so the grown corpus is refused instead of silently parsed.
    const limit = maxBytes + 1;
    const buffer = Buffer.alloc(limit);
    let filled = 0;
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    if (filled > maxBytes) {
      return { kind: 'too-large' };
    }
    return { kind: 'bytes', bytes: buffer.subarray(0, filled) };
  } finally {
    await handle.close();
  }
}

/** The corpus text as an unvalidated entry list: one JSON array, or one JSON value per JSONL line. */
function parseCorpus(bytes: Uint8Array, maxEntries: number): Step<unknown[]> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail(refused('malformed-corpus'));
  }
  const trimmed = text.trim();
  if (trimmed === '') {
    return succeed([]);
  }
  try {
    if (trimmed.startsWith('[')) {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed) ? succeed(parsed as unknown[]) : fail(refused('malformed-corpus'));
    }
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length > maxEntries) {
      return fail(refused('corpus-too-large'));
    }
    return succeed(lines.map((line): unknown => JSON.parse(line)));
  } catch {
    return fail(refused('malformed-corpus'));
  }
}

async function loadEntries(options: IncidentRetrievalOptions, maxBytes: number, maxEntries: number): Promise<Step<unknown>> {
  if (options.entries !== undefined) {
    return succeed(options.entries);
  }
  if (options.corpusPath === undefined) {
    return fail(empty('corpus-absent'));
  }
  let corpus: CorpusBytes;
  try {
    corpus = await readBounded(options.corpusPath, maxBytes);
  } catch {
    return fail(refused('corpus-unreadable'));
  }
  if (corpus.kind === 'absent') {
    return fail(empty('corpus-absent'));
  }
  if (corpus.kind === 'too-large') {
    return fail(refused('corpus-too-large'));
  }
  return parseCorpus(corpus.bytes, maxEntries);
}

function readEntry(value: unknown): IncidentRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== ENTRY_KEYS.length || !ENTRY_KEYS.every((key) => keys.includes(key))) {
    return null;
  }
  const { id, invariantId, reasonCode, summary, confirmedCause } = record;
  if (
    typeof id !== 'string' ||
    typeof summary !== 'string' ||
    typeof confirmedCause !== 'string' ||
    typeof invariantId !== 'string' ||
    typeof reasonCode !== 'string'
  ) {
    return null;
  }
  if (id.trim() === '' || summary.trim() === '' || confirmedCause.trim() === '') {
    return null;
  }
  if (!(INVARIANT_IDS as readonly string[]).includes(invariantId) || !REASON_CODE_PATTERN.test(reasonCode)) {
    return null;
  }
  return { id, invariantId: invariantId as InvariantId, reasonCode, summary, confirmedCause };
}

function validateEntries(entries: unknown, isProxy: IsProxy, maxEntries: number): Step<readonly IncidentRecord[]> {
  const snapshot = snapshotPlainData(entries, isProxy, {
    maxDepth: ENTRY_MAX_DEPTH,
    maxKeys: ENTRY_MAX_KEYS,
    maxArrayLength: maxEntries,
    maxNodes: maxEntries * (ENTRY_KEYS.length + 1) + 8,
    maxStringLength: ENTRY_MAX_STRING_LENGTH,
  });
  if (!snapshot.ok) {
    if (isHostileSnapshot(snapshot)) {
      return fail(refused('hostile-input'));
    }
    const tooLarge = snapshot.reason === 'too-many-items' || snapshot.reason === 'too-many-nodes';
    return fail(refused(tooLarge ? 'corpus-too-large' : 'malformed-corpus'));
  }
  if (!Array.isArray(snapshot.value)) {
    return fail(refused('malformed-corpus'));
  }
  const records: IncidentRecord[] = [];
  for (const item of snapshot.value as readonly unknown[]) {
    if (typeof item === 'object' && item !== null && Object.keys(item).some((key) => POLLUTING_KEYS.includes(key))) {
      return fail(refused('malformed-corpus'));
    }
    const record = readEntry(item);
    if (record === null) {
      return fail(refused('malformed-corpus'));
    }
    records.push(record);
  }
  return succeed(records);
}

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** Replaces each run of control characters with `replacement`, then trims. */
function stripControl(text: string, replacement: string): string {
  let out = '';
  let inRun = false;
  for (const char of text) {
    if (isControlCode(char.codePointAt(0) ?? 0)) {
      if (!inRun) {
        out += replacement;
        inRun = true;
      }
    } else {
      out += char;
      inRun = false;
    }
  }
  return out.trim();
}

/** True when `text` matches a secret rule, also once squeezed and once control characters are gone. */
function hasSecretShape(text: string): boolean {
  for (const variant of [text, stripControl(text, '')]) {
    const squeezed = variant.replace(/\s+/g, '');
    if (LANE_DIFF_SECRET_PATTERNS.some((rule) => rule.regex.test(variant) || rule.regex.test(squeezed))) {
      return true;
    }
    if (containsSecretShape(variant) || containsSecretShape(squeezed)) {
      return true;
    }
  }
  return false;
}

function hasClientContent(text: string): boolean {
  for (const variant of [text, stripControl(text, ' ')]) {
    if (DIFF_HEADER.test(variant) || FENCED_CODE_BLOCK.test(variant) || WORKTREE_SEGMENT.test(variant)) {
      return true;
    }
  }
  return false;
}

function screenEntries(records: readonly IncidentRecord[]): IncidentRetrievalRefusalReason | null {
  for (const record of records) {
    const texts = [record.id, record.summary, record.confirmedCause];
    if (texts.some(hasSecretShape)) {
      return 'secret-detected';
    }
    if (texts.some(hasClientContent)) {
      return 'client-content-detected';
    }
  }
  return null;
}

/**
 * Splits the item byte budget between the two prose fields: both stay whole when they fit,
 * otherwise a short field keeps its length and the other takes the rest, else each gets half.
 */
function shareBudget(summaryBytes: number, causeBytes: number, budget: number): { summary: number; cause: number } {
  if (summaryBytes + causeBytes <= budget) {
    return { summary: summaryBytes, cause: causeBytes };
  }
  const half = Math.floor(budget / 2);
  if (summaryBytes <= half) {
    return { summary: summaryBytes, cause: budget - summaryBytes };
  }
  if (causeBytes <= half) {
    return { summary: budget - causeBytes, cause: causeBytes };
  }
  return { summary: half, cause: budget - half };
}

function shapeItem(record: IncidentRecord, maxItemBytes: number): { item: RetrievedIncident; bytes: number } | null {
  const id = cutToBytes(stripControl(record.id, ' '), MAX_ID_BYTES);
  const summary = stripControl(record.summary, ' ');
  const cause = stripControl(record.confirmedCause, ' ');
  const budget = maxItemBytes - byteLength(id);
  if (id === '' || summary === '' || cause === '' || budget < 2) {
    return null;
  }
  const share = shareBudget(byteLength(summary), byteLength(cause), budget);
  const cutSummary = cutToBytes(summary, share.summary).trim();
  const cutCause = cutToBytes(cause, share.cause).trim();
  if (cutSummary === '' || cutCause === '') {
    return null;
  }
  const bytes = byteLength(id) + byteLength(cutSummary) + byteLength(cutCause);
  const item: RetrievedIncident = Object.freeze({
    id,
    invariantId: record.invariantId,
    reasonCode: record.reasonCode,
    summary: cutSummary,
    confirmedCause: cutCause,
    dataOnly: true as const,
  });
  return { item, bytes };
}

function select(records: readonly IncidentRecord[], query: ResolvedQuery): IncidentRetrievalResult {
  const incidents: RetrievedIncident[] = [];
  let totalBytes = 0;
  for (const record of records) {
    if (incidents.length >= query.maxItems) {
      break;
    }
    if (record.invariantId !== query.invariantId || record.reasonCode !== query.reasonCode) {
      continue;
    }
    const shaped = shapeItem(record, query.maxItemBytes);
    if (shaped === null) {
      continue;
    }
    if (totalBytes + shaped.bytes > query.maxTotalBytes) {
      break;
    }
    totalBytes += shaped.bytes;
    incidents.push(shaped.item);
  }
  if (incidents.length === 0) {
    return empty('no-match');
  }
  return { outcome: 'retrieved', incidents: Object.freeze(incidents), totalBytes };
}

function boundedOr(value: unknown, fallback: number, ceiling: number): number {
  return isPositiveInteger(value) ? Math.min(value, ceiling) : fallback;
}

/**
 * Past incidents recorded for exactly `(invariantId, reasonCode)`, bounded and data-only. Never
 * throws: every failure is a typed result with no incidents and no echoed content.
 */
export async function retrieveSimilarIncidents(
  query: unknown,
  options?: IncidentRetrievalOptions,
): Promise<IncidentRetrievalResult> {
  try {
    const isProxy: IsProxy = options?.isProxy ?? types.isProxy;
    const resolved = resolveQuery(query, isProxy);
    if (!resolved.ok) {
      return resolved.result;
    }
    const maxBytes = boundedOr(options?.maxCorpusBytes, DEFAULT_MAX_CORPUS_BYTES, CEILING_MAX_CORPUS_BYTES);
    const maxEntries = boundedOr(options?.maxCorpusEntries, DEFAULT_MAX_CORPUS_ENTRIES, CEILING_MAX_CORPUS_ENTRIES);
    const loaded = await loadEntries(options ?? {}, maxBytes, maxEntries);
    if (!loaded.ok) {
      return loaded.result;
    }
    const validated = validateEntries(loaded.value, isProxy, maxEntries);
    if (!validated.ok) {
      return validated.result;
    }
    const screened = screenEntries(validated.value);
    if (screened !== null) {
      return refused(screened);
    }
    return select(validated.value, resolved.value);
  } catch {
    return refused('hostile-input');
  }
}
