/**
 * LaneSessionEvent (schemaVersion 1): the pure domain contract for live lane
 * session tailing. Every reader is pure — it never throws, never runs a
 * getter or a Proxy trap (all values arrive through `snapshotPlainData`,
 * which refuses accessors and Proxies by descriptor before any read), and
 * never echoes a refused value. Every refusal is a typed result:
 * `{ ok: false, reason }` with `reason` in `LaneSessionEventErrorReason`.
 */

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
} from '@fleet/shared';

import { readPlainRecordWithOptionalKeys, readExactPlainRecord } from '../plain-record-reads.js';
import { readRecordSchemaVersion } from '../record-schema-version.js';
import { isCanonicalIso } from '../lane-activity-records.js';

/** The two session event sources. A 2-element tuple, checked by membership. */
export const LANE_SESSION_SOURCE_KINDS = ['runner', 'conductor'] as const;
export type LaneSessionSourceKind = (typeof LANE_SESSION_SOURCE_KINDS)[number];

/** Session event kinds plus the synthetic `gap` marker. */
export const LANE_SESSION_EVENT_KINDS = [
  'status',
  'tool-call',
  'tool-result',
  'message',
  'error',
  'gap',
] as const;
export type LaneSessionEventKind = (typeof LANE_SESSION_EVENT_KINDS)[number];

export const LANE_SESSION_REDACTIONS = ['none', 'redacted'] as const;
export type LaneSessionRedaction = (typeof LANE_SESSION_REDACTIONS)[number];

/** Snapshot bounds for one event (and for gap-event builder input). */
export const LANE_SESSION_EVENT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 64,
  maxStringLength: 65_536,
});

/** Snapshot bounds for a whole event stream. */
export const LANE_SESSION_STREAM_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: 4096,
  maxNodes: 262_144,
  maxStringLength: 65_536,
});

/** The maximum cursor length `parseLaneSessionCursor` accepts. */
export const MAX_LANE_SESSION_CURSOR_LENGTH = 64;

export interface LaneSessionEventSource {
  readonly attemptId: string;
  readonly kind: LaneSessionSourceKind;
}

export interface LaneSessionEventSummary {
  readonly tool?: string;
  readonly path?: string;
  readonly bytes?: number;
  readonly exit?: number;
  readonly elapsedMs?: number;
  readonly model?: string;
  readonly missing?: number;
}

export interface LaneSessionEvent {
  readonly schemaVersion: 1;
  readonly source: LaneSessionEventSource;
  readonly seq: number;
  readonly at: string;
  readonly kind: LaneSessionEventKind;
  readonly summary: LaneSessionEventSummary;
  readonly redaction: LaneSessionRedaction;
  readonly text?: string;
}

export type LaneSessionEventErrorReason =
  | 'malformed'
  | 'unknown-schema-version'
  | 'invalid-source'
  | 'invalid-seq'
  | 'invalid-timestamp'
  | 'invalid-kind'
  | 'invalid-summary'
  | 'invalid-redaction'
  | 'invalid-text'
  | 'unreported-gap'
  | 'non-monotonic-seq'
  | 'source-mismatch';

export type LaneSessionEventRead =
  | { readonly ok: true; readonly event: LaneSessionEvent }
  | { readonly ok: false; readonly reason: LaneSessionEventErrorReason };

export type LaneSessionStreamRead =
  | { readonly ok: true; readonly events: readonly LaneSessionEvent[] }
  | { readonly ok: false; readonly reason: LaneSessionEventErrorReason };

export type LaneSessionCursorFormat =
  | { readonly ok: true; readonly cursor: string }
  | { readonly ok: false; readonly reason: LaneSessionEventErrorReason };

export type LaneSessionCursorParse =
  | { readonly ok: true; readonly kind: LaneSessionSourceKind; readonly seq: number }
  | { readonly ok: false; readonly reason: LaneSessionEventErrorReason };

