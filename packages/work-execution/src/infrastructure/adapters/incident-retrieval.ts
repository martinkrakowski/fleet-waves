/**
 * Bounded past-incident retrieval for Lane Doctor. The corpus is an optional JSON array or JSONL
 * file (read-only: `O_NOFOLLOW | O_NONBLOCK`, a regular-file check on the handle, a byte cap plus
 * one) plus entries appended in memory; both count against one byte and one entry budget, and an
 * oversized corpus is refused before any entry is parsed. Every entry and the query pass
 * `snapshotPlainData`, so Proxies, accessors, holes and prototype-polluting keys are typed
 * refusals. Screening covers the raw text, a collapsed copy with C0/C1 controls and zero-width
 * characters removed, and the exact space-normalized string that `shapeItem` emits, so a marker
 * split by a control or zero-width character can never be reconstructed in the output. Selection
 * `continue`s past a match that does not fit the remaining total budget. Never throws; refusals
 * carry a reason code only and echo no corpus text.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { isAbsolute } from 'node:path';
import { types } from 'node:util';

import { LANE_DIFF_SECRET_PATTERNS, containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

export const INCIDENT_CORPUS_DEFAULT_MAX_BYTES = 262_144;
export const INCIDENT_CORPUS_DEFAULT_MAX_ENTRIES = 500;
export const INCIDENT_CORPUS_CEILING_BYTES = 4_194_304;
export const INCIDENT_CORPUS_CEILING_ENTRIES = 5000;
export const INCIDENT_DEFAULT_MAX_ITEMS = 3;
export const INCIDENT_DEFAULT_MAX_ITEM_BYTES = 600;
export const INCIDENT_DEFAULT_MAX_TOTAL_BYTES = 1500;

const MAX_QUERY_TOKENS = 32;
const MIN_TOKEN_LENGTH = 3;
const MAX_FIELD_LENGTH = 1000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const ENTRY_KEYS: readonly string[] = ['id', 'category', 'summary', 'resolution'];
const OPTION_KEYS: readonly string[] = ['corpusPath', 'maxCorpusBytes', 'maxCorpusEntries'];
const QUERY_KEYS: readonly string[] = ['text', 'maxItems', 'maxItemBytes', 'maxTotalBytes'];
const ENTRY_LIMITS = { maxDepth: 2, maxKeys: 8, maxArrayLength: 0, maxNodes: 8, maxStringLength: 1024 } as const;
const QUERY_LIMITS = { maxDepth: 2, maxKeys: 8, maxArrayLength: 0, maxNodes: 8, maxStringLength: 1024 } as const;
const OPTION_LIMITS = { maxDepth: 2, maxKeys: 8, maxArrayLength: 0, maxNodes: 8, maxStringLength: 4096 } as const;

// eslint-disable-next-line no-control-regex -- the point is matching C0/C1 controls and zero-width format characters
const CONTROL_OR_ZERO_WIDTH = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200D\u200E\u200F\u202A-\u202E\u2060\u2061-\u2064\u2066-\u2069\uFEFF]/g;
const CLIENT_CONTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:proxy-)?authorization[ \t]*:/i,
  /\b(?:set-)?cookie[ \t]*:/i,
  /\bx-(?:api|auth)-[a-z-]{0,24}[ \t]*:/i,
  /\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:client|customer)[ _-]?(?:data|content|name|email|record)s?\b/i,
];

export interface IncidentEntry {
  readonly id: string;
  readonly category: string;
  readonly summary: string;
  readonly resolution?: string;
}

export interface IncidentQuery {
  readonly text: string;
  readonly maxItems?: number;
  readonly maxItemBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface IncidentRetrievalOptions {
  /** Absolute path of a JSON array or JSONL corpus file; omitted means in-memory entries only. */
  readonly corpusPath?: string;
  readonly maxCorpusBytes?: number;
  readonly maxCorpusEntries?: number;
}

export interface IncidentItem {
  readonly id: string;
  readonly text: string;
  readonly bytes: number;
}

export type IncidentRefusalReason =
  | 'invalid-query'
  | 'malformed-corpus'
  | 'corpus-too-large'
  | 'corpus-unreadable'
  | 'secret-detected'
  | 'client-content-detected'
  | 'no-match';

