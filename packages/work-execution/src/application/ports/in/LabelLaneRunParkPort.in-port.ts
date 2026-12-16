/**
 * LabelLaneRunParkPort (CRI C8): record the operator's label of a parked run's current park
 * (`conductor park label <run> <label>`). A journal append only: the run record is never written, so
 * the port takes no run lease and works while the driver is live. The latest label since the run's
 * latest park wins over the one the code set.
 */

import type { ParkLabel } from '../../../domain/park-label.js';

export interface LabelLaneRunParkRequest {
  readonly runId: string;
  /** Untrusted CLI text; anything but a declared label is refused. */
  readonly label: string;
  /** The park's identity: the `parkId` `conductor status` shows, the entry id of the park's `parked` conduct entry. The label lands only while that is still the run's latest conduct entry. */
  readonly parkId: string;
  /** A fresh ULID for the key and one for each journal entry, from the caller. */
  readonly labelId: string;
  readonly nowIso: string;
}

export type LabelLaneRunParkResult =
  | { readonly outcome: 'labelled'; readonly runId: string; readonly label: ParkLabel; readonly key: string }
  | { readonly outcome: 'not-found'; readonly runId: string }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'not-parked' | 'park-changed' | 'journal-refused' };

export interface LabelLaneRunParkPort {
  labelPark(request: LabelLaneRunParkRequest): Promise<LabelLaneRunParkResult>;
}
