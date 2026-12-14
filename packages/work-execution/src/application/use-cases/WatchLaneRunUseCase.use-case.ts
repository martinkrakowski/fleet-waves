// Implemented for lane AW4 — one bounded watch read of a lane run's stream.
/**
 * WatchLaneRunUseCase implements WatchLaneRunPort over LaneStreamTailPort.
 * Every request is decoded once through `snapshotPlainData` (via
 * `parseWatchLaneRunRequest`) with an injected `IsProxy` detector, the call
 * budget is a bounded per-run fixed window that never lets a caller outrun
 * `maxCallsPerWindow`, and the port answer is decoded once and validated
 * against the exact `LaneStreamTailResult` shapes before anything leaves.
 * Lines leave only after `sanitizeWatchLines`; nothing unknown is ever
 * treated as success; no input value is echoed into a refusal.
 *
 * Cost bounds: request parsing is bounded by `snapshotPlainData`
 * (`maxDepth: 2, maxKeys: 2, maxNodes: 4, maxStringLength: 256`); budget
 * tracking is O(1) per call with at most `MAX_WATCH_BUDGET_RUNS` tracked
 * runs; port-result validation and sanitization are bounded by
 * `TAIL_RESULT_LIMITS` and linear in the returned lines times the
 * secret-pattern count.
 */

import {
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
} from '@fleet/shared';

import { WATCH_BUFFER_LIMITS } from '../../domain/watch-stream.js';
import type { LaneStreamTailPort, LaneStreamTailUnavailableReason } from '../ports/out/LaneStreamTailPort.out-port.js';
import { sanitizeWatchLines } from '../ports/out/LaneStreamTailPort.out-port.js';
import type {
  WatchLaneRunPort,
  WatchLaneRunResult,
} from '../ports/in/WatchLaneRunPort.in-port.js';
import { parseWatchLaneRunRequest } from '../ports/in/WatchLaneRunPort.in-port.js';

export const DEFAULT_WATCH_MAX_CALLS_PER_WINDOW = 120;
export const DEFAULT_WATCH_WINDOW_MS = 60_000;
export const MAX_WATCH_BUDGET_RUNS = 256;

export interface WatchLaneRunDependencies {
  readonly streamTail: LaneStreamTailPort;
  /** The trusted Proxy detector (`types.isProxy`); required, never defaulted. */
  readonly isProxy: IsProxy;
  readonly maxCallsPerWindow?: number;
  readonly windowMs?: number;
  readonly nowMs?: () => number;
}

const TAIL_RESULT_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 4,
  maxArrayLength: WATCH_BUFFER_LIMITS.maxLines,
  maxNodes: WATCH_BUFFER_LIMITS.maxLines + 8,
  maxStringLength: WATCH_BUFFER_LIMITS.maxLineChars,
} as const);

const UNREADABLE: WatchLaneRunResult = Object.freeze({
  outcome: 'unavailable',
  exitCode: 1,
  reason: 'unreadable',
});

const BUDGET_EXHAUSTED: WatchLaneRunResult = Object.freeze({
  outcome: 'budget-exhausted',
  exitCode: 1,
});

const TAIL_REASONS: readonly string[] = ['unreadable', 'transport-error', 'timeout'];

/** Marker names a redacted line may carry: registry rules plus key blocks. */
const MARKER_NAMES: readonly string[] = [
  ...LANE_DIFF_SECRET_PATTERNS.map((entry) => entry.name),
  'private-key-body',
  'private-key-block',
];

/** How many returned lines carry at least one redaction marker. */
function countMarkerLines(lines: readonly string[]): number {
  let marked = 0;
  for (const line of lines) {
    if (MARKER_NAMES.some((name) => line.includes(`[REDACTED:${name}]`))) {
      marked += 1;
    }
  }
  return marked;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  );
}

function isUsableCursor(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && !Object.is(value, -0);
}

interface BudgetEntry {
  windowStartMs: number;
  count: number;
}

interface BudgetDecision {
  ok: boolean;
}

export class WatchLaneRunUseCase implements WatchLaneRunPort {
  private readonly budgets = new Map<string, BudgetEntry>();

  constructor(private readonly deps?: WatchLaneRunDependencies) {}

