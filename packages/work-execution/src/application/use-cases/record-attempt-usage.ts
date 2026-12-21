/**
 * Best-effort usage recording for one terminal attempt.
 *
 * The helper reads the attempt's usage when a usage port is wired, attaches it
 * to the attempt facts used by the row builders, and appends the lane usage
 * and spend ledger rows. Every external operation is guarded: a read or append
 * failure is evidence for the caller, never a failure of the stop or collect
 * operation that asked for the recording.
 */

import type { IsProxy } from '@fleet/shared';

import type {
  AttemptRecord,
  AttemptUsageRecord,
} from '../../domain/execution-records.js';
import { buildLaneUsageLogRow } from '../../domain/lane-usage-log.js';
import { buildSpendLedgerRow } from '../../domain/spend-ledger.js';
import type { LaneUsageLogPort } from '../ports/out/LaneUsageLogPort.out-port.js';
import type { SpendLedgerPort } from '../ports/out/SpendLedgerPort.out-port.js';
import type {
  ReadUsageResult,
  UsagePort,
} from '../ports/out/UsagePort.out-port.js';

/** The optional ports and trusted detector used to record one attempt's usage. */
export interface AttemptUsageRecordingDeps {
  readonly usage?: UsagePort;
  readonly usageLog?: Partial<Pick<LaneUsageLogPort, 'append'>>;
  readonly spendLedger?: Partial<Pick<SpendLedgerPort, 'append'>>;
  readonly isProxy?: IsProxy;
}

/** The usage read and the spend-ledger gap found while recording an attempt. */
export interface AttemptUsageRecordingResult {
  readonly usageResult: ReadUsageResult | undefined;
  readonly spendLedgerGap: string | undefined;
}

/**
 * The unavailable usage record stored when the usage read itself fails. The
 * port contract already returns `unavailable` for business failures; this is
 * the defensive fallback for a throwing or malformed read.
 */
function unavailableUsage(
  attempt: AttemptRecord,
  nowIso: string,
  reason: string,
): AttemptUsageRecord {
  return {
    source: 'unavailable',
    readAtIso: nowIso,
    sessionId: attempt.sessionId,
    steps: null,
    wallSeconds: null,
    runnerMinutes: null,
    tokensInput: null,
    tokensOutput: null,
    tokensReasoning: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: null,
    model: null,
    agent: null,
    reason,
  };
}

/** Whether a port answer has the usage result shape this helper can record. */
function isReadUsageResult(value: unknown): value is ReadUsageResult {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as {
    readonly outcome?: unknown;
    readonly usage?: unknown;
  };
  return (
    (candidate.outcome === 'read' || candidate.outcome === 'unavailable') &&
    typeof candidate.usage === 'object' &&
    candidate.usage !== null
  );
}

/** Read usage without ever throwing. A missing port leaves usage unmeasured. */
async function readUsageBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  usage: UsagePort | undefined,
): Promise<ReadUsageResult | undefined> {
  if (!usage) {
    return undefined;
  }
  try {
    const result = await usage.readUsage({ attempt });
    if (isReadUsageResult(result)) {
      return result;
    }
  } catch {
    // The unavailable fallback below records the failed read.
  }
  return {
    outcome: 'unavailable',
    usage: unavailableUsage(attempt, nowIso, 'usage read failed'),
  };
}

/** Append one lane usage row. A refusal or throw is deliberately silent. */
async function appendUsageLogBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  usageLog: AttemptUsageRecordingDeps['usageLog'],
): Promise<void> {
  if (typeof usageLog?.append !== 'function') {
    return;
  }
  try {
    const row = buildLaneUsageLogRow({ attempt, nowIso });
    if (row !== null) {
      await usageLog.append(row);
    }
  } catch {
    // A failing usage log never changes the caller's outcome.
  }
}

/**
 * Append one spend ledger row and name any gap. A duplicate means the attempt
 * was already recorded, so it is not a gap. Only the two declared successful
 * outcomes count as success; a malformed or unexpected adapter answer is a
 * gap because the row's persistence was not established.
 */
async function appendSpendLedgerBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  spendLedger: AttemptUsageRecordingDeps['spendLedger'],
  isProxy: IsProxy | undefined,
): Promise<string | undefined> {
  if (
    typeof spendLedger?.append !== 'function' ||
    typeof isProxy !== 'function'
  ) {
    return undefined;
  }
  try {
    const row = buildSpendLedgerRow({ attempt, nowIso, isProxy });
    if (row === null) {
      return undefined;
    }
    const result: unknown = await spendLedger.append(row);
    if (typeof result !== 'object' || result === null) {
      return 'append failed';
    }
    const answer = result as {
      readonly outcome?: unknown;
      readonly reason?: unknown;
    };
    if (answer.outcome === 'appended' || answer.outcome === 'duplicate') {
      return undefined;
    }
    if (answer.outcome === 'refused' && typeof answer.reason === 'string') {
      return `append refused: ${answer.reason}`;
    }
    return 'append failed';
  } catch {
    return 'append failed';
  }
}

/**
 * Read and record one attempt's usage on a best-effort basis.
 *
 * The returned usage result lets the caller attach the same measurement to the
 * attempt it saves. The returned spend-ledger gap is undefined when the row
 * was appended, already present as a duplicate, not buildable, or not wired.
 */
export async function recordAttemptUsageBestEffort({
  attempt,
  nowIso,
  deps,
}: {
  readonly attempt: AttemptRecord;
  readonly nowIso: string;
  readonly deps: AttemptUsageRecordingDeps;
}): Promise<AttemptUsageRecordingResult> {
  const usageResult = await readUsageBestEffort(attempt, nowIso, deps.usage);
  let recorded = attempt;
  try {
    recorded =
      usageResult === undefined
        ? attempt
        : { ...attempt, usage: usageResult.usage };
  } catch {
    return { usageResult, spendLedgerGap: 'append failed' };
  }
  await appendUsageLogBestEffort(recorded, nowIso, deps.usageLog);
  const spendLedgerGap = await appendSpendLedgerBestEffort(
    recorded,
    nowIso,
    deps.spendLedger,
    deps.isProxy,
  );
  return { usageResult, spendLedgerGap };
}
