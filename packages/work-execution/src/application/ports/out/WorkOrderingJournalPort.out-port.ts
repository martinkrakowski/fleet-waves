/**
 * WorkOrderingJournalPort: the append-only record of work-ordering suggestions, comparisons, pin
 * and mode changes, and start attributions. Ids, codes, digests, zoned ISO times and finite numbers
 * only: never file paths, never free text from a lane. An unreadable journal is `unreadable`, never
 * an empty list: the caller must not treat "could not read" as "nothing recorded".
 */

export type WorkOrderingMode = 'off' | 'shadow' | 'live';

export type WorkOrderingJournalEntryKind = 'suggestion' | 'comparison' | 'pin-change' | 'mode-change' | 'start-attribution';

export interface WorkOrderingJournalNumber {
  readonly code: string;
  readonly value: number;
}

export interface WorkOrderingJournalWaveRow {
  readonly workOrderId: string;
  readonly wave: number;
  readonly position: number;
  readonly reasonCodes: readonly string[];
  readonly numbers: readonly WorkOrderingJournalNumber[];
}

interface WorkOrderingJournalEntryBase {
  readonly recordId: string;
  readonly projectId: string;
  readonly recordedAtIso: string;
}

export interface WorkOrderingSuggestionEntry extends WorkOrderingJournalEntryBase {
  readonly kind: 'suggestion';
  readonly mode: WorkOrderingMode;
  readonly inputDigest: string;
  readonly policyRevision: string;
  readonly pinsApplied: readonly string[];
  readonly waves: readonly WorkOrderingJournalWaveRow[];
}

export interface WorkOrderingComparisonEntry extends WorkOrderingJournalEntryBase {
  readonly kind: 'comparison';
  readonly suggestionId: string;
  readonly startedWorkOrderIds: readonly string[];
  readonly inWave1Count: number;
  readonly totalStartedCount: number;
  readonly idleSlotMinutes: number | null;
}

export interface WorkOrderingPinChangeEntry extends WorkOrderingJournalEntryBase {
  readonly kind: 'pin-change';
  readonly pinId: string;
  readonly action: 'set' | 'remove' | 'expire';
  readonly actor: string;
  readonly pinKind: 'pin-first' | 'pin-before' | 'pin-after' | 'hold' | 'lock-order';
  readonly workOrderId: string;
}

export interface WorkOrderingModeChangeEntry extends WorkOrderingJournalEntryBase {
  readonly kind: 'mode-change';
  readonly actor: string;
  readonly fromMode: WorkOrderingMode;
  readonly toMode: WorkOrderingMode;
}

export interface WorkOrderingStartAttributionEntry extends WorkOrderingJournalEntryBase {
  readonly kind: 'start-attribution';
  readonly workOrderId: string;
  readonly suggestionId: string | null;
  readonly basis: 'computed' | 'pinned';
  readonly reasonCodes: readonly string[];
  readonly pinId: string | null;
  readonly pinnedBy: string | null;
  readonly pinnedAtIso: string | null;
}

export type WorkOrderingJournalEntry =
  | WorkOrderingSuggestionEntry
  | WorkOrderingComparisonEntry
  | WorkOrderingPinChangeEntry
  | WorkOrderingModeChangeEntry
  | WorkOrderingStartAttributionEntry;

export type WorkOrderingJournalRefusalCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'invalid-entry'
  | 'store-unreadable'
  | 'lock-timeout'
  | 'log-budget-exhausted'
  /** A failed append could not be undone: the journal may no longer be as it was before. */
  | 'journal-restore-failed';

export type WorkOrderingJournalReadRefusalCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'store-unreadable'
  | 'store-too-large'
  | 'malformed-row'
  | 'lock-timeout';

export interface WorkOrderingJournalQuery {
  readonly projectId: string;
  /** Newest entries kept, 1 to 500; default 100. */
  readonly max?: number;
  readonly kind?: WorkOrderingJournalEntryKind;
  /** Only entries recorded at or after this zoned ISO time. */
  readonly sinceIso?: string;
}

export type WorkOrderingJournalAppendResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'refused'; readonly reasonCode: WorkOrderingJournalRefusalCode };

export type WorkOrderingJournalListResult =
  | { readonly outcome: 'listed'; readonly entries: readonly WorkOrderingJournalEntry[] }
  | { readonly outcome: 'unreadable'; readonly reasonCode: WorkOrderingJournalReadRefusalCode };

export type WorkOrderingJournalLatestResult =
  | { readonly outcome: 'found'; readonly entry: WorkOrderingSuggestionEntry }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unreadable'; readonly reasonCode: WorkOrderingJournalReadRefusalCode };

export interface WorkOrderingJournalPort {
  append(entry: WorkOrderingJournalEntry): Promise<WorkOrderingJournalAppendResult>;
  /** Newest `max` matching entries, oldest first. */
  listRecent(query: WorkOrderingJournalQuery): Promise<WorkOrderingJournalListResult>;
  /** The most recently appended suggestion for the project. */
  readLatestSuggestion(projectId: string): Promise<WorkOrderingJournalLatestResult>;
}
