/**
 * ArchiveBundleJournalPort: the append-only record of each nightly archive
 * bundle run, one entry per project per run: codes and counts only.
 */

export interface ArchiveBundleJournalEntry {
  readonly recordedAtIso: string;
  readonly projectId: string;
  readonly status: 'written' | 'nothing-to-bundle' | 'failed' | 'skipped';
  /** The bundle's file name when written. */
  readonly bundle?: string;
  readonly pruned?: number;
  readonly pruneFailed?: number;
  /** The step that failed, when failed. */
  readonly step?: string;
  /** The adapter's reason code for the failed step (never a path or output), when it gave one. */
  readonly reason?: string;
}

export type ArchiveBundleJournalResult =
  | { readonly outcome: 'recorded' }
  | { readonly outcome: 'not-recorded'; readonly reason: string };

export interface ArchiveBundleJournalPort {
  /** Never throws. */
  record(entry: ArchiveBundleJournalEntry): Promise<ArchiveBundleJournalResult>;
  /** Newest last; at most `limit`. */
  list(limit: number): Promise<readonly ArchiveBundleJournalEntry[]>;
}
