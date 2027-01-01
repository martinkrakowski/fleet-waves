/**
 * A pure planner for one append to a lane watch log.
 *
 * The planner turns new whole lines of lane output into exact, sanitised
 * append text. It performs no I/O and keeps no state: the caller supplies the
 * private key block state, the bytes already charged against the cap and the
 * cap itself, and receives the state for the next call. The untrusted input is
 * decoded once through `snapshotPlainData`; only the frozen copy is read
 * afterwards. No getter or Proxy trap runs, and every refusal is the typed
 * `invalid-input` result rather than an exception.
 *
 * The redaction is the watch stream's own: every line is redacted with
 * `redactInPemContext`, so a private key header and the base64 body lines
 * that follow it are redacted as one block. A private key may span two calls,
 * so the block state crosses the call boundary in the `inPem` field.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import { redactInPemContext, WATCH_BUFFER_LIMITS } from './watch-stream.js';

/** The largest source chunk accepted by one planner call. */
const MAX_CHUNK_CHARS = 262_144;

/** The fixed line appended after the log's byte cap is reached. */
const CUT_SIGN = '[watch log cut: size limit]';

/**
 * Control characters other than tab, the Unicode line separators, and the
 * bidi controls that may reorder displayed text.
 */
const UNSAFE_LOG_CHARACTER =
  /(?!\t)[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** The one-character replacement for every unsafe log character. */
const REPLACEMENT_CHARACTER = '\uFFFD';

const INPUT_KEYS: readonly string[] = ['chunk', 'inPem', 'written', 'capBytes'];

/**
 * The root record has four fields and one string field of at most 262 144
 * characters. `maxArrayLength: 0` refuses a filled array before its elements
 * are walked, while `maxKeys` bounds a record before any extra key is read.
 */
const INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1,
  maxKeys: INPUT_KEYS.length,
  maxArrayLength: 0,
  maxNodes: INPUT_KEYS.length + 1,
  maxStringLength: MAX_CHUNK_CHARS,
});

/** The caller's state and the new whole lines. */
export interface WatchLogAppendInput {
  /** Empty, or whole lines: the last character is a line feed. */
  readonly chunk: string;
  /** True when the previous call ended inside a private key block. */
  readonly inPem: boolean;
  readonly written: number;
  readonly capBytes: number;
}

/** The exact text and next state for one watch-log append. */
export interface WatchLogAppendPlan {
  readonly ok: true;
  readonly appendText: string;
  /** True when this append ended inside a private key block. */
  readonly inPem: boolean;
  readonly written: number;
  readonly cut: boolean;
  readonly dropped: number;
}

/** A typed refusal or the plan for one append. */
export type WatchLogAppendPlanResult =
  | WatchLogAppendPlan
  | { readonly ok: false; readonly reason: 'invalid-input' };

interface RedactedLines {
  readonly lines: readonly string[];
  readonly dropped: number;
  readonly inPem: boolean;
}

interface CappedText {
  readonly appendText: string;
  readonly written: number;
  readonly cut: boolean;
}

const INVALID_INPUT: WatchLogAppendPlanResult = Object.freeze({
  ok: false as const,
  reason: 'invalid-input' as const,
});

const UTF8_ENCODER = new TextEncoder();

/** The UTF-8 byte cost of the cut sign, including its line feed. */
const CUT_SIGN_BYTES = UTF8_ENCODER.encode(CUT_SIGN).byteLength + 1;

/** Whether a byte counter is a non-negative safe integer. */
function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether the frozen snapshot has exactly the four input fields. */
function hasExactInputKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  if (keys.length !== INPUT_KEYS.length) {
    return false;
  }
  return INPUT_KEYS.every((key) => keys.includes(key));
}

/** Whether the frozen input fields have their declared types and bounds. */
function hasValidFields(record: Record<string, unknown>): boolean {
  const chunk = record['chunk'];
  if (typeof chunk !== 'string' || chunk.length > MAX_CHUNK_CHARS) {
    return false;
  }
  if (typeof record['inPem'] !== 'boolean') {
    return false;
  }
  return isCounter(record['written']) && isCounter(record['capBytes']);
}

