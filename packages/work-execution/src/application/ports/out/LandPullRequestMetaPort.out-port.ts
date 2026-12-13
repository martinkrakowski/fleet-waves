/**
 * LandPullRequestMetaPort reads, for one pull request, the facts the landing
 * adoption rules need and the forge snapshot does not carry: labels, draft
 * flag, head and base branch and whether the head lives in a fork. It reads
 * only; it labels, comments and merges nothing. `unavailable` is a value, never
 * a guess: the caller maps it to an unknown fact and refuses.
 */
import type { LandAdoptionKey } from './LandAdoptionRepositoryPort.out-port.js';

export interface LandPullRequestMeta {
  readonly labels: readonly string[];
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isForkPullRequest: boolean;
}

export type LandPullRequestMetaResult =
  | { readonly outcome: 'found'; readonly meta: LandPullRequestMeta }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface LandPullRequestMetaPort {
  /** Never writes. Never throws for an unreachable source: it answers `unavailable`. */
  read(key: LandAdoptionKey): Promise<LandPullRequestMetaResult>;
}
