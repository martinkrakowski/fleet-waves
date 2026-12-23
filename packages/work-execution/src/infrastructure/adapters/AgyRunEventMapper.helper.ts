/**
 * Pure mapping of one run directory's already-read texts (`lock`, `out`, `err`,
 * `last`) to validated `LaneSessionEvent` records. The caller owns all reading;
 * this helper reads no file, no clock and no environment. Every input is
 * snapshotted and schema-checked before use, oversized texts are refused before
 * parsing, and every failure path is a typed `unavailable` result.
 *
 * Under `summaries` (the default) no event carries file text. Under `full`,
 * `error` and `message` events carry screened text cut to one event's bound.
 * The long `err` text still reports its dropped head with a gap event, because
 * that decision uses the raw length only.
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
/** One event's text bound, also the raw `err` length after which a gap is reported. */
const MAX_EVENT_TEXT_CHARS = LANE_SESSION_EVENT_LIMITS.maxStringLength;
const MAX_SUMMARY_STRING = 512;
const MAX_DENIED_ACTIONS = 4096;
const MAX_ATTEMPT_ID_LENGTH = 128;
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

/** A private key block marker; the capture says whether it opens or closes a block. */
const KEY_MARKER_PATTERN = /(BEGIN|END) [A-Z0-9 ]{0,60}PRIVATE KEY/g;

/** Producer's one-line completion record, in exact field order and formats. */
const LAST_LINE_PATTERN =
  /^end=(?<end>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) exit=(?<exit>0|[1-9][0-9]*) secs=(?<secs>0|[1-9][0-9]*) tokens=(?<tokens>\?|[0-9]+) denied=(?<denied>0|[1-9][0-9]*) model=(?<model>[^-\s]\S*) mode=(?<mode>accept-edits|auto|plan|full) before=(?<before>none|[0-9a-f]{40}|[0-9a-f]{64})$/;

const FILE_KEYS = ['lock', 'out', 'err', 'last'] as const;
const INPUT_REQUIRED_KEYS = ['attemptId', 'files', 'observedAtIso'] as const;
const INPUT_OPTIONAL_KEYS = ['contentPolicy'] as const;

interface AgyRunTexts {
  readonly lock: string | null;
  readonly out: string | null;
  readonly err: string | null;
  readonly last: string | null;
}

interface ValidInput {
  readonly attemptId: string;
  readonly observedAtIso: string;
  readonly files: AgyRunTexts;
  readonly contentPolicy: 'summaries' | 'full';
}

type InputRead =
  | { readonly ok: true; readonly input: ValidInput }
  | { readonly ok: false; readonly reason: AgyRunEventMapperRefusal };

type StepResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AgyRunEventMapperRefusal };

const STEP_OK: StepResult = { ok: true };
const INVALID_OUT: StepResult = { ok: false, reason: 'invalid-out' };
const INVALID_STREAM: StepResult = { ok: false, reason: 'invalid-stream' };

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

/** Screens every string summary value and reports whether any was changed. */
function screenSummary(summary: LaneSessionEventSummary): {
  readonly summary: Record<string, unknown>;
  readonly redacted: boolean;
} {
  const cleaned: Record<string, unknown> = {};
  let redacted = false;
  for (const [key, value] of Object.entries(summary)) {
    if (typeof value !== 'string') {
      cleaned[key] = value;
      continue;
    }
    const screened = screenSummaryValue(value);
    if (screened === null) {
      redacted = true;
      continue;
    }
    redacted = redacted || screened !== value;
    cleaned[key] = screened;
  }
  return { summary: cleaned, redacted };
}

type ScreenedText =
  | { readonly kind: 'text'; readonly text: string; readonly redacted: boolean }
  | { readonly kind: 'drop' };

/**
 * Which lines belong to a private key block: each marker line, everything
 * through the closing line (or the end of the text when none follows), and,
 * for a closing line with no opening one, everything since the last marker.
 */
