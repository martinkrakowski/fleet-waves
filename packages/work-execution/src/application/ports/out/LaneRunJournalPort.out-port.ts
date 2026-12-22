// @generated outbound contract scaffold — refined for lane K1b-3.
/**
 * LaneRunJournalPort: the keyed run journal of plan §3.2. Append-only; one
 * store per state directory. The uniqueness and stop checks run under the
 * store's guard, so a refused append wrote nothing.
 */

import type { FenceToken } from '../../../domain/fence-token.js';
import type {
  LaneRunJournalEntryRecord,
  LaneRunJournalRefusal,
} from '../../../domain/lane-run-journal.js';

export type LaneRunJournalAppendResult =
  | { readonly outcome: 'appended'; readonly entry: LaneRunJournalEntryRecord }
  | { readonly outcome: 'refused'; readonly reason: LaneRunJournalRefusal; readonly detail: string | null };

export interface LaneRunJournalPort {
  /**
   * Validate and append one entry under the store's guard; a refusal writes nothing.
   * With a `FenceToken` (FT2) the append is additionally fenced against the
   * store's monotonic high-water mark and the lease verifier, and a stale or
   * unverifiable token is refused as `stale-fence` with nothing written; a good
   * token whose mark no longer fits the store is refused as `fence-mark-full`.
   * Without one, the legacy unfenced behaviour is kept exactly.
   */
  append(
    entry: LaneRunJournalEntryRecord,
    fence?: FenceToken,
    /**
     * CRI C8: a check on the run's journal as it stands under the store's guard, immediately before the
     * append; a false answer refuses `precondition-failed` and writes nothing. Honoured on the unfenced
     * append only.
     */
    options?: { readonly precondition?: (entries: readonly LaneRunJournalEntryRecord[]) => boolean },
  ): Promise<LaneRunJournalAppendResult>;
  /** Every entry whose runId is `runId`, in append order; [] for an unknown or malformed run id. */
  listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]>;
  /**
   * Optional grouped read: every requested run id's entries in one read of the
   * store. Every requested id is present in the returned map (`[]` when it has
   * no entries), and each list is in append order, exactly as `listForRun`
   * returns it. Non-string ids are ignored, as in `listForRun`.
   */
  listForRuns?(runIds: readonly string[]): Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>>;
  /** The intent and results of one key, in append order (request and reaper keys have no run); [] when none. */
  listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]>;
  /**
   * Optional prefix read: every entry whose `key` starts with `prefix`, in
   * append order, from a single underlying read of the store. An invalid
   * prefix (per the adapter's validation) returns [] rather than throwing or
   * refusing.
   */
  listForKeyPrefix?(prefix: string): Promise<readonly LaneRunJournalEntryRecord[]>;
  /**
   * Optional full read: every entry in append order from a single underlying read of the store; rejects exactly where `listForKey` would reject (unreadable or unknown-version store).
   */
  listAll?(): Promise<readonly LaneRunJournalEntryRecord[]>;
}
