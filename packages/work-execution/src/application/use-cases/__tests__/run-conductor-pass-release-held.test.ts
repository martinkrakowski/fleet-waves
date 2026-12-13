// HLD1b3: the conductor pass runs the held work-order release and is never held by it.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter, resetRunJournalReadCache } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const NOW_ISO = '2026-12-01T12:00:00.000Z';

type Release = (nowIso: string) => Promise<unknown>;

async function pass(
  releaseHeldWorkOrders: Release | undefined,
  options: { readonly deadlineMs?: number; readonly halted?: boolean } = {},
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
    ...(releaseHeldWorkOrders === undefined ? {} : { releaseHeldWorkOrders }),
    ...(options.deadlineMs === undefined ? {} : { releaseHeldDeadlineMs: options.deadlineMs }),
  }).runPass({ holderId: 'driver-example-1', nowIso: NOW_ISO });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RunConductorPassUseCase held work-order release (HLD1b3)', () => {
  it('invokes releaseHeldWorkOrders on a non-halted pass', async () => {
    const release = vi.fn(async (_nowIso: string) => ({ outcome: 'released' }));
    expect(await pass(release)).toMatchObject({ outcome: 'completed' });
    expect(release).toHaveBeenCalledTimes(1);
    const arg = release.mock.calls[0]?.[0];
    expect(typeof arg).toBe('string');
    expect(arg?.length).toBeGreaterThan(0);
  });

  it('does not release held work orders on a halted pass', async () => {
    const release = vi.fn(async (_nowIso: string) => undefined);
    expect(await pass(release, { halted: true })).toMatchObject({ outcome: 'completed', halted: true });
    expect(release).not.toHaveBeenCalled();
  });

  it('does not call releaseHeldWorkOrders when the dependency is absent', async () => {
    expect(await pass(undefined)).toMatchObject({ outcome: 'completed' });
  });

  describe('pass completes when releaseHeldWorkOrders times out or throws', () => {
    it('throws synchronously', async () => {
      const release = vi.fn((_nowIso: string): Promise<unknown> => {
        throw new Error('sync failure');
      });
      expect(await pass(release)).toMatchObject({ outcome: 'completed' });
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('returns a rejected promise', async () => {
      const release = vi.fn(async (_nowIso: string): Promise<unknown> => {
        throw new Error('async failure');
      });
      expect(await pass(release)).toMatchObject({ outcome: 'completed' });
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('never resolves, abandoned at the deadline with no timer left', async () => {
      vi.useFakeTimers();
      const never = vi.fn((_nowIso: string) => new Promise<never>(() => undefined));
      const result = pass(never, { deadlineMs: 20 });
      await vi.advanceTimersByTimeAsync(25);
      expect(await result).toMatchObject({ outcome: 'completed' });
      expect(never).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('resolves to a non-object value', async () => {
      vi.useFakeTimers();
      const release = vi.fn(async (_nowIso: string) => 'unreadable');
      expect(await pass(release)).toMatchObject({ outcome: 'completed' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the timer after a prompt answer', async () => {
      vi.useFakeTimers();
      expect(await pass(async () => ({ outcome: 'unreadable' }))).toMatchObject({ outcome: 'completed' });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -5])(
    'falls back to the default deadline when releaseHeldDeadlineMs is invalid (%s)',
    async (deadlineMs) => {
      vi.useFakeTimers();
      const never = vi.fn((_nowIso: string) => new Promise<never>(() => undefined));
      let done = false;
      const result = pass(never, { deadlineMs }).then((value) => {
        done = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toMatchObject({ outcome: 'completed' });
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

// STATUSCOST1b: no retained run-journal parse outlives a test that writes the file directly.
afterEach(() => {
  resetRunJournalReadCache();
});
