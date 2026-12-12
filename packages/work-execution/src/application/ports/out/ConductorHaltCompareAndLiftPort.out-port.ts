/**
 * ConductorHaltCompareAndLiftPort lifts the conductor halt marker only while it still carries the caller's own
 * change stamp: the compare and the write share the marker's lock. Kept apart from ConductorHaltPort so the
 * read/set contract and its fakes are unchanged.
 */

import type { ConductorHaltRecord } from '../../../domain/conductor-halt.js';

export type ConductorHaltLiftIfResult =
  | { readonly outcome: 'lifted'; readonly record: ConductorHaltRecord }
  | { readonly outcome: 'already-clear' }
  | { readonly outcome: 'halt-not-ours'; readonly record: ConductorHaltRecord }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'marker-unreadable' };

/** The compare-and-lift of the same marker; a separate interface so existing ConductorHaltPort fakes stay valid. */
export interface ConductorHaltCompareAndLiftPort {
  /**
   * Compare-and-lift, in the same critical section as `set`: lifts only when the stored record is halted and its
   * `changedAtIso` equals `expectedChangedAtIso` (compared as an instant). Clear → already-clear (nothing written);
   * halted with another stamp → halt-not-ours (nothing written); unreadable → refused marker-unreadable.
   * A caller whose `set` answered `unchanged` does not own the halt and must not call this.
   */
  liftIfChangedAt(request: {
    readonly expectedChangedAtIso: string;
    readonly nowIso: string;
  }): Promise<ConductorHaltLiftIfResult>;
}
