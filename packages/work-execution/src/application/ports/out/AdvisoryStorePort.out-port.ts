/**
 * AdvisoryStorePort: the persistent Lane Doctor advisory-condition store, keyed by
 * `(projectId, invariantId)`. Reads never turn an unreadable or unknown-version store into an
 * empty list. Writes use a monotonic revision as an optimistic-concurrency guard.
 */
import type { AdvisoryCondition } from '../../../domain/advisory-condition.js';

/** One persisted advisory condition. The domain owns the shape and its validation rules. */
export type AdvisoryConditionRecord = AdvisoryCondition;

/** A stored condition of a check that this build does not list. It is kept, never judged. */
export type UnknownCheckAdvisoryRecord = Omit<AdvisoryCondition, 'invariantId'> & { readonly invariantId: string };

export type AdvisoryStoreLoadResult =
  | {
      readonly outcome: 'loaded';
      readonly records: readonly AdvisoryConditionRecord[];
      /** Left out when there are none. */
      readonly unknownCheckRecords?: readonly UnknownCheckAdvisoryRecord[];
      readonly revision: number;
    }
  | { readonly outcome: 'unreadable'; readonly reasonCode: string }
  | { readonly outcome: 'unknown-version'; readonly reasonCode: string };

export type AdvisoryStoreSaveResult =
  | { readonly outcome: 'saved'; readonly revision: number }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

/**
 * The revision a writer last loaded. `'absent'` states that the writer saw no store yet (revision
 * 0); a number is the revision it loaded. A write never goes through without one of the two.
 */
export type AdvisoryExpectedRevision = number | 'absent';

export interface AdvisoryStorePort {
  load(): Promise<AdvisoryStoreLoadResult>;
  /** Writes `records` followed by the stored records of unknown checks, which a caller cannot change. */
  save(
    records: readonly AdvisoryConditionRecord[],
    expectedRevision: AdvisoryExpectedRevision,
  ): Promise<AdvisoryStoreSaveResult>;
}
