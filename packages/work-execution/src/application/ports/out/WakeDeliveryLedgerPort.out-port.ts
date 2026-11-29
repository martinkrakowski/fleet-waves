// Outbound contract: the per-organisation wake deduplication ledger.
/**
 * WakeDeliveryLedgerPort: keep the bounded wake ledger keyed by
 * `(organizationId, deliveryId)`, so one organisation's wake can never
 * suppress another organisation's wake. `claimDelivery` is the atomic
 * check-and-record step: the pair is read and recorded in one indivisible
 * operation, so two concurrent calls for the same pair can never both
 * observe "absent" and both post a wake. `releaseDelivery` rolls back a
 * claim whose wake failed, so polling or a retry can still succeed. A
 * throwing ledger is reported by the caller as `ledger-failed`, never as
 * an already-woken guess.
 */
export interface WakeDeliveryLedgerPort {
  /**
   * Atomically claim `(organizationId, deliveryId)`: if the pair is absent
   * it is recorded and `true` is returned; if it is already present the
   * ledger is unchanged and `false` is returned. There is no observable
   * state window between the read and the write, so concurrent claims of
   * the same pair yield exactly one `true`.
   */
  claimDelivery(organizationId: string, deliveryId: string): Promise<boolean>;

  /**
   * Release a claim made by `claimDelivery` whose wake did not post, so a
   * later call can claim and wake the pair again. Releasing a pair that is
   * not claimed changes nothing.
   */
  releaseDelivery(organizationId: string, deliveryId: string): Promise<void>;

  /**
   * Commit a claim whose wake posted. A pending (uncommitted) claim is never
   * evicted to make room, so a full ledger of pending claims refuses a new
   * claim (`claimDelivery` rejects, reported as `ledger-failed`) rather than
   * forgetting an in-flight pair. Only a committed pair may be evicted, and
   * releasing a committed pair changes nothing.
   */
  commitDelivery(organizationId: string, deliveryId: string): Promise<void>;
}
