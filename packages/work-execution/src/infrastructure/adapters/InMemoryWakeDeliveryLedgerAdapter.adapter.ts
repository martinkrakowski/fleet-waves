// Implemented for lane FC7G.
/**
 * InMemoryWakeDeliveryLedgerAdapter implements WakeDeliveryLedgerPort
 * in-process with no filesystem: a bounded `Set` keyed by
 * `${organizationId}\0${deliveryId}` — safe because the `\0` separator is
 * excluded from both validated fields, so no two pairs can collide.
 * `claimDelivery` performs the read and the write in one synchronous
 * section with no `await` between them, so within this process the
 * check-and-record is atomic and concurrent claims of the same pair yield
 * exactly one `true`. Entries are capped at `MAX_LEDGER_ENTRIES`; on
 * overflow the oldest entry is evicted first, so a re-wake of an evicted
 * pair is merely one extra wake signal, never a suppressed one.
 */

import type { WakeDeliveryLedgerPort } from '../../application/ports/out/WakeDeliveryLedgerPort.out-port.js';

/** Hard cap on remembered wake pairs; evicting the oldest keeps the set O(1). */
export const MAX_LEDGER_ENTRIES = 10_000;

export class InMemoryWakeDeliveryLedgerAdapter implements WakeDeliveryLedgerPort {
  private readonly entries = new Set<string>();

  async claimDelivery(organizationId: string, deliveryId: string): Promise<boolean> {
    const key = ledgerKey(organizationId, deliveryId);
    // Atomic check-and-record: no await between the read and the write, so
    // no other claim for this key can interleave (JavaScript runs this
    // synchronous section to completion).
    if (this.entries.has(key)) {
      return false;
    }
    this.entries.add(key);
    if (this.entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.entries.values().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }
    return true;
  }

  async releaseDelivery(organizationId: string, deliveryId: string): Promise<void> {
    this.entries.delete(ledgerKey(organizationId, deliveryId));
  }
}

/** `\0` is excluded from both validated fields, so the pair's key is unique. */
function ledgerKey(organizationId: string, deliveryId: string): string {
  return `${organizationId}\u0000${deliveryId}`;
}
