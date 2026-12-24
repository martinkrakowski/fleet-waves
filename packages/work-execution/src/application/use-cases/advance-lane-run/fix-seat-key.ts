/** Keying a fix attempt by the seat it recorded (shared by the fix prepare and the prepare reconcile). */
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { AdvanceStepContext, AdvanceStepRefusal } from './step-context.js';
import { appendRunIntent, appendRunResult } from './step-context.js';

/**
 * The prepare key is minted before the seat commit. When the committed seat is another one, journal a
 * prepare intent and result under that seat's key: it places the attempt from here on.
 *
 * Safe to repeat: an intent or result already journalled under the built key is not appended again, so a
 * run that stopped part-way through (after the intent, before the result) finishes on the next call.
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
  const existing = await ctx.deps.runJournal.listForKey(built.key);
  if (!existing.some((entry) => entry.kind === 'intent' && entry.mintedId === attempt.id)) {
    const intentRefusal = await appendRunIntent(ctx, request, built.key, attempt.id);
    if (intentRefusal !== null) {
      return intentRefusal;
    }
  }
  if (existing.some((entry) => entry.kind === 'result')) {
    return null;
  }
  return appendRunResult(ctx, request, built.key, 'completed', 'prepared');
}
