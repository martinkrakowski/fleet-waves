// Outbound contract: the per-organisation wake deduplication ledger.
/**
 * WakeDeliveryLedgerPort: keep the bounded wake ledger keyed by
 * `(organizationId, deliveryId)`, so one organisation's wake can never
 * suppress another organisation's wake. `hasDelivery` answers whether the
 * pair was already woken; `recordDelivery` records it. A throwing ledger is
 * reported by the caller as `ledger-failed`, never as an already-woken
 * guess.
 */
export interface WakeDeliveryLedgerPort {
  hasDelivery(organizationId: string, deliveryId: string): Promise<boolean>;
  recordDelivery(organizationId: string, deliveryId: string): Promise<void>;
}
