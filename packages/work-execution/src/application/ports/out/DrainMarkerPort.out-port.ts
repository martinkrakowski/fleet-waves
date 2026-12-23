// @generated outbound contract scaffold — refined for lane LCY2A24B.
/**
 * DrainMarkerPort reads, sets and clears the drain marker of a state
 * directory: one record naming the scope that is draining, the lifecycle
 * operation that drains it and why. An unreadable marker is a drain (fail
 * closed), so `unknown` is never treated as clear.
 */

import type { DrainMarkerRecord, DrainMarkerState } from '../../../domain/drain-marker.js';
import type { LifecycleScope } from '../../../domain/lifecycle-operation.js';

export type DrainMarkerSetResult =
  | { readonly outcome: 'changed'; readonly record: DrainMarkerRecord }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' };

export type DrainMarkerClearResult =
  | { readonly outcome: 'changed' | 'unchanged' }
  | { readonly outcome: 'refused'; readonly reason: 'marker-unreadable' };

export interface DrainMarkerPort {
  /** Never throws for an unreadable file: it reads `unknown`. Absent file or in-memory nothing → clear, record null. */
  read(): Promise<DrainMarkerState>;
  /**
   * Under the store's lock: validates and snapshots the request before any
   * state is touched. An unreadable file is replaced only after its exact
   * bytes have a verified quarantine copy; without one the write is refused
   * and the original file remains untouched. A read-only store rejects the
   * write.
   */
  set(request: {
    readonly scope: LifecycleScope;
    readonly operationId: string;
    readonly nowIso: string;
    readonly reason: string;
  }): Promise<DrainMarkerSetResult>;
  /**
   * Under the store's lock: clearing an unreadable marker refuses
   * `marker-unreadable`; an already clear marker is unchanged; a draining
   * marker is replaced with an empty list.
   */
  clear(): Promise<DrainMarkerClearResult>;
}