const EVENT_REQUIRED_KEYS = [
  'schemaVersion',
  'source',
  'seq',
  'at',
  'kind',
  'summary',
  'redaction',
] as const;
const EVENT_OPTIONAL_KEYS = ['text'] as const;
const SOURCE_KEYS = ['attemptId', 'kind'] as const;
const SUMMARY_OPTIONAL_KEYS = ['tool', 'path', 'bytes', 'exit', 'elapsedMs', 'model', 'missing'] as const;
const GAP_INPUT_KEYS = ['source', 'afterSeq', 'missing', 'at'] as const;

// eslint-disable-next-line no-control-regex -- refusing control characters in plain text is this helper's job
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ATTEMPT_ID_SEQ_TEXT_PATTERN = /^(0|[1-9][0-9]{0,15})$/;
const SUMMARY_TEXT_LIMIT = 512;

/** True when the legacy six or the canonical seventeen secret shapes match. */
function hasSecretShape(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((p) => p.regex.test(text));
}

/** A single-line bounded plain text field: string, at most `limit` characters,
 * no control characters and no secret shape. Cost: O(limit) after the length
 * gate, so nothing over the bound is ever scanned. */
function isBoundedPlainText(value: unknown, limit: number): value is string {
  if (typeof value !== 'string' || value.length > limit) {
    return false;
  }
  return !CONTROL_CHAR_PATTERN.test(value) && !hasSecretShape(value);
}

function isValidSourceKind(value: unknown): value is LaneSessionSourceKind {
  return (LANE_SESSION_SOURCE_KINDS as readonly unknown[]).includes(value);
}

function isValidEventKind(value: unknown): value is LaneSessionEventKind {
  return (LANE_SESSION_EVENT_KINDS as readonly unknown[]).includes(value);
}

function isValidRedaction(value: unknown): value is LaneSessionRedaction {
  return (LANE_SESSION_REDACTIONS as readonly unknown[]).includes(value);
}

function isValidAttemptId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
    return false;
  }
  if (value.includes(':') || /\s/.test(value) || CONTROL_CHAR_PATTERN.test(value)) {
    return false;
  }
  return !hasSecretShape(value);
}

/**
 * Validates a snapshotted `source` record. `sourceRecord` is null when the
 * key set is not exactly `{ attemptId, kind }`.
 */
function readSource(
  sourceValue: unknown,
): { ok: true; source: LaneSessionEventSource } | { ok: false; reason: LaneSessionEventErrorReason } {
  const sourceRecord = readExactPlainRecord(sourceValue, SOURCE_KEYS);
  if (sourceRecord === null) {
    return { ok: false, reason: 'malformed' };
  }
  if (!isValidSourceKind(sourceRecord.kind)) {
    return { ok: false, reason: 'invalid-source' };
  }
  if (!isValidAttemptId(sourceRecord.attemptId)) {
    return { ok: false, reason: 'invalid-source' };
  }
  return {
    ok: true,
    source: Object.freeze({
      attemptId: sourceRecord.attemptId as string,
      kind: sourceRecord.kind as LaneSessionSourceKind,
    }),
  };
}

