/**
 * UN2: the single-executor guard for the interrupted one-way forge steps
 * (`push`, `merge-enqueue`, `premerge`). One-way step keys carry no retry
 * suffix, so a key's family is the key itself: when the key's latest result is
 * `uncertain`, the executor refuses to run the step again — the decider may
 * ask, but the uncertainty forbids the retry. Application-level; ports only.
 */

import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { AdvanceStepContext } from './step-context.js';

/**
 * Whether `key`'s latest journal result is `uncertain`. Cost bound: one
 * `listForKey` read and one linear walk over that key's entries. A failed or
 * non-array read answers false — the guard is a second line of defence behind
 * the reconcile, and a journal outage must not widen it into a refusal of
 * steps the journal cannot even describe.
 */
export async function latestKeyResultIsUncertain(ctx: AdvanceStepContext, key: string): Promise<boolean> {
  let entries: readonly LaneRunJournalEntryRecord[];
  try {
    entries = await ctx.deps.runJournal.listForKey(key);
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) {
    return false;
  }
  let latest: LaneRunJournalOutcome | null = null;
  for (const entry of entries) {
    if (entry.kind === 'result') {
      latest = entry.outcome;
    }
  }
  return latest === 'uncertain';
}
