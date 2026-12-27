// Outbound contract: store one forge observation per project and repository.
/**
 * ForgeObservationRepositoryPort stores one validated forge observation for
 * each (projectId, repository) key. Saves use compare-and-set on the read
 * instant and never replace a newer stored observation with an older one.
 * An unreadable or unknown-version store fails closed with
 * `ForgeObservationStoreError`; it is never reported as an absent observation
 * or an empty list.
 */

import type {
  ForgeObservation,
  ForgeObservationRecord,
} from '../../../domain/entities/ForgeObservation.js';

export interface ForgeObservationSaveRequest {
  /** The observation produced by `ForgeObservation.create`; unvalidated input is not accepted. */
  readonly observation: ForgeObservation;
  /**
   * The compare-and-set expectation for the stored observation. Absent means
   * no expectation; null means the key must be absent; a time means the stored
   * observation's read time must equal it. An observation already stored with
   * identical content is the idempotent exception to these expectations.
   */
  readonly expectedReadAtIso?: string | null;
}

/** The fixed reasons a forge observation store cannot be read. */
export type ForgeObservationStoreErrorReason = 'unreadable' | 'unknown-version';

/**
 * The named error raised when the forge observation store cannot be read.
 * It carries only a fixed reason, never store content or a store path.
 */
export class ForgeObservationStoreError extends Error {
  readonly reason: ForgeObservationStoreErrorReason;

  constructor(reason: ForgeObservationStoreErrorReason) {
    super(`forge observation store is ${reason}`);
    this.name = 'ForgeObservationStoreError';
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type ForgeObservationSaveOutcome =
  /**
   * The observation is stored. A newer observation replaces the stored one.
   * An observation with the same read time and identical content is already
   * stored: it is saved without a write or a change signal, regardless of the
   * expectation.
   */
  | { readonly outcome: 'saved'; readonly observation: ForgeObservationRecord }
  /**
   * The offered observation was not stored. The stored observation is newer,
   * the read times match but the content differs, or the expectation did not
   * match. currentReadAtIso is the stored read time, or null when nothing is
   * stored for the key.
   */
  | { readonly outcome: 'conflict'; readonly currentReadAtIso: string | null }
  /**
   * The observation was refused without a write: `invalid` means the request
   * is not valid, and `read-only` means the store refuses every write.
   */
  | { readonly outcome: 'refused'; readonly code: 'invalid' | 'read-only' };

export interface ForgeObservationRepositoryPort {
  /**
   * Store one observation under the compare-and-set rule above. Equal read
   * times with identical content are saved without a write or signal,
   * regardless of the expectation. Otherwise a stored observation newer than
   * the offered one is a conflict; equal read times with different content are
   * a conflict; and an expectation that does not match the stored read time
   * is a conflict. An unreadable or unknown-version store rejects with
   * `ForgeObservationStoreError`.
   */
  saveObservation(request: ForgeObservationSaveRequest): Promise<ForgeObservationSaveOutcome>;
  /**
   * The stored observation for the key, or null when the key is absent. An
   * unreadable or unknown-version store rejects with
   * `ForgeObservationStoreError`, never null.
   */
  findObservation(projectId: string, repository: string): Promise<ForgeObservationRecord | null>;
  /**
   * Every stored observation, optionally narrowed to one project. An
   * unreadable or unknown-version store rejects with
   * `ForgeObservationStoreError`, never an empty list.
   */
  listObservations(projectId?: string): Promise<readonly ForgeObservationRecord[]>;
}
