// @generated outbound contract scaffold — refined for lane WB4c.
/**
 * BriefReadRepositoryPort stores one latest brief read per lane (work-board
 * plan §3.6): the guard reads the latest read, so `put` replaces that lane's
 * read under a compare-and-swap on the whole list under the store's
 * exclusive lock.
 */
import type { BriefReadRecord } from '../../../domain/lane-activity-records.js';
import type { LaneRef } from '../../../domain/work-board-facts.js';

export type PutBriefReadResult =
  | { readonly outcome: 'saved'; readonly revision: number }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface BriefReadRepositoryPort {
  /** The lane's latest read, or null when the lane has none. */
  latest(lane: LaneRef): Promise<BriefReadRecord | null>;
  /** Replace the lane's latest read with this already-valid record. */
  put(record: BriefReadRecord): Promise<PutBriefReadResult>;
  /**
   * Every stored brief read, for the work board's `brief-reads` source (WB6),
   * so all reads are gathered in one pass without hiding a quarantined store:
   * a quarantined or unreadable store throws `StateFileUnreadableError`
   * rather than answering an empty list. Optional; when absent the board
   * reports the source `not-read` with `not-configured`.
   */
  list?(): Promise<readonly BriefReadRecord[]>;
}