function keyBlockLines(lines: readonly string[]): readonly boolean[] {
  const inBlock: boolean[] = [];
  let open = false;
  let afterMarker = 0;
  lines.forEach((line, index) => {
    const markers = Array.from(line.matchAll(KEY_MARKER_PATTERN), (match) => match[1]);
    if (markers.length === 0) {
      inBlock.push(open);
      return;
    }
    if (!open && markers[0] === 'END') {
      inBlock.fill(true, afterMarker);
    }
    inBlock.push(true);
    open = markers.at(-1) === 'BEGIN';
    afterMarker = index + 1;
  });
  return inBlock;
}

/** Replaces secret-shaped lines, and each run of key block lines, by a placeholder. */
function withholdLines(text: string): { readonly joined: string; readonly redacted: boolean } {
  const lines = text.split('\n');
  const inBlock = keyBlockLines(lines);
  const kept: string[] = [];
  let redacted = false;
  lines.forEach((line, index) => {
    if (inBlock[index]) {
      redacted = true;
      if (!inBlock[index - 1]) {
        kept.push(WITHHELD_LINE('private-key-block'));
      }
      return;
    }
    const pattern = secretShapeOf(line);
    redacted = redacted || pattern !== null;
    kept.push(pattern === null ? line : WITHHELD_LINE(pattern));
  });
  return { joined: kept.join('\n'), redacted };
}

/**
 * Screens the whole text by line, then tests the joined text and the cut
 * text as wholes so neither a cross-line match nor a cut-created match survives.
 * `redacted` reflects the whole text, even if the cut removes a placeholder.
 */
function screenTextLines(text: string): ScreenedText {
  if (text.includes('\u0000')) {
    return { kind: 'drop' };
  }
  const { joined, redacted } = withholdLines(text);
  if (secretShapeOf(joined) !== null) {
    return { kind: 'drop' };
  }
  const cut = joined.length > MAX_EVENT_TEXT_CHARS
    ? joined.slice(-MAX_EVENT_TEXT_CHARS)
    : joined;
  if (secretShapeOf(cut) !== null) {
    return { kind: 'drop' };
  }
  return { kind: 'text', text: cut, redacted };
}

/** Builds and validates one event, carrying screened text only under `full`. */
function buildEvent(
  source: LaneSessionEventSource,
  seq: number,
  kind: LaneSessionEvent['kind'],
  at: string,
  summary: LaneSessionEventSummary,
  rawText: string | undefined,
  contentPolicy: 'summaries' | 'full',
): LaneSessionEvent | null {
  const screened = screenSummary(summary);
  let redacted = screened.redacted;
  let text: string | undefined;
  if (contentPolicy === 'full' && kind !== 'gap' && rawText !== undefined) {
    const screenedText = screenTextLines(rawText);
    if (screenedText.kind === 'drop') {
      redacted = true;
    } else {
      text = screenedText.text;
      redacted = redacted || screenedText.redacted;
    }
  }
  const read = parseLaneSessionEvent(
    {
      schemaVersion: 1,
      source,
      seq,
      at,
      kind,
      summary: screened.summary,
      redaction: redacted ? 'redacted' : 'none',
      ...(text === undefined ? {} : { text }),
    },
    types.isProxy,
  );
  return read.ok ? read.event : null;
}

/** Appends one validated event at the next contiguous seq; false when refused. */
function pushEvent(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  kind: LaneSessionEvent['kind'],
  at: string,
  summary: LaneSessionEventSummary,
  rawText: string | undefined,
  contentPolicy: 'summaries' | 'full',
): boolean {
  const event = buildEvent(source, events.length + 1, kind, at, summary, rawText, contentPolicy);
  if (event === null) {
    return false;
  }
  events.push(event);
  return true;
}

/** Appends one gap event covering the single seq after the current tail. */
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

/** The model on line 3 of a held lock, if any. */
function lockModel(lock: string | null): string | undefined {
  if (lock === null) {
    return undefined;
  }
  const line = lock.split('\n')[2];
  return line !== undefined && line.length > 0 ? line : undefined;
}

/** Seq 1 is always a status so a held cursor stays aligned when the lock goes away. */
function appendInitialStatus(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  lock: string | null,
  at: string,
  contentPolicy: 'summaries' | 'full',
): boolean {
  const model = lockModel(lock);
  return pushEvent(
    events, source, 'status', at, model === undefined ? {} : { model }, undefined, contentPolicy,
  );
}

