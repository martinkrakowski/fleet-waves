/** Keying a fix attempt by the seat it recorded (shared by the fix prepare and the prepare reconcile). */
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { isNonFinalLaneRunOutcome } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { AdvanceStepContext, AdvanceStepRefusal } from './step-context.js';
import { appendRunIntent, appendRunResult } from './step-context.js';

/**
 * The prepare key is minted before the seat commit. When the committed seat is another one, journal a
 * prepare intent and result under that seat's key: it places the attempt from here on.
 *
 * Safe to repeat: the attempt's own intent and final result under the built key are not appended again, so
 * a run that stopped part-way through (after the intent, before the result) finishes on the next call. A key
 * holding another attempt's intent, or a result without this attempt's intent, is refused.
 */
export async function keyRecordedSeat(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  decisionKey: string,
  attempt: AttemptRecord,
): Promise<AdvanceStepRefusal | null> {
  const parsed = parseLaneRunKey(decisionKey);
  const selection = attempt.seatSelection;
  if (parsed === null || parsed.kind !== 'step' || selection?.ticket === undefined || selection.seatIndex === parsed.seatIndex) {
    return null;
  }
  const built = buildLaneRunStepKey({
    runId: parsed.runId,
    round: parsed.round,
    step: 'prepare',
    seatIndex: selection.seatIndex,
    attemptOrdinal: parsed.attemptOrdinal,
    head12: null,
    retry: parsed.retry,
  });
  if (!built.ok) {
    return { reason: 'journal-refused', detail: built.error };
  }
  return journalPreparedKey(ctx, request, built.key, attempt.id);
}

/** Journal the prepare intent and result of `attemptId` under `key`, appending only what is missing. */
export async function journalPreparedKey(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  key: string,
  attemptId: string,
): Promise<AdvanceStepRefusal | null> {
  const existing = await ctx.deps.runJournal.listForKey(key);
  if (existing.some((entry) => entry.kind === 'intent' && entry.mintedId !== attemptId)) {
    return { reason: 'journal-refused', journalRefusal: 'duplicate-key', detail: 'foreign-intent' };
  }
  const hasOwnIntent = existing.some((entry) => entry.kind === 'intent' && entry.mintedId === attemptId);
  if (!hasOwnIntent) {
    if (existing.some((entry) => entry.kind === 'result')) {
      return { reason: 'journal-refused', journalRefusal: 'result-without-intent', detail: null };
    }
    const intentRefusal = await appendRunIntent(ctx, request, key, attemptId);
    if (intentRefusal !== null) {
      return intentRefusal;
    }
  }
  if (hasOwnIntent && existing.some((entry) => entry.kind === 'result' && !isNonFinalLaneRunOutcome(entry.outcome))) {
    return null;
  }
  return appendRunResult(ctx, request, key, 'completed', 'prepared');
}
