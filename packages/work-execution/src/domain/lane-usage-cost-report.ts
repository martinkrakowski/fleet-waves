/**
 * LaneUsageCostReport (P0-5B): a pure, read-only cost report over the lane
 * usage log. It filters usage rows to a bounded time window, reuses
 * `summariseLaneUsage` for per-lane totals, estimates infrastructure cost from
 * an optional hourly rate, compares that estimate with optional measured
 * infrastructure values, and separates flat-plan quota seats from metered
 * spend. Every absent measurement stays `null` and is never turned into `0`;
 * a free metered row's `costUsd: 0` stays `0`. No port, store, clock, random
 * value, I/O or `console.*` — the input is snapshotted once and never mutated
 * or retained, and every failure is a typed refusal rather than a throw.
 *
 * Cost bound: `snapshotPlainData` applies O(1) length/string/depth pre-gates
 * (with an accepted O(K) own-key enumeration) before any element is read;
 * validation and grouping are O(N) for `N <= LANE_USAGE_LOG_MAX_ROWS =
 * 20_000`; the deterministic lane, percentile and seat orderings are
 * O(L log L + S log S). Nothing is reflected directly on caller input here:
 * snapshotting and key validation are delegated to `snapshotPlainData`,
 * `readExactPlainRecord`, `readBoundedDenseArray`, `parseLaneUsageLogRow`
 * and `summariseLaneUsage`.
 */

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataRefusalReason, SeatBilling } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import {
  LANE_USAGE_LOG_MAX_ROWS,
  parseLaneUsageLogRow,
  type LaneUsageLogRow,
} from './lane-usage-log.js';
import { summariseLaneUsage } from './lane-usage-summary.js';
import type { LaneUsageSummaryTokens } from './lane-usage-summary.js';
import { readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';
import { isPlainRecordObject } from './record-schema-version.js';

export type { IsProxy };

export const LANE_USAGE_COST_REPORT_SCHEMA_VERSION = 1 as const;
export const LANE_USAGE_COST_REPORT_OMISSIONS = [
  'orchestrator-time-unmetered',
  'plan-quota-seats-not-priced-per-token',
] as const;

/** The run facts joined onto a usage lane by its run id. */
export interface LaneUsageCostReportRunMeta {
  readonly runId: string;
  readonly tier: 1 | 2;
  readonly finalState: 'merged' | 'stopped' | 'active' | 'unknown';
  readonly fixRounds: number;
  readonly parkCount: number;
}

/** Untrusted builder input; the rate source labels a declared rate, never a credential. */
export interface LaneUsageCostReportInput {
  readonly rows: readonly LaneUsageLogRow[];
  readonly runMeta?: readonly LaneUsageCostReportRunMeta[];
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly generatedAtIso: string;
  readonly infraUsdPerHourEstimate: number | null;
  readonly infraRateSource: string | null;
  readonly infraUsdMeasured: number | null;
  readonly infraMinutes: number | null;
}

/** One lane's report row: the summary fields plus cost and run facts. */
export interface LaneUsageCostReportLane {
  readonly runId: string | null;
  readonly attemptId: string | null;
  readonly attemptCount: number;
  readonly runnerMinutes: number | null;
  readonly unmeasuredAttempts: number;
  readonly wallSeconds: number | null;
  readonly tokens: LaneUsageSummaryTokens;
  readonly cost: {
    readonly meteredUsd: number | null;
    readonly planEstimateUsd: number | null;
    readonly unknownCount: number;
  };
  readonly infraUsdEstimate: number | null;
  readonly planQuotaAttempts: number;
  readonly tier: 1 | 2 | null;
  readonly finalState: 'merged' | 'stopped' | 'active' | 'unknown';
  readonly fixRounds: number | null;
  readonly parkCount: number | null;
  readonly firstPassModel: string | null;
  readonly laneCostUsd: number | null;
}

export interface LaneUsageCostReportTierSummary {
  readonly tier: 1 | 2 | null;
  readonly totalLaneCount: number;
  readonly mergedLaneCount: number;
  readonly runnerMinutes: number | null;
  readonly meteredUsd: number | null;
  readonly infraUsdEstimate: number | null;
  readonly medianCostUsd: number | null;
  readonly p95CostUsd: number | null;
}

export interface LaneUsageCostReportSeatSummary {
  readonly model: string | null;
  readonly billing: SeatBilling;
  readonly planQuota: boolean;
  readonly attemptCount: number;
  readonly runnerMinutes: number | null;
  readonly meteredUsd: number | null;
  readonly planEstimateUsd: number | null;
  readonly infraUsdEstimate: number | null;
}

export interface LaneUsageCostReportTotals {
  readonly laneCount: number;
  readonly mergedLaneCount: number;
  readonly stoppedLaneCount: number;
  readonly runnerMinutes: number | null;
  readonly wallSeconds: number | null;
  readonly tokens: LaneUsageSummaryTokens;
  readonly meteredUsd: number | null;
  readonly planEstimateUsd: number | null;
  readonly unknownCostCount: number;
  readonly planQuotaAttempts: number;
  readonly infraUsdEstimate: number | null;
  readonly infraUsdMeasured: number | null;
  readonly infraDeltaUsd: number | null;
  readonly infraRatio: number | null;
}

export interface LaneUsageCostReportMergedSummary {
  readonly mergedLaneCount: number;
  readonly measuredCostLaneCount: number;
  readonly medianCostUsd: number | null;
  readonly p95CostUsd: number | null;
  readonly fullyLoadedCostPerMergedLaneUsd: number | null;
  readonly byTier: readonly LaneUsageCostReportTierSummary[];
}

export interface LaneUsageCostReport {
  readonly schemaVersion: 1;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly generatedAtIso: string;
  readonly infraUsdPerHourEstimate: number | null;
  readonly infraRateSource: string | null;
  readonly infraUsdMeasured: number | null;
  readonly infraMinutes: number | null;
  readonly utilisation: number | null;
  readonly rowsTotal: number;
  readonly rowsOutOfWindow: number;
  readonly rowsUnmeasured: number;
  readonly lanes: readonly LaneUsageCostReportLane[];
  readonly totals: LaneUsageCostReportTotals;
  readonly mergedLanes: LaneUsageCostReportMergedSummary;
  readonly bySeat: readonly LaneUsageCostReportSeatSummary[];
  readonly omissions: readonly string[];
}

export type LaneUsageCostReportRefusalReason =
  | 'invalid-input'
  | 'invalid-rows-array'
  | 'too-many-rows'
  | 'invalid-row'
  | 'invalid-run-meta'
  | 'invalid-window'
  | 'overflow';

export type LaneUsageCostReportResult =
  | { readonly ok: true; readonly report: LaneUsageCostReport }
  | { readonly ok: false; readonly reason: LaneUsageCostReportRefusalReason };

/**
 * Snapshot bounds: depth 3 (root -> rows/runMeta -> element -> field), at most
 * 32 keys per object (a row has 27), at most `LANE_USAGE_LOG_MAX_ROWS` array
 * items, 700 000 nodes (a full 20 000-row log with its 27 fields each) and
 * 512-character strings — all pre-gated by `snapshotPlainData`.
 */
const REPORT_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 32,
  maxArrayLength: LANE_USAGE_LOG_MAX_ROWS,
  maxNodes: 700_000,
  maxStringLength: 512,
});

