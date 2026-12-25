// @generated inbound contract scaffold — refined.
/**
 * ReadReaperSummaryPort: read-only counts of the open merged-worktree and
 * disk-pressure findings and of the worktree removals recorded in the 24 hours
 * up to a caller-given time. An unreadable or malformed source gives no
 * summary, never zero counts. No path, size or subject crosses the port.
 *
 * Both removal numbers count merged-worktree keys only, each by its newest
 * result inside the window. Every journal entry needs a readable time; the
 * other fields of an entry outside the window are not checked. The limit of
 * 50,000 applies to the entries inside the window, and one journal answer may
 * hold at most 1,000,000 entries.
 */

export interface ReadReaperSummaryRequest {
  /** ISO-8601 instant with a zone; the end of the 24-hour window. */
  readonly nowIso: string;
}

export interface ReaperSummary {
  readonly openMergedWorktreeCount: number;
  readonly openDiskPressureCount: number;
  readonly removed24h: {
    /** Removals seen through, or found done afterwards. */
    readonly count: number;
    /** Removals of which nobody knows whether the worktree is gone. */
    readonly unresolvedCount: number;
  };
}

export type ReadReaperSummaryStoreReason = 'unreadable' | 'malformed' | 'oversized';

export type ReadReaperSummaryResult =
  | { readonly outcome: 'read'; readonly store: 'readable'; readonly summary: ReaperSummary }
  | {
      readonly outcome: 'read';
      readonly store: 'unreadable';
      readonly summary: null;
      readonly reason: ReadReaperSummaryStoreReason;
    }
  | { readonly outcome: 'rejected'; readonly reason: 'invalid-request' | 'invalid-time' };

export interface ReadReaperSummaryPort {
  readReaperSummary(request: ReadReaperSummaryRequest): Promise<ReadReaperSummaryResult>;
}
