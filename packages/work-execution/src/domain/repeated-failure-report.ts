/**
 * Repeated failure report: groups the failures of conducted runs by signature
 * over a period and ranks them by the metered cost of the runs that did not
 * merge. Pure: no clock, no I/O, no console. The period is half-open
 * (`start` included, `end` excluded); the previous period has the same length
 * and ends at `start`.
 *
 * A figure nobody measured is `null` or counted as missing, never `0`. The
 * report never copies an entry's `detail`, `outputTail` or `outputDigest`.
 */

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import type { SpendLedgerRow } from './spend-ledger.js';

/** More runs than this, or more entries than the limit below, are refused whole. */
export const REPEATED_FAILURE_MAX_RUNS = 20_000;
export const REPEATED_FAILURE_MAX_ENTRIES = 500_000;

/** The closed list of step failure reason codes the report counts. */
export const REPEATED_FAILURE_STEP_CODES = [
  'review-unknown',
  'review-no-receipt',
  'review-seat-unavailable',
  'runner-refused',
  'dispatch-unknown',
  'stop-timeout',
  'collect-refused',
  'edits-outside-owned-paths',
  'edit-only-diff-findings',
  'fix-no-progress',
  'forge-refused',
  'ci-failed',
] as const;

export type RepeatedFailureStepCode = (typeof REPEATED_FAILURE_STEP_CODES)[number];

export type RepeatedFailureArea = 'platform' | 'manual' | 'change' | 'other';

export interface RepeatedFailureRow {
  readonly signature: string;
  readonly area: RepeatedFailureArea;
  readonly runs: number;
  readonly mergedRuns: number;
  /** Sum of metered spend of unmerged runs; `null` when no attempt has a metered figure. */
  readonly unmergedMeteredUsd: number | null;
  /** Attempts of the unmerged runs that have no metered cost figure. */
  readonly attemptsWithoutCost: number;
  readonly firstAtIso: string;
  readonly lastAtIso: string;
  readonly previousRuns: number;
}

export interface RepeatedFailureTotals {
  /** Runs with at least one journal entry in the period. */
  readonly runsSeen: number;
  /** Runs with at least one failure signature in the period. */
  readonly runsWithSignature: number;
  /** Runs seen in the period, not merged, and with no failure signature. */
  readonly unmergedRunsWithoutSignature: number;
  /** Metered cost of unmerged runs seen in the period, each run counted once; `null` when unmeasured. */
  readonly unmergedMeteredUsd: number | null;
  readonly attemptsWithoutCost: number;
}

export type RepeatedFailureRefusalReason = 'invalid-period' | 'too-large';

export type RepeatedFailureReportResult =
  | {
    readonly ok: true;
    readonly rows: readonly RepeatedFailureRow[];
    readonly totals: RepeatedFailureTotals;
  }
  | { readonly ok: false; readonly reason: RepeatedFailureRefusalReason };

export interface RepeatedFailureRun {
  readonly runId: string;
  readonly attemptIds: readonly string[];
}

export interface RepeatedFailureReportInput {
  readonly runs: readonly RepeatedFailureRun[];
  readonly entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly spend: readonly SpendLedgerRow[];
  readonly startIso: string;
  readonly endIso: string;
}

const STEP_CODE_SET: ReadonlySet<string> = new Set(REPEATED_FAILURE_STEP_CODES);

const PLATFORM_SIGNATURES: ReadonlySet<string> = new Set([
  'step:review-unknown',
  'step:review-no-receipt',
  'step:review-seat-unavailable',
  'step:runner-refused',
  'step:dispatch-unknown',
  'step:stop-timeout',
  'step:collect-refused',
  'step:forge-refused',
]);

const MANUAL_SIGNATURES: ReadonlySet<string> = new Set([
  'gate:diff-check',
  'gate:commit',
  'step:edits-outside-owned-paths',
  'step:edit-only-diff-findings',
]);

const COMMAND_PREFIX = /^command \d+: /;
const UNSAFE_COMMAND_CHARACTERS = /[^A-Za-z0-9@/._-]/g;
const COMMAND_SIGNATURE_MAX = 60;

/** The signature of a gate failure name: the two fixed predicates, else the sanitized command. */
function gateSignature(name: string): string {
  if (name === 'diff-check') {
    return 'gate:diff-check';
  }
  if (name === 'commit') {
    return 'gate:commit';
  }
  const command = name
    .replace(COMMAND_PREFIX, '')
    .replace(UNSAFE_COMMAND_CHARACTERS, '-')
    .slice(0, COMMAND_SIGNATURE_MAX);
  return `gate:${command}`;
}