/** True when `source` is a safe integer >= 0. */
function isValidSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Validates the optional summary fields of a snapshotted event. */
function readSummary(
  summaryValue: unknown,
  kind: LaneSessionEventKind,
): { ok: true; summary: LaneSessionEventSummary } | { ok: false; reason: LaneSessionEventErrorReason } {
  const record = readPlainRecordWithOptionalKeys(summaryValue, [], SUMMARY_OPTIONAL_KEYS);
  if (record === null) {
    return { ok: false, reason: 'malformed' };
  }
  for (const key of ['tool', 'path', 'model'] as const) {
    const value = record[key];
    if (value !== undefined && !isBoundedPlainText(value, SUMMARY_TEXT_LIMIT)) {
      return { ok: false, reason: 'invalid-summary' };
    }
  }
  for (const key of ['bytes', 'elapsedMs'] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      return { ok: false, reason: 'invalid-summary' };
    }
  }
  if (record.exit !== undefined && !isValidSeqLikeSafeInteger(record.exit)) {
    return { ok: false, reason: 'invalid-summary' };
  }
  if (record.missing !== undefined
    && (typeof record.missing !== 'number' || !Number.isSafeInteger(record.missing) || record.missing < 1)) {
    return { ok: false, reason: 'invalid-summary' };
  }
  // `missing` is required on gap events and refused on every other kind.
  if (kind === 'gap') {
    if (record.missing === undefined) {
      return { ok: false, reason: 'invalid-summary' };
    }
  } else if (record.missing !== undefined) {
    return { ok: false, reason: 'invalid-summary' };
  }
  const summary: Record<string, unknown> = {};
  for (const key of SUMMARY_OPTIONAL_KEYS) {
    if (record[key] !== undefined) {
      summary[key] = record[key];
    }
  }
  return { ok: true, summary: Object.freeze(summary) };
}

/** `exit` accepts any safe integer, including negatives. */
function isValidSeqLikeSafeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Parses one lane session event from untrusted input. Cost: O(1) bounded —
 * `snapshotPlainData(input, isProxy, LANE_SESSION_EVENT_LIMITS)` caps the
 * traversal at `maxDepth: 4`, `maxKeys: 16`, `maxArrayLength: 0`,
 * `maxNodes: 64`, `maxStringLength: 65_536` before any property read, and
 * `attemptId` is length-capped at 128 before any regex or secret scan.
 */
export function parseLaneSessionEvent(input: unknown, isProxy: IsProxy): LaneSessionEventRead {
  const snapshot = snapshotPlainData(input, isProxy, LANE_SESSION_EVENT_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, reason: 'malformed' };
  }
  const record = readPlainRecordWithOptionalKeys(snapshot.value, EVENT_REQUIRED_KEYS, EVENT_OPTIONAL_KEYS);
  if (record === null) {
    return { ok: false, reason: 'malformed' };
  }
  // `schemaVersion` is a required key, so presence is already confirmed.
  const schema = readRecordSchemaVersion(record, 1);
  if (!schema.ok) {
    return { ok: false, reason: schema.reason };
  }
  const source = readSource(record.source);
  if (!source.ok) {
    return source;
  }
  if (!isValidSeq(record.seq)) {
    return { ok: false, reason: 'invalid-seq' };
  }
  if (!isCanonicalIso(record.at)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (!isValidEventKind(record.kind)) {
    return { ok: false, reason: 'invalid-kind' };
  }
  if (!isValidRedaction(record.redaction)) {
    return { ok: false, reason: 'invalid-redaction' };
  }
  const kind = record.kind as LaneSessionEventKind;
  if (kind === 'gap' && record.redaction !== 'none') {
    return { ok: false, reason: 'invalid-redaction' };
  }
  const summary = readSummary(record.summary, kind);
  if (!summary.ok) {
    return summary;
  }
  const hasText = Object.hasOwn(record, 'text');
  if (hasText) {
    if (kind === 'gap') {
      return { ok: false, reason: 'invalid-text' };
    }
    const text = record.text;
    if (typeof text !== 'string' || text.includes('\u0000') || hasSecretShape(text)) {
      return { ok: false, reason: 'invalid-text' };
    }
  }
  const event: LaneSessionEvent = Object.freeze({
    schemaVersion: 1,
    source: source.source,
    seq: record.seq as number,
    at: record.at as string,
    kind,
    summary: summary.summary,
    redaction: record.redaction as LaneSessionRedaction,
    ...(hasText ? { text: record.text as string } : {}),
  });
  return { ok: true, event };
}

export interface LaneSessionGapEventInput {
  readonly source: { readonly attemptId: string; readonly kind: LaneSessionSourceKind };
  readonly afterSeq: number;
  readonly missing: number;
  readonly at: string;
}

