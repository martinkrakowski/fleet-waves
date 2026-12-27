// @generated inbound contract scaffold — refined.
/**
 * ReadLaneHistoryPort: the read-only lane history read. Answers one lane's
 * ordered attempts and per-head review rounds; it never writes, never contacts
 * a runner and never exposes a receipt id. Every failure is a typed value: a malformed request is `refused`
 * `invalid-request`, an unknown or cross-project lane is `not-found`, and a
 * store, input or derivation problem is `refused` under its own reason —
 * never success and never an empty history.
 */

import type { LaneHistory } from '../../../domain/lane-history.js';
import type { LaneRef } from '../../../domain/work-board-facts.js';

export interface ReadLaneHistoryRequest {
  /** The lane to read, validated again at the boundary. */
  readonly lane: LaneRef;
}

export type ReadLaneHistoryRefusalReason =
  | 'invalid-request'
  | 'too-large'
  | 'invalid-input'
  | 'unreadable-input'
  | 'unavailable';

export type ReadLaneHistoryResult =
  | {
      readonly outcome: 'found';
      /** The derived history: attempts in order and review rounds per head. */
      readonly history: LaneHistory;
    }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'refused'; readonly reason: ReadLaneHistoryRefusalReason };

export interface ReadLaneHistoryPort {
  readLaneHistory(request: ReadLaneHistoryRequest): Promise<ReadLaneHistoryResult>;
}
