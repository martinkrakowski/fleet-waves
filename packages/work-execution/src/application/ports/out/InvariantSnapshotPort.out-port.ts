// @generated outbound contract scaffold — refined for the invariant checks unit (IS2).
/**
 * InvariantSnapshotPort: one bounded, read-only reading of every sentinel
 * invariant probe. `deadlineMs` is the time budget in milliseconds the whole
 * reading may take. A probe that cannot be read within the budget is reported
 * as `{ unavailable: true }` inside the snapshot, never as a healthy value.
 * `{ ok: false }` is for a reading that failed as a whole. No implementation
 * takes the conductor driver lock or changes anything. Ids, counts, codes and
 * ISO times only.
 */

import type { InvariantSnapshot } from '../../../domain/invariant-checks.js';

export type InvariantSnapshotProbeResult =
  | { readonly ok: true; readonly snapshot: InvariantSnapshot }
  | { readonly ok: false; readonly reason: 'timeout' | 'unavailable' | 'unreadable' | 'malformed' };

export interface InvariantSnapshotPort {
  read(deadlineMs: number): Promise<InvariantSnapshotProbeResult>;
}