const ROOT_REQUIRED_KEYS = [
  'rows', 'windowStartIso', 'windowEndIso', 'generatedAtIso',
  'infraUsdPerHourEstimate', 'infraRateSource', 'infraUsdMeasured', 'infraMinutes',
] as const;
const RUN_META_KEYS = ['runId', 'tier', 'finalState', 'fixRounds', 'parkCount'] as const;
const ALLOWED_ROOT_KEYS: ReadonlySet<string> = new Set<string>([...ROOT_REQUIRED_KEYS, 'runMeta']);
const FINAL_STATES: readonly string[] = ['merged', 'stopped', 'active', 'unknown'];
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TIER_ORDER: readonly (1 | 2 | null)[] = [1, 2, null];

interface MutableFlag {
  value: boolean;
}

const refused = (reason: LaneUsageCostReportRefusalReason): LaneUsageCostReportResult => ({ ok: false, reason });

/**
 * Map a single snapshot refusal onto the typed builder refusal by its path:
 * a `rows` length gate is `too-many-rows`, a defect on the `rows` container is
 * `invalid-rows-array`, a defect inside a row element is `invalid-row`, a
 * `runMeta` defect is `invalid-run-meta`, and everything else (including a
 * missing detector, a root getter or a root prototype-polluting key) is
 * `invalid-input`. A structural array defect (hole, index accessor) is
 * reported against the container, not against one of its elements.
 */
