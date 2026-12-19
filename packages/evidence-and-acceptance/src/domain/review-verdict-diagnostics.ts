/**
 * CB35: the pure diagnostic classifier for a reviewer reply that could not be
 * read. It turns raw reviewer text into bounded diagnostic metadata and
 * nothing else: one fixed reason code, a clamped byte length and a clamped
 * fence count — or a typed refusal. The result never carries reviewer text, a
 * fence body, a path, a message, or a secret-shaped substring.
 *
 * The opencode transport reads a verdict only from one schema-valid trailing
 * ```json fence; the api transport decodes an already-built object and never
 * sees fence text. This module classifies the raw string of a reply neither
 * transport could read. It changes neither transport.
 *
 * Pure domain: no I/O, no logging, no thrown error. Every refusal is a typed
 * result. The caller-supplied options object is read through the injected
 * plain-data snapshot only — the module never reflects over it itself and
 * never copies the snapshot's refusal path.
 *
 * Cost bound: a non-string reply and a reply longer than
 * `MAX_REVIEW_REPLY_LENGTH` (512,000 characters) are refused in constant time
 * (no fence scan, no byte encode). Every other reply is scanned once in
 * `O(n)` time and `O(n)` space, with `n <= 512,000` characters bounding the
 * untrusted-block strip, the fence count, the duplicate-key walk and the
 * verdict-key walk. The verdict-key walk keeps an explicit depth counter
 * capped at `MAX_JSON_SCAN_DEPTH` (256) and never recurses, and it stores at
 * most the seven characters of the `verdict` key.
 */

import {
  FENCE_CLOSE,
  FENCE_OPEN,
  INFO_JSON,
  MAX_REVIEW_REPLY_LENGTH,
  classifyUnreadableReviewAnswer,
  extractSingleTrailingJsonFence,
  scanUntrustedEchoBlocks,
} from './review-answer-schema.js';
import { MAX_JSON_SCAN_DEPTH, checkJsonDuplicateKeys } from './json-duplicate-keys.js';

/** The ceiling of the reported byte length of one reply. */
export const MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES = 512_000;

/** The ceiling of the reported number of json fences of one reply. */
export const MAX_REVIEW_VERDICT_FENCE_COUNT = 32;

/** The seven fixed reason codes of an unreadable reviewer reply. */
export const REVIEW_VERDICT_REASON_CODES = [
  'empty-output',
  'missing-json-fence',
  'multiple-json-fences',
  'truncated-fence',
  'invalid-json',
  'non-object-root',
  'missing-verdict-field',
] as const;
export type ReviewVerdictReasonCode = (typeof REVIEW_VERDICT_REASON_CODES)[number];

/**
 * The trusted proxy detector of the injected plain-data snapshot. The module
 * never calls it itself: the snapshot does.
 */
export type IsProxy = (value: unknown) => boolean;

/**
 * The plain-data snapshot of the injected guard: own enumerable string data
 * properties of plain objects, copied onto a null-prototype frozen record.
 * The module takes it as an argument, so this context carries no dependency
 * on the shared package.
 */
export type SnapshotPlainData = (
  value: unknown,
  isProxy: IsProxy,
  limits?: {
    readonly maxDepth?: number;
    readonly maxKeys?: number;
    readonly maxArrayLength?: number;
    readonly maxNodes?: number;
    readonly maxStringLength?: number;
  },
) =>
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string; readonly path: string | null };

/**
 * The limits the options object is snapshotted under: no key is ever read
 * (`maxKeys: 0`), no array element is ever read (`maxArrayLength: 0`), no
 * string is ever kept (`maxStringLength: 0`), and the walk stops after four
 * nodes (`maxNodes: 4`, at least one because the shared normalizer refuses
 * fewer). A conforming snapshot therefore refuses at the first extra key or
 * the first array element, after one enumeration.
 */
