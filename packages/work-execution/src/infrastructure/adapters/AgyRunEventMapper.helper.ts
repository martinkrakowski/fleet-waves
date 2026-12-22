/**
 * Pure mapping of one run directory's already-read texts (`lock`, `out`, `err`,
 * `last`) to validated `LaneSessionEvent` records. The caller owns all reading;
 * this helper reads no file, no clock and no environment. Every input is
 * snapshotted and schema-checked before use, oversized texts are refused before
 * parsing, and every failure path is a typed `unavailable` result. A text longer
 * than one event's bound is carried as its final characters; the unbounded `err`
 * text also reports the dropped part with a gap event.
 */

import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import {
  LANE_DIFF_SECRET_PATTERNS,
  namedSecretPatterns,
  snapshotPlainData,
  type PlainDataLimits,
} from '@fleet/shared';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import {
  readBoundedDenseArray,
  readExactPlainRecord,
  readPlainRecordWithOptionalKeys,
} from '../../domain/plain-record-reads.js';
import {
  createLaneSessionGapEvent,
  LANE_SESSION_EVENT_LIMITS,
  parseLaneSessionEvent,
  validateLaneSessionEventStream,
  type LaneSessionEvent,
  type LaneSessionEventSource,
  type LaneSessionEventSummary,
} from '../../domain/value-objects/LaneSessionEvent.vo.js';

/** The four texts of one run directory; `null` means the file was absent. */
export interface AgyRunEventFiles {
  readonly lock: string | null;
  readonly out: string | null;
  readonly err: string | null;
  readonly last: string | null;
}

/** Caller-supplied input to `mapAgyRunFiles`. */
export interface MapAgyRunFilesInput {
  readonly attemptId: string;
  readonly files: AgyRunEventFiles;
  readonly contentPolicy?: 'summaries' | 'full';
  readonly observedAtIso: string;
}

/** Named refusal codes; a refusal never echoes an input value. */
export type AgyRunEventMapperRefusal =
  | 'invalid-input'
  | 'invalid-attempt-id'
  | 'invalid-content-policy'
  | 'invalid-timestamp'
  | 'invalid-files'
  | 'oversized-lock'
  | 'oversized-last'
  | 'oversized-out'
  | 'invalid-out'
  | 'invalid-stream';

export type MapAgyRunFilesResult =
  | { readonly outcome: 'mapped'; readonly events: readonly LaneSessionEvent[] }
  | { readonly outcome: 'unavailable'; readonly reason: AgyRunEventMapperRefusal };

const MAX_OUT_BYTES = 256 * 1024;
const MAX_LOCK_BYTES = 64 * 1024;
const MAX_LAST_BYTES = 64 * 1024;
/** The largest text one lane session event may carry (the domain's own bound). */
const MAX_EVENT_TEXT_CHARS = LANE_SESSION_EVENT_LIMITS.maxStringLength;
const MAX_SUMMARY_STRING = 512;
const MAX_DENIED_ACTIONS = 4096;
const RESERVED_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

const INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 4096,
  maxNodes: 32_768,
  maxStringLength: 1_048_576,
});

const OUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: MAX_DENIED_ACTIONS,
  maxNodes: 16_384,
  maxStringLength: MAX_OUT_BYTES,
});

// Built at runtime so the source carries no control-character literal.
const CONTROL_CHAR_PATTERN = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
);
const WITHHELD_FIELD = (name: string): string => `[withheld: secret-shaped (${name})]`;
const WITHHELD_LINE = (name: string): string => `[line withheld: secret-shaped (${name})]`;

/** Producer's one-line completion record, in exact field order and formats. */
const LAST_LINE_PATTERN =
  /^end=(?<end>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) exit=(?<exit>0|[1-9][0-9]*) secs=(?<secs>0|[1-9][0-9]*) tokens=(?<tokens>\?|[0-9]+) denied=(?<denied>0|[1-9][0-9]*) model=(?<model>[^-\s]\S*) mode=(?<mode>accept-edits|auto|plan|full) before=(?<before>none|[0-9a-f]{40}|[0-9a-f]{64})$/;

