/**
 * AdoptLandingPort evaluates whether one reviewed, non-conducted pull request
 * may be taken into the landing path, and in `shadow` mode records the
 * observation. `dry-run` writes nothing. `shadow` writes at most one adoption
 * record marked `shadow`, only when no refusal applies. Neither mode enqueues,
 * labels, comments or merges. A repeat shadow adoption of the same pull
 * request reports `already-adopted` and writes nothing. Every fact that cannot
 * be read is treated as unknown and refuses.
 */
import type { LandAdoptionRecord, LandAdoptionVerdict, LandOwnerOk, LandTier } from '../../../domain/land-adoption.js';
import type { LandAdoptionWriteRefusalReason } from '../out/LandAdoptionRepositoryPort.out-port.js';

export const ADOPT_LANDING_MODES = ['dry-run', 'shadow'] as const;
export type AdoptLandingMode = (typeof ADOPT_LANDING_MODES)[number];

export interface AdoptLandingRequest {
  /** 64-hex lowercase digest of the repository. */
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  readonly mode: AdoptLandingMode;
  readonly tier: LandTier;
  /** The owner approvals presented; a short reference each, never their text. */
  readonly ownerOk: readonly LandOwnerOk[];
  readonly adopter: string;
  /** ISO 8601 with an explicit zone. */
  readonly nowIso: string;
  /** ISO 8601 with an explicit zone; nothing is started at or after it. */
  readonly deadlineIso: string;
}

export type AdoptLandingRefusalReason = 'invalid-request' | 'invalid-input' | 'deadline-exceeded';

export type AdoptLandingResult =
  /** Dry-run, or a shadow adoption the rules refuse: nothing was written. */
  | { readonly outcome: 'verdict'; readonly verdict: LandAdoptionVerdict; readonly wrote: false }
  | { readonly outcome: 'saved'; readonly record: LandAdoptionRecord; readonly wrote: true }
  | { readonly outcome: 'exists'; readonly record: LandAdoptionRecord; readonly wrote: false }
  | {
      readonly outcome: 'refused';
      readonly reason: AdoptLandingRefusalReason | LandAdoptionWriteRefusalReason;
      readonly wrote: false;
    };

export interface AdoptLandingPort {
  adopt(request: AdoptLandingRequest): Promise<AdoptLandingResult>;
}
