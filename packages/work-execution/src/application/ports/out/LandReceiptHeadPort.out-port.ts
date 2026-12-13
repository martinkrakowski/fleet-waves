/**
 * LandReceiptHeadPort answers whether the premerge receipt of a pull request
 * holds an exact `Head:` line for one head oid, and returns the receipt's
 * digest, kind and model family as short strings. It never returns receipt
 * text. It reads only.
 */
import type { LandAdoptionKey } from './LandAdoptionRepositoryPort.out-port.js';

export type LandReceiptHeadResult =
  | {
      readonly outcome: 'found';
      /** True only when the receipt holds an exact `Head:` line for the asked oid. */
      readonly headLinePresent: boolean;
      /** Null when the pull request has no receipt (below Tier 2). */
      readonly receiptDigest: string | null;
      readonly receiptKind: string | null;
      readonly receiptModelFamily: string | null;
    }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface LandReceiptHeadPort {
  /** Never writes. Never throws for an unreachable source: it answers `unavailable`. */
  read(request: { readonly key: LandAdoptionKey; readonly headOid: string }): Promise<LandReceiptHeadResult>;
}