/** One error event for any err text, preceded by a gap when the head was dropped. */
function appendErrEvents(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  err: string | null,
  at: string,
  contentPolicy: 'summaries' | 'full',
): boolean {
  if (err === null || err === '') {
    return true;
  }
  if (err.length > MAX_EVENT_TEXT_CHARS && !appendGap(events, source, at)) {
    return false;
  }
  return pushEvent(events, source, 'error', at, {}, err, contentPolicy);
}

type ParsedOut =
  | { readonly kind: 'record'; readonly record: Record<string, unknown> }
  | { readonly kind: 'skip' }
  | { readonly kind: 'gap' }
  | { readonly kind: 'invalid' };

/** Parses and snapshots `out` once; a parse failure while running is a skip, not a refusal. */
function parseOut(out: string, lockPresent: boolean): ParsedOut {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return { kind: lockPresent ? 'skip' : 'gap' };
  }
  const snapshot = snapshotPlainData(parsed, types.isProxy, OUT_LIMITS);
  if (!snapshot.ok || hasReservedOwnKey(snapshot.value)) {
    return { kind: 'invalid' };
  }
  if (!isPlainRecord(snapshot.value)) {
    return { kind: lockPresent ? 'skip' : 'invalid' };
  }
  return { kind: 'record', record: snapshot.value };
}

type ActionRead =
  | { readonly kind: 'tool'; readonly action: string }
  | { readonly kind: 'drop' }
  | { readonly kind: 'invalid' };

/** One `denied_actions` entry: a usable tool name, a dropped one, or a refusal. */
function deniedActionTool(entry: unknown): ActionRead {
  if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'action')) {
    return { kind: 'invalid' };
  }
  const action = entry.action;
  if (typeof action !== 'string') {
    return { kind: 'invalid' };
  }
  if (action.length > MAX_SUMMARY_STRING || CONTROL_CHAR_PATTERN.test(action)) {
    return { kind: 'drop' };
  }
  return { kind: 'tool', action };
}

/** Appends one tool-call event per usable `denied_actions` entry. */
function appendToolCalls(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  denied: unknown,
  at: string,
  contentPolicy: 'summaries' | 'full',
): StepResult {
  if (denied === undefined) {
    return STEP_OK;
  }
  const bounded = readBoundedDenseArray(denied, MAX_DENIED_ACTIONS);
  if (bounded === null) {
    return INVALID_OUT;
  }
  for (const entry of bounded.array) {
    const tool = deniedActionTool(entry);
    if (tool.kind === 'invalid') {
      return INVALID_OUT;
    }
    if (tool.kind === 'drop') {
      continue;
    }
    if (!pushEvent(events, source, 'tool-call', at, { tool: tool.action }, undefined, contentPolicy)) {
      return INVALID_STREAM;
    }
  }
  return STEP_OK;
}

/** Appends the tool-call and message events of one parsed `out` record. */
function appendOutRecord(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  record: Record<string, unknown>,
  at: string,
  contentPolicy: 'summaries' | 'full',
): StepResult {
  const toolCalls = appendToolCalls(events, source, record.denied_actions, at, contentPolicy);
  if (!toolCalls.ok) {
    return toolCalls;
  }
  if (typeof record.response !== 'string') {
    return INVALID_OUT;
  }
  return pushEvent(events, source, 'message', at, {}, record.response, contentPolicy)
    ? STEP_OK : INVALID_STREAM;
}

/** Appends the `out` events; unparsable finished text becomes one gap. */
function appendOutEvents(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  out: string | null,
  lockPresent: boolean,
  at: string,
  contentPolicy: 'summaries' | 'full',
): StepResult {
  if (out === null || out.trim() === '') {
    return STEP_OK;
  }
  const parsed = parseOut(out, lockPresent);
  if (parsed.kind === 'invalid') {
    return INVALID_OUT;
  }
  if (parsed.kind === 'skip') {
    return STEP_OK;
  }
  if (parsed.kind === 'gap') {
    return appendGap(events, source, at) ? STEP_OK : INVALID_STREAM;
  }
  return appendOutRecord(events, source, parsed.record, at, contentPolicy);
}

