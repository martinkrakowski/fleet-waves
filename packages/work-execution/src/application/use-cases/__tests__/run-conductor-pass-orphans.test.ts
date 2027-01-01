// H21: the conductor pass calls the orphan reconciliation and is never held by it.
import { describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ReconcileOrphanPullRequestsPort } from '../../ports/in/ReconcileOrphanPullRequestsPort.in-port.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

function pass(orphanPullRequests: ReconcileOrphanPullRequestsPort | undefined, orphanReconcileDeadlineMs?: number) {
  const nowIso = '2026-12-01T12:00:00.000Z';
  return new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: new LaneRunRepositoryAdapter(),
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }) },
    now: () => nowIso,
    ...(orphanPullRequests === undefined ? {} : { orphanPullRequests }),
    ...(orphanReconcileDeadlineMs === undefined ? {} : { orphanReconcileDeadlineMs }),
  }).runPass({ holderId: 'driver-example-1', nowIso });
}

describe('RunConductorPassUseCase orphan pull requests (H21)', () => {
  it('runs the reconciliation once per completed pass', async () => {
    const reconcile = vi.fn(async () => ({ outcome: 'skipped', reason: 'not-due' }) as const);
    expect(await pass({ reconcileOrphanPullRequests: reconcile })).toMatchObject({ outcome: 'completed' });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('a throwing reconciliation never fails the pass', async () => {
    const reconcile = vi.fn(async () => {
      throw new Error('forge down');
    });
    expect(await pass({ reconcileOrphanPullRequests: reconcile })).toMatchObject({ outcome: 'completed' });
  });

  it('a reconciliation that never answers is abandoned at the deadline, so the pass is not blocked', async () => {
    const never = vi.fn(() => new Promise<never>(() => undefined));
    vi.useFakeTimers();
    try {
      let settled = false;
      const passing = pass({ reconcileOrphanPullRequests: never }, 20).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(19);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(await passing).toMatchObject({ outcome: 'completed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a no-op when the port is not wired', async () => {
    expect(await pass(undefined)).toMatchObject({ outcome: 'completed' });
  });
});
