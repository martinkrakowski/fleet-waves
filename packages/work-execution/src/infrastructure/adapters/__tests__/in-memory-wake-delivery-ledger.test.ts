import { describe, expect, it } from 'vitest';

import { InMemoryWakeDeliveryLedgerAdapter } from '../InMemoryWakeDeliveryLedgerAdapter.adapter.js';

describe('InMemoryWakeDeliveryLedgerAdapter', () => {
  it('refuses a capacity that is not a positive safe integer, so the bound cannot be switched off', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
      expect(() => new InMemoryWakeDeliveryLedgerAdapter(bad)).toThrow(RangeError);
    }
  });

  it('never evicts a pending claim: a ledger full of pending claims rejects the new claim and still suppresses the pending pair', async () => {
    const ledger = new InMemoryWakeDeliveryLedgerAdapter(2);
    expect(await ledger.claimDelivery('org-1', 'a')).toBe(true);
    expect(await ledger.claimDelivery('org-1', 'b')).toBe(true);
    await expect(ledger.claimDelivery('org-1', 'c')).rejects.toThrow();
    // The oldest pending pair was not forgotten: a duplicate claim is still refused.
    expect(await ledger.claimDelivery('org-1', 'a')).toBe(false);
  });

  it('evicts the oldest committed claim to make room, and a pending claim survives that eviction', async () => {
    const ledger = new InMemoryWakeDeliveryLedgerAdapter(2);
    await ledger.claimDelivery('org-1', 'a');
    await ledger.commitDelivery('org-1', 'a');
    await ledger.claimDelivery('org-1', 'b');
    expect(await ledger.claimDelivery('org-1', 'c')).toBe(true);
    // The pending pair survived the eviction, the evicted committed pair is claimable again.
    expect(await ledger.claimDelivery('org-1', 'b')).toBe(false);
    await ledger.commitDelivery('org-1', 'c');
    expect(await ledger.claimDelivery('org-1', 'a')).toBe(true);
  });

  it('a release after commit changes nothing, so a stale release cannot reopen a posted wake', async () => {
    const ledger = new InMemoryWakeDeliveryLedgerAdapter(4);
    await ledger.claimDelivery('org-1', 'a');
    await ledger.commitDelivery('org-1', 'a');
    await ledger.releaseDelivery('org-1', 'a');
    expect(await ledger.claimDelivery('org-1', 'a')).toBe(false);
  });

  it('a release of a pending claim reopens the pair, and the same delivery id in another organisation is a separate pair', async () => {
    const ledger = new InMemoryWakeDeliveryLedgerAdapter(4);
    await ledger.claimDelivery('org-1', 'a');
    expect(await ledger.claimDelivery('org-2', 'a')).toBe(true);
    await ledger.releaseDelivery('org-1', 'a');
    expect(await ledger.claimDelivery('org-1', 'a')).toBe(true);
  });
});
