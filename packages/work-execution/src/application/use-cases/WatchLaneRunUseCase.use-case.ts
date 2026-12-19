// Implemented for lane AW4B1A — one bounded, budgeted read of a lane run's redacted output stream.
/**
 * WatchLaneRunUseCase: one bounded read of a lane run's redacted output
 * stream after a cursor.
 *
 * The use case owns no I/O. It parses the untrusted request with the in-port's
 * parser, charges a per-run fixed-window call budget, asks the
 * `LaneStreamTailPort` for the next batch, decodes that answer once through
 * `snapshotPlainData`, and lets the lines leave only through
 * `sanitizeWatchLines`. A missing run, an expired cursor, an unreadable
 * stream and an exhausted budget are each their own result and never an empty
 * `ok`; an unknown or malformed answer is `unavailable/unreadable`, never a
 * guess. No input value, path, host, credential or internal error message is
 * ever echoed into a result.
 */

import { LANE_DIFF_SECRET_PATTERNS, snapshotPlainData, type IsProxy, type PlainDataSnapshot } from '@fleet/shared';

import { WATCH_BUFFER_LIMITS } from '../../domain/watch-stream.js';
import type { LaneStreamTailPort } from '../ports/out/LaneStreamTailPort.out-port.js';
import { sanitizeWatchLines } from '../ports/out/LaneStreamTailPort.out-port.js';
import type {
  ParseWatchLaneRunRequestResult,
  WatchLaneRunPort,
  WatchLaneRunResult,
} from '../ports/in/WatchLaneRunPort.in-port.js';
import { parseWatchLaneRunRequest } from '../ports/in/WatchLaneRunPort.in-port.js';

/** How many tail calls one run may make inside one budget window. */
export const DEFAULT_WATCH_MAX_CALLS_PER_WINDOW = 120;

/** The width of the per-run call-budget window, in milliseconds. */
export const DEFAULT_WATCH_WINDOW_MS = 60_000;

/** How many runs the budget map tracks before the oldest one is evicted. */
export const MAX_WATCH_BUDGET_RUNS = 256;

/**
 * The dependencies of the use case. `isProxy` is required and never
 * defaulted: an absent or non-function detector must refuse, never let a
 * hostile value reach the snapshot's reflection.
 */
export interface WatchLaneRunDependencies {
  readonly streamTail: LaneStreamTailPort;
  readonly isProxy: IsProxy;
  readonly maxCallsPerWindow?: number;
  readonly windowMs?: number;
  readonly nowMs?: () => number;
}

/** One run's fixed-window counter: the window's start and the calls in it. */
interface WatchBudgetEntry {
  readonly windowStartMs: number;
  readonly count: number;
}

/**
 * Snapshot bounds for the tail port's answer: the root record (one node) plus
 * its four fields, and the `lines` array (one node) plus at most `maxLines`
 * elements of at most `maxLineChars` characters. The node budget leaves room
 * for the record's own fields around the line array.
 */
const TAIL_RESULT_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 4,
  maxArrayLength: WATCH_BUFFER_LIMITS.maxLines,
  maxNodes: WATCH_BUFFER_LIMITS.maxLines + 8,
  maxStringLength: WATCH_BUFFER_LIMITS.maxLineChars,
});

/** The exact key set of a successful tail answer. */
const OK_RESULT_KEYS: readonly string[] = ['outcome', 'lines', 'nextCursor', 'eof'];

/**
 * The redaction markers the count recognises: every canonical registry rule
 * plus the private-key body marker the watch stream writes for the base64
 * body of a key block. A line that already carries a marker counts even when
 * nothing was redacted in this read.
 */
const REDACTION_MARKER_NAMES: readonly string[] = Object.freeze([
  ...LANE_DIFF_SECRET_PATTERNS.map((entry) => entry.name),
  'private-key-body',
]);

/** The one refusal every unreadable or unknown tail answer maps to. */
const UNREADABLE: WatchLaneRunResult = Object.freeze({
  outcome: 'unavailable',
  exitCode: 1,
  reason: 'unreadable',
});

/** Whether the number is a non-negative safe integer (a usable counter). */
function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Whether the number is a usable wall-clock reading: finite, non-negative and
 * not `-0`. Cost: `O(1)` primitive checks.
 */
function isUsableClockReading(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isFinite(value)
    && value >= 0
    && !Object.is(value, -0)
  );
}

