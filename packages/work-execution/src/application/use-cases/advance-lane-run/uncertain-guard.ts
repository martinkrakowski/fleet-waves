/**
 * UN2: the single-executor guard for the interrupted one-way forge steps
 * (`push`, `merge-enqueue`, `premerge`). One-way step keys carry no retry
 * suffix (except a `push`'s single operator-gated `/retry1`), so a key's family is the key itself: when the key's latest result is
 * `uncertain`, the executor refuses to run the step again — the decider may
 * ask, but the uncertainty forbids the retry. Application-level; ports only.
 */

import { LANE_RUN_JOURNAL_ENTRY_KINDS, LANE_RUN_JOURNAL_OUTCOMES, type LaneRunJournalEntryKind, type LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import type { AdvanceStepContext } from './step-context.js';
import { boundedRead } from './reconcile-uncertain-intent.js';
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
 * The guard's verdict for `key`. `'uncertain'` forbids the step; `'clear'`
 * permits it; `'unavailable'` means the journal could not be read safely and
 * the step is neither permitted nor forbidden on guesswork.
 */
export type UncertainGuardVerdict = 'uncertain' | 'clear' | 'unavailable';

/**
 * What `key`'s latest journal result is. Cost bound: one `listForKey` read,
 * one O(1) dense-array gate, and one linear walk over that key's entries (each
 * snapshotted in O(K) over its own keys). A failed, non-array, oversized,
 * hole-y, Proxy or getter-backed listing, or a hostile entry, cannot establish
 * the key's state and answers `'unavailable'` — the caller must treat that as
 * a refusal to act (the step is parked), never as permission: invalid journal
 * input must not let the executor proceed as if no uncertain result existed.
 */
export async function latestKeyResultIsUncertain(ctx: AdvanceStepContext, key: string): Promise<UncertainGuardVerdict> {
  let rawEntries: unknown;
  try {
    rawEntries = await boundedRead(() => ctx.deps.runJournal.listForKey(key));
  } catch {
    return 'unavailable';
  }
  const entries = readBoundedDenseArray(rawEntries, JOURNAL_KEY_MAX);
  if (entries === null) {
    return 'unavailable';
  }
  let latest: LaneRunJournalOutcome | null = null;
  for (const rawEntry of entries.array) {
    const entry = snapshotEntry(rawEntry);
    if (entry === null) {
      return 'unavailable';
    }
    if (!LANE_RUN_JOURNAL_ENTRY_KINDS.includes(entry['kind'] as LaneRunJournalEntryKind)) {
      return 'unavailable';
    }
    if (entry['kind'] === 'result') {
      const outcome: unknown = entry['outcome'];
      if (typeof outcome !== 'string' || !LANE_RUN_JOURNAL_OUTCOMES.includes(outcome as LaneRunJournalOutcome)) {
        return 'unavailable';
      }
      latest = outcome as LaneRunJournalOutcome;
    }
  }
  return latest === 'uncertain' ? 'uncertain' : 'clear';
}
