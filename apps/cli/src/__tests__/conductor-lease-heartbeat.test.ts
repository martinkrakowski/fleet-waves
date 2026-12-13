import { afterEach, describe, expect, it, vi } from 'vitest';

import { RELEASE_HEARTBEAT_MS, RELEASE_LEASE_MS, startLeaseHeartbeat } from '../conductor-lease-heartbeat.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('startLeaseHeartbeat', () => {
  it('renews for the lease period at every interval until stopped, and never lost while renewals succeed', async () => {
    vi.useFakeTimers();
    const renew = vi.fn(async () => true);
    const onLost = vi.fn();
    const beat = startLeaseHeartbeat({ renew, leaseMs: 900, everyMs: 300, onLost });
    await vi.advanceTimersByTimeAsync(1000);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(renew).toHaveBeenCalledWith(900);
    beat.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(beat.lost()).toBe(false);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('is lost once, calls onLost once and stops renewing when a renewal answers false or throws', async () => {
    for (const failing of [async () => false, async () => { throw new Error('x'); }]) {
      vi.useFakeTimers();
      const renew = vi.fn(failing);
      const onLost = vi.fn();
      const beat = startLeaseHeartbeat({ renew, leaseMs: 900, everyMs: 300, onLost });
      await vi.advanceTimersByTimeAsync(2000);
      expect(beat.lost()).toBe(true);
      expect(onLost).toHaveBeenCalledTimes(1);
      expect(renew).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    }
  });

  it('never starts a renewal while the previous one is still unanswered, and a stopped heartbeat reports no loss', async () => {
    vi.useFakeTimers();
    let answer: (ok: boolean) => void = () => undefined;
    const renew = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const onLost = vi.fn();
    const beat = startLeaseHeartbeat({ renew, leaseMs: 900, everyMs: 300, onLost });
    await vi.advanceTimersByTimeAsync(1500);
    expect(renew).toHaveBeenCalledTimes(1);
    beat.stop();
    answer(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(onLost).not.toHaveBeenCalled();
    expect(beat.lost()).toBe(false);
  });

  it('uses a 15-minute lease renewed every 5 minutes in production', () => {
    expect(RELEASE_LEASE_MS).toBe(15 * 60_000);
    expect(RELEASE_HEARTBEAT_MS).toBe(5 * 60_000);
    expect(RELEASE_HEARTBEAT_MS * 2).toBeLessThan(RELEASE_LEASE_MS);
  });
});
