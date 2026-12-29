// @generated outbound contract scaffold — refined for the owner-alert signal reader.
/**
 * OwnerAlertSignalPort: read one tick's closed, structured owner-alert signals.
 * A source that cannot be read is named, never silently treated as clear:
 * the caller plans with an unreadable tick so an open topic stays open.
 */

import type { OwnerAlertSignals } from '../../../domain/owner-alert-plan.js';

export type OwnerAlertSignalReadResult =
  | { readonly outcome: 'ok'; readonly signals: OwnerAlertSignals }
  | { readonly outcome: 'unreadable'; readonly unreadableSources: readonly string[] };

export interface OwnerAlertSignalPort {
  readSignals(nowIso: string): Promise<OwnerAlertSignalReadResult>;
}
