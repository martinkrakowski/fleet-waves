/**
 * LandCarryVerdictPort answers, for one pull request, which head was reviewed,
 * whether the current head is that head or a verified carry of it, and the
 * reviewed head's changed paths. A later slice binds it to the receipt-carry
 * gathering. It reads only; `unavailable` is a value, never a guess.
 */
import type { LandAdoptionKey } from './LandAdoptionRepositoryPort.out-port.js';

export type LandCarryState = 'reviewed-head' | 'carried' | 'not-carryable' | 'unknown';

export type LandCarryVerdictResult =
  | {
      readonly outcome: 'found';
      /** 40-hex lowercase oid of the reviewed head. */
      readonly reviewedHeadOid: string;
      readonly carry: LandCarryState;
      readonly reviewedPaths: readonly string[];
    }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface LandCarryVerdictPort {
  /** Never writes. Never throws for an unreachable source: it answers `unavailable`. */
  read(key: LandAdoptionKey): Promise<LandCarryVerdictResult>;
}