export type IncidentRetrievalResult =
  | { readonly ok: true; readonly items: readonly IncidentItem[]; readonly totalBytes: number }
  | { readonly ok: false; readonly reason: IncidentRefusalReason };

export type IncidentAppendResult =
  | { readonly ok: true; readonly entries: number; readonly bytes: number }
  | { readonly ok: false; readonly reason: IncidentRefusalReason };

interface Config {
  readonly corpusPath: string | null;
  readonly maxCorpusBytes: number;
  readonly maxCorpusEntries: number;
}

interface ParsedQuery {
  readonly tokens: readonly string[];
  readonly maxItems: number;
  readonly maxItemBytes: number;
  readonly maxTotalBytes: number;
}

type Loaded =
  | { readonly ok: true; readonly entries: readonly IncidentEntry[] }
  | { readonly ok: false; readonly reason: IncidentRefusalReason };

type FileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

function refuse(reason: IncidentRefusalReason): { readonly ok: false; readonly reason: IncidentRefusalReason } {
  return { ok: false, reason };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function positiveInteger(value: unknown, ceiling: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= ceiling ? value : null;
}

/**
 * Replaces C0/C1 controls, zero-width and bidi format characters, directional marks, the Arabic
 * letter mark, and invisible math operators (U+00AD, U+061C, U+200B..U+200D, U+200E..U+200F,
 * U+202A..U+202E, U+2060, U+2061..U+2064, U+2066..U+2069, U+FEFF). With a non-empty replacement
 * the result is also whitespace-collapsed and trimmed; that exact string is what `shapeItem` emits
 * and what screening checks.
 */
function stripControl(text: string, replacement: string): string {
  const replaced = text.replace(CONTROL_OR_ZERO_WIDTH, replacement);
  return replacement === '' ? replaced : replaced.replace(/ {2,}/g, ' ').trim();
}

function screenVariants(text: string): readonly string[] {
  return [text, stripControl(text, ''), stripControl(text, ' ')];
}

function hasSecretShape(text: string): boolean {
  return screenVariants(text).some(
    (variant) => containsSecretShape(variant) || LANE_DIFF_SECRET_PATTERNS.some((named) => named.regex.test(variant)),
  );
}

function hasClientContent(text: string): boolean {
  return screenVariants(text).some((variant) => CLIENT_CONTENT_PATTERNS.some((pattern) => pattern.test(variant)));
}

function screenText(text: string): IncidentRefusalReason | null {
  if (hasSecretShape(text)) {
    return 'secret-detected';
  }
  return hasClientContent(text) ? 'client-content-detected' : null;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > maxBytes) {
      break;
    }
    out += char;
    used += size;
  }
  return out.trimEnd();
}

function shapeItem(entry: IncidentEntry, maxItemBytes: number): IncidentItem {
  const category = stripControl(entry.category, ' ');
  const summary = stripControl(entry.summary, ' ');
  const resolution = entry.resolution === undefined ? '' : stripControl(entry.resolution, ' ');
  const joined = `${category}: ${summary}${resolution === '' ? '' : ` | resolution: ${resolution}`}`;
  const text = truncateUtf8(joined, maxItemBytes);
  return { id: entry.id, text, bytes: Buffer.byteLength(text, 'utf8') };
}

function usableText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FIELD_LENGTH && stripControl(value, '').trim() !== '';
}

function parseEntry(value: unknown): IncidentEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ENTRY_KEYS.includes(key)) {
      return null;
    }
  }
  const { id, category, summary, resolution } = record;
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || !usableText(category) || !usableText(summary)) {
    return null;
  }
  if (resolution !== undefined && !usableText(resolution)) {
    return null;
  }
  return resolution === undefined ? { id, category, summary } : { id, category, summary, resolution };
}

function screenEntry(entry: IncidentEntry): IncidentRefusalReason | null {
  const fields = [entry.id, entry.category, entry.summary, entry.resolution ?? ''];
  // The joined text is screened too: a marker may straddle two fields once they are emitted together.
  for (const text of [...fields, shapeItem(entry, Number.MAX_SAFE_INTEGER).text, fields.join(' ')]) {
    const reason = screenText(text);
    if (reason !== null) {
      return reason;
    }
  }
  return null;
}

