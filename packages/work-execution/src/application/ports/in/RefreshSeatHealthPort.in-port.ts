/**
 * RefreshSeatHealthPort: mark the seat keys whose dispatches a provider refused again and again, as the execution
 * journal recorded them. It only adds marks: a mark whose refusals have aged out stays until the key is cleared.
 */

export interface RefreshSeatHealthRequest {
  readonly nowIso: string;
}

/**
 * `store-unreadable`: the stored marks cannot be read, or have another version. `journal-unreadable`: the journal or
 * an attempt cannot be read, so the refusals are not known. `stale`: another writer saved first; ask again.
 */
export type RefreshSeatHealthRefusalReason = 'store-unreadable' | 'journal-unreadable' | 'stale' | 'write-failed';

export type RefreshSeatHealthResult =
  /** `added` holds the newly marked keys, sorted; it is empty when nothing was written. */
  | { readonly outcome: 'unchanged' | 'marked'; readonly added: readonly string[] }
  | { readonly outcome: 'refused'; readonly reason: RefreshSeatHealthRefusalReason };

export interface RefreshSeatHealthPort {
  /** Never throws. */
  refresh(request: RefreshSeatHealthRequest): Promise<RefreshSeatHealthResult>;
}
