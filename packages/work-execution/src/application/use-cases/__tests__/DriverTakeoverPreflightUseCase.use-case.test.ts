import { describe, expect, it } from 'vitest';

import type { ConductorDriverLeasePort } from '../../ports/out/ConductorDriverLeasePort.out-port.js';
import { ConductorDriverLeaseUnreadableError } from '../../ports/out/ConductorDriverLeasePort.out-port.js';
import type { LegacyDriverProbePort } from '../../ports/out/LegacyDriverProbePort.out-port.js';
import {
  decideDriverTakeoverPreflight,
  DriverTakeoverPreflightUseCase,
} from '../DriverTakeoverPreflightUseCase.use-case.js';

const NOW = '2026-12-31T10:00:00.000Z';
const LATER = '2026-12-31T10:05:00.000Z';
const EARLIER = '2026-12-31T09:00:00.000Z';
const HOLDER = 'driver-example-1';

function build(
  options: {
    readonly lease?: ConductorDriverLeasePort['read'];
    readonly probe?: LegacyDriverProbePort['probe'];
    readonly countPendingRequests?: () => Promise<number>;
    readonly nowIso?: () => string;
  } = {},
): DriverTakeoverPreflightUseCase {
  return new DriverTakeoverPreflightUseCase({
    lease: { read: options.lease ?? (async () => null) },
    legacyProbe: {
      probe: options.probe ?? (async () => ({ outcome: 'ok', liveProcessCount: 0, lockHeld: false })),
    },
    countPendingRequests: options.countPendingRequests ?? (async () => 0),
    nowIso: options.nowIso ?? (() => NOW),
  });
}

