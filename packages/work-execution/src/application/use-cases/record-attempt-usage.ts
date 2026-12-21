/**
 * Best-effort usage recording for one attempt whose session is over.
 *
 * Every external operation is guarded: a failed read, save or append is named
 * for the caller's journal entry and never fails the stop or collect operation
 * that asked for the recording.
 */

import type { IsProxy } from '@fleet/shared';

import type {
  AttemptRecord,
  AttemptUsageRecord,
} from '../../domain/execution-records.js';
import { buildLaneUsageLogRow } from '../../domain/lane-usage-log.js';
import { buildSpendLedgerRow } from '../../domain/spend-ledger.js';
import {
  AttemptRevisionConflictError,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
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

/** The unavailable usage record stored when the usage read itself throws. */
function unavailableUsage(
  attempt: AttemptRecord,
  nowIso: string,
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
    reason: 'usage read failed',
  };
}

/** The usage already measured for the attempt's own session, if any. */
function measuredUsageOf(attempt: AttemptRecord): AttemptUsageRecord | null {
  const usage = attempt.usage ?? null;
  return usage !== null &&
    usage.source !== 'unavailable' &&
    usage.sessionId === attempt.sessionId
    ? usage
    : null;
}

/**
 * Read the attempt's usage without ever throwing; `undefined` when no usage
 * port is wired. A failed read never replaces a measurement the record already
 * holds for the same session.
 */
export async function readAttemptUsageBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  usage: UsagePort | undefined,
): Promise<ReadUsageResult | undefined> {
  if (!usage) {
    return undefined;
  }
  let result: ReadUsageResult;
  try {
    result = await usage.readUsage({ attempt });
  } catch {
    result = { outcome: 'unavailable', usage: unavailableUsage(attempt, nowIso) };
  }
  const measured = measuredUsageOf(attempt);
  return result.outcome === 'unavailable' && measured !== null
    ? { outcome: 'read', usage: measured }
    : result;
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

/** Append one spend ledger row and name any gap; a duplicate is not a gap. */
async function appendSpendLedgerBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  { spendLedger, isProxy }: AttemptUsageRecordingDeps,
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
    const result = await spendLedger.append(row);
    return result.outcome === 'refused'
      ? `spend ledger gap: append refused: ${result.reason}`
      : undefined;
  } catch {
    return 'spend ledger gap: append failed';
  }
}

/**
 * Append the usage log and spend ledger rows of one attempt record. Returns
 * the journal text of a spend-ledger gap, or `undefined` when there is none.
 */
export async function appendAttemptUsageRowsBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  deps: AttemptUsageRecordingDeps,
): Promise<string | undefined> {
  await appendUsageLogBestEffort(attempt, nowIso, deps.usageLog);
  return appendSpendLedgerBestEffort(attempt, nowIso, deps);
}

/**
 * Save usage as a metadata-only revision. After a revision conflict the fresh
 * record is re-read once and the usage rebuilt on it, unless it belongs to
 * another session or already holds a measurement. `null` when nothing holds it.
 */
async function saveAttemptUsage(
  attempt: AttemptRecord,
  usage: AttemptUsageRecord,
  nowIso: string,
  attemptRepo: AttemptRepositoryPort,
): Promise<AttemptRecord | null> {
  const save = async (base: AttemptRecord): Promise<AttemptRecord> => {
    const recorded: AttemptRecord = {
      ...base,
      revision: nextAttemptRevision(base),
      usage,
      updatedAtIso: nowIso,
    };
    await attemptRepo.saveAttempt(recorded);
    return recorded;
  };
  try {
    return await save(attempt);
  } catch (error) {
    if (!(error instanceof AttemptRevisionConflictError)) {
      return null;
    }
  }
  try {
    const fresh = await attemptRepo.findAttemptById(attempt.id);
    if (fresh?.sessionId !== attempt.sessionId) {
      return null;
    }
    return measuredUsageOf(fresh) === null ? await save(fresh) : fresh;
  } catch {
    return null;
  }
}

/**
 * Read one stopped or collection-refused attempt's usage, save it on the
 * attempt record (the per-lane cost ceiling sums those records) and append its
 * rows. Never throws. Returns the attempt as recorded, and the journal text of
 * whatever could not be recorded.
 */
export async function recordAttemptUsageBestEffort({
  attempt,
  nowIso,
  attemptRepo,
  deps,
}: {
  readonly attempt: AttemptRecord;
  readonly nowIso: string;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly deps: AttemptUsageRecordingDeps;
}): Promise<{
  readonly attempt: AttemptRecord;
  readonly gap: string | undefined;
}> {
  if (!attempt.sessionId) {
    return { attempt, gap: undefined };
  }
  const read = await readAttemptUsageBestEffort(attempt, nowIso, deps.usage);
  if (read === undefined) {
    return {
      attempt,
      gap: await appendAttemptUsageRowsBestEffort(attempt, nowIso, deps),
    };
  }
  const saved = await saveAttemptUsage(attempt, read.usage, nowIso, attemptRepo);
  const saveGap =
    saved === null ? 'usage not saved on the attempt record' : undefined;
  // An ended attempt can still be collected later. Its one row per attempt is
  // left for that collection when nothing was measured now.
  const rowGap =
    attempt.state === 'ended' && read.outcome === 'unavailable'
      ? undefined
      : await appendAttemptUsageRowsBestEffort(
          { ...attempt, usage: read.usage },
          nowIso,
          deps,
        );
  const gaps = [rowGap, saveGap].filter((gap) => gap !== undefined);
  return {
    attempt: saved ?? attempt,
    gap: gaps.length > 0 ? gaps.join('; ') : undefined,
  };
}
