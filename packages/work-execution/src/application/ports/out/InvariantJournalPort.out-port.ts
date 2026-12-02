// @generated outbound contract scaffold — refined for the invariant checks unit (IS2).
/**
 * InvariantJournalPort: the append-only record of invariant results. `append`
 * journals one fact per check per run; `readLast` answers the most recent
 * journalled results, or `null` when nothing was journalled yet. Ids, counts,
 * codes and ISO times only: never log text or secrets.
 */

import type { InvariantResult } from '../../../domain/invariant-checks.js';

export type InvariantJournalAppendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unwritable' | 'invalid-results' | 'malformed' };

export type InvariantJournalReadResult =
  | { readonly ok: true; readonly results: readonly InvariantResult[] | null }
  | { readonly ok: false; readonly reason: 'unreadable' | 'malformed' };

export type InvariantJournalRecentResult =
  | { readonly ok: true; readonly runs: readonly (readonly InvariantResult[])[] }
  | { readonly ok: false; readonly reason: 'unreadable' | 'malformed' };

export interface InvariantJournalPort {
  append(results: readonly InvariantResult[]): Promise<InvariantJournalAppendResult>;
  readLast(): Promise<InvariantJournalReadResult>;
  /** The last `max` journalled runs, oldest first (at most 64). Optional: absent means no history. */
  readRecent?(max: number): Promise<InvariantJournalRecentResult>;
}