/**
 * Decodes the one untrusted input record and validates its fields. The
 * snapshot runs the Proxy detector before reflection, refuses accessors and
 * non-plain values, and bounds every string before this function reads it.
 */
function readInput(input: unknown, isProxy: IsProxy): WatchLogAppendInput | null {
  const snapshot = snapshotPlainData(input, isProxy, INPUT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!hasExactInputKeys(record) || !hasValidFields(record)) {
    return null;
  }
  return record as unknown as WatchLogAppendInput;
}

/** Removes one carriage return immediately before a line feed. */
function withoutCarriageReturn(line: string): string {
  if (line.endsWith('\r')) {
    return line.slice(0, -1);
  }
  return line;
}

/**
 * Splits a chunk of whole lines at its line feeds. Null when the last line is
 * unterminated. A line longer than the redactor's line bound is returned as it
 * was read; the redaction step replaces it with the fixed dropped sign.
 */
function splitWholeLines(chunk: string): readonly string[] | null {
  if (chunk === '') {
    return [];
  }
  if (!chunk.endsWith('\n')) {
    return null;
  }
  return chunk.slice(0, -1).split('\n').map(withoutCarriageReturn);
}

/**
 * The fixed line written in place of one source line longer than the line
 * bound. No fragment of the dropped line is ever written. Exported for the
 * step that calls the planner and skips such a line itself.
 */
export const WATCH_LINE_DROPPED_SIGN = '[watch line dropped: too long]';

/**
 * The overlap between the windows an over-long line is read in, so a private
 * key marker is never split between two windows. A marker is at most 80
 * characters long, so each one is whole in at least one window.
 */
export const PEM_CONTEXT_OVERLAP_CHARS = 128;

/**
 * Reads the private key context of one whole line longer than the redactor's
 * line bound. `redactInPemContext` scans only the first `maxLineChars`
 * characters of its line, so the line is walked in overlapping windows that
 * keep every header, footer and marker whole; each window is at most the
 * line bound, so the redactor never truncates one. A key header anywhere in
 * the line that no later key footer closes opens the context for the lines
 * after the line; a footer as the last marker closes it; a line without any
 * key marker leaves the context as it was. A window the redaction refuses
 * counts as open: what that part of the line held is unknown.
 *
 * The answer is exact for a whole line. For a line read in pieces it is exact
 * only when the last `PEM_CONTEXT_OVERLAP_CHARS` characters of one piece
 * stand in front of the next, so a marker split across the boundary is still
 * read whole.
 *
 * Cost bound: `O(line length * P)` over the `P` registry rules.
 */
export function pemContextAfterOverlongLine(line: string, inPem: boolean): boolean {
  let state = inPem;
  let start = 0;
  while (start < line.length) {
    const end = Math.min(line.length, start + WATCH_BUFFER_LIMITS.maxLineChars);
    const result = redactInPemContext(line.slice(start, end), state);
    if (!result.ok) {
      return true;
    }
    state = result.inPem;
    if (end >= line.length) {
      break;
    }
    start = end - PEM_CONTEXT_OVERLAP_CHARS;
  }
  return state;
}

/**
 * Redacts every line in the private key context of the lines before it. A
 * refused line is left out and counted, and the context counts as open after
 * it, because what the line held is unknown. A line longer than the
 * redactor's line bound is never written: it is replaced by the fixed sign,
 * and the whole line is still read for the context, so a key header past the
 * bound opens the block for the lines that follow.
 *
 * Cost bound: `O(characters of the chunk * P)`, `P` the number of registry
 * rules.
 */