/** The signature of a result entry, or `null` when it is not a failure. */
function failureSignature(entry: LaneRunJournalEntryRecord): string | null {
  if (entry.kind !== 'result' || entry.outcome === 'dry-run') {
    return null;
  }
  if (entry.gateFailure !== undefined && entry.gateFailure !== null) {
    return gateSignature(entry.gateFailure.name);
  }
  if (entry.reasonCode === 'gate-failed') {
    return 'gate:unnamed';
  }
  if (entry.reasonCode === null || !STEP_CODE_SET.has(entry.reasonCode)) {
    return null;
  }
  return `step:${entry.reasonCode}`;
}

/** The closed area map by signature. */
function areaOf(signature: string): RepeatedFailureArea {
  if (PLATFORM_SIGNATURES.has(signature)) {
    return 'platform';
  }
  if (MANUAL_SIGNATURES.has(signature)) {
    return 'manual';
  }
  if (signature.startsWith('gate:') && signature !== 'gate:unnamed') {
    return 'change';
  }
  return 'other';
}

interface TimeRange {
  firstMs: number;
  lastMs: number;
}

interface PeriodScan {
  /** True when the run has at least one journal entry inside the period. */
  readonly seen: boolean;
  /** Failure signatures of this run in the period, with the bounds of their occurrences. */
  readonly failures: ReadonlyMap<string, TimeRange>;
}

/** One pass over a run's entries, restricted to `[fromMs, toMs)`. */
function scanPeriod(
  entries: readonly LaneRunJournalEntryRecord[],
  fromMs: number,
  toMs: number,
): PeriodScan {
  let seen = false;
  const failures = new Map<string, TimeRange>();
  for (const entry of entries) {
    const ms = Date.parse(entry.recordedAtIso);
    if (!(ms >= fromMs && ms < toMs)) {
      continue;
    }
    seen = true;
    const signature = failureSignature(entry);
    if (signature === null) {
      continue;
    }
    const range = failures.get(signature);
    if (range === undefined) {
      failures.set(signature, { firstMs: ms, lastMs: ms });
    } else {
      range.firstMs = Math.min(range.firstMs, ms);
      range.lastMs = Math.max(range.lastMs, ms);
    }
  }
  return { seen, failures };
}

/** True when the run's last conduct entry is `merged`. */
function isMerged(entries: readonly LaneRunJournalEntryRecord[]): boolean {
  let lastState: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'conduct') {
      lastState = entry.state;
    }
  }
  return lastState === 'merged';
}

/** The metered USD of a spend row, or `null` when it carries no metered figure. */
function meteredCostOf(row: SpendLedgerRow | undefined): number | null {
  if (row === undefined || row.costBasis !== 'metered' || row.costUsd === null) {
    return null;
  }
  return row.costUsd;
}

interface CostSummary {
  readonly meteredUsd: number | null;
  readonly attemptsWithoutCost: number;
}

/** Metered cost of one run's attempts, joined by attempt id; unmatched attempts are missing, never zero. */
function costOfRun(
  attemptIds: readonly string[],
  spendByAttempt: ReadonlyMap<string, SpendLedgerRow>,
): CostSummary {
  let meteredUsd: number | null = null;
  let attemptsWithoutCost = 0;
  for (const attemptId of attemptIds) {
    const cost = meteredCostOf(spendByAttempt.get(attemptId));
    if (cost === null) {
      attemptsWithoutCost += 1;
    } else {
      meteredUsd = meteredUsd === null ? cost : meteredUsd + cost;
    }
  }
  return { meteredUsd, attemptsWithoutCost };
}

interface RowAccumulator {
  readonly signature: string;
  readonly area: RepeatedFailureArea;
  runs: number;
  mergedRuns: number;
  unmergedMeteredUsd: number | null;
  attemptsWithoutCost: number;
  firstMs: number;
  lastMs: number;
}

function newRow(signature: string): RowAccumulator {
  return {
    signature,
    area: areaOf(signature),
    runs: 0,
    mergedRuns: 0,
    unmergedMeteredUsd: null,
    attemptsWithoutCost: 0,
    firstMs: Number.POSITIVE_INFINITY,
    lastMs: Number.NEGATIVE_INFINITY,
  };
}

function addNullableUsd(current: number | null, addition: number | null): number | null {
  if (addition === null) {
    return current;
  }
  return current === null ? addition : current + addition;
}

function finishRow(row: RowAccumulator, previousRuns: number): RepeatedFailureRow {
  return {
    signature: row.signature,
    area: row.area,
    runs: row.runs,
    mergedRuns: row.mergedRuns,
    unmergedMeteredUsd: row.unmergedMeteredUsd,
    attemptsWithoutCost: row.attemptsWithoutCost,
    firstAtIso: new Date(row.firstMs).toISOString(),
    lastAtIso: new Date(row.lastMs).toISOString(),
    previousRuns,
  };
}

