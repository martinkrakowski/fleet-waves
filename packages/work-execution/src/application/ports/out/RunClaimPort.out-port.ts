/**
 * FC8I: RunClaimPort — shared arbitration for queued runs (plan FC-8.8).
 * Multiple concurrent claimers contend for queued runs with `SKIP LOCKED`
 * semantics: a claimed run is skipped by every other claimer until its claim
 * is released by its owner or expires back to claimable. This replaces the
 * single-designated-dispatcher-per-host assumption recorded on
 * ExecutionJournalPort; that port is untouched. Strictly additive.
 */

import type {
  ClaimResult,
  ReleaseClaimRequest,
  ReleaseClaimResult,
  RunClaimRequest,
} from '../../../domain/run-claim.js';

export type {
  ActiveRunClaim,
  ClaimResult,
  QueuedRunCandidate,
  QueuedRunRead,
  QueuedRunsRead,
  ReleaseClaimRefusalReason,
  ReleaseClaimRequest,
  ReleaseClaimRequestRead,
  ReleaseClaimResult,
  RunClaimRefusalReason,
  RunClaimRecord,
  RunClaimRequest,
  RunClaimRequestRead,
} from '../../../domain/run-claim.js';

export interface RunClaimPort {
  /**
   * Claim the next claimable queued run under `SKIP LOCKED` arbitration.
   * Every refusal path is a typed result, never a throw; a claim is recorded
   * before the result is returned so no other claimer can observe the run as
   * claimable in between.
   */
  claim(request: RunClaimRequest): Promise<ClaimResult>;

  /**
   * Release one claim by its owner. An unknown, already-released or
   * owner-mismatched claim is `'not-found'`; an expired claim is `'expired'`
   * and is removed; a live claim is removed so its run becomes claimable
   * again. Never throws.
   */
  release(request: ReleaseClaimRequest): Promise<ReleaseClaimResult>;
}