/**
 * Counts the lines that carry a redaction marker, whatever produced it: a
 * marker written by this read or one that was already in the line. Cost:
 * `O(lines * names)` bounded by the line cap and the registry size.
 */
function countMarkerLines(lines: readonly string[]): number {
  let count = 0;
  for (const line of lines) {
    for (const name of REDACTION_MARKER_NAMES) {
      if (line.includes(`[REDACTED:${name}]`)) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

/**
 * WatchLaneRunUseCase answers one bounded read of a lane run's output stream.
 *
 * The per-run call budget is charged BEFORE the port is called, so an
 * exhausted budget never reaches the port at all. The budget map is bounded:
 * at most `MAX_WATCH_BUDGET_RUNS` runs are tracked and the oldest tracked run
 * is displaced on overflow. An id that names no run is answered `not-found`
 * and gives its slot back — and the entry its arrival displaced is restored —
 * so ids that name nothing can never evict a real run's counter, even when
 * the map is full.
 */
export class WatchLaneRunUseCase implements WatchLaneRunPort {
  /** The per-run fixed-window counters, in insertion order. */
  private readonly budget = new Map<string, WatchBudgetEntry>();

  constructor(private readonly deps?: WatchLaneRunDependencies) {}

  async watchLaneRun(request: unknown): Promise<WatchLaneRunResult> {
    const deps = this.deps;
    if (deps === undefined) {
      // An unconfigured composition must answer 501, not a wrong result.
      throw new Error('Not implemented: WatchLaneRunUseCase');
    }

    // The Proxy detector is required, never defaulted: an absent or
    // non-function detector must refuse, never let a hostile value reach the
    // snapshot's reflection.
    const isProxy = deps.isProxy;
    if (typeof isProxy !== 'function') {
      return { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-detector' };
    }

    // The request is parsed by the in-port's own parser, so the two ports can
    // never disagree on what a valid request is. A throwing parser is a
    // malformed request, and nothing is echoed.
    let parsed: ParseWatchLaneRunRequestResult;
    try {
      parsed = parseWatchLaneRunRequest(request, isProxy);
    } catch {
      return { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' };
    }
    if (!parsed.ok) {
      return { outcome: 'refused', exitCode: 1, reasonCode: parsed.reason };
    }
    const runId = parsed.request.runId;

    // The budget is charged before the call: an exhausted budget must never
    // invoke the port.
    const charge = this.chargeBudget(runId, deps);
    if (!charge.ok) {
      return { outcome: 'budget-exhausted', exitCode: 1 };
    }

    let raw: unknown;
    try {
      raw = await deps.streamTail.tailLaneStream(parsed.request);
    } catch {
      // A throwing or rejecting port is a transport failure; its message
      // never reaches the result.
      return { outcome: 'unavailable', exitCode: 1, reason: 'transport-error' };
    }

    // The answer is decoded once, through the bounded snapshot: no getter
    // runs, no trap is triggered, and an unknown shape is refused.
    let snap: PlainDataSnapshot;
    try {
      snap = snapshotPlainData(raw, isProxy, TAIL_RESULT_LIMITS);
    } catch {
      return UNREADABLE;
    }
    if (!snap.ok) {
      return UNREADABLE;
    }
    const value = snap.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return UNREADABLE;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const outcome = record['outcome'];

    if (outcome === 'not-found') {
      if (keys.length !== 1) {
        return UNREADABLE;
      }
      // An id that names no run must not occupy a budget slot: the entry this
      // call created is given back, while a run that already had an entry
      // keeps its counter. The oldest entry this arrival displaced (when the
      // map was full) is restored too, so a stream of invented ids cannot
      // evict a real run's counter one slot at a time.
      if (charge.created) {
        this.budget.delete(runId);
        if (charge.evicted !== null) {
          this.budget.set(charge.evicted.runId, charge.evicted.entry);
        }
      }
      return { outcome: 'not-found', exitCode: 1 };
    }

    if (outcome === 'cursor-expired') {
      if (keys.length !== 2 || !keys.includes('earliestCursor')) {
        return UNREADABLE;
      }
      const earliestCursor = record['earliestCursor'];
      if (!isNonNegativeSafeInteger(earliestCursor) || Object.is(earliestCursor, -0)) {
        return UNREADABLE;
      }
      return { outcome: 'cursor-expired', exitCode: 1, earliestCursor };
    }

    if (outcome === 'unavailable') {
      if (keys.length !== 2 || !keys.includes('reason')) {
        return UNREADABLE;
      }
      const reason = record['reason'];
      if (reason !== 'unreadable' && reason !== 'transport-error' && reason !== 'timeout') {
        return UNREADABLE;
      }
      return { outcome: 'unavailable', exitCode: 1, reason };
    }

    if (outcome === 'ok') {
      if (keys.length !== OK_RESULT_KEYS.length) {
        return UNREADABLE;
      }
      for (const key of keys) {
        if (!OK_RESULT_KEYS.includes(key)) {
          return UNREADABLE;
        }
      }
      const nextCursor = record['nextCursor'];
      if (!isNonNegativeSafeInteger(nextCursor) || Object.is(nextCursor, -0)) {
        return UNREADABLE;
      }
      const eof = record['eof'];
      if (typeof eof !== 'boolean') {
        return UNREADABLE;
      }
      // The lines leave only through the sanitizer, so a line that still
      // carried a secret shape never crosses the use case.
      const sanitized = sanitizeWatchLines(record['lines'], isProxy);
      if (!sanitized.ok) {
        return UNREADABLE;
      }
      const redactedCount = Math.max(sanitized.redactedCount, countMarkerLines(sanitized.lines));
      return { outcome: 'ok', exitCode: 0, lines: sanitized.lines, nextCursor, eof, redactedCount };
    }

    // An unknown variant is never an empty success.
    return UNREADABLE;
  }

  /** The command-shaped entry point: the same read, one argument. */
  async execute(input?: unknown): Promise<WatchLaneRunResult> {
    return this.watchLaneRun(input);
  }

  /**
   * Charges one call against the run's fixed window. The budget is charged
   * before the port is called, so an exhausted budget never reaches it.
   *
   * The window rolls over when `nowMs - windowStartMs >= windowMs`; a clock
   * that went backwards never rolls a window over. A broken clock, a broken
   * budget configuration and an exhausted window are all
   * `budget-exhausted`, never a call.
   *
   * When a run has no entry yet and the map is already full, the oldest
   * tracked run is displaced to make room; the displaced entry is returned
   * so the caller can restore it if the new id turns out to name no run.
   *
   * Cost: `O(1)` per call, at most `MAX_WATCH_BUDGET_RUNS` tracked runs.
   */
  private chargeBudget(
    runId: string,
    deps: WatchLaneRunDependencies,
  ): { ok: true; created: boolean; evicted: { runId: string; entry: WatchBudgetEntry } | null } | { ok: false } {
    const maxCallsPerWindow = deps.maxCallsPerWindow ?? DEFAULT_WATCH_MAX_CALLS_PER_WINDOW;
    const windowMs = deps.windowMs ?? DEFAULT_WATCH_WINDOW_MS;
    const nowMs = deps.nowMs ?? Date.now;
    if (
      !isNonNegativeSafeInteger(maxCallsPerWindow)
      || !isNonNegativeSafeInteger(windowMs)
      || windowMs < 1
      || typeof nowMs !== 'function'
    ) {
      return { ok: false };
    }
    let currentMs: number;
    try {
      currentMs = nowMs();
    } catch {
      return { ok: false };
    }
    if (!isUsableClockReading(currentMs)) {
      return { ok: false };
    }
    if (maxCallsPerWindow === 0) {
      return { ok: false };
    }

    const existing = this.budget.get(runId);
    let windowStartMs = currentMs;
    let count = 1;
    if (existing !== undefined) {
      const elapsed = currentMs - existing.windowStartMs;
      if (currentMs >= existing.windowStartMs && elapsed >= windowMs) {
        // The window has rolled over: the run starts a fresh one.
        windowStartMs = currentMs;
      } else {
        if (existing.count >= maxCallsPerWindow) {
          return { ok: false };
        }
        windowStartMs = existing.windowStartMs;
        count = existing.count + 1;
      }
    }
    let evicted: { runId: string; entry: WatchBudgetEntry } | null = null;
    if (existing === undefined && this.budget.size >= MAX_WATCH_BUDGET_RUNS) {
      // The oldest tracked run gives its slot to the new one; its entry is
      // remembered so the caller can restore it when the new id names no run.
      const oldest = this.budget.keys().next();
      if (!oldest.done) {
        const oldestEntry = this.budget.get(oldest.value);
        if (oldestEntry !== undefined) {
          evicted = { runId: oldest.value, entry: oldestEntry };
        }
        this.budget.delete(oldest.value);
      }
    }
    this.budget.set(runId, { windowStartMs, count });
    return { ok: true, created: existing === undefined, evicted };
  }
}