/**
 * Builds one `gap` event: `seq = afterSeq + missing` (the LAST missing seq),
 * `summary.missing = missing` (covering `afterSeq + 1 .. seq`), `redaction:
 * 'none'`, no `text`. Cost: O(1) bounded by the same event snapshot limits.
 */
export function createLaneSessionGapEvent(input: unknown, isProxy: IsProxy): LaneSessionEventRead {
  const snapshot = snapshotPlainData(input, isProxy, LANE_SESSION_EVENT_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, reason: 'malformed' };
  }
  const record = readExactPlainRecord(snapshot.value, GAP_INPUT_KEYS);
  if (record === null) {
    return { ok: false, reason: 'malformed' };
  }
  const source = readSource(record.source);
  if (!source.ok) {
    return source;
  }
  if (!isValidSeq(record.afterSeq)) {
    return { ok: false, reason: 'invalid-seq' };
  }
  if (typeof record.missing !== 'number' || !Number.isSafeInteger(record.missing) || record.missing < 1) {
    return { ok: false, reason: 'invalid-seq' };
  }
  if (!isCanonicalIso(record.at)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const eventInput = {
    schemaVersion: 1,
    source: source.source,
    seq: (record.afterSeq as number) + (record.missing as number),
    at: record.at,
    kind: 'gap',
    summary: { missing: record.missing },
    redaction: 'none',
  };
  return parseLaneSessionEvent(eventInput, isProxy);
}

/**
 * Reads `kind` off `source` through its own property descriptor, so no getter
 * ever runs. The caller must already have refused Proxies with the trusted
 * `isProxy` detector: reflection alone cannot detect a Proxy, because a
 * Proxy's `getOwnPropertyDescriptor` trap runs during the read and can forge
 * any descriptor. Cost: O(1) — one descriptor read.
 */
function readSourceKind(source: object): { ok: true; kind: unknown } | { ok: false } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(source, 'kind');
  } catch {
    return { ok: false };
  }
  if (descriptor === undefined || !descriptor.enumerable || descriptor.get !== undefined) {
    return { ok: false };
  }
  return { ok: true, kind: descriptor.value };
}

/**
 * Formats a cursor as `${kind}:${seq}`. Cost: O(1) — the trusted `isProxy`
 * detector (production: `types.isProxy`; required, never defaulted, per the
 * shared hostile-input rule) refuses any Proxy before reflection; then the
 * source kind is checked against the 2-element `LANE_SESSION_SOURCE_KINDS`
 * tuple and `seq` with `Number.isSafeInteger`. `kind` is read through its
 * property descriptor, so a getter never runs. A Proxy — including one whose
 * `getOwnPropertyDescriptor` trap would forge a valid enumerable `kind` — a
 * revoked Proxy (which can make even the detector throw), and a non-function
 * or throwing detector are all typed `'invalid-source'` refusals.
 */
export function formatLaneSessionCursor(source: unknown, seq: unknown, isProxy: IsProxy): LaneSessionCursorFormat {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-source' };
  }
  if (typeof source !== 'object' || source === null) {
    return { ok: false, reason: 'invalid-source' };
  }
  let detectedProxy: boolean;
  try {
    detectedProxy = isProxy(source);
  } catch {
    return { ok: false, reason: 'invalid-source' };
  }
  if (detectedProxy || Array.isArray(source)) {
    return { ok: false, reason: 'invalid-source' };
  }
  const kindRead = readSourceKind(source as object);
  if (!kindRead.ok || !isValidSourceKind(kindRead.kind)) {
    return { ok: false, reason: 'invalid-source' };
  }
  if (!isValidSeq(seq)) {
    return { ok: false, reason: 'invalid-seq' };
  }
  return { ok: true, cursor: `${String(kindRead.kind)}:${String(seq)}` };
}