export const OPTION_SNAPSHOT_LIMITS: Readonly<{
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxNodes: number;
  readonly maxStringLength: number;
}> = Object.freeze({
  maxDepth: 1,
  maxKeys: 0,
  maxArrayLength: 0,
  maxNodes: 4,
  maxStringLength: 0,
});

/**
 * Every way this classifier can refuse. The first five are its own; the rest
 * are the exact refusal tokens of the plain-data snapshot, surfaced as they
 * are reported.
 */
export type ReviewVerdictDiagnosticRefusal =
  | 'not-string'
  | 'too-large'
  | 'hostile-options'
  | 'detector-rejected'
  | 'unclassified'
  | 'proxy'
  | 'accessor'
  | 'not-plain'
  | 'not-enumerable'
  | 'symbol-key'
  | 'sparse-array'
  | 'too-deep'
  | 'too-many-keys'
  | 'too-many-items'
  | 'too-many-nodes'
  | 'too-long'
  | 'cycle'
  | 'unsupported-type'
  | 'detector-threw'
  | 'hostile'
  | 'invalid-limits'
  | 'non-finite-number'
  | 'negative-zero';

/** The reply could not be read: one fixed reason code names its shape. */
export interface ReviewVerdictDiagnostic {
  readonly kind: 'diagnostic';
  readonly reasonCode: ReviewVerdictReasonCode;
  readonly byteLength: number;
  readonly fenceCount: number;
}

/** The reply carries one object with a `verdict` key. No verdict is read. */
export interface ReviewVerdictReadable {
  readonly kind: 'readable';
  readonly byteLength: number;
  readonly fenceCount: number;
}

/** The reply or the options could not be read at all. */
export interface ReviewVerdictRefused {
  readonly kind: 'refused';
  readonly reason: ReviewVerdictDiagnosticRefusal;
  readonly byteLength: number;
  readonly fenceCount: number;
}

export type ReviewVerdictDiagnosticResult =
  | ReviewVerdictDiagnostic
  | ReviewVerdictReadable
  | ReviewVerdictRefused;

/** The snapshot refusal tokens this classifier may surface verbatim. */
const ALLOWED_SNAPSHOT_REFUSALS: ReadonlySet<string> = new Set([
  'proxy',
  'accessor',
  'not-plain',
  'not-enumerable',
  'symbol-key',
  'sparse-array',
  'too-deep',
  'too-many-keys',
  'too-many-items',
  'too-many-nodes',
  'too-long',
  'cycle',
  'unsupported-type',
  'detector-threw',
  'hostile',
  'invalid-limits',
  'non-finite-number',
  'negative-zero',
]);

/** The longest snapshot refusal token that may be copied. */
const MAX_SNAPSHOT_REASON_LENGTH = 64;

function diagnostic(
  reasonCode: ReviewVerdictReasonCode,
  byteLength: number,
  fenceCount: number,
): ReviewVerdictDiagnostic {
  return { kind: 'diagnostic', reasonCode, byteLength, fenceCount };
}

function refused(
  reason: ReviewVerdictDiagnosticRefusal,
  byteLength: number,
  fenceCount: number,
): ReviewVerdictRefused {
  return { kind: 'refused', reason, byteLength, fenceCount };
}

/**
 * Classify one raw reviewer reply into bounded diagnostic metadata.
 *
 * The options object is read first, through the injected snapshot only. A
 * missing or non-function detector is `detector-rejected` and the snapshot is
 * never called; a snapshot that throws, that refuses, or that succeeds with a
 * value other than an empty object refuses the call before the reply is read
 * at all.
 */
export function classifyReviewVerdictDiagnostics(
  raw: unknown,
  isProxy: IsProxy,
  snapshotPlainData: SnapshotPlainData,
  options?: unknown,
): ReviewVerdictDiagnosticResult {
  try {
    if (typeof isProxy !== 'function' || typeof snapshotPlainData !== 'function') {
      return refused('detector-rejected', 0, 0);
    }
    const optionsRefusal = readOptions(options, isProxy, snapshotPlainData);
    if (optionsRefusal !== null) {
      return optionsRefusal;
    }
    return classifyRaw(raw);
  } catch {
    return refused('unclassified', 0, 0);
  }
}