describe('DriverTakeoverPreflightUseCase', () => {
  it('decides clear, lease-held, legacy-live, and unknown with fail-closed precedence', async () => {
    const clear = await build().execute();
    expect(clear).toEqual({
      verdict: 'clear',
      lease: { status: 'none', holderId: null, leaseUntilIso: null },
      legacy: { status: 'clear', liveProcessCount: 0, lockHeld: false },
      pendingRequests: 0,
    });

    const leaseHeld = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: LATER }),
    }).execute();
    expect(leaseHeld.verdict).toBe('lease-held');
    expect(leaseHeld.lease).toEqual({ status: 'held', holderId: HOLDER, leaseUntilIso: LATER });

    const leaseExpired = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER }),
    }).execute();
    expect(leaseExpired.verdict).toBe('clear');
    expect(leaseExpired.lease).toEqual({ status: 'expired', holderId: HOLDER, leaseUntilIso: EARLIER });

    const legacyLive = await build({
      probe: async () => ({ outcome: 'ok', liveProcessCount: 2, lockHeld: false }),
    }).execute();
    expect(legacyLive.verdict).toBe('legacy-live');
    expect(legacyLive.legacy).toEqual({ status: 'live', liveProcessCount: 2, lockHeld: false });

    const legacyLockHeld = await build({
      probe: async () => ({ outcome: 'ok', liveProcessCount: 0, lockHeld: true }),
    }).execute();
    expect(legacyLockHeld.verdict).toBe('legacy-live');
    expect(legacyLockHeld.legacy).toEqual({ status: 'live', liveProcessCount: 0, lockHeld: true });

    // An unknown fact outranks every good one: a good check never hides an
    // unreadable one.
    const unknownLease = await build({
      lease: async () => {
        throw new ConductorDriverLeaseUnreadableError();
      },
      probe: async () => ({ outcome: 'ok', liveProcessCount: 3, lockHeld: true }),
    }).execute();
    expect(unknownLease.verdict).toBe('unknown');

    const unknownProbe = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: LATER }),
      probe: async () => ({ outcome: 'unknown', reason: 'probe-failed' }),
    }).execute();
    expect(unknownProbe.verdict).toBe('unknown');

    const unknownBacklog = await build({
      countPendingRequests: async () => {
        throw new Error('backlog unreadable');
      },
    }).execute();
    expect(unknownBacklog.verdict).toBe('unknown');
    expect(unknownBacklog.pendingRequests).toBeNull();

    // The decision itself is pure and fails closed.
    const clearFacts = {
      lease: { status: 'none' as const, holderId: null, leaseUntilIso: null },
      legacyProbe: { outcome: 'ok' as const, liveProcessCount: 0, lockHeld: false },
      pendingRequests: 0,
    };
    expect(decideDriverTakeoverPreflight(clearFacts)).toBe('clear');
    expect(
      decideDriverTakeoverPreflight({
        ...clearFacts,
        lease: { status: 'held', holderId: HOLDER, leaseUntilIso: LATER },
      }),
    ).toBe('lease-held');
    expect(
      decideDriverTakeoverPreflight({
        ...clearFacts,
        legacyProbe: { outcome: 'ok', liveProcessCount: 1, lockHeld: false },
      }),
    ).toBe('legacy-live');
    expect(
      decideDriverTakeoverPreflight({
        ...clearFacts,
        lease: { status: 'unknown', holderId: null, leaseUntilIso: null },
      }),
    ).toBe('unknown');
    expect(
      decideDriverTakeoverPreflight({
        ...clearFacts,
        legacyProbe: { outcome: 'unknown', reason: 'probe-failed' },
      }),
    ).toBe('unknown');
    expect(decideDriverTakeoverPreflight({ ...clearFacts, pendingRequests: null })).toBe('unknown');
  });

  it('returns unknown when lease is unreadable, probe throws, or backlog reader fails', async () => {
    const unreadable = await build({
      lease: async () => {
        throw new ConductorDriverLeaseUnreadableError();
      },
    }).execute();
    expect(unreadable.verdict).toBe('unknown');
    expect(unreadable.lease).toEqual({ status: 'unknown', holderId: null, leaseUntilIso: null });

    const probeThrows = await build({
      probe: async () => {
        throw new Error('probe exploded');
      },
    }).execute();
    expect(probeThrows.verdict).toBe('unknown');
    expect(probeThrows.legacy).toEqual({ status: 'unknown', liveProcessCount: null, lockHeld: null });

    const backlogFails = await build({
      countPendingRequests: async () => {
        throw new Error('backlog exploded');
      },
    }).execute();
    expect(backlogFails.verdict).toBe('unknown');
    expect(backlogFails.pendingRequests).toBeNull();

    const negativeBacklog = await build({ countPendingRequests: async () => -1 }).execute();
    expect(negativeBacklog.verdict).toBe('unknown');
    expect(negativeBacklog.pendingRequests).toBeNull();

    const negativeCount = await build({
      probe: async () => ({ outcome: 'ok', liveProcessCount: -1, lockHeld: false }),
    }).execute();
    expect(negativeCount.verdict).toBe('unknown');
    expect(negativeCount.legacy).toEqual({ status: 'unknown', liveProcessCount: null, lockHeld: null });

    const unreadableNow = await build({ nowIso: () => 'not-a-time' }).execute();
    expect(unreadableNow.verdict).toBe('unknown');
    expect(unreadableNow.lease.status).toBe('unknown');
  });

  it('stays fail-closed when the lease is renewed or a legacy driver starts mid-preflight', async () => {
    let leaseReads = 0;
    const renewed = await build({
      lease: async () => {
        leaseReads += 1;
        if (leaseReads === 1) return { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER };
        return { version: 1, holderId: HOLDER, fence: 2, leaseUntilIso: LATER };
      },
    }).execute();
    expect(renewed.verdict).toBe('lease-held');
    expect(renewed.lease).toEqual({ status: 'held', holderId: HOLDER, leaseUntilIso: LATER });

    let probeReads = 0;
    const started = await build({
      probe: async () => {
        probeReads += 1;
        if (probeReads === 1) return { outcome: 'ok', liveProcessCount: 0, lockHeld: false };
        return { outcome: 'ok', liveProcessCount: 1, lockHeld: false };
      },
    }).execute();
    expect(started.verdict).toBe('legacy-live');
    expect(started.legacy).toEqual({ status: 'live', liveProcessCount: 1, lockHeld: false });
  });
});