  async watchLaneRun(request: unknown): Promise<WatchLaneRunResult> {
    const deps = this.deps;
    if (!deps) {
      throw new Error('Not implemented: WatchLaneRunUseCase');
    }

    // The Proxy detector is required, never defaulted: an absent or
    // non-function detector must refuse, never silently pass a Proxy into
    // the snapshot's reflection.
    const isProxy: IsProxy = deps.isProxy;
    if (typeof isProxy !== 'function') {
      return { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-detector' };
    }

    let parsed: ReturnType<typeof parseWatchLaneRunRequest>;
    try {
      parsed = parseWatchLaneRunRequest(request, isProxy);
    } catch {
      return { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' };
    }
    if (!parsed.ok) {
      return { outcome: 'refused', exitCode: 1, reasonCode: parsed.reason };
    }

    const budget = this.evaluateBudget(parsed.request.runId);
    if (!budget.ok) {
      return BUDGET_EXHAUSTED;
    }

    let rawResult: unknown;
    try {
      rawResult = await deps.streamTail.tailLaneStream(parsed.request);
    } catch {
      return { outcome: 'unavailable', exitCode: 1, reason: 'transport-error' };
    }
    return this.interpretTailResult(rawResult, isProxy);
  }

  async execute(input?: unknown): Promise<WatchLaneRunResult> {
    return this.watchLaneRun(input);
  }

  /**
   * The bounded per-run fixed-window call budget: O(1) per call, at most
   * `MAX_WATCH_BUDGET_RUNS` tracked runs (the oldest inserted key is evicted
   * on overflow). A broken clock or an invalid configuration exhausts the
   * budget without ever reaching the port.
   */
  private evaluateBudget(runId: string): BudgetDecision {
    const deps = this.deps as WatchLaneRunDependencies;
    const maxCallsPerWindow = deps.maxCallsPerWindow ?? DEFAULT_WATCH_MAX_CALLS_PER_WINDOW;
    const windowMs = deps.windowMs ?? DEFAULT_WATCH_WINDOW_MS;
    const nowMs = deps.nowMs ?? Date.now;
    if (!isNonNegativeSafeInteger(maxCallsPerWindow)) {
      return { ok: false };
    }
    if (!isNonNegativeSafeInteger(windowMs) || windowMs < 1) {
      return { ok: false };
    }
    if (maxCallsPerWindow === 0) {
      return { ok: false };
    }
    let currentMs: number;
    try {
      currentMs = nowMs();
    } catch {
      return { ok: false };
    }
    if (
      typeof currentMs !== 'number' ||
      !Number.isFinite(currentMs) ||
      currentMs < 0 ||
      Object.is(currentMs, -0)
    ) {
      return { ok: false };
    }

    const entry = this.budgets.get(runId);
    if (entry === undefined) {
      this.trackRun(runId, currentMs);
      return { ok: true };
    }
    // A skewed clock (current < window start) is treated conservatively: the
    // window is kept monotonic and not reset, so a call can never earn a
    // fresh window by moving backwards.
    if (currentMs - entry.windowStartMs >= windowMs) {
      entry.windowStartMs = currentMs;
      entry.count = 1;
      return { ok: true };
    }
    if (entry.count >= maxCallsPerWindow) {
      return { ok: false };
    }
    entry.count += 1;
    return { ok: true };
  }

  private trackRun(runId: string, currentMs: number): void {
    if (this.budgets.size >= MAX_WATCH_BUDGET_RUNS) {
      const oldest = this.budgets.keys().next();
      if (!oldest.done) {
        this.budgets.delete(oldest.value);
      }
    }
    this.budgets.set(runId, { windowStartMs: currentMs, count: 1 });
  }

  /**
   * Validates one decoded tail answer against the exact `LaneStreamTailResult`
   * shapes; anything else — unknown outcome, extra or missing key, wrong
   * type, hostile structure — fails closed as `unavailable/unreadable`.
   */
  private interpretTailResult(rawResult: unknown, isProxy: IsProxy): WatchLaneRunResult {
    let snap: ReturnType<typeof snapshotPlainData>;
    try {
      snap = snapshotPlainData(rawResult, isProxy, TAIL_RESULT_LIMITS);
    } catch {
      return UNREADABLE;
    }
    if (
      !snap.ok ||
      typeof snap.value !== 'object' ||
      snap.value === null ||
      Array.isArray(snap.value)
    ) {
      return UNREADABLE;
    }
    const record = snap.value as Record<string, unknown>;
    const keys = Object.keys(record);
    const outcome = record['outcome'];

    switch (outcome) {
      case 'not-found': {
        if (keys.length !== 1 || keys[0] !== 'outcome') {
          return UNREADABLE;
        }
        return { outcome: 'not-found', exitCode: 1 };
      }
      case 'cursor-expired': {
        if (!hasExactKeys(keys, ['outcome', 'earliestCursor'])) {
          return UNREADABLE;
        }
        const earliestCursor = record['earliestCursor'];
        if (!isUsableCursor(earliestCursor)) {
          return UNREADABLE;
        }
        return { outcome: 'cursor-expired', exitCode: 1, earliestCursor };
      }
      case 'unavailable': {
        if (!hasExactKeys(keys, ['outcome', 'reason'])) {
          return UNREADABLE;
        }
        const reason = record['reason'];
        if (typeof reason !== 'string' || !TAIL_REASONS.includes(reason)) {
          return UNREADABLE;
        }
        return { outcome: 'unavailable', exitCode: 1, reason: reason as LaneStreamTailUnavailableReason };
      }
      case 'ok': {
        if (!hasExactKeys(keys, ['outcome', 'lines', 'nextCursor', 'eof'])) {
          return UNREADABLE;
        }
        const eof = record['eof'];
        if (typeof eof !== 'boolean') {
          return UNREADABLE;
        }
        const nextCursor = record['nextCursor'];
        if (!isUsableCursor(nextCursor)) {
          return UNREADABLE;
        }
        const sanitized = sanitizeWatchLines(record['lines'], isProxy);
        if (!sanitized.ok) {
          return UNREADABLE;
        }
        const redactedCount = Math.max(
          sanitized.redactedCount,
          countMarkerLines(sanitized.lines),
        );
        return {
          outcome: 'ok',
          exitCode: 0,
          lines: sanitized.lines,
          nextCursor,
          eof,
          redactedCount,
        };
      }
      default:
        return UNREADABLE;
    }
  }
}

function hasExactKeys(keys: readonly string[], expected: readonly string[]): boolean {
  if (keys.length !== expected.length) {
    return false;
  }
  return expected.every((key) => keys.includes(key));
}
