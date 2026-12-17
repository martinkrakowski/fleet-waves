// C2: the conductor pass runs the approved work-order expiry on a non-halted pass and is never held by it.
import { describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const NOW_ISO = '2026-12-01T12:00:00.000Z';

type Release = (nowIso: string) => Promise<unknown>;

async function pass(
  expireApprovedWorkOrders: Release | undefined,
  options: { readonly halted?: boolean } = {},
) {
  const halt = new ConductorHaltAdapter();
  if (options.halted === true) {
    await halt.set({ halted: true, nowIso: NOW_ISO });
  }
  return new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: new LaneRunRepositoryAdapter(),
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }) },
    now: () => NOW_ISO,
    ...(expireApprovedWorkOrders === undefined ? {} : { expireApprovedWorkOrders }),
  }).runPass({ holderId: 'driver-example-1', nowIso: NOW_ISO });
}

describe('RunConductorPassUseCase approved work-order expiry (C2)', () => {
  it('runs on a non-halted pass, not on a halted one', async () => {
    const expire = vi.fn(async (_nowIso: string) => ({ outcome: 'completed' }));
    expect(await pass(expire)).toMatchObject({ outcome: 'completed' });
    expect(expire).toHaveBeenCalledTimes(1);
    const halted = vi.fn(async (_nowIso: string) => undefined);
    expect(await pass(halted, { halted: true })).toMatchObject({ halted: true });
    expect(halted).not.toHaveBeenCalled();
  });

  it('a throwing expiry never fails the pass', async () => {
    const expire = vi.fn(async (_nowIso: string): Promise<unknown> => {
      throw new Error('store unreadable');
    });
    expect(await pass(expire)).toMatchObject({ outcome: 'completed' });
  });
});
