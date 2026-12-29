// @generated inbound contract scaffold — refined for one owner-alert delivery tick.
/**
 * SendOwnerAlertsPort: run one delivery tick at a caller-given clock. One call
 * claims each message in the durable state before delivering it, so a crash can
 * cause one repeat of a message, never two, and never a lost message.
 */

import type { OwnerAlertPlanPolicy } from '../../../domain/owner-alert-plan.js';

export interface SendOwnerAlertsRequest {
  readonly nowIso: string;
  readonly policy: OwnerAlertPlanPolicy;
  readonly projectId: string;
}

export type SendOwnerAlertsWaiting = 'none' | 'claim-in-progress' | 'retry-later';

export type SendOwnerAlertsRefusalReason =
  | 'invalid-clock'
  | 'state-unreadable'
  | 'conflict-exhausted'
  | 'write-failed';

export type SendOwnerAlertsOutcome =
  | { readonly outcome: 'disabled' }
  | {
      readonly outcome: 'completed';
      readonly sent: number;
      readonly failed: number;
      readonly waiting: SendOwnerAlertsWaiting;
    }
  | { readonly outcome: 'refused'; readonly reason: SendOwnerAlertsRefusalReason };

export interface SendOwnerAlertsPort {
  execute(request: SendOwnerAlertsRequest): Promise<SendOwnerAlertsOutcome>;
}
