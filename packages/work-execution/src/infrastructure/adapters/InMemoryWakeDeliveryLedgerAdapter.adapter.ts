// Implemented for lane FC7G.
/**
 * InMemoryWakeDeliveryLedgerAdapter implements WakeDeliveryLedgerPort
 * in-process with no filesystem: a bounded `Set` keyed by
 * `${organizationId}\0${deliveryId}` — safe because the `\0` separator is
 * excluded from both validated fields, so no two pairs can collide. Entries
 * are capped at `MAX_LEDGER_ENTRIES`; on overflow the oldest entry is
 * evicted first, so a re-wake of an evicted pair is merely one extra wake
 * signal, never a suppressed one.
 */

import type { WakeDeliveryLedgerPort } from '../../application/ports/out/WakeDeliveryLedgerPort.out-port.js';

/** Hard cap on remembered wake pairs; evicting the oldest keeps the set O(1). */
export const MAX_LEDGER_ENTRIES = 10_000;

export class InMemoryWakeDeliveryLedgerAdapter implements WakeDeliveryLedgerPort {
  private readonly entries = new Set<string>();

  async hasDelivery(organizationId: string, deliveryId: string): Promise<boolean> {
    return this.entries.has(ledgerKey(organizationId, deliveryId));
  }

  async recordDelivery(organizationId: string, deliveryId: string): Promise<void> {
    const key = ledgerKey(organizationId, deliveryId);
    // Re-inserting an existing key moves it to the insertion end, so the
    // oldest-not-recently-recorded entry is the eviction candidate.
    this.entries.delete(key);
    this.entries.add(key);
    if (this.entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.entries.values().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }
  }
}

/** `\0` is excluded from both validated fields, so the pair's key is unique. */
function ledgerKey(organizationId: string, deliveryId: string): string {
  return `${organizationId}\u0000${deliveryId}`;
}