/**
 * The options gate: `null` when the options are an empty object (the only
 * accepted shape), a typed refusal otherwise. The snapshot's refusal path is
 * never read and never copied.
 */
function readOptions(
  options: unknown,
  isProxy: IsProxy,
  snapshotPlainData: SnapshotPlainData,
): ReviewVerdictRefused | null {
  let snapshot: unknown;
  try {
    snapshot = snapshotPlainData(
      options === undefined ? {} : options,
      isProxy,
      OPTION_SNAPSHOT_LIMITS,
    );
  } catch {
    return refused('hostile-options', 0, 0);
  }
  try {
    if (typeof snapshot !== 'object' || snapshot === null) {
      return refused('hostile-options', 0, 0);
    }
    const record = snapshot as { readonly ok?: unknown; readonly value?: unknown; readonly reason?: unknown };
    if (record.ok !== true) {
      const reason = record.reason;
      if (
        typeof reason === 'string' &&
        reason.length < MAX_SNAPSHOT_REASON_LENGTH &&
        ALLOWED_SNAPSHOT_REFUSALS.has(reason)
      ) {
        return refused(reason as ReviewVerdictDiagnosticRefusal, 0, 0);
      }
      return refused('hostile-options', 0, 0);
    }
    if (!isEmptyObjectSnapshot(record.value)) {
      return refused('hostile-options', 0, 0);
    }
    return null;
  } catch {
    return refused('hostile-options', 0, 0);
  }
}

/**
 * Whether the snapshot succeeded with an empty plain object. The serialized
 * form is compared, never kept, and a longer form is refused without being
 * retained.
 */
function isEmptyObjectSnapshot(value: unknown): boolean {
  let serialized: unknown;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (typeof serialized !== 'string' || serialized.length > 2) {
    return false;
  }
  return serialized === '{}';
}

/** The classification of one reply, after the options gate passed. */
function classifyRaw(raw: unknown): ReviewVerdictDiagnosticResult {
  if (typeof raw !== 'string') {
    return refused('not-string', 0, 0);
  }
  if (raw.length > MAX_REVIEW_REPLY_LENGTH) {
    return refused('too-large', MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES, 0);
  }
  let byteLength = 0;
  try {
    byteLength = Math.min(Buffer.byteLength(raw, 'utf8'), MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES);
  } catch {
    return refused('unclassified', 0, 0);
  }
  if (raw.trim() === '') {
    return diagnostic('empty-output', byteLength, 0);
  }
  // An echoed untrusted block is data: its fences never count, and a block
  // that never closes is a malformed answer.
  const scanned = scanUntrustedEchoBlocks(raw);
  if (scanned.unclosed) {
    return diagnostic('truncated-fence', byteLength, 0);
  }
  const counted = countJsonFences(scanned.stripped);
  const fenceCount = Math.min(counted.jsonFenceCount, MAX_REVIEW_VERDICT_FENCE_COUNT);
  if (counted.unclosed) {
    return diagnostic('truncated-fence', byteLength, fenceCount);
  }
  if (counted.jsonFenceCount === 0) {
    return diagnostic('missing-json-fence', byteLength, 0);
  }
  if (counted.jsonFenceCount >= 2) {
    return diagnostic('multiple-json-fences', byteLength, fenceCount);
  }
  // Exactly one json fence: it must be the single trailing fence of the reply.
  const fence = extractSingleTrailingJsonFence(scanned.stripped);
  if (fence.kind === 'none' || fence.kind === 'invalid') {
    if (classifyUnreadableReviewAnswer(raw) === 'truncated') {
      return diagnostic('truncated-fence', byteLength, fenceCount);
    }
    return refused('unclassified', byteLength, fenceCount);
  }
  // A duplicate key or a malformed body is one shape, not two.
  if (!checkJsonDuplicateKeys(fence.jsonText).ok) {
    return diagnostic('invalid-json', byteLength, fenceCount);
  }
  const root = firstNonSpaceCharacter(fence.jsonText);
  if (root === null) {
    return refused('unclassified', byteLength, fenceCount);
  }
  if (root !== '{') {
    if (
      root === '[' ||
      root === '"' ||
      root === 't' ||
      root === 'f' ||
      root === 'n' ||
      root === '-' ||
      (root >= '0' && root <= '9')
    ) {
      return diagnostic('non-object-root', byteLength, fenceCount);
    }
    return refused('unclassified', byteLength, fenceCount);
  }
  const walk = findTopLevelVerdictKey(fence.jsonText);
  if (walk === 'found') {
    return { kind: 'readable', byteLength, fenceCount };
  }
  if (walk === 'missing') {
    return diagnostic('missing-verdict-field', byteLength, fenceCount);
  }
  return refused('unclassified', byteLength, fenceCount);
}