/** The final non-empty line of `last`, or null. */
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
  return { at: new Date(parsed).toISOString(), summary: { exit: exitCode, elapsedMs: elapsedSecs * 1000 } };
}

/**
 * Appends the completion status of a finished run, or one gap when the final
 * line is malformed. Never falls back to an earlier run's line.
 */
function appendCompletion(
  events: LaneSessionEvent[],
  source: LaneSessionEventSource,
  last: string | null,
  lockPresent: boolean,
  at: string,
  contentPolicy: 'summaries' | 'full',
): boolean {
  if (lockPresent || last === null) {
    return true;
  }
  const finalLine = finalNonEmptyLine(last);
  if (finalLine === null) {
    return true;
  }
  const completion = parseCompletion(finalLine);
  if (completion === null) {
    return appendGap(events, source, at);
  }
  return pushEvent(
    events, source, 'status', completion.at, completion.summary, undefined, contentPolicy,
  );
}

/** Reads the four file texts, each a string or null. */
function readFiles(value: unknown): AgyRunTexts | null {
  const files = readExactPlainRecord(value, FILE_KEYS);
  if (files === null) {
    return null;
  }
  for (const key of FILE_KEYS) {
    const text = files[key];
    if (text !== null && typeof text !== 'string') {
      return null;
    }
  }
  return {
    lock: files.lock as string | null,
    out: files.out as string | null,
    err: files.err as string | null,
    last: files.last as string | null,
  };
}

/** Checks the closed input schema and returns its typed fields. */
function readValidInput(record: Record<string, unknown>): InputRead {
  const attemptId = record.attemptId;
  if (typeof attemptId !== 'string' || attemptId.length < 1 || attemptId.length > MAX_ATTEMPT_ID_LENGTH) {
    return { ok: false, reason: 'invalid-attempt-id' };
  }
  const observedAtIso = record.observedAtIso;
  if (!isCanonicalIso(observedAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const contentPolicy = record.contentPolicy === undefined ? 'summaries' : record.contentPolicy;
  if (contentPolicy !== 'summaries' && contentPolicy !== 'full') {
    return { ok: false, reason: 'invalid-content-policy' };
  }
  const files = readFiles(record.files);
  if (files === null) {
    return { ok: false, reason: 'invalid-files' };
  }
  return { ok: true, input: { attemptId, observedAtIso, files, contentPolicy } };
}

/** The first oversized text, in UTF-8 bytes, checked before any parsing. */
function firstOversized(files: AgyRunTexts): AgyRunEventMapperRefusal | null {
  if (files.lock !== null && Buffer.byteLength(files.lock, 'utf8') > MAX_LOCK_BYTES) {
    return 'oversized-lock';
  }
  if (files.last !== null && Buffer.byteLength(files.last, 'utf8') > MAX_LAST_BYTES) {
    return 'oversized-last';
  }
  if (files.out !== null && Buffer.byteLength(files.out, 'utf8') > MAX_OUT_BYTES) {
    return 'oversized-out';
  }
  return null;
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
  const read = readValidInput(record);
  if (!read.ok) {
    return unavailable(read.reason);
  }
  const { attemptId, observedAtIso, files, contentPolicy } = read.input;
  const oversized = firstOversized(files);
  if (oversized !== null) {
    return unavailable(oversized);
  }
  const source: LaneSessionEventSource = Object.freeze({ attemptId, kind: 'runner' });
  const events: LaneSessionEvent[] = [];
  if (!appendInitialStatus(events, source, files.lock, observedAtIso, contentPolicy)) {
    return unavailable('invalid-stream');
  }
  if (!appendErrEvents(events, source, files.err, observedAtIso, contentPolicy)) {
    return unavailable('invalid-stream');
  }
  const outStep = appendOutEvents(
    events, source, files.out, files.lock !== null, observedAtIso, contentPolicy,
  );
  if (!outStep.ok) {
    return unavailable(outStep.reason);
  }
  if (!appendCompletion(
    events, source, files.last, files.lock !== null, observedAtIso, contentPolicy,
  )) {
    return unavailable('invalid-stream');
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
