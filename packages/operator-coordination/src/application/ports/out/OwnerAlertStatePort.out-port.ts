// @generated outbound contract scaffold — refined for the owner-alert state store.
/**
 * OwnerAlertStatePort: the owner-alert delivery state as one versioned JSON
 * store. The store holds the planning state, the claim of the message that is
 * being sent right now, and the outcome of the last deliveries. A damaged,
 * wrong-version or oversized store is unreadable, never empty: it must not read
 * as "nothing was sent yet" and is never overwritten by a save.
 */

import {
  initialOwnerAlertPlanState,
  type OwnerAlertMessageKind,
  type OwnerAlertPlanState,
  type OwnerAlertTopic,
} from '../../../domain/owner-alert-plan.js';

/** The schema version this store writes and accepts. */
export const OWNER_ALERT_STATE_SCHEMA_VERSION = 1;

/** The message a delivery has claimed and not yet reported as sent. */
export interface OwnerAlertPendingClaim {
  readonly claimId: string;
  readonly kind: OwnerAlertMessageKind;
  readonly topics: readonly OwnerAlertTopic[];
  readonly claimedAtIso: string;
}

/** The whole state of the owner-alert store. */
export interface OwnerAlertStoreState {
  readonly schemaVersion: 1;
  readonly planState: OwnerAlertPlanState;
  readonly pendingClaim: OwnerAlertPendingClaim | null;
  readonly consecutiveSendFailures: number;
  readonly lastFailureCode: string | null;
  readonly lastFailureAtIso: string | null;
  readonly lastSuccessAtIso: string | null;
}

/** A fresh store: nothing planned, nothing claimed, no delivery yet. */
export function initialOwnerAlertStoreState(): OwnerAlertStoreState {
  return {
    schemaVersion: OWNER_ALERT_STATE_SCHEMA_VERSION,
    planState: initialOwnerAlertPlanState(),
    pendingClaim: null,
    consecutiveSendFailures: 0,
    lastFailureCode: null,
    lastFailureAtIso: null,
    lastSuccessAtIso: null,
  };
}

/** Why a store could not be read. */
export type OwnerAlertStateUnreadableReason =
  'corrupt-json' | 'invalid-schema' | 'unknown-schema-version' | 'file-too-large' | 'io-error';

export type OwnerAlertStateReadResult =
  | { readonly outcome: 'ok'; readonly revision: number; readonly state: OwnerAlertStoreState }
  | { readonly outcome: 'unreadable'; readonly reason: OwnerAlertStateUnreadableReason | 'lock-timeout' };

export type OwnerAlertStateSaveResult =
  | { readonly outcome: 'saved'; readonly revision: number }
  | { readonly outcome: 'conflict'; readonly currentRevision: number }
  | { readonly outcome: 'unreadable'; readonly reason: OwnerAlertStateUnreadableReason }
  | { readonly outcome: 'invalid-input' }
  | { readonly outcome: 'write-failed'; readonly reason: 'io-error' | 'lock-timeout' };

export interface OwnerAlertStatePort {
  /** The stored state and its revision; a missing store is revision 0 with a fresh state. */
  read(): Promise<OwnerAlertStateReadResult>;
  /** Compare-and-set: the write lands only while the store still holds `expectedRevision`. */
  save(expectedRevision: number, nextState: OwnerAlertStoreState): Promise<OwnerAlertStateSaveResult>;
}