const FILE_KEYS = ['lock', 'out', 'err', 'last'] as const;
const INPUT_REQUIRED_KEYS = ['attemptId', 'files', 'observedAtIso'] as const;
const INPUT_OPTIONAL_KEYS = ['contentPolicy'] as const;

function unavailable(reason: AgyRunEventMapperRefusal): MapAgyRunFilesResult {
  return { outcome: 'unavailable', reason };
}

/** The first matching secret-pattern name, or null. */
function secretShapeOf(text: string): string | null {
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return pattern.name;
    }
  }
  for (const pattern of namedSecretPatterns()) {
    if (pattern.regex.test(text)) {
      return pattern.name;
    }
  }
  return null;
}

/** Refuses any reserved own key anywhere in an already snapshotted tree. */
function hasReservedOwnKey(root: unknown): boolean {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    visited += 1;
    if (visited > OUT_LIMITS.maxNodes) {
      return true;
    }
    if (node === null || typeof node !== 'object') {
      continue;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        stack.push(item);
      }
      continue;
    }
    for (const key of RESERVED_OWN_KEYS) {
      if (Object.hasOwn(node, key)) {
        return true;
      }
    }
    for (const value of Object.values(node)) {
      if (typeof value === 'object' && value !== null) {
        stack.push(value);
      }
    }
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Bounded summary string: cleaned text, withheld placeholder, or null to drop. */
function screenSummaryValue(value: string): string | null {
  if (value.length > MAX_SUMMARY_STRING || CONTROL_CHAR_PATTERN.test(value)) {
    return null;
  }
  const pattern = secretShapeOf(value);
  return pattern === null ? value : WITHHELD_FIELD(pattern);
}

/** Line-by-line redaction of full-mode text; null when text must be dropped. */
function screenTextLines(text: string): { text: string; redacted: boolean } | null {
  if (text.includes('\u0000')) {
    return null;
  }
  let redacted = false;
  const lines = text.split('\n').map((line) => {
    const pattern = secretShapeOf(line);
    if (pattern === null) {
      return line;
    }
    redacted = true;
    return WITHHELD_LINE(pattern);
  });
  const screened = lines.join('\n');
  // One event carries at most the domain's text bound: a longer text keeps
  // its final characters, so the head is dropped rather than refused. The
  // text is screened whole before the cut, so no secret-shaped fragment
  // survives the bound.
  return {
    text: screened.length > MAX_EVENT_TEXT_CHARS
      ? screened.slice(-MAX_EVENT_TEXT_CHARS)
      : screened,
    redacted,
  };
}

/** Builds and validates one event under the content policy. */
function buildEvent(
  source: LaneSessionEventSource,
  seq: number,
  kind: LaneSessionEvent['kind'],
  at: string,
  summary: LaneSessionEventSummary | Record<string, unknown>,
  rawText: string | undefined,
  contentPolicy: 'summaries' | 'full',
): LaneSessionEvent | null {
  const cleanedSummary: Record<string, unknown> = {};
  let redacted = false;
  for (const [key, value] of Object.entries(summary)) {
    if (typeof value === 'string') {
      const screened = screenSummaryValue(value);
      if (screened === null) {
        redacted = true;
        continue;
      }
      if (screened !== value) {
        redacted = true;
      }
      cleanedSummary[key] = screened;
      continue;
    }
    cleanedSummary[key] = value;
  }
  let text: string | undefined;
  if (contentPolicy === 'full' && kind !== 'gap' && rawText !== undefined) {
    const screened = screenTextLines(rawText);
    if (screened === null) {
      redacted = true;
    } else {
      text = screened.text;
      redacted = redacted || screened.redacted;
    }
  }
  const read = parseLaneSessionEvent(
    {
      schemaVersion: 1,
      source,
      seq,
      at,
      kind,
      summary: cleanedSummary,
      redaction: redacted ? 'redacted' : 'none',
      ...(text === undefined ? {} : { text }),
    },
    types.isProxy,
  );
  return read.ok ? read.event : null;
}

function appendGap(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  at: string,
): boolean {
  const read = createLaneSessionGapEvent(
    { source, afterSeq: events.length, missing: 1, at },
    types.isProxy,
  );
  if (!read.ok) {
    return false;
  }
  events.push(read.event);
  return true;
}

