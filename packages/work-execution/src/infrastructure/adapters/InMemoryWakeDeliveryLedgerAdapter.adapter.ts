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
 * overflow the oldest COMMITTED entry is evicted first (a re-wake of an
 * evicted pair is merely one extra wake signal, never a suppressed one); a
 * pending claim is never evicted, and a ledger full of pending claims
 * rejects the new claim, which the use case reports as `ledger-failed`.
 */

import type { WakeDeliveryLedgerPort } from '../../application/ports/out/WakeDeliveryLedgerPort.out-port.js';

/** Hard cap on remembered wake pairs; evicting the oldest committed pair keeps the set O(1). */
export const MAX_LEDGER_ENTRIES = 10_000;

export class InMemoryWakeDeliveryLedgerAdapter implements WakeDeliveryLedgerPort {
  /** Claims whose wake has not yet posted; never evicted. */
  private readonly pending = new Set<string>();
  /** Claims whose wake posted, oldest first; evicted first on overflow. */
  private readonly committed = new Set<string>();

  constructor(private readonly maxEntries: number = MAX_LEDGER_ENTRIES) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('wake ledger capacity must be a positive safe integer');
    }
  }

  async claimDelivery(organizationId: string, deliveryId: string): Promise<boolean> {
    const key = ledgerKey(organizationId, deliveryId);
    // Atomic check-and-record: no await between the read and the write.
    if (this.pending.has(key) || this.committed.has(key)) {
      return false;
    }
    if (this.pending.size + this.committed.size >= this.maxEntries) {
      const oldest = this.committed.values().next();
      if (oldest.done) {
        // Full of pending claims: never forget an in-flight pair.
        throw new Error('wake ledger is full of pending claims');
      }
      this.committed.delete(oldest.value);
    }
    this.pending.add(key);
    return true;
  }

  async commitDelivery(organizationId: string, deliveryId: string): Promise<void> {
    const key = ledgerKey(organizationId, deliveryId);
    if (this.pending.delete(key)) {
      this.committed.add(key);
    }
  }

  async releaseDelivery(organizationId: string, deliveryId: string): Promise<void> {
    // Only a pending claim can be rolled back; a committed wake stays recorded.
    this.pending.delete(ledgerKey(organizationId, deliveryId));
  }
}

/** `\0` is excluded from both validated fields, so the pair's key is unique. */
function ledgerKey(organizationId: string, deliveryId: string): string {
  return `${organizationId}\u0000${deliveryId}`;
}