function mapSnapshotRefusal(reason: PlainDataRefusalReason, path: string | null): LaneUsageCostReportResult {
  if (path === null) {
    return refused('invalid-input');
  }
  if (path === 'rows') {
    if (reason === 'too-many-items') {
      return refused('too-many-rows');
    }
    if (
      reason === 'proxy' || reason === 'not-plain' || reason === 'sparse-array' ||
      reason === 'hostile' || reason === 'symbol-key' || reason === 'too-long' ||
      reason === 'detector-threw' || reason === 'cycle' || reason === 'not-enumerable'
    ) {
      return refused('invalid-rows-array');
    }
    return refused('invalid-input');
  }
  if (path.startsWith('rows[')) {
    const close = path.indexOf(']');
    const tail = path.slice(close + 1);
    if (
      tail === '' &&
      (reason === 'sparse-array' || reason === 'accessor' || reason === 'not-enumerable' ||
        reason === 'not-plain' || reason === 'symbol-key')
    ) {
      return refused('invalid-rows-array');
    }
    if (reason === 'too-many-items') {
      return refused('too-many-rows');
    }
    return refused('invalid-row');
  }
  if (path === 'runMeta' || path.startsWith('runMeta[')) {
    return refused('invalid-run-meta');
  }
  return refused('invalid-input');
}

function isNullableNonNegative(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    IDENTIFIER_PATTERN.test(value) &&
    !containsSecretShape(value)
  );
}

/** Whether a bounded text field carries a control character (no regex literal needed). */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A finite checked value; a non-finite result raises the overflow flag. */
function checked(value: number, overflow: MutableFlag): number | null {
  if (!Number.isFinite(value)) {
    overflow.value = true;
    return null;
  }
  return value;
}

/**
 * Null-preserving checked sum: `null` elements contribute nothing and an
 * all-`null` list stays `null`. `integerBound` additionally refuses a sum
 * outside the safe-integer range (runner minutes). Any non-finite result
 * raises the overflow flag so the caller returns a typed refusal.
 */
function sumNullable(
  values: readonly (number | null)[],
  overflow: MutableFlag,
  integerBound = false,
): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === null) {
      continue;
    }
    const next = total + value;
    if (!Number.isFinite(next) || (integerBound && !Number.isSafeInteger(next))) {
      overflow.value = true;
      return null;
    }
    total = next;
    seen = true;
  }
  return seen ? total : null;
}