/** `unmergedMeteredUsd` descending with `null` last, then `runs` descending, then signature by code unit. */
function compareRows(left: RepeatedFailureRow, right: RepeatedFailureRow): number {
  if (left.unmergedMeteredUsd !== right.unmergedMeteredUsd) {
    if (left.unmergedMeteredUsd === null) {
      return 1;
    }
    if (right.unmergedMeteredUsd === null) {
      return -1;
    }
    return right.unmergedMeteredUsd - left.unmergedMeteredUsd;
  }
  if (left.runs !== right.runs) {
    return right.runs - left.runs;
  }
  return left.signature < right.signature ? -1 : left.signature > right.signature ? 1 : 0;
}

function entriesExceedLimit(entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>): boolean {
  let total = 0;
  for (const entries of entriesByRun.values()) {
    total += entries.length;
    if (total > REPEATED_FAILURE_MAX_ENTRIES) {
      return true;
    }
  }
  return false;
}

/**
 * Build the repeated failure report for `[startIso, endIso)` and compare each
 * signature with the previous period of the same length.
 */
export function buildRepeatedFailureReport(input: RepeatedFailureReportInput): RepeatedFailureReportResult {
  const startMs = Date.parse(input.startIso);
  const endMs = Date.parse(input.endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return { ok: false, reason: 'invalid-period' };
  }
  if (input.runs.length > REPEATED_FAILURE_MAX_RUNS || entriesExceedLimit(input.entriesByRun)) {
    return { ok: false, reason: 'too-large' };
  }

  const previousStartMs = startMs - (endMs - startMs);
  const spendByAttempt = new Map<string, SpendLedgerRow>();
  for (const row of input.spend) {
    spendByAttempt.set(row.attemptId, row);
  }

  const rows = new Map<string, RowAccumulator>();
  const previousRunsBySignature = new Map<string, Set<string>>();
  const seenRunIds = new Set<string>();
  let runsSeen = 0;
  let runsWithSignature = 0;
  let unmergedRunsWithoutSignature = 0;
  let totalMeteredUsd: number | null = null;
  let totalAttemptsWithoutCost = 0;

  for (const run of input.runs) {
    if (seenRunIds.has(run.runId)) {
      continue;
    }
    seenRunIds.add(run.runId);
    const entries = input.entriesByRun.get(run.runId) ?? [];
    const merged = isMerged(entries);
    const current = scanPeriod(entries, startMs, endMs);
    const previous = scanPeriod(entries, previousStartMs, startMs);

    if (current.seen) {
      runsSeen += 1;
    }
    for (const signature of previous.failures.keys()) {
      let runIds = previousRunsBySignature.get(signature);
      if (runIds === undefined) {
        runIds = new Set();
        previousRunsBySignature.set(signature, runIds);
      }
      runIds.add(run.runId);
    }
    const cost = !merged && current.seen ? costOfRun(run.attemptIds, spendByAttempt) : null;
    if (cost !== null) {
      totalMeteredUsd = addNullableUsd(totalMeteredUsd, cost.meteredUsd);
      totalAttemptsWithoutCost += cost.attemptsWithoutCost;
    }
    if (current.failures.size === 0) {
      if (current.seen && !merged) {
        unmergedRunsWithoutSignature += 1;
      }
      continue;
    }
    runsWithSignature += 1;
    for (const [signature, range] of current.failures) {
      let row = rows.get(signature);
      if (row === undefined) {
        row = newRow(signature);
        rows.set(signature, row);
      }
      row.runs += 1;
      if (merged) {
        row.mergedRuns += 1;
      } else if (cost !== null) {
        row.unmergedMeteredUsd = addNullableUsd(row.unmergedMeteredUsd, cost.meteredUsd);
        row.attemptsWithoutCost += cost.attemptsWithoutCost;
      }
      row.firstMs = Math.min(row.firstMs, range.firstMs);
      row.lastMs = Math.max(row.lastMs, range.lastMs);
    }
  }

  const finishedRows = [...rows.values()]
    .map((row) => finishRow(row, previousRunsBySignature.get(row.signature)?.size ?? 0))
    .sort(compareRows);

  return {
    ok: true,
    rows: finishedRows,
    totals: {
      runsSeen,
      runsWithSignature,
      unmergedRunsWithoutSignature,
      unmergedMeteredUsd: totalMeteredUsd,
      attemptsWithoutCost: totalAttemptsWithoutCost,
    },
  };
}