function entryBytes(entry: IncidentEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8');
}

function tokensOf(text: string): string[] {
  const found = new Set<string>();
  for (const word of stripControl(text, ' ').toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= MIN_TOKEN_LENGTH) {
      found.add(word);
    }
  }
  return [...found];
}

function readConfig(options: unknown, isProxy: IsProxy): Config | null {
  const snapshot = snapshotPlainData(options, isProxy, OPTION_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  const record = snapshot.value as Record<string, unknown>;
  let corpusPath: string | null = null;
  let maxCorpusBytes = INCIDENT_CORPUS_DEFAULT_MAX_BYTES;
  let maxCorpusEntries = INCIDENT_CORPUS_DEFAULT_MAX_ENTRIES;
  for (const key of Object.keys(record)) {
    if (!OPTION_KEYS.includes(key)) {
      return null;
    }
  }
  if (record.corpusPath !== undefined) {
    const path = record.corpusPath;
    if (typeof path !== 'string' || path.length === 0 || path.includes('\u0000') || !isAbsolute(path)) {
      return null;
    }
    corpusPath = path;
  }
  if ('maxCorpusBytes' in record) {
    const bytes = positiveInteger(record.maxCorpusBytes, INCIDENT_CORPUS_CEILING_BYTES);
    if (bytes === null) {
      return null;
    }
    maxCorpusBytes = bytes;
  }
  if ('maxCorpusEntries' in record) {
    const entries = positiveInteger(record.maxCorpusEntries, INCIDENT_CORPUS_CEILING_ENTRIES);
    if (entries === null) {
      return null;
    }
    maxCorpusEntries = entries;
  }
  return { corpusPath, maxCorpusBytes, maxCorpusEntries };
}

export class IncidentRetrieval {
  private readonly config: Config | null;
  private readonly isProxy: IsProxy;
  private readonly entries: IncidentEntry[] = [];
  private memoryBytes = 0;

  constructor(options: unknown = {}, isProxy: IsProxy = types.isProxy) {
    this.isProxy = isProxy;
    this.config = readConfig(options, isProxy);
  }

  /** Adds one entry to the in-memory corpus. It is never written to disk. */
  append(candidate: unknown): IncidentAppendResult {
    try {
      if (this.config === null) {
        return refuse('invalid-query');
      }
      const snapshot = snapshotPlainData(candidate, this.isProxy, ENTRY_LIMITS);
      const entry = snapshot.ok ? parseEntry(snapshot.value) : null;
      if (entry === null) {
        return refuse('malformed-corpus');
      }
      const screened = screenEntry(entry);
      if (screened !== null) {
        return refuse(screened);
      }
      const bytes = entryBytes(entry);
      if (
        this.entries.length + 1 > this.config.maxCorpusEntries
        || this.memoryBytes + bytes > this.config.maxCorpusBytes
      ) {
        return refuse('corpus-too-large');
      }
      this.entries.push(entry);
      this.memoryBytes += bytes;
      return { ok: true, entries: this.entries.length, bytes: this.memoryBytes };
    } catch {
      return refuse('malformed-corpus');
    }
  }

  async retrieve(query: unknown): Promise<IncidentRetrievalResult> {
    try {
      const parsed = this.parseQuery(query);
      if (this.config === null || parsed === null) {
        return refuse('invalid-query');
      }
      const loaded = await this.load(this.config);
      if (!loaded.ok) {
        return refuse(loaded.reason);
      }
      return this.select(loaded.entries, parsed);
    } catch {
      return refuse('corpus-unreadable');
    }
  }

  private parseQuery(query: unknown): ParsedQuery | null {
    const snapshot = snapshotPlainData(query, this.isProxy, QUERY_LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
      return null;
    }
    const record = snapshot.value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!QUERY_KEYS.includes(key)) {
        return null;
      }
    }
    if (!usableText(record.text)) {
      return null;
    }
    const limits = [
      ['maxItems', INCIDENT_DEFAULT_MAX_ITEMS],
      ['maxItemBytes', INCIDENT_DEFAULT_MAX_ITEM_BYTES],
      ['maxTotalBytes', INCIDENT_DEFAULT_MAX_TOTAL_BYTES],
    ] as const;
    const resolved: number[] = [];
    for (const [key, fallback] of limits) {
      if (!(key in record)) {
        resolved.push(fallback);
        continue;
      }
      const value = positiveInteger(record[key], Number.MAX_SAFE_INTEGER);
      if (value === null) {
        return null;
      }
      resolved.push(value);
    }
    return {
      tokens: tokensOf(record.text).slice(0, MAX_QUERY_TOKENS),
      maxItems: resolved[0],
      maxItemBytes: resolved[1],
      maxTotalBytes: resolved[2],
    };
  }

  private select(entries: readonly IncidentEntry[], query: ParsedQuery): IncidentRetrievalResult {
    const ranked: Array<{ readonly entry: IncidentEntry; readonly score: number; readonly order: number }> = [];
    entries.forEach((entry, order) => {
      const words = new Set(tokensOf(`${entry.category} ${entry.summary} ${entry.resolution ?? ''}`));
      const score = query.tokens.filter((token) => words.has(token)).length;
      if (score > 0) {
        ranked.push({ entry, score, order });
      }
    });
    ranked.sort((a, b) => b.score - a.score || a.order - b.order);

    const items: IncidentItem[] = [];
    let totalBytes = 0;
    for (const { entry } of ranked) {
      if (items.length >= query.maxItems) {
        break;
      }
      const shaped = shapeItem(entry, query.maxItemBytes);
      if (totalBytes + shaped.bytes > query.maxTotalBytes) {
        continue;
      }
      const screened = screenText(shaped.text);
      if (screened !== null) {
        return refuse(screened);
      }
      items.push(shaped);
      totalBytes += shaped.bytes;
    }
    return items.length === 0 ? refuse('no-match') : { ok: true, items, totalBytes };
  }

  private async load(config: Config): Promise<Loaded> {
    if (config.corpusPath === null) {
      return { ok: true, entries: this.entries };
    }
    const file = await this.readBounded(config.corpusPath, config.maxCorpusBytes - this.memoryBytes);
    if (file.kind === 'too-large') {
      return refuse('corpus-too-large');
    }
    if (file.kind === 'absent') {
      return { ok: true, entries: this.entries };
    }
    const rows = this.rawRows(file.bytes.toString('utf8'), config.maxCorpusEntries - this.entries.length);
    if (!rows.ok) {
      return rows;
    }
    const fromFile: IncidentEntry[] = [];
    for (const row of rows.rows) {
      const snapshot = snapshotPlainData(row, this.isProxy, ENTRY_LIMITS);
      const entry = snapshot.ok ? parseEntry(snapshot.value) : null;
      if (entry === null) {
        return refuse('malformed-corpus');
      }
      const screened = screenEntry(entry);
      if (screened !== null) {
        return refuse(screened);
      }
      fromFile.push(entry);
    }
    return { ok: true, entries: [...fromFile, ...this.entries] };
  }

  /** The unparsed rows of a JSON array or JSONL text, counted against the entry bound before any row is validated. */
  private rawRows(
    text: string,
    entryBudget: number,
  ): { readonly ok: true; readonly rows: readonly unknown[] } | { readonly ok: false; readonly reason: IncidentRefusalReason } {
    if (text.trimStart().startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return refuse('malformed-corpus');
      }
      if (!Array.isArray(parsed)) {
        return refuse('malformed-corpus');
      }
      return parsed.length > entryBudget ? refuse('corpus-too-large') : { ok: true, rows: parsed as unknown[] };
    }
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    if (lines.length > entryBudget) {
      return refuse('corpus-too-large');
    }
    const rows: unknown[] = [];
    for (const line of lines) {
      try {
        rows.push(JSON.parse(line));
      } catch {
        return refuse('malformed-corpus');
      }
    }
    return { ok: true, rows };
  }

  /**
   * The file's bytes within the size bound. A symlink is refused at open (O_NOFOLLOW) and a
   * non-regular file after fstat on the same handle; the read takes at most the cap plus one byte,
   * so a file that grows after the open cannot make it unbounded. Absence is `absent`; every other
   * failure throws and is reported by the caller as unreadable.
   */
  private async readBounded(target: string, maxBytes: number): Promise<FileBytes> {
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
}