/** Nearest-rank percentile (rank = ceil(fraction·n), 1-based); `null` when empty. */
function nearestRank(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function infraEstimateOf(
  runnerMinutes: number | null,
  rate: number | null,
  overflow: MutableFlag,
): number | null {
  if (runnerMinutes === null || rate === null) {
    return null;
  }
  return checked((runnerMinutes / 60) * rate, overflow);
}

/**
 * A total order over usage rows that makes every downstream floating-point
 * accumulation independent of the caller's input order. `summariseLaneUsage`
 * (and the seat grouping here) accumulate in traversal order, and
 * floating-point addition is not associative — the same multiset of costs
 * such as `1, 1e-16, 1e-16` rounds differently when reordered. Sorting the
 * rows canonically before any accumulation means the sum always runs over the
 * same sequence of values, so a permutation of the input yields a bit-for-bit
 * identical report. Rows that tie on every compared field carry identical
 * numeric values, so any permutation within a tie group sums identically.
 *
 * Order: lane identity, then `recordedAtIso`, then the summable numeric
 * fields (`null` first), then the remaining identifying text fields. All
 * comparisons are code-unit order, so the sort is a stable total order.
 */
function compareCanonicalRows(left: LaneUsageLogRow, right: LaneUsageLogRow): number {
  const leftLane = laneKey(left.runId, left.attemptId);
  const rightLane = laneKey(right.runId, right.attemptId);
  if (leftLane !== rightLane) {
    return leftLane < rightLane ? -1 : 1;
  }
  const textFields: readonly (string | null)[] = [
    left.attemptId, left.recordedAtIso, left.kind, left.billing, left.costBasis,
    left.workOrderId, left.worktreeName, left.model, left.agent, left.runnerKind,
    left.seatRole, left.source, left.outcome, left.stopReason, left.reason,
  ];
  const rightText: readonly (string | null)[] = [
    right.attemptId, right.recordedAtIso, right.kind, right.billing, right.costBasis,
    right.workOrderId, right.worktreeName, right.model, right.agent, right.runnerKind,
    right.seatRole, right.source, right.outcome, right.stopReason, right.reason,
  ];
  for (let index = 0; index < textFields.length; index += 1) {
    const a = textFields[index]!;
    const b = rightText[index]!;
    if (a !== b) {
      if (a === null) return -1;
      if (b === null) return 1;
      return a < b ? -1 : 1;
    }
  }
  const numberFields: readonly (number | null)[] = [
    left.runnerMinutes, left.wallSeconds, left.steps, left.fixNumber,
    left.tokensInput, left.tokensOutput, left.tokensReasoning,
    left.tokensCacheRead, left.tokensCacheWrite, left.costUsd,
  ];
  const rightNumbers: readonly (number | null)[] = [
    right.runnerMinutes, right.wallSeconds, right.steps, right.fixNumber,
    right.tokensInput, right.tokensOutput, right.tokensReasoning,
    right.tokensCacheRead, right.tokensCacheWrite, right.costUsd,
  ];
  for (let index = 0; index < numberFields.length; index += 1) {
    const a = numberFields[index]!;
    const b = rightNumbers[index]!;
    if (a !== b) {
      if (a === null) return -1;
      if (b === null) return 1;
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

/** The grouping key shared with `summariseLaneUsage` (prefixed so a run and an attempt cannot collide). */
function laneKey(runId: string | null, attemptId: string | null): string {
  return runId === null ? `attempt:${attemptId}` : `run:${runId}`;
}

interface SeatGroup {
  readonly model: string | null;
  readonly billing: SeatBilling;
  attemptCount: number;
  unmeasuredRunnerMinutes: number;
  readonly runnerMinutes: (number | null)[];
  readonly metered: (number | null)[];
  readonly planEstimate: (number | null)[];
}

/**
 * Builds a lane usage cost report from an untrusted input object.
 *
 * The input is read exactly once through `snapshotPlainData` with
 * `REPORT_LIMITS`; every later check runs on the frozen snapshot copy. The
 * root must be a plain record carrying the eight required keys and optionally
 * `runMeta`; all three timestamps must be zoned, calendar-valid ISO instants
 * in a non-inverted window. Every row (including out-of-window rows) must
 * parse, and every run-meta item must be exact and unique. `summariseLaneUsage`
 * supplies the per-lane totals, and all cross-lane arithmetic is null-preserving
 * and overflow-checked. Never throws; every failure is a typed refusal.
 */
export function buildLaneUsageCostReport(input: unknown, isProxy: IsProxy): LaneUsageCostReportResult {
  const snapshot = snapshotPlainData(input, isProxy, REPORT_LIMITS);
  if (!snapshot.ok) {
    return mapSnapshotRefusal(snapshot.reason, snapshot.path);
  }
  const value = snapshot.value;
  if (!isPlainRecordObject(value)) {
    return refused('invalid-input');
  }
  const rootKeys = Object.keys(value);
  for (const key of rootKeys) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return refused('invalid-input');
    }
  }
  for (const key of ROOT_REQUIRED_KEYS) {
    if (!Object.hasOwn(value, key)) {
      return refused('invalid-input');
    }
  }
  const root = readExactPlainRecord(value, rootKeys);
  if (root === null) {
    return refused('invalid-input');
  }

  const { windowStartIso, windowEndIso, generatedAtIso } = root;
  if (
    !isZonedIsoDateTime(windowStartIso) ||
    !isZonedIsoDateTime(windowEndIso) ||
    !isZonedIsoDateTime(generatedAtIso)
  ) {
    return refused('invalid-window');
  }
  const windowStartMs = Date.parse(windowStartIso);
  const windowEndMs = Date.parse(windowEndIso);
  if (windowStartMs > windowEndMs) {
    return refused('invalid-window');
  }

  const infraUsdPerHourEstimate = root.infraUsdPerHourEstimate;
  const infraUsdMeasured = root.infraUsdMeasured;
  const infraMinutes = root.infraMinutes;
  const infraRateSource = root.infraRateSource;
  if (
    !isNullableNonNegative(infraUsdPerHourEstimate) ||
    !isNullableNonNegative(infraUsdMeasured) ||
    !isNullableNonNegative(infraMinutes)
  ) {
    return refused('invalid-input');
  }
  if (
    infraRateSource !== null &&
    (typeof infraRateSource !== 'string' ||
      infraRateSource.trim().length === 0 ||
      infraRateSource.length > 128 ||
      hasControlCharacters(infraRateSource) ||
      containsSecretShape(infraRateSource))
  ) {
    return refused('invalid-input');
  }
  if (infraRateSource !== null && infraUsdPerHourEstimate === null) {
    return refused('invalid-input');
  }

  const runMetaById = new Map<string, LaneUsageCostReportRunMeta>();
  if (Object.hasOwn(root, 'runMeta')) {
    const denseMeta = readBoundedDenseArray(root.runMeta, LANE_USAGE_LOG_MAX_ROWS);
    if (denseMeta === null) {
      return refused('invalid-run-meta');
    }
    for (const item of denseMeta.array) {
      const record = readExactPlainRecord(item, RUN_META_KEYS);
      if (record === null) {
        return refused('invalid-run-meta');
      }
      const { runId, tier, finalState, fixRounds, parkCount } = record;
      if (!isSafeIdentifier(runId)) {
        return refused('invalid-run-meta');
      }
      if (tier !== 1 && tier !== 2) {
        return refused('invalid-run-meta');
      }
      if (typeof finalState !== 'string' || !FINAL_STATES.includes(finalState)) {
        return refused('invalid-run-meta');
      }
      if (
        typeof fixRounds !== 'number' || !Number.isSafeInteger(fixRounds) || fixRounds < 0 ||
        typeof parkCount !== 'number' || !Number.isSafeInteger(parkCount) || parkCount < 0
      ) {
        return refused('invalid-run-meta');
      }
      if (runMetaById.has(runId)) {
        return refused('invalid-run-meta');
      }
      runMetaById.set(runId, {
        runId,
        tier,
        finalState: finalState as LaneUsageCostReportRunMeta['finalState'],
        fixRounds,
        parkCount,
      });
    }
  }

  const denseRows = readBoundedDenseArray(root.rows, LANE_USAGE_LOG_MAX_ROWS);
  if (denseRows === null) {
    return refused('invalid-rows-array');
  }
  const parsedRows: LaneUsageLogRow[] = [];
  for (const item of denseRows.array) {
    const row = parseLaneUsageLogRow(item);
    if (row === null) {
      return refused('invalid-row');
    }
    parsedRows.push(row);
  }

  const inWindowRows: LaneUsageLogRow[] = [];
  let rowsOutOfWindow = 0;
  let rowsUnmeasured = 0;
  for (const row of parsedRows) {
    const recordedMs = Date.parse(row.recordedAtIso);
    if (recordedMs >= windowStartMs && recordedMs <= windowEndMs) {
      inWindowRows.push(row);
      if (row.runnerMinutes === null || row.source === 'unavailable') {
        rowsUnmeasured += 1;
      }
    } else {
      rowsOutOfWindow += 1;
    }
  }
  // Canonical row order: every floating-point accumulation below (per-lane
  // totals in `summariseLaneUsage`, per-seat totals here) must run over the
  // same value sequence regardless of the caller's input order, because
  // floating-point addition is not associative. Without this, a valid
  // permutation of the same rows could produce a different report.
  inWindowRows.sort(compareCanonicalRows);

  const summary = summariseLaneUsage(inWindowRows);
  if (!summary.ok) {
    return refused('invalid-row');
  }

  const rowsByLane = new Map<string, LaneUsageLogRow[]>();
  for (const row of inWindowRows) {
    const key = laneKey(row.runId, row.attemptId);
    const group = rowsByLane.get(key);
    if (group === undefined) {
      rowsByLane.set(key, [row]);
    } else {
      group.push(row);
    }
  }

  const overflow: MutableFlag = { value: false };
  const lanes: LaneUsageCostReportLane[] = summary.lanes.map((lane) => {
    const key = laneKey(lane.runId, lane.attemptId);
    const rows = rowsByLane.get(key) ?? [];
    // A lane whose minutes are only partially measured has no trustworthy
    // minute total: `lane.runnerMinutes` sums the measured attempts alone, so
    // pricing it would present a partial figure as the lane's infrastructure
    // cost. Under a declared rate the estimate stays `null` instead.
    const infraUsdEstimate = infraUsdPerHourEstimate !== null && lane.unmeasuredAttempts > 0
      ? null
      : infraEstimateOf(lane.runnerMinutes, infraUsdPerHourEstimate, overflow);
    // A lane's total is known only when none of its components is missing: an
    // unknown-cost attempt, or unmeasured runner minutes under a declared rate,
    // would make the sum understate the lane, so it stays `null`.
    const componentsKnown = lane.cost.unknownCount === 0 &&
      (infraUsdPerHourEstimate === null || lane.unmeasuredAttempts === 0);
    let laneCostUsd: number | null = null;
    if (componentsKnown && (lane.cost.meteredUsd !== null || infraUsdEstimate !== null)) {
      laneCostUsd = checked((lane.cost.meteredUsd ?? 0) + (infraUsdEstimate ?? 0), overflow);
    }
    let planQuotaAttempts = 0;
    for (const row of rows) {
      if (row.billing === 'plan') {
        planQuotaAttempts += 1;
      }
    }
    const initial = rows.find((row) => row.kind === 'initial');
    const firstPassModel = initial !== undefined
      ? initial.model
      : rows.length > 0
        ? rows[0]!.model
        : null;
    const meta = lane.runId !== null ? runMetaById.get(lane.runId) : undefined;
    return {
      runId: lane.runId,
      attemptId: lane.attemptId,
      attemptCount: lane.attemptCount,
      runnerMinutes: lane.runnerMinutes,
      unmeasuredAttempts: lane.unmeasuredAttempts,
      wallSeconds: lane.wallSeconds,
      tokens: lane.tokens,
      cost: lane.cost,
      infraUsdEstimate,
      planQuotaAttempts,
      tier: meta?.tier ?? null,
      finalState: meta?.finalState ?? 'unknown',
      fixRounds: meta?.fixRounds ?? null,
      parkCount: meta?.parkCount ?? null,
      firstPassModel,
      laneCostUsd,
    };
  });

  const totalRunnerMinutes = sumNullable(lanes.map((lane) => lane.runnerMinutes), overflow, true);
  // The report-level estimate inherits the lane rule: if any lane's minutes
  // are only partially measured, the summed minutes understate the real host
  // time, so the estimate (and its comparison against the measured value)
  // stays `null` instead of a misleading partial figure.
  const partialMinuteLanes = infraUsdPerHourEstimate !== null &&
    lanes.some((lane) => lane.unmeasuredAttempts > 0);
  const totalsInfraEstimate = partialMinuteLanes
    ? null
    : totalRunnerMinutes !== null && infraUsdPerHourEstimate !== null
    ? infraEstimateOf(totalRunnerMinutes, infraUsdPerHourEstimate, overflow)
    : sumNullable(lanes.map((lane) => lane.infraUsdEstimate), overflow);
  let infraDeltaUsd: number | null = null;
  let infraRatio: number | null = null;
  if (infraUsdMeasured !== null && totalsInfraEstimate !== null) {
    infraDeltaUsd = checked(infraUsdMeasured - totalsInfraEstimate, overflow);
    infraRatio = totalsInfraEstimate > 0
      ? checked(infraUsdMeasured / totalsInfraEstimate, overflow)
      : null;
  }
  const utilisation = totalRunnerMinutes !== null && infraMinutes !== null && infraMinutes > 0
    ? checked(totalRunnerMinutes / infraMinutes, overflow)
    : null;
  const totals: LaneUsageCostReportTotals = {
    laneCount: lanes.length,
    mergedLaneCount: lanes.filter((lane) => lane.finalState === 'merged').length,
    stoppedLaneCount: lanes.filter((lane) => lane.finalState === 'stopped').length,
    runnerMinutes: totalRunnerMinutes,
    wallSeconds: sumNullable(lanes.map((lane) => lane.wallSeconds), overflow),
    tokens: {
      input: sumNullable(lanes.map((lane) => lane.tokens.input), overflow),
      output: sumNullable(lanes.map((lane) => lane.tokens.output), overflow),
      reasoning: sumNullable(lanes.map((lane) => lane.tokens.reasoning), overflow),
      cacheRead: sumNullable(lanes.map((lane) => lane.tokens.cacheRead), overflow),
      cacheWrite: sumNullable(lanes.map((lane) => lane.tokens.cacheWrite), overflow),
    },
    meteredUsd: sumNullable(lanes.map((lane) => lane.cost.meteredUsd), overflow),
    planEstimateUsd: sumNullable(lanes.map((lane) => lane.cost.planEstimateUsd), overflow),
    unknownCostCount: lanes.reduce((sum, lane) => sum + lane.cost.unknownCount, 0),
    planQuotaAttempts: lanes.reduce((sum, lane) => sum + lane.planQuotaAttempts, 0),
    infraUsdEstimate: totalsInfraEstimate,
    infraUsdMeasured,
    infraDeltaUsd,
    infraRatio,
  };

  const mergedLanes = lanes.filter((lane) => lane.finalState === 'merged');
  const knownCosts = mergedLanes
    .filter((lane) => lane.laneCostUsd !== null)
    .map((lane) => lane.laneCostUsd as number);
  // The fully loaded total covers ALL in-window lanes. If any lane's cost is
  // unknown it stays `null`: skipping it would understate the total.
  const allCosts: number[] = [];
  let hasUnknownCost = false;
  for (const lane of lanes) {
    if (lane.laneCostUsd === null) {
      hasUnknownCost = true;
    } else {
      allCosts.push(lane.laneCostUsd);
    }
  }
  let fullyLoadedCostPerMergedLaneUsd: number | null = null;
  if (mergedLanes.length > 0 && !hasUnknownCost && allCosts.length > 0) {
    const costTotal = sumNullable(allCosts, overflow);
    if (costTotal !== null) {
      fullyLoadedCostPerMergedLaneUsd = checked(costTotal / mergedLanes.length, overflow);
    }
  }

  const byTier: LaneUsageCostReportTierSummary[] = TIER_ORDER.map((tier) => {
    const tierLanes = lanes.filter((lane) => lane.tier === tier);
    const tierMergedCosts = tierLanes
      .filter((lane) => lane.finalState === 'merged' && lane.laneCostUsd !== null)
      .map((lane) => lane.laneCostUsd as number);
    const tierRunnerMinutes = sumNullable(tierLanes.map((lane) => lane.runnerMinutes), overflow, true);
    // Same partial-minutes rule as the report totals: a tier holding any
    // partially measured lane has no trustworthy minute total.
    const tierHasPartialMinutes = infraUsdPerHourEstimate !== null &&
      tierLanes.some((lane) => lane.unmeasuredAttempts > 0);
    const tierInfraEstimate = tierHasPartialMinutes
      ? null
      : tierRunnerMinutes !== null && infraUsdPerHourEstimate !== null
      ? infraEstimateOf(tierRunnerMinutes, infraUsdPerHourEstimate, overflow)
      : sumNullable(tierLanes.map((lane) => lane.infraUsdEstimate), overflow);
    return {
      tier,
      totalLaneCount: tierLanes.length,
      mergedLaneCount: tierLanes.filter((lane) => lane.finalState === 'merged').length,
      runnerMinutes: tierRunnerMinutes,
      meteredUsd: sumNullable(tierLanes.map((lane) => lane.cost.meteredUsd), overflow),
      infraUsdEstimate: tierInfraEstimate,
      medianCostUsd: nearestRank(tierMergedCosts, 0.5),
      p95CostUsd: nearestRank(tierMergedCosts, 0.95),
    };
  });

  const seatGroups = new Map<string, SeatGroup>();
  for (const row of inWindowRows) {
    const key = `${row.model ?? ''}\u0000${row.billing}`;
    let group = seatGroups.get(key);
    if (group === undefined) {
      group = {
        model: row.model,
        billing: row.billing,
        attemptCount: 0,
        unmeasuredRunnerMinutes: 0,
        runnerMinutes: [],
        metered: [],
        planEstimate: [],
      };
      seatGroups.set(key, group);
    }
    group.attemptCount += 1;
    if (row.runnerMinutes === null) {
      group.unmeasuredRunnerMinutes += 1;
    }
    group.runnerMinutes.push(row.runnerMinutes);
    if (row.costBasis === 'metered') {
      group.metered.push(row.costUsd);
    } else if (row.costBasis === 'plan-estimate') {
      group.planEstimate.push(row.costUsd);
    }
  }
  const bySeat: LaneUsageCostReportSeatSummary[] = [...seatGroups.values()]
    .map((group) => {
      const seatRunnerMinutes = sumNullable(group.runnerMinutes, overflow, true);
      return {
        model: group.model,
        billing: group.billing,
        planQuota: group.billing === 'plan',
        attemptCount: group.attemptCount,
        runnerMinutes: seatRunnerMinutes,
        meteredUsd: sumNullable(group.metered, overflow),
        planEstimateUsd: sumNullable(group.planEstimate, overflow),
        // Same partial-minutes rule as the lanes: a seat holding any
        // unmeasured attempt has no trustworthy minute total.
        infraUsdEstimate: infraUsdPerHourEstimate !== null && group.unmeasuredRunnerMinutes > 0
          ? null
          : infraEstimateOf(seatRunnerMinutes, infraUsdPerHourEstimate, overflow),
      };
    })
    .sort((left, right) => {
      if (left.model === null || right.model === null) {
        if (left.model === right.model) {
          return left.billing < right.billing ? -1 : left.billing > right.billing ? 1 : 0;
        }
        return left.model === null ? 1 : -1;
      }
      if (left.model !== right.model) {
        return left.model < right.model ? -1 : 1;
      }
      return left.billing < right.billing ? -1 : left.billing > right.billing ? 1 : 0;
    });

  if (overflow.value) {
    return refused('overflow');
  }

  return {
    ok: true,
    report: {
      schemaVersion: LANE_USAGE_COST_REPORT_SCHEMA_VERSION,
      windowStartIso,
      windowEndIso,
      generatedAtIso,
      infraUsdPerHourEstimate,
      infraRateSource,
      infraUsdMeasured,
      infraMinutes,
      utilisation,
      rowsTotal: parsedRows.length,
      rowsOutOfWindow,
      rowsUnmeasured,
      lanes,
      totals,
      mergedLanes: {
        mergedLaneCount: mergedLanes.length,
        measuredCostLaneCount: knownCosts.length,
        medianCostUsd: nearestRank(knownCosts, 0.5),
        p95CostUsd: nearestRank(knownCosts, 0.95),
        fullyLoadedCostPerMergedLaneUsd,
        byTier,
      },
      bySeat,
      omissions: [...LANE_USAGE_COST_REPORT_OMISSIONS],
    },
  };
}
