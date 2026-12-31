import { describe, expect, it } from 'vitest';

import type { ConductorDriverLeaseRecord } from '../../../domain/lane-run-lease.js';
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

/** A lease reader that answers one record whatever it is, well formed or not. */
function leaseOf(record: unknown): ConductorDriverLeasePort['read'] {
  return async () => record as ConductorDriverLeaseRecord | null;
}

describe('DriverTakeoverPreflightUseCase', () => {
  it('decides clear, lease-held, legacy-live, and unknown with fail-closed precedence', async () => {
    const clear = await build().execute();
    expect(clear).toEqual({
      verdict: 'clear',
      lease: { status: 'none', holderId: null, leaseUntilIso: null, fence: 0 },
      legacy: { status: 'clear', liveProcessCount: 0, lockHeld: false },
      pendingRequests: 0,
    });

    const leaseHeld = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: LATER }),
    }).execute();
    expect(leaseHeld.verdict).toBe('lease-held');
    expect(leaseHeld.lease).toEqual({
      status: 'held',
      holderId: HOLDER,
      leaseUntilIso: LATER,
      fence: 1,
    });

    const leaseExpired = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER }),
    }).execute();
    expect(leaseExpired.verdict).toBe('clear');
    expect(leaseExpired.lease).toEqual({
      status: 'expired',
      holderId: HOLDER,
      leaseUntilIso: EARLIER,
      fence: 1,
    });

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
      lease: { status: 'none' as const, holderId: null, leaseUntilIso: null, fence: 0 },
      legacyProbe: { outcome: 'ok' as const, liveProcessCount: 0, lockHeld: false },
      pendingRequests: 0,
    };
    expect(decideDriverTakeoverPreflight(clearFacts)).toBe('clear');
    expect(
      decideDriverTakeoverPreflight({
        ...clearFacts,
        lease: { status: 'held', holderId: HOLDER, leaseUntilIso: LATER, fence: 1 },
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
        lease: { status: 'unknown', holderId: null, leaseUntilIso: null, fence: null },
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
    expect(unreadable.lease).toEqual({
      status: 'unknown',
      holderId: null,
      leaseUntilIso: null,
      fence: null,
    });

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

  it('reads a lease record that is not exactly the domain record as unknown', async () => {
    // The lease record has exactly four keys: version, holderId, fence and
    // leaseUntilIso. A record that misses one, carries an extra or reserved
    // key, has a wrong type or an unparsable time is unknown, never an
    // expired lease that would leave a clear verdict behind.
    const malformed: readonly unknown[] = [
      { holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER },
      { version: 1, holderId: HOLDER, leaseUntilIso: EARLIER },
      { version: 1, fence: 1, leaseUntilIso: EARLIER },
      { version: 2, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER },
      { version: 1, holderId: HOLDER, fence: '1', leaseUntilIso: EARLIER },
      { version: 1, holderId: HOLDER, fence: 0, leaseUntilIso: EARLIER },
      { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: 'not-a-time' },
      { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER, extra: 'field' },
      { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER, constructor: 'field' },
      JSON.parse(
        '{"version":1,"holderId":"driver-example-1","fence":1,"leaseUntilIso":"2026-12-31T09:00:00.000Z","__proto__":{"polluted":true}}',
      ),
      [],
      'not-a-record',
      42,
    ];

    for (const record of malformed) {
      const result = await build({ lease: leaseOf(record) }).execute();
      expect(result.verdict).toBe('unknown');
      expect(result.lease).toEqual({
        status: 'unknown',
        holderId: null,
        leaseUntilIso: null,
        fence: null,
      });
    }

    // The well formed record is read: a lapsed lease is free, and the fence
    // it carries is the one a takeover claim is a CAS on.
    const lapsed = await build({
      lease: leaseOf({ version: 1, holderId: HOLDER, fence: 7, leaseUntilIso: EARLIER }),
    }).execute();
    expect(lapsed.verdict).toBe('clear');
    expect(lapsed.lease).toEqual({
      status: 'expired',
      holderId: HOLDER,
      leaseUntilIso: EARLIER,
      fence: 7,
    });
  });

  it('ties the verdict to a stable state and reports the observed fence', async () => {
    // A lease that appears between the two readings moved while the
    // preflight ran: the state was not stable, so the verdict is unknown and
    // never clear.
    let leaseReads = 0;
    const appeared = await build({
      lease: async () => {
        leaseReads += 1;
        if (leaseReads === 1) return null;
        return { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER };
      },
    }).execute();
    expect(appeared.verdict).toBe('unknown');
    expect(appeared.lease.status).toBe('unknown');

    // The same lease read twice is a stable state: a lapsed lease is free.
    const stable = await build({
      lease: async () => ({ version: 1, holderId: HOLDER, fence: 3, leaseUntilIso: EARLIER }),
    }).execute();
    expect(stable.verdict).toBe('clear');
    expect(stable.lease.fence).toBe(3);

    // A lease that moved between the two readings (a renewal, a new holder)
    // is unknown too, never free.
    let movedReads = 0;
    const moved = await build({
      lease: async () => {
        movedReads += 1;
        if (movedReads === 1) return { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: EARLIER };
        return { version: 1, holderId: HOLDER, fence: 2, leaseUntilIso: EARLIER };
      },
    }).execute();
    expect(moved.verdict).toBe('unknown');
    expect(moved.lease.status).toBe('unknown');

    // A driver that starts while the last probe runs takes the driver lease,
    // and the lease read that follows the probe sees it: the verdict is
    // lease-held, never clear.
    let probeCalls = 0;
    let started = false;
    const startedDuringProbe = await build({
      probe: async () => {
        probeCalls += 1;
        if (probeCalls === 2) started = true;
        return { outcome: 'ok', liveProcessCount: 0, lockHeld: false };
      },
      lease: async () =>
        started ? { version: 1, holderId: HOLDER, fence: 1, leaseUntilIso: LATER } : null,
    }).execute();
    expect(startedDuringProbe.verdict).toBe('lease-held');
    expect(startedDuringProbe.lease).toEqual({
      status: 'held',
      holderId: HOLDER,
      leaseUntilIso: LATER,
      fence: 1,
    });

    // No lease was ever taken: the fence a takeover claim is a CAS on is 0.
    const none = await build().execute();
    expect(none.verdict).toBe('clear');
    expect(none.lease.fence).toBe(0);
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
    expect(renewed.lease).toEqual({
      status: 'held',
      holderId: HOLDER,
      leaseUntilIso: LATER,
      fence: 2,
    });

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
