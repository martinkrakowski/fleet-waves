/**
 * LandAdoptionListPort lists the stored landing adoption records of one
 * repository. It reads only: it never locks, creates a directory or
 * quarantines. A list it cannot read in full (more entries than the cap, a
 * link where the store directory should be, an unknown-version or unreadable
 * record) is `unavailable`, never a truncated or partial answer.
 */
import type { LandAdoptionRecord } from '../../../domain/land-adoption.js';

export type LandAdoptionListResult =
  | { readonly outcome: 'found'; readonly records: readonly LandAdoptionRecord[] }
  | {
      readonly outcome: 'unavailable';
      readonly reason: 'invalid-request' | 'too-many-records' | 'store-unreadable' | 'record-unreadable' | 'deadline-exceeded';
    };

export interface LandAdoptionListPort {
  /** Records whose repository digest equals the request's; an absent store lists as no records. Never throws. */
  list(request: { readonly repositoryDigest: string; readonly deadlineIso?: string }): Promise<LandAdoptionListResult>;
}
