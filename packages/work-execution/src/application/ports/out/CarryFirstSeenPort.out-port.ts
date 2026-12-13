/**
 * CarryFirstSeenPort remembers when an adopted pull request's carry evidence
 * was first observed unknown for one head, so the evidence wait is measured
 * from that first observation and not from the enqueue time. A new head starts
 * a new clock. An unavailable store is reported (the caller falls back to the
 * enqueue time), and a failed clear never leaves a clock that is trusted later. It performs no forge, host or git action and never throws.
 */
export interface CarryFirstSeenKey {
  /** The 64-hex adoption store digest of the repository. */
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  /** The 40-hex head the clock belongs to. */
  readonly headOid: string;
}

export type CarryFirstSeenResult =
  | { readonly status: 'ok'; readonly firstSeenIso: string }
  | { readonly status: 'unavailable' };

export interface CarryFirstSeenPort {
  /** Records `nowIso` as the first observation for this head when none is stored; returns the stored time. */
  observe(key: CarryFirstSeenKey, nowIso: string): Promise<CarryFirstSeenResult>;
  /** Forgets the clock of this pull request (a known carry fact ends the wait). Best effort. */
  clear(key: Pick<CarryFirstSeenKey, 'repositoryDigest' | 'pullRequest'>): Promise<void>;
}
