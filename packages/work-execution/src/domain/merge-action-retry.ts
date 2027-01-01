import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { MERGE_KEY_TRANSIENT_REFUSAL_REASON } from './lane-run-keys.js';
import type { MergeKeyRetryProof } from './lane-run-keys.js';

export const MERGE_ACTION_RETRY_WAIT_MS = 5 * 60_000;
export const MERGE_ACTION_MAX_RETRY = 9;

export type MergeActionAttemptPlan =
  | {
      readonly kind: 'attempt';
      readonly retry: null | { readonly ordinal: number; readonly proof: MergeKeyRetryProof };
    }
  | { readonly kind: 'settled' }
  | { readonly kind: 'wait' }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'unreadable' };

function isFinalResult(record: LaneRunJournalEntryRecord): boolean {
  return record.kind === 'result' && record.outcome !== 'ambiguous';
}

function allowsNextAttempt(record: LaneRunJournalEntryRecord): boolean {
  if (record.kind !== 'result') return false;
  if (record.outcome === 'dry-run') return true;
  if (record.outcome === 'not-started') return true;
  if (record.outcome === 'refused' && record.reasonCode === MERGE_KEY_TRANSIENT_REFUSAL_REASON) return true;
  return false;
}

function proofOf(record: LaneRunJournalEntryRecord): MergeKeyRetryProof {
  return {
    priorOutcome: record.outcome as string,
    priorReasonCode: record.reasonCode ?? null,
    postconditionAbsent: true,
  };
}

function finalResultOf(
  entries: readonly LaneRunJournalEntryRecord[],
): LaneRunJournalEntryRecord | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (isFinalResult(entry)) return entry;
  }
  return null;
}

function isValidSequence(entries: readonly LaneRunJournalEntryRecord[]): boolean {
  if (entries.length === 0) return true;
  if (entries[0].kind !== 'intent') return false;
  let settled = false;
  for (let index = 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.kind === 'intent') return false;
    if (settled) return false;
    if (isFinalResult(entry)) {
      settled = true;
    }
  }
  return true;
}

/**
 * Plans the next attempt of one merge action from the run journal. `listings[0]` holds the entries of the base key,
 * `listings[n]` those of retry key n; the caller stops at the first empty list. An empty list means that the key was
 * never started, so a failed read must never be passed as an empty list: the caller answers it without a call.
 */
export function planMergeActionAttempt(
  listings: readonly (readonly LaneRunJournalEntryRecord[])[],
  nowIso: string,
): MergeActionAttemptPlan {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    return { kind: 'unreadable' };
  }
  if (listings.length > 10) {
    return { kind: 'unreadable' };
  }

  let seenEmpty = false;
  let lastNonEmpty = -1;
  for (let index = 0; index < listings.length; index += 1) {
    // The entries are not compared with their key: the caller reads each list by its key.
    const entries = listings[index];
    if (entries.length === 0) {
      // Never started. A failed read does not reach this function.
      seenEmpty = true;
      continue;
    }
    if (seenEmpty) {
      return { kind: 'unreadable' };
    }
    if (!isValidSequence(entries)) {
      return { kind: 'unreadable' };
    }
    lastNonEmpty = index;
  }

  // Every list before the last non-empty one must end with a final result allowing a next attempt.
  for (let index = 0; index < lastNonEmpty; index += 1) {
    const entries = listings[index];
    const finalResult = finalResultOf(entries);
    if (finalResult === null || !allowsNextAttempt(finalResult)) {
      return { kind: 'unreadable' };
    }
  }

  if (lastNonEmpty < 0) {
    return { kind: 'attempt', retry: null };
  }

  const lastEntries = listings[lastNonEmpty];
  const finalResult = finalResultOf(lastEntries);
  if (finalResult === null) {
    // Open attempt (an intent without a result, or `ambiguous`): take it up again on its own key. Whether it took effect
    // is not known here, so the caller reconciles that key; a new key could repeat the action.
    if (lastNonEmpty === 0) {
      return { kind: 'attempt', retry: null };
    }
    const previous = listings[lastNonEmpty - 1];
    const priorFinal = finalResultOf(previous);
    if (priorFinal === null) {
      return { kind: 'unreadable' };
    }
    return {
      kind: 'attempt',
      retry: { ordinal: lastNonEmpty, proof: proofOf(priorFinal) },
    };
  }

  // Final result present on the last non-empty list.
  if (finalResult.outcome === 'dry-run') {
    const nextOrdinal = lastNonEmpty + 1;
    if (nextOrdinal > MERGE_ACTION_MAX_RETRY) {
      return { kind: 'exhausted' };
    }
    return {
      kind: 'attempt',
      retry: { ordinal: nextOrdinal, proof: proofOf(finalResult) },
    };
  }

  if (
    finalResult.outcome === 'not-started' ||
    (finalResult.outcome === 'refused' && finalResult.reasonCode === MERGE_KEY_TRANSIENT_REFUSAL_REASON)
  ) {
    const recordedAtMs = Date.parse(finalResult.recordedAtIso);
    if (!Number.isFinite(recordedAtMs) || recordedAtMs > nowMs) {
      return { kind: 'wait' };
    }
    if (nowMs - recordedAtMs < MERGE_ACTION_RETRY_WAIT_MS) {
      return { kind: 'wait' };
    }
    const nextOrdinal = lastNonEmpty + 1;
    if (nextOrdinal > MERGE_ACTION_MAX_RETRY) {
      return { kind: 'exhausted' };
    }
    return {
      kind: 'attempt',
      retry: { ordinal: nextOrdinal, proof: proofOf(finalResult) },
    };
  }

  return { kind: 'settled' };
}
