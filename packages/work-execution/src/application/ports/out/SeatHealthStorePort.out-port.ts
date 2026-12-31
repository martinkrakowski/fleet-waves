/**
 * Seat health store: the seat keys a provider keeps refusing, and when a key was
 * last cleared. A store that cannot be read is never an empty one, and no method
 * throws.
 */

import type { ProviderRefusalCode } from '../../../domain/park-causes.js';

export const SEAT_HEALTH_MAX_MARKS = 128;
export const SEAT_HEALTH_MAX_CLEARED = 64;
export const SEAT_HEALTH_MAX_DAILY_PROBE_COUNT = 10_000;

/** One unhealthy seat key; a key has at most one mark. */
export interface SeatHealthMark {
  readonly key: string;
  readonly markedAtIso: string;
  readonly code: ProviderRefusalCode;
  readonly lastProbeAtIso: string | null;
  /** Probes started on the UTC day of `lastProbeAtIso`; absent on unprobed or pre-counter records. */
  readonly dailyProbeCount?: number;
}

/** When a key was last cleared: refusals up to then no longer count. */
export interface SeatHealthClearedKey {
  readonly key: string;
  readonly clearedAtIso: string;
}

export interface SeatHealthState {
  readonly version: 1;
  /** Raised by one on every save; 0 while nothing was ever saved. */
  readonly revision: number;
  readonly marks: readonly SeatHealthMark[];
  readonly cleared: readonly SeatHealthClearedKey[];
}

export type SeatHealthLoadResult =
  | { readonly outcome: 'ok'; readonly state: SeatHealthState }
  | { readonly outcome: 'unreadable' }
  | { readonly outcome: 'unknown-version' };

/**
 * `stale`: another writer saved first, so load again. `invalid`: the given lists
 * cannot be stored. `unreadable`: the stored file cannot be read or has another
 * version, and was left as it is. `write-failed`: the lock or the write failed;
 * the new state may still show when only the directory sync failed, so load
 * again before deciding.
 */
export type SeatHealthSaveResult =
  | { readonly outcome: 'saved' }
  | { readonly outcome: 'refused'; readonly reason: 'stale' | 'invalid' | 'unreadable' | 'write-failed' };

export interface SeatHealthStorePort {
  /**
   * A file that was never saved is `ok` with revision 0 and empty lists; one that vanished after a
   * save was started is unreadable, never empty.
   */
  load(): Promise<SeatHealthLoadResult>;
  /**
   * Replaces both lists when the stored revision is `expectedRevision`; the store
   * sets the version and the new revision itself. Of `cleared` it keeps the last
   * entry given for each key, and drops the oldest keys above the limit. It has no
   * clock: a clear time still ahead is stored, and the reader ignores it.
   */
  save(
    expectedRevision: number,
    next: Pick<SeatHealthState, 'marks' | 'cleared'>,
  ): Promise<SeatHealthSaveResult>;
}
