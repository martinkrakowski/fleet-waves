/**
 * Best-effort usage recording for one attempt whose session is over.
 *
 * Every external operation is guarded: a failed read, save or append is named
 * for the caller's journal entry and never fails the stop or collect operation
 * that asked for the recording.
 */

import type { IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type {
  AttemptRecord,
  AttemptUsageRecord,
} from '../../domain/execution-records.js';
import { buildLaneUsageLogRow } from '../../domain/lane-usage-log.js';
import { buildSpendLedgerRow, monthKeyOf } from '../../domain/spend-ledger.js';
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

/** The unavailable usage record stored when a read throws or answers for another session. */
function unavailableUsage(
  sessionId: string | null,
  nowIso: string,
  reason: string,
): AttemptUsageRecord {
  return {
    source: 'unavailable',
    readAtIso: nowIso,
    sessionId,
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

/** The usage already measured for the attempt's own session, if any. */
function measuredUsageOf(attempt: AttemptRecord): AttemptUsageRecord | null {
  const usage = attempt.usage ?? null;
  return usage !== null &&
    usage.source !== 'unavailable' &&
    usage.sessionId === attempt.sessionId
    ? usage
    : null;
}

/** The journal text of usage that names another session than its attempt's. */
const OTHER_SESSION = 'usage names another session, not recorded';

/** The read as session `sessionId` may use it: usage that names another session is no answer for this one. */
export function ownSessionRead(
  read: ReadUsageResult,
  sessionId: string | null,
): ReadUsageResult {
  return read.usage.sessionId === sessionId
    ? read
    : {
        outcome: 'unavailable',
        usage: unavailableUsage(sessionId, read.usage.readAtIso, OTHER_SESSION),
      };
}

/** The journal text when a read named another session, else `undefined`. */
export function usageSessionGap(
  read: ReadUsageResult | undefined,
  sessionId: string | null,
): string | undefined {
  return read === undefined || read.usage.sessionId === sessionId
    ? undefined
    : OTHER_SESSION;
}

/**
 * The usage a record of session `sessionId` is saved with after `read`. Every
 * writer of usage asks this about the record it is about to build on, so a
 * measurement of the same session is replaced only by a later measurement,
 * never by a missing one, and a record that moved to another session keeps
 * what it holds.
 */
export function attemptUsageToSave(
  record: AttemptRecord,
  sessionId: string | null,
  read: ReadUsageResult,
): AttemptUsageRecord | null {
  if (record.sessionId !== sessionId) {
    return record.usage ?? null;
  }
  const own = ownSessionRead(read, sessionId);
  const measured = measuredUsageOf(record);
  if (measured === null) {
    return own.usage;
  }
  const isLater =
    own.outcome === 'read' &&
    Date.parse(own.usage.readAtIso) > Date.parse(measured.readAtIso);
  return isLater ? own.usage : measured;
}

/**
 * Read the attempt's usage without ever throwing; `undefined` when no usage
 * port is wired. The caller saves what `attemptUsageToSave` makes of it.
 */
export async function readAttemptUsageBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  usage: UsagePort | undefined,
): Promise<ReadUsageResult | undefined> {
  if (!usage) {
    return undefined;
  }
  try {
    return await usage.readUsage({ attempt });
  } catch {
    return { outcome: 'unavailable', usage: unavailableUsage(attempt.sessionId, nowIso, 'usage read failed') };
  }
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
 * The instant a spend row is booked at. The ledger refuses a second row of an
 * attempt within one month only, so every writer books an attempt into the
 * month it was created, a time no later revision changes. Within that month it
 * is the time of recording. `null` when the stored creation time is no valid
 * instant: the store takes any string, and a month is never guessed.
 */
function spendBookingIso(attempt: AttemptRecord, nowIso: string): string | null {
  if (!isZonedIsoDateTime(attempt.createdAtIso)) {
    return null;
  }
  const createdIso = new Date(attempt.createdAtIso).toISOString();
  return monthKeyOf(createdIso) === monthKeyOf(nowIso) ? nowIso : createdIso;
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
    const bookingIso = spendBookingIso(attempt, nowIso);
    const row = buildSpendLedgerRow({
      attempt,
      nowIso: bookingIso ?? nowIso,
      isProxy,
    });
    if (row === null) {
      return undefined;
    }
    if (bookingIso === null) {
      return 'spend ledger gap: attempt creation time is invalid';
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
 * A record holding another session's usage gets no row.
 */
export async function appendAttemptUsageRowsBestEffort(
  attempt: AttemptRecord,
  nowIso: string,
  deps: AttemptUsageRecordingDeps,
): Promise<string | undefined> {
  const usage = attempt.usage ?? null;
  if (usage !== null && usage.sessionId !== attempt.sessionId) {
    return OTHER_SESSION;
  }
  await appendUsageLogBestEffort(attempt, nowIso, deps.usageLog);
  return appendSpendLedgerBestEffort(attempt, nowIso, deps);
}

/** How often one save meets a newer revision before it is given up. */
const MAX_SAVE_TRIES = 3;

/**
 * Save usage as a metadata-only revision and return the record as the store
 * holds it. After a revision conflict the fresh record is re-read and
 * `attemptUsageToSave` decides on it again; a fresh record that already holds
 * the usage to keep is returned as it is. `moved` when the attempt is gone or
 * belongs to another session, `failed` when the store did not take the save.
 */
async function saveAttemptUsage(
  attempt: AttemptRecord,
  read: ReadUsageResult,
  nowIso: string,
  attemptRepo: AttemptRepositoryPort,
): Promise<AttemptRecord | 'moved' | 'failed'> {
  let base: AttemptRecord | null = attempt;
  try {
    for (let tries = 0; tries < MAX_SAVE_TRIES; tries += 1) {
      if (base?.sessionId !== attempt.sessionId) {
        return 'moved';
      }
      const usage = attemptUsageToSave(base, attempt.sessionId, read);
      if (tries > 0 && usage === base.usage) {
        return base;
      }
      const recorded: AttemptRecord = {
        ...base,
        revision: nextAttemptRevision(base),
        usage,
        updatedAtIso: nowIso,
      };
      try {
        await attemptRepo.saveAttempt(recorded);
        return recorded;
      } catch (error) {
        if (!(error instanceof AttemptRevisionConflictError)) {
          return 'failed';
        }
      }
      base = await attemptRepo.findAttemptById(attempt.id);
    }
  } catch {
    return 'failed';
  }
  return 'failed';
}

/**
 * Read one stopped or collection-refused attempt's usage, save it on the
 * attempt record (the per-lane cost ceiling sums those records) and append the
 * rows of the record as saved. Only when the store took no save, so that no
 * saved record holds the usage, are the rows built from the read itself: the
 * spend is then counted once and the gap named. An attempt that moved to
 * another session gets no rows here; they belong to that session.
 * Never throws. Returns the attempt as recorded, and the journal text of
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
  const saved = await saveAttemptUsage(attempt, read, nowIso, attemptRepo);
  const isSaved = typeof saved !== 'string';
  const record = isSaved
    ? saved
    : { ...attempt, usage: attemptUsageToSave(attempt, attempt.sessionId, read) };
  // An ended attempt can still be collected later. Its one row per attempt is
  // left for that collection when nothing was measured now.
  const hasRow =
    saved !== 'moved' &&
    (record.state !== 'ended' || measuredUsageOf(record) !== null);
  const rowGap = hasRow
    ? await appendAttemptUsageRowsBestEffort(record, nowIso, deps)
    : undefined;
  const saveGap = isSaved ? undefined : 'usage not saved on the attempt record';
  const sessionGap = usageSessionGap(read, attempt.sessionId);
  const gaps = [rowGap, sessionGap, saveGap].filter((gap) => gap !== undefined);
  return {
    attempt: isSaved ? saved : attempt,
    gap: gaps.length > 0 ? gaps.join('; ') : undefined,
  };
}