const OUT_SKIP = Symbol('out-skip');
const OUT_INVALID = Symbol('out-invalid');
type ParsedOut =
  | { readonly kind: 'record'; readonly record: Record<string, unknown> }
  | { readonly kind: typeof OUT_SKIP }
  | { readonly kind: typeof OUT_INVALID };

/** Parses and snapshots `out`; a parse failure while running is a skip, not a refusal. */
function parseOut(out: string, lockPresent: boolean): ParsedOut {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return { kind: lockPresent ? OUT_SKIP : OUT_INVALID };
  }
  const snapshot = snapshotPlainData(parsed, types.isProxy, OUT_LIMITS);
  if (!snapshot.ok || hasReservedOwnKey(snapshot.value)) {
    return { kind: OUT_INVALID };
  }
  if (!isPlainRecord(snapshot.value)) {
    return { kind: lockPresent ? OUT_SKIP : OUT_INVALID };
  }
  return { kind: 'record', record: snapshot.value };
}

function finalNonEmptyLine(last: string): string | null {
  const lines = last.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() !== '') {
      return lines[index];
    }
  }
  return null;
}

interface CompletionFacts {
  readonly at: string;
  readonly summary: LaneSessionEventSummary;
}

/** Validates the final `last` line and extracts its completion facts. */
function parseCompletion(line: string): CompletionFacts | null {
  const match = LAST_LINE_PATTERN.exec(line);
  if (match?.groups === undefined) {
    return null;
  }
  const { end, exit, secs } = match.groups;
  const iso = `${end.slice(0, 19)}.000Z`;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== iso) {
    return null;
  }
  const exitCode = Number(exit);
  const elapsedSecs = Number(secs);
  if (
    !Number.isSafeInteger(exitCode)
    || exitCode < 0
    || exitCode > 255
    || !Number.isSafeInteger(elapsedSecs)
    || !Number.isSafeInteger(elapsedSecs * 1000)
  ) {
    return null;
  }
  return { at: iso, summary: { exit: exitCode, elapsedMs: elapsedSecs * 1000 } };
}

