/**
 * UN2: the single-executor guard for the interrupted one-way forge steps
 * (`push`, `merge-enqueue`, `premerge`). One-way step keys carry no retry
 * suffix, so a key's family is the key itself: when the key's latest result is
 * `uncertain`, the executor refuses to run the step again — the decider may
 * ask, but the uncertainty forbids the retry. Application-level; ports only.
 */

import type { LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { AdvanceStepContext } from './step-context.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';

/**
 * Cost bound of one key's journal listing walk, in entries — the same bound
 * the uncertain reconcile uses for the same read.
 */
const JOURNAL_KEY_MAX = 64;

/**
 * The safe snapshot of one untrusted journal entry, read through its own
 * property descriptors. The reflection is wrapped because a hostile Proxy may
 * throw from `getOwnPropertyDescriptor` or `ownKeys`; a throw is a refusal.
 */
function snapshotEntry(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/**
 * Whether `key`'s latest journal result is `uncertain`. Cost bound: one
 * `listForKey` read, one O(1) dense-array gate, and one linear walk over that
 * key's entries (each snapshotted in O(K) over its own keys). A failed,
 * non-array, oversized, hole-y, Proxy or getter-backed listing, or a hostile
 * entry, cannot establish the key's state and answers false — the guard is a
 * second line of defence behind the reconcile, and a journal outage must not
 * widen it into a refusal of steps the journal cannot even describe.
 */
export async function latestKeyResultIsUncertain(ctx: AdvanceStepContext, key: string): Promise<boolean> {
  let rawEntries: unknown;
  try {
    rawEntries = await ctx.deps.runJournal.listForKey(key);
  } catch {
    return false;
  }
  const entries = readBoundedDenseArray(rawEntries, JOURNAL_KEY_MAX);
  if (entries === null) {
    return false;
  }
  let latest: LaneRunJournalOutcome | null = null;
  for (const rawEntry of entries.array) {
    const entry = snapshotEntry(rawEntry);
    if (entry === null) {
      return false;
    }
    if (entry['kind'] === 'result') {
      latest = entry['outcome'] as LaneRunJournalOutcome;
    }
  }
  return latest === 'uncertain';
}