/** The first character that is not one of the four JSON space characters. */
function firstNonSpaceCharacter(text: string): string | null {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 32 || code === 9 || code === 13 || code === 10) {
      continue;
    }
    return text[index] ?? null;
  }
  return null;
}

/** One opened fence and the lines seen inside it. */
interface OpenFence {
  readonly fence: string;
  readonly info: string;
  readonly body: string[];
}

/** The opened and closed fence markers of one line. */
interface FenceSpec {
  readonly fence: string;
  readonly info: string;
}

/**
 * The fence markers of one line, or `null` when the line opens no fence. A
 * backtick fence whose info string carries a backtick opens no fence.
 */
function parseFenceOpen(line: string): FenceSpec | null {
  const match = FENCE_OPEN.exec(line);
  if (match === null) {
    return null;
  }
  const fence = match[1] ?? '';
  const info = (match[2] ?? '').trim();
  if (fence.startsWith('`') && info.includes('`')) {
    return null;
  }
  return { fence, info };
}

/** Whether one line closes the given open fence. */
function isFenceClose(line: string, openFence: string): boolean {
  const match = FENCE_CLOSE.exec(line);
  if (match === null) {
    return false;
  }
  const token = match[1] ?? '';
  return token[0] === openFence[0] && token.length >= openFence.length;
}

/**
 * Whether the trailing open fence is closed by a backtick run glued to the
 * last non-blank body line (for example `{"verdict":"FAIL"}````). Only a
 * backtick fence named `json`-ish can be closed that way, and the glued run
 * must be at least as long as the opening fence.
 */
function closesGluedTrailingJsonFence(open: OpenFence): boolean {
  if (!open.fence.startsWith('`') || !INFO_JSON.test(open.info.trim())) {
    return false;
  }
  let lastNonBlankIndex = -1;
  for (let index = open.body.length - 1; index >= 0; index -= 1) {
    if ((open.body[index] ?? '').trim() !== '') {
      lastNonBlankIndex = index;
      break;
    }
  }
  if (lastNonBlankIndex < 0) {
    return false;
  }
  const trimmedEnd = (open.body[lastNonBlankIndex] ?? '').replace(/[ \t]+$/, '');
  let closeLength = 0;
  for (let index = trimmedEnd.length - 1; index >= 0 && trimmedEnd[index] === '`'; index -= 1) {
    closeLength += 1;
  }
  if (closeLength < open.fence.length) {
    return false;
  }
  return trimmedEnd.slice(0, trimmedEnd.length - closeLength).trim() !== '';
}

/** The counted json fences of one stripped reply and its closing state. */
interface FenceCount {
  readonly jsonFenceCount: number;
  readonly unclosed: boolean;
}

