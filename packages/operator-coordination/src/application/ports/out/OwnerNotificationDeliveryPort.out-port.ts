// @generated outbound contract scaffold — refined for lane E4 part 1.
/**
 * OwnerNotificationDeliveryPort: deliver one owner notification message to a
 * local channel. A channel that cannot deliver is a value, never a throw —
 * the use case decides what an unavailable channel means.
 */

/** Closed failure codes for an owner notification channel that cannot deliver. */
export const OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES = [
  'not-configured',
  'invalid-input',
  'token-file-unreadable',
  'token-empty',
  'unauthorized',
  'rejected',
  'server-error',
  'timeout',
  'unreachable',
] as const;

export type OwnerNotificationDeliveryFailureCode =
  (typeof OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES)[number];

export interface OwnerNotificationMessage {
  readonly title: string;
  readonly body: string;
}

export type OwnerNotificationDeliveryOutcome =
  | {
      readonly outcome: 'delivered';
    }
  | {
      readonly outcome: 'unavailable';
      readonly reason: string;
      readonly code?: OwnerNotificationDeliveryFailureCode;
    };

export interface OwnerNotificationDeliveryPort {
  deliverOwnerNotification(message: OwnerNotificationMessage): Promise<OwnerNotificationDeliveryOutcome>;
}
