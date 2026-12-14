// @generated outbound contract scaffold — refined for lane SSHR-L5a.
/**
 * ShadowJobProducerPort: submits one shadow job built from a recorded
 * `shadow-pending` entry to the runner registry (SSHR-L5b implements it). This
 * step defines the contract only. A submission that cannot be confirmed is
 * `unknown`, never a guessed success, and nothing is retried blindly.
 */
import type { ShadowPendingEntry } from './ShadowLedgerPort.out-port.js';

export type ShadowJobSubmitRefusalReason =
  | 'invalid-request'
  | 'not-admitted'
  | 'unavailable'
  | 'timeout';

export type ShadowJobSubmitResult =
  | { readonly outcome: 'submitted'; readonly jobId: string }
  | { readonly outcome: 'refused'; readonly reason: ShadowJobSubmitRefusalReason }
  | { readonly outcome: 'unknown'; readonly reason: 'submit-unconfirmed' };

export interface ShadowJobProducerPort {
  submit(job: ShadowPendingEntry): Promise<ShadowJobSubmitResult>;
}