/**
 * The number of json-named fences of one stripped reply, and whether a fence
 * was left open. The count saturates one past the reported ceiling, so the
 * scan stays linear over the reply.
 */
function countJsonFences(stripped: string): FenceCount {
  const ceiling = MAX_REVIEW_VERDICT_FENCE_COUNT + 1;
  let jsonFenceCount = 0;
  let open: OpenFence | null = null;
  for (const line of stripped.split(/\r?\n/)) {
    if (open !== null) {
      if (isFenceClose(line, open.fence)) {
        if (INFO_JSON.test(open.info.trim()) && jsonFenceCount < ceiling) {
          jsonFenceCount += 1;
        }
        open = null;
      } else {
        open.body.push(line);
      }
      continue;
    }
    const parsed = parseFenceOpen(line);
    if (parsed !== null) {
      open = { fence: parsed.fence, info: parsed.info, body: [] };
    }
  }
  if (open !== null) {
    if (closesGluedTrailingJsonFence(open)) {
      if (INFO_JSON.test(open.info.trim()) && jsonFenceCount < ceiling) {
        jsonFenceCount += 1;
      }
      return { jsonFenceCount, unclosed: false };
    }
    return { jsonFenceCount, unclosed: true };
  }
  return { jsonFenceCount, unclosed: false };
}

/** The outcome of the top-level verdict-key walk. */
type VerdictKeyScan = 'found' | 'missing' | 'unclassified';

/** One open container of the verdict-key walk. */
interface ContainerFrame {
  readonly isObject: boolean;
  state: 'key' | 'value' | 'after';
}

/** The end of one key and whether it is the verdict key. */
interface JsonKeyRead {
  readonly end: number;
  readonly isVerdict: boolean;
}

/**
 * Whether the top-level object of one json body carries the key `verdict`.
 *
 * The body is walked with an explicit container stack, never with recursion:
 * the stack depth is capped at `MAX_JSON_SCAN_DEPTH`, no value is ever built,
 * and every key other than the `verdict` compare is discarded at once. A body
 * that cannot be walked to its end is `unclassified`.
 */
function findTopLevelVerdictKey(text: string): VerdictKeyScan {
  const length = text.length;
  let index = 0;
  const stack: ContainerFrame[] = [];

  const skipSpaces = (): void => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 32 || code === 9 || code === 13 || code === 10) {
        index += 1;
        continue;
      }
      break;
    }
  };

  skipSpaces();
  if (index >= length || text[index] !== '{') {
    return 'unclassified';
  }
  index += 1;
  stack.push({ isObject: true, state: 'key' });

  for (;;) {
    const top = stack[stack.length - 1];
    if (top === undefined) {
      return 'unclassified';
    }
    if (top.state === 'key') {
      skipSpaces();
      if (index >= length) {
        return 'unclassified';
      }
      const character = text[index];
      if (character === '}') {
        index += 1;
        stack.pop();
        if (stack.length === 0) {
          skipSpaces();
          return index >= length ? 'missing' : 'unclassified';
        }
        continue;
      }
      if (character !== '"') {
        return 'unclassified';
      }
      const key = readJsonKey(text, index);
      if (key === null) {
        return 'unclassified';
      }
      index = key.end;
      if (stack.length === 1 && key.isVerdict) {
        return 'found';
      }
      skipSpaces();
      if (index >= length || text[index] !== ':') {
        return 'unclassified';
      }
      index += 1;
      top.state = 'value';
      continue;
    }
    if (top.state === 'value') {
      skipSpaces();
      if (index >= length) {
        return 'unclassified';
      }
      const character = text[index];
      if (!top.isObject && character === ']') {
        index += 1;
        stack.pop();
        continue;
      }
      if (character === '{' || character === '[') {
        if (stack.length + 1 > MAX_JSON_SCAN_DEPTH) {
          return 'unclassified';
        }
        index += 1;
        top.state = 'after';
        stack.push({ isObject: character === '{', state: character === '{' ? 'key' : 'value' });
        continue;
      }
      if (character === '"') {
        const end = skipJsonString(text, index);
        if (end === null) {
          return 'unclassified';
        }
        index = end;
        top.state = 'after';
        continue;
      }
      if (character === '-' || (character >= '0' && character <= '9')) {
        const end = skipJsonNumber(text, index);
        if (end === null) {
          return 'unclassified';
        }
        index = end;
        top.state = 'after';
        continue;
      }
      if (text.startsWith('true', index)) {
        index += 4;
        top.state = 'after';
        continue;
      }
      if (text.startsWith('false', index)) {
        index += 5;
        top.state = 'after';
        continue;
      }
      if (text.startsWith('null', index)) {
        index += 4;
        top.state = 'after';
        continue;
      }
      return 'unclassified';
    }
    // The frame holds a finished value: a separator or the closing marker.
    skipSpaces();
    if (index >= length) {
      return 'unclassified';
    }
    const character = text[index];
    if (character === ',') {
      index += 1;
      top.state = top.isObject ? 'key' : 'value';
      continue;
    }
    if (character === '}' && top.isObject) {
      index += 1;
      stack.pop();
      if (stack.length === 0) {
        skipSpaces();
        return index >= length ? 'missing' : 'unclassified';
      }
      continue;
    }
    if (character === ']' && !top.isObject) {
      index += 1;
      stack.pop();
      continue;
    }
    return 'unclassified';
  }
}

