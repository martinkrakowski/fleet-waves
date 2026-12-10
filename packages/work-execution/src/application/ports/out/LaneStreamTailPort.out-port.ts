/**
 * LaneStreamTailPort reads, read-only, the next batch of a lane run's output
 * stream after a cursor. A run with no stream is `not-found`, a cursor older
 * than the retained window is `cursor-expired` (carrying the earliest usable
 * cursor), and an unreadable, unreachable or slow stream is a named
 * unavailable result, never an empty batch. Lines cross the port only after
 * `sanitizeWatchLines`; no path, URL, credential or transport detail does.
 */
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import { LANE_RUN_ID_PATTERN } from '../../../domain/lane-run-records.js';
import { readLinesArray, redactWatchLine } from '../../../domain/watch-stream.js';

export interface LaneStreamTailRequest {
  readonly runId: string;
  readonly cursor?: number;
}

export type LaneStreamTailUnavailableReason = 'unreadable' | 'transport-error' | 'timeout';

export type LaneStreamTailResult =
  | {
      readonly outcome: 'ok';
      readonly lines: readonly string[];
      readonly nextCursor: number;
      readonly eof: boolean;
    }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'cursor-expired'; readonly earliestCursor: number }
  | { readonly outcome: 'unavailable'; readonly reason: LaneStreamTailUnavailableReason };

export interface LaneStreamTailPort {
  /**
   * The lines after `cursor`; read-only. Without a cursor it returns the last
   * lines of the retained window. Only complete lines (ending in a line feed)
   * are returned or consumed: `nextCursor` is the byte after the last
   * returned line and `eof` is `nextCursor === fileSize`, so an unterminated
   * final fragment is delivered on a later read once its line feed exists.
   * The cursor is a byte offset into an append-only stream file; a cursor
   * beyond the file's size, before the retained window, or not on a line
   * boundary is `cursor-expired`, and replacing the file's content is outside
   * the contract. Private-key block state at the start of a window is decided
   * from the LOOKBACK_BYTES before it; a marker further back is not
   * considered, so such a block is treated as closed (the bound is far larger
   * than any key block).
   */
  tailLaneStream(request: LaneStreamTailRequest): Promise<LaneStreamTailResult>;
}

export type ParseLaneStreamTailRequestResult =
  | { readonly ok: true; readonly request: LaneStreamTailRequest }
  | {
      readonly ok: false;
      readonly reason: 'invalid-detector' | 'invalid-request' | 'invalid-run-id' | 'invalid-cursor';
    };

export type SanitizeWatchLinesResult =
  | { readonly ok: true; readonly lines: readonly string[]; readonly redactedCount: number }
  | { readonly ok: false; readonly reason: 'invalid-detector' | 'invalid-lines' | 'non-string-line' };

const REQUEST_KEYS: readonly string[] = ['runId', 'cursor'];

const REQUEST_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 4,
  maxStringLength: 256,
});

/**
 * Snapshot refusals that describe a bad VALUE (as opposed to a hostile shape:
 * Proxy, accessor, symbol or hidden key). Such a refusal on a request field is
 * that field's own refusal; a shape refusal is always `invalid-request`.
 */
const VALUE_REFUSALS: readonly string[] = [
  'unsupported-type',
  'non-finite-number',
  'negative-zero',
  'too-long',
  'too-deep',
  'too-many-keys',
  'too-many-items',
  'too-many-nodes',
  'not-plain',
];

function isFieldPath(path: string | null, field: string): boolean {
  return path !== null && (path === field || path.startsWith(`${field}.`));
}

/**
 * Parses an untrusted tail request. Every inspection of the record is
 * delegated to `snapshotPlainData`; the result never echoes an input value.
 * `isProxy` is the trusted detector (`types.isProxy` in infrastructure and
 * tests), injected so this layer carries no `node:*` import.
 */
export function parseLaneStreamTailRequest(
  raw: unknown,
  isProxy: IsProxy,
): ParseLaneStreamTailRequestResult {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-detector' };
  }
  let snap: ReturnType<typeof snapshotPlainData>;
  try {
    snap = snapshotPlainData(raw, isProxy, REQUEST_LIMITS);
  } catch {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!snap.ok) {
    if (snap.reason === 'detector-threw' || snap.reason === 'invalid-limits') {
      return { ok: false, reason: 'invalid-detector' };
    }
    if (VALUE_REFUSALS.includes(snap.reason)) {
      if (isFieldPath(snap.path, 'runId')) {
        return { ok: false, reason: 'invalid-run-id' };
      }
      if (isFieldPath(snap.path, 'cursor')) {
        return { ok: false, reason: 'invalid-cursor' };
      }
    }
    return { ok: false, reason: 'invalid-request' };
  }
  const value = snap.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-request' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !REQUEST_KEYS.includes(key))) {
    return { ok: false, reason: 'invalid-request' };
  }
  const runId = record['runId'];
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return { ok: false, reason: 'invalid-run-id' };
  }
  if (!keys.includes('cursor')) {
    return { ok: true, request: Object.freeze({ runId }) };
  }
  const cursor = record['cursor'];
  if (
    typeof cursor !== 'number' ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    Object.is(cursor, -0)
  ) {
    return { ok: false, reason: 'invalid-cursor' };
  }
  return { ok: true, request: Object.freeze({ runId, cursor }) };
}

/**
 * Validates an untrusted batch of lines with `readLinesArray` and redacts each
 * line against the canonical secret-shape registry. `redactedCount` is how many
 * lines had at least one secret-shaped span replaced.
 */
export function sanitizeWatchLines(lines: unknown, isProxy: IsProxy): SanitizeWatchLinesResult {
  const read = readLinesArray(lines, isProxy);
  if (!read.ok) {
    return { ok: false, reason: read.reason };
  }
  const out: string[] = [];
  let redactedCount = 0;
  for (const line of read.lines) {
    const redacted = redactWatchLine(line);
    if (!redacted.ok) {
      return { ok: false, reason: 'non-string-line' };
    }
    if (redacted.redacted) {
      redactedCount += 1;
    }
    out.push(redacted.line);
  }
  return Object.freeze({ ok: true as const, lines: Object.freeze(out), redactedCount });
}
