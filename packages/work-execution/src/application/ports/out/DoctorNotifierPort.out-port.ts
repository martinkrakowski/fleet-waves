/**
 * DoctorNotifierPort: one bland status notification for a Lane Doctor finding (ids and codes
 * only, never log text, paths or secrets). Optional end to end: a missing port or a missing
 * `notify` method is skipped, and a failed notification never fails the pass.
 */
import type { InvariantId } from '../../../domain/invariant-checks.js';
import type { DoctorSuggestedAction } from '../../../domain/invariant-doctor.js';

export interface DoctorNotification {
  readonly projectId: string;
  readonly invariantId: InvariantId;
  readonly action: DoctorSuggestedAction;
  readonly escalated: boolean;
}

export type DoctorNotifyResult =
  | { readonly outcome: 'sent' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export interface DoctorNotifierPort {
  notify?(notification: DoctorNotification): Promise<DoctorNotifyResult>;
}