/**
 * The end of the key that starts at `start` and whether its decoded text is
 * exactly `verdict`. At most the seven characters of `verdict` are kept, so
 * a long key costs nothing.
 */
function readJsonKey(text: string, start: number): JsonKeyRead | null {
  const length = text.length;
  let index = start + 1;
  let decoded = '';
  let tooLong = false;
  while (index < length) {
    const character = text[index];
    if (character === '"') {
      return { end: index + 1, isVerdict: !tooLong && decoded === 'verdict' };
    }
    if (character === '\\') {
      const escape = text[index + 1];
      index += 2;
      let decodedCharacter: string;
      if (escape === '"') {
        decodedCharacter = '"';
      } else if (escape === '\\') {
        decodedCharacter = '\\';
      } else if (escape === '/') {
        decodedCharacter = '/';
      } else if (escape === 'b') {
        decodedCharacter = '\b';
      } else if (escape === 'f') {
        decodedCharacter = '\f';
      } else if (escape === 'n') {
        decodedCharacter = '\n';
      } else if (escape === 'r') {
        decodedCharacter = '\r';
      } else if (escape === 't') {
        decodedCharacter = '\t';
      } else if (escape === 'u') {
        const hex = text.slice(index, index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return null;
        }
        decodedCharacter = String.fromCharCode(Number.parseInt(hex, 16));
        index += 4;
      } else {
        return null;
      }
      if (decoded.length < 7) {
        decoded += decodedCharacter;
      } else {
        tooLong = true;
      }
      continue;
    }
    if (character < ' ') {
      return null;
    }
    if (decoded.length < 7) {
      decoded += character;
    } else {
      tooLong = true;
    }
    index += 1;
  }
  return null;
}

/** The index after the json string that starts at `start`. */
function skipJsonString(text: string, start: number): number | null {
  const length = text.length;
  let index = start + 1;
  while (index < length) {
    const character = text[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '"') {
      return index + 1;
    }
    index += 1;
  }
  return null;
}

/** The index after the json number that starts at `start`. */
function skipJsonNumber(text: string, start: number): number | null {
  const length = text.length;
  let index = start;
  while (index < length) {
    const character = text[index];
    if (
      (character >= '0' && character <= '9') ||
      character === '-' ||
      character === '+' ||
      character === '.' ||
      character === 'e' ||
      character === 'E'
    ) {
      index += 1;
      continue;
    }
    break;
  }
  return index > start ? index : null;
}