/**
 * Parses a cursor of the form `${kind}:${seq}` with at most
 * `MAX_LANE_SESSION_CURSOR_LENGTH` characters and exactly one `:`.
 * Cost: O(1) bounded — the length gates run before any `indexOf`, `slice`
 * or regex scan.
 */
export function parseLaneSessionCursor(cursor: unknown): LaneSessionCursorParse {
  if (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > MAX_LANE_SESSION_CURSOR_LENGTH) {
    return { ok: false, reason: 'malformed' };
  }
  const colon = cursor.indexOf(':');
  if (colon < 0 || cursor.indexOf(':', colon + 1) >= 0) {
    return { ok: false, reason: 'malformed' };
  }
  const kind = cursor.slice(0, colon);
  const seqText = cursor.slice(colon + 1);
  if (!isValidSourceKind(kind)) {
    return { ok: false, reason: 'invalid-source' };
  }
  if (!ATTEMPT_ID_SEQ_TEXT_PATTERN.test(seqText)) {
    return { ok: false, reason: 'invalid-seq' };
  }
  const seq = Number(seqText);
  if (!isValidSeq(seq)) {
    return { ok: false, reason: 'invalid-seq' };
  }
  return { ok: true, kind, seq };
}

/**
 * Validates a whole event stream in seq order. Cost: O(n) bounded for
 * `n <= 4096` — the stream is snapshotted under `LANE_SESSION_STREAM_LIMITS`
 * (`maxArrayLength: 4096`, `maxNodes: 262_144`, `maxDepth: 5`) before any
 * element read; each element is then re-validated under the per-event limits.
 * The optional `expectedSource` is snapshotted under `LANE_SESSION_EVENT_LIMITS`.
 *
 * Gap rule (domain extension): a `gap` event carries the LAST missing seq and
 * `summary.missing >= 1` covering `seq - missing + 1 .. seq`; it is valid only
 * when the previous event's `seq` equals `gap.seq - gap.missing`. The first
 * event of a stream has no previous event and is accepted. A non-gap event
 * with `seq > prev.seq + 1` is `'unreported-gap'`; with `seq <= prev.seq` it
 * is `'non-monotonic-seq'`.
 */
export function validateLaneSessionEventStream(
  events: unknown,
  isProxy: IsProxy,
  expectedSource?: unknown,
): LaneSessionStreamRead {
  const stream = snapshotPlainData(events, isProxy, LANE_SESSION_STREAM_LIMITS);
  if (!stream.ok || !Array.isArray(stream.value)) {
    return { ok: false, reason: 'malformed' };
  }
  let expected: LaneSessionEventSource | undefined;
  if (expectedSource !== undefined) {
    const sourceSnapshot = snapshotPlainData(expectedSource, isProxy, LANE_SESSION_EVENT_LIMITS);
    const sourceRead = readSource(sourceSnapshot.ok ? sourceSnapshot.value : null);
    if (!sourceRead.ok) {
      return sourceRead;
    }
    expected = sourceRead.source;
  }
  const validated: LaneSessionEvent[] = [];
  let previous: LaneSessionEvent | undefined;
  for (const element of stream.value) {
    const read = parseLaneSessionEvent(element, isProxy);
    if (!read.ok) {
      return read;
    }
    const event = read.event;
    if (expected === undefined) {
      expected = event.source;
    } else if (expected.attemptId !== event.source.attemptId || expected.kind !== event.source.kind) {
      return { ok: false, reason: 'source-mismatch' };
    }
    if (previous !== undefined) {
      if (event.kind === 'gap') {
        const missing = event.summary.missing;
        if (previous.seq !== event.seq - (missing as number)) {
          return { ok: false, reason: 'unreported-gap' };
        }
      } else if (event.seq <= previous.seq) {
        return { ok: false, reason: 'non-monotonic-seq' };
      } else if (event.seq > previous.seq + 1) {
        return { ok: false, reason: 'unreported-gap' };
      }
    }
    validated.push(event);
    previous = event;
  }
  return { ok: true, events: Object.freeze(validated) };
}