function redactLines(lines: readonly string[], inPem: boolean): RedactedLines {
  const redacted: string[] = [];
  let dropped = 0;
  let currentPem = inPem;
  for (const line of lines) {
    if (line.length > WATCH_BUFFER_LIMITS.maxLineChars) {
      currentPem = pemContextAfterOverlongLine(line, currentPem);
      redacted.push(WATCH_LINE_DROPPED_SIGN);
      continue;
    }
    const result = redactInPemContext(line, currentPem);
    if (!result.ok) {
      dropped += 1;
      currentPem = true;
      continue;
    }
    currentPem = result.inPem;
    redacted.push(result.line);
  }
  return { lines: redacted, dropped, inPem: currentPem };
}

/**
 * Replaces each unsafe character with one replacement character. The text is
 * never shortened at that point, so parts separated by one cannot join and
 * the writer's character bound still holds.
 */
function replaceUnsafeCharacters(line: string): string {
  return line.replace(UNSAFE_LOG_CHARACTER, REPLACEMENT_CHARACTER);
}

/** Joins complete lines, with one line feed after every line. */
function joinLines(lines: readonly string[]): string {
  if (lines.length === 0) {
    return '';
  }
  return `${lines.join('\n')}\n`;
}

/** The UTF-8 byte cost of one complete output line, including its line feed. */
function outputLineBytes(line: string): number {
  return UTF8_ENCODER.encode(line).byteLength + 1;
}

/**
 * Keeps the longest whole-line prefix that fits beside the fixed cut sign.
 * The sign's own UTF-8 cost is charged against the cap before any source line
 * is kept. If even the sign cannot fit, the append is empty rather than
 * exceeding the cap. The returned `written` is advanced to the cap on a cut:
 * the input has no separate cut bit, so the cap is the durable signal that
 * every later call must append nothing.
 */
function capLines(lines: readonly string[], written: number, capBytes: number): CappedText {
  const remaining = capBytes - written;
  let totalBytes = 0;
  for (const line of lines) {
    totalBytes += outputLineBytes(line);
  }

  if (totalBytes <= remaining) {
    return { appendText: joinLines(lines), written: written + totalBytes, cut: false };
  }

  if (CUT_SIGN_BYTES > remaining) {
    return { appendText: '', written: capBytes, cut: true };
  }

  const kept: string[] = [];
  const bodyCapacity = remaining - CUT_SIGN_BYTES;
  let used = 0;
  for (const line of lines) {
    const lineBytes = outputLineBytes(line);
    if (used + lineBytes > bodyCapacity) {
      break;
    }
    kept.push(line);
    used += lineBytes;
  }

  return { appendText: `${joinLines(kept)}${CUT_SIGN}\n`, written: capBytes, cut: true };
}

/**
 * Plans one append to `<stateDir>/watch-logs/<runId>.log`.
 *
 * The function is total: malformed, hostile or missing input produces
 * `{ ok: false, reason: 'invalid-input' }` and never throws. A chunk whose
 * last line is unterminated is refused whole, also when the log is full; a
 * line longer than the line bound is not refused, but replaced by the fixed
 * dropped sign.
 */
export function planWatchLogAppend(input: unknown, isProxy: IsProxy): WatchLogAppendPlanResult {
  try {
    const valid = readInput(input, isProxy);
    if (valid === null) {
      return INVALID_INPUT;
    }
    const lines = splitWholeLines(valid.chunk);
    if (lines === null) {
      return INVALID_INPUT;
    }

    if (valid.written >= valid.capBytes) {
      return Object.freeze({
        ok: true as const,
        appendText: '',
        inPem: valid.inPem,
        written: valid.written,
        cut: true,
        dropped: 0,
      });
    }

    const redacted = redactLines(lines, valid.inPem);
    const safeLines = redacted.lines.map(replaceUnsafeCharacters);
    const capped = capLines(safeLines, valid.written, valid.capBytes);
    return Object.freeze({
      ok: true as const,
      appendText: capped.appendText,
      inPem: redacted.inPem,
      written: capped.written,
      cut: capped.cut,
      dropped: redacted.dropped,
    });
  } catch {
    return INVALID_INPUT;
  }
}
