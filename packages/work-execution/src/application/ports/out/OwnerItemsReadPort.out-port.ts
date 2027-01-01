// Implemented for lane TD2 (the owner to-do reads, owner-todo plan TD-D1/TD-D2).
/**
 * OwnerItemsReadPort is the consumer-side read port over the owner-item and
 * owner-question stores (work-board plan §3.9): it answers the board's typed
 * facts, never the supplier's records, and reads without writing. Each read
 * is `read` with the instant it read at, or `not-read` with a
 * `SourceReadingReason` — `not-configured` when no supplier is bound,
 * `unavailable` when the supplier's answer cannot be trusted. Every value
 * crossing this port is untrusted and is validated by its reader.
 */

import type {
  BoardOwnerItemFact,
  BoardQuestionFact,
  SourceReadingReason,
} from '../../../domain/work-board-facts.js';

/** The most owner items one read returns; the supplier truncates past this (ListOwnerItemsPort). */
export const OWNER_ITEMS_READ_LIMIT = 200 as const;
/**
 * The most owner questions one read takes, closed ones included, and so the
 * most it answers; the read pages the supplier in slices of
 * `OWNER_QUESTIONS_PAGE_SIZE` up to this many total records, closed ones
 * included. A bound on untrusted input, not a limit on how many questions may
 * be asked.
 */
export const OWNER_QUESTIONS_READ_LIMIT = 10_000 as const;
/** The slice owner questions are paged in (the supplier's own page cap). */
export const OWNER_QUESTIONS_PAGE_SIZE = 500 as const;
/** The most refs one owner item may name (the supplier's own item limit). */
export const OWNER_ITEM_REFS_READ_LIMIT = 16 as const;
/** The most blocks one owner item may carry (the supplier's own item limit). */
export const OWNER_ITEM_BLOCKS_READ_LIMIT = 16 as const;

export type OwnerItemsReadOutcome =
  | { readonly outcome: 'read'; readonly readAtIso: string; readonly items: readonly BoardOwnerItemFact[] }
  | { readonly outcome: 'not-read'; readonly reason: SourceReadingReason };

export type OwnerQuestionsReadOutcome =
  | { readonly outcome: 'read'; readonly readAtIso: string; readonly questions: readonly BoardQuestionFact[] }
  | { readonly outcome: 'not-read'; readonly reason: SourceReadingReason };

/** One pull request a merge item names, as the forge sync asks for it. */
export interface AwaitedMerge {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
}

export type AwaitedMergesReadOutcome =
  | {
      readonly outcome: 'read';
      /** Oldest item first, the open ones before the closed ones. */
      readonly awaited: readonly AwaitedMerge[];
      /** False when there are more items than the read takes. */
      readonly complete: boolean;
    }
  | { readonly outcome: 'not-read'; readonly reason: SourceReadingReason };

/** The merge items whose state the forge can still change. */
export interface AwaitedMergesReader {
  /**
   * The pull requests of every open merge item, and of each one closed at or after `closedSinceIso`
   * because its pull request was closed without a merge: that one may reopen.
   */
  readAwaitedMerges(request: { readonly closedSinceIso: string }): Promise<AwaitedMergesReadOutcome>;
}

export interface OwnerItemsReadPort {
  /** Read every open owner item as the board's facts. */
  readOwnerItems(): Promise<OwnerItemsReadOutcome>;
  /** Read every owner question that is not closed (`isClosedQuestion`) as the board's facts. */
  readQuestions(): Promise<OwnerQuestionsReadOutcome>;
}