function mapGuarded(input: unknown): MapAgyRunFilesResult {
  const snapshot = snapshotPlainData(input, types.isProxy, INPUT_LIMITS);
  if (!snapshot.ok || hasReservedOwnKey(snapshot.value)) {
    return unavailable('invalid-input');
  }
  const record = readPlainRecordWithOptionalKeys(
    snapshot.value,
    INPUT_REQUIRED_KEYS,
    INPUT_OPTIONAL_KEYS,
  );
  if (record === null) {
    return unavailable('invalid-input');
  }
  const attemptId = record.attemptId;
  if (typeof attemptId !== 'string' || attemptId.length < 1 || attemptId.length > 128) {
    return unavailable('invalid-attempt-id');
  }
  const observedAtIso = record.observedAtIso;
  if (!isCanonicalIso(observedAtIso)) {
    return unavailable('invalid-timestamp');
  }
  let contentPolicy: 'summaries' | 'full' = 'summaries';
  if (record.contentPolicy !== undefined) {
    if (record.contentPolicy !== 'summaries' && record.contentPolicy !== 'full') {
      return unavailable('invalid-content-policy');
    }
    contentPolicy = record.contentPolicy;
  }
  const files = readExactPlainRecord(record.files, FILE_KEYS);
  if (files === null) {
    return unavailable('invalid-files');
  }
  for (const key of FILE_KEYS) {
    const value = files[key];
    if (value !== null && typeof value !== 'string') {
      return unavailable('invalid-files');
    }
  }
  const lock = files.lock as string | null;
  const out = files.out as string | null;
  const err = files.err as string | null;
  const last = files.last as string | null;

  // Byte bounds run before any JSON or line parsing.
  if (lock !== null && Buffer.byteLength(lock, 'utf8') > MAX_LOCK_BYTES) {
    return unavailable('oversized-lock');
  }
  if (last !== null && Buffer.byteLength(last, 'utf8') > MAX_LAST_BYTES) {
    return unavailable('oversized-last');
  }
  if (out !== null && Buffer.byteLength(out, 'utf8') > MAX_OUT_BYTES) {
    return unavailable('oversized-out');
  }

  const source: LaneSessionEventSource = Object.freeze({ attemptId, kind: 'runner' });
  const events: LaneSessionEvent[] = [];
  const push = (event: LaneSessionEvent | null): boolean => {
    if (event === null) {
      return false;
    }
    events.push(event);
    return true;
  };

  // Seq 1 is always a status so a held cursor stays aligned when the lock goes away.
  const lockLines = lock === null ? [] : lock.split('\n');
  const lockModel = lockLines.length >= 3 && lockLines[2].length > 0 ? lockLines[2] : undefined;
  const initialSummary: Record<string, unknown> =
    lockModel === undefined ? {} : { model: lockModel };
  if (!push(buildEvent(source, 1, 'status', observedAtIso, initialSummary, undefined, contentPolicy))) {
    return unavailable('invalid-stream');
  }

  if (err !== null && err !== '') {
    if (err.length > MAX_EVENT_TEXT_CHARS) {
      if (!appendGap(events, source, observedAtIso)) {
        return unavailable('invalid-stream');
      }
    }
    const errorText = err.length > MAX_EVENT_TEXT_CHARS ? err.slice(-MAX_EVENT_TEXT_CHARS) : err;
    if (!push(buildEvent(source, events.length + 1, 'error', observedAtIso, {}, errorText, contentPolicy))) {
      return unavailable('invalid-stream');
    }
  }

  if (out !== null && out.trim() !== '') {
    const parsedOut = parseOut(out, lock !== null);
    if (parsedOut.kind === OUT_INVALID) {
      return unavailable('invalid-out');
    }
    if (parsedOut.kind === 'record') {
      const denied = parsedOut.record.denied_actions;
      let actions: readonly unknown[] = [];
      if (denied !== undefined) {
        const bounded = readBoundedDenseArray(denied, MAX_DENIED_ACTIONS);
        if (bounded === null) {
          return unavailable('invalid-out');
        }
        actions = bounded.array;
      }
      for (const entry of actions) {
        if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'action')) {
          return unavailable('invalid-out');
        }
        const action = entry.action;
        if (typeof action !== 'string') {
          return unavailable('invalid-out');
        }
        if (action.length > MAX_SUMMARY_STRING || CONTROL_CHAR_PATTERN.test(action)) {
          continue;
        }
        if (!push(buildEvent(source, events.length + 1, 'tool-call', observedAtIso, { tool: action }, undefined, contentPolicy))) {
          return unavailable('invalid-stream');
        }
      }
      const response = parsedOut.record.response;
      if (typeof response !== 'string') {
        return unavailable('invalid-out');
      }
      // A response longer than one event's text bound is carried as its final
      // characters. The event sequence does not depend on the content policy,
      // so a held cursor stays right under both policies.
      if (!push(buildEvent(source, events.length + 1, 'message', observedAtIso, {}, response, contentPolicy))) {
        return unavailable('invalid-stream');
      }
    }
  }

  if (lock === null && last !== null) {
    const finalLine = finalNonEmptyLine(last);
    if (finalLine !== null) {
      const completion = parseCompletion(finalLine);
      if (completion === null) {
        if (!appendGap(events, source, observedAtIso)) {
          return unavailable('invalid-stream');
        }
      } else if (!push(buildEvent(source, events.length + 1, 'status', completion.at, completion.summary, undefined, contentPolicy))) {
        return unavailable('invalid-stream');
      }
    }
  }

  const validated = validateLaneSessionEventStream(events, types.isProxy, source);
  if (!validated.ok) {
    return unavailable('invalid-stream');
  }
  return { outcome: 'mapped', events: validated.events };
}

/**
 * Maps one run directory's texts to validated lane session events, or returns a
 * typed `unavailable` refusal. No file, clock or environment is read.
 */
export function mapAgyRunFiles(input: unknown): MapAgyRunFilesResult {
  try {
    return mapGuarded(input);
  } catch {
    return unavailable('invalid-input');
  }
}
