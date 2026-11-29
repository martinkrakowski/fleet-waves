// Inbound contract: wake the conductor from an accepted webhook wake record.
/**
 * WakeConductorFromWebhookPort: accept FC7C's accepted wake record shape
 * `{ organizationId, eventType, deliveryId, receivedAtIso }` by value,
 * validate it with hostile-input guards, verify the organisation is known,
 * deduplicate one wake per `(organizationId, deliveryId)` and post one wake
 * signal to the existing conductor wake path. Every failure path is a typed
 * outcome, never a throw; polling remains the fallback.
 */

import type { ChangeSignalPort } from '../out/ChangeSignalPort.out-port.js';
import type { WakeDeliveryLedgerPort } from '../out/WakeDeliveryLedgerPort.out-port.js';
import type { WakeOrganizationPort } from '../out/WakeOrganizationPort.out-port.js';

export type WakeConductorFromWebhookResult =
  | { readonly outcome: 'woken'; readonly deliveryId: string }
  | { readonly outcome: 'already-woken'; readonly deliveryId: string }
  | {
      readonly outcome: 'wake-failed';
      readonly deliveryId: string;
      readonly reason: 'wake-emit-failed' | 'wake-port-missing';
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-wake-record'
        | 'unknown-organization'
        | 'organization-check-failed'
        | 'ledger-failed';
    };

export interface WakeConductorFromWebhookDependencies {
  /** The existing K9 conductor wake path; absent or unusable is `wake-port-missing`. */
  readonly changeSignal?: ChangeSignalPort;
  readonly organizationLookup: WakeOrganizationPort;
  readonly deliveryLedger: WakeDeliveryLedgerPort;
  /**
   * The trusted Proxy detector the domain parser requires. Required, never
   * defaulted: without an accurate detector a Proxy over otherwise-valid
   * input would be snapshotted as plain data and its reflection traps could
   * run. Callers in infrastructure pass `types.isProxy` from `node:util`.
   */
  readonly isProxy: (value: unknown) => boolean;
}

export interface WakeConductorFromWebhookPort {
  /** `record` is untrusted input; the result is always a typed outcome. */
  wakeFromWebhook(record: unknown): Promise<WakeConductorFromWebhookResult>;
}
