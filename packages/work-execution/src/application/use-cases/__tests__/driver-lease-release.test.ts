// CB51: a pass frees the driver lease it took on every exit path, fenced by its own holder.
import { describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { FileLockTimeoutError } from '../../../infrastructure/adapters/file-store.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ConductorDriverLeasePort } from '../../ports/out/ConductorDriverLeasePort.out-port.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:06:00.000Z';
const HOLDER = 'driver-example-1';
const HOLDER_2 = 'driver-example-2';

function build(options: {
  readonly driverLease?: ConductorDriverLeasePort;
  readonly list?: () => Promise<never>;
  readonly now?: () => string;
  readonly onDriverLeaseReleaseFailure?: (error: unknown) => void;
}) {
  const driverLease = new ConductorDriverLeaseAdapter();
  const repo = new LaneRunRepositoryAdapter();
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: options.driverLease ?? driverLease,
    runRepo: {
      list: options.list ?? (() => repo.list()),
      acquireLease: (runId, request) => repo.acquireLease(runId, request),
      renewLease: (runId, request) => repo.renewLease(runId, request),
      releaseLease: (runId, request) => repo.releaseLease(runId, request),
    },
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
    now: options.now ?? (() => NOW),
    ...(options.onDriverLeaseReleaseFailure === undefined
      ? {}
      : { onDriverLeaseReleaseFailure: options.onDriverLeaseReleaseFailure }),
  });
  return { driverLease, useCase };
}

const lockTimeout = (): FileLockTimeoutError => new FileLockTimeoutError('/state/lane-runs.json.lock', 123, 5000, 'live-holder');

describe('RunConductorPassUseCase driver lease release (CB51)', () => {
  it('releases the lease when the pass throws a FileLockTimeoutError, and surfaces that error', async () => {
    const error = lockTimeout();
    const { driverLease, useCase } = build({ list: async () => { throw error; } });
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(error);
    const lease = await driverLease.read();
    expect(lease).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: NOW });
    // Another driver may take it at once, not after the window.
    const taken = await driverLease.acquire({ holderId: HOLDER_2, observedFence: 1, leaseUntilIso: LATER, nowIso: NOW });
    expect(taken).toMatchObject({ outcome: 'ok' });
  });

  it('keeps the lease held after a successful pass, so a second driver is refused between passes', async () => {
    const { driverLease, useCase } = build({});
    expect(await useCase.runPass({ holderId: HOLDER, nowIso: NOW })).toMatchObject({ outcome: 'completed' });
    expect(await driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: '2026-10-27T10:05:00.000Z' });
    const SOON = '2026-10-27T10:02:00.000Z';
    const other = build({ driverLease, now: () => SOON });
    expect(await other.useCase.runPass({ holderId: HOLDER_2, nowIso: SOON })).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(await driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
  });

  it('keeps the lease held after a refused pass of another holder', async () => {
    const { driverLease, useCase } = build({});
    await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    const SOON = '2026-10-27T10:02:00.000Z';
    const other = build({ driverLease, now: () => SOON });
    await other.useCase.runPass({ holderId: HOLDER_2, nowIso: SOON });
    expect(await driverLease.read()).toMatchObject({ holderId: HOLDER });
  });

  it('reports a refused release (not only a thrown one) without masking the original error', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => ({ outcome: 'refused', reason: 'lease-moved' }),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const original = lockTimeout();
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, list: async () => { throw original; }, onDriverLeaseReleaseFailure: reported });
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(original);
    expect(reported).toHaveBeenCalledTimes(1);
    expect((reported.mock.calls[0]![0] as Error).message).toContain('lease-moved');
  });

  it('releaseLeases reports releaseFailed for a throwing driver release, once, without throwing', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => { throw new Error('release-io'); },
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, onDriverLeaseReleaseFailure: reported });
    await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    await expect(useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).resolves.toEqual({ released: 0, releaseFailed: true });
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it('releaseLeases reports releaseFailed for a refused driver release and a throwing read', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const refused: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => ({ outcome: 'refused', reason: 'lease-moved' }),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const first = build({ driverLease: refused });
    await first.useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    await expect(first.useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).resolves.toEqual({ released: 0, releaseFailed: true });
    const unreadable: ConductorDriverLeasePort = { ...refused, read: async () => { throw new Error('read-io'); } };
    const second = build({ driverLease: unreadable });
    await expect(second.useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).resolves.toEqual({ released: 0, releaseFailed: true });
  });

  it('releaseLeases reports releaseFailed false after a clean release', async () => {
    const { useCase } = build({});
    await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    await expect(useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).resolves.toEqual({ released: 1, releaseFailed: false });
  });

  it('releases only after a bounded step that outran its deadline has settled', async () => {
    const events: string[] = [];
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async (request) => { events.push('release'); return real.release(request); },
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const original = lockTimeout();
    let calls = 0;
    const { useCase } = build({
      driverLease: wrapped,
      // First list (start of pass) works; the straggler is started by a prior pass; here the pass
      // starts a step that outlives its 5 ms deadline and then the pass throws.
      list: async () => { throw original; },
    });
    // Seed a straggler directly: a step that outran its deadline and settles later.
    const internal = useCase as unknown as { trackStep: (p: Promise<unknown>) => Promise<unknown> };
    internal.trackStep(new Promise((resolve) => setTimeout(() => { events.push('step-settled'); calls += 1; resolve(undefined); }, 30)));
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(original);
    expect(calls).toBe(1);
    expect(events).toEqual(['step-settled', 'release']);
  });

  it('does not free a lease another holder took over (fenced release)', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: (request) => real.release(request),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const { useCase } = build({
      driverLease: wrapped,
      list: async () => {
        // The window lapses mid-pass and a second driver takes the lease.
        const current = await real.read();
        const taken = await real.acquire({ holderId: HOLDER_2, observedFence: current?.fence ?? 0, leaseUntilIso: '2026-10-27T10:11:00.000Z', nowIso: LATER });
        expect(taken).toMatchObject({ outcome: 'ok' });
        throw lockTimeout();
      },
    });
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(await real.read()).toMatchObject({ holderId: HOLDER_2, fence: 2, leaseUntilIso: '2026-10-27T10:11:00.000Z' });
  });

  it('reports a release failure without replacing the original error', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const releaseError = new Error('release failed');
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => { throw releaseError; },
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const original = lockTimeout();
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, list: async () => { throw original; }, onDriverLeaseReleaseFailure: reported });
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(original);
    expect(reported).toHaveBeenCalledExactlyOnceWith(releaseError);
  });

  it('shutdown release still frees the driver lease when listing the runs throws', async () => {
    const failing = build({ list: async () => { throw lockTimeout(); } });
    await failing.driverLease.acquire({ holderId: HOLDER, observedFence: 0, leaseUntilIso: LATER, nowIso: NOW });
    await expect(failing.useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(await failing.driverLease.read()).toMatchObject({ holderId: HOLDER, leaseUntilIso: NOW });
  });

  it('shutdown release keeps the original error when the driver lease read also throws, and reports the second', async () => {
    const original = lockTimeout();
    const readError = new Error('read failed');
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: async () => { throw readError; },
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: (request) => real.release(request),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, list: async () => { throw original; }, onDriverLeaseReleaseFailure: reported });
    await expect(useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(original);
    expect(reported).toHaveBeenCalledExactlyOnceWith(readError);
  });

  it('shutdown release reports a driver lease read failure without throwing when nothing else failed', async () => {
    const readError = new Error('read failed');
    const real = new ConductorDriverLeaseAdapter();
    const wrapped: ConductorDriverLeasePort = {
      read: async () => { throw readError; },
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: (request) => real.release(request),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, onDriverLeaseReleaseFailure: reported });
    expect(await useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).toEqual({ released: 0, releaseFailed: true });
    expect(reported).toHaveBeenCalledExactlyOnceWith(readError);
  });

  it('a pass error is surfaced and a driver release throw is reported when the pass is followed by the shutdown release', async () => {
    const real = new ConductorDriverLeaseAdapter();
    const releaseError = new Error('release failed');
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => { throw releaseError; },
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const original = lockTimeout();
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, list: async () => { throw original; }, onDriverLeaseReleaseFailure: reported });
    await expect(useCase.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(original);
    expect(reported).toHaveBeenCalledWith(releaseError);
  });

  it('shutdown release reports a refused driver lease release even when nothing else failed', async () => {
    const real = new ConductorDriverLeaseAdapter();
    await real.acquire({ holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW });
    const wrapped: ConductorDriverLeasePort = {
      read: () => real.read(),
      acquire: (request) => real.acquire(request),
      renew: (request) => real.renew(request),
      release: async () => ({ outcome: 'refused', reason: 'lease-moved' }),
      check: (request) => real.check(request),
      verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    };
    const reported = vi.fn();
    const { useCase } = build({ driverLease: wrapped, onDriverLeaseReleaseFailure: reported });
    expect(await useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW })).toEqual({ released: 0, releaseFailed: true });
    expect(reported).toHaveBeenCalledTimes(1);
    expect((reported.mock.calls[0]![0] as Error).message).toContain('lease-moved');
  });

  it('a refused pass awaits a preflight that outran its deadline before any lease is released', async () => {
    const events: string[] = [];
    const real = new ConductorDriverLeaseAdapter();
    const repo = new LaneRunRepositoryAdapter();
    const created = LaneRun.create({
      version: 1, runId: 'run-01JB0000000000000000000000', workOrderId: 'wo-example-1', tier: 2,
      seatPlanRef: 'a'.repeat(64), cursors: { 'first-pass': 0, fix: null, review: null }, round: 0,
      attemptIds: ['attempt-example-1'], prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
      runPolicyRevision: 'policy-example-1', schemaVersion: 1,
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    await repo.create(created.value.toRecord());
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: real,
      runRepo: {
        list: () => repo.list(),
        acquireLease: (runId, request) => repo.acquireLease(runId, request),
        renewLease: (runId, request) => repo.renewLease(runId, request),
        releaseLease: async (runId, request) => { events.push('release'); return repo.releaseLease(runId, request); },
      },
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      halt: new ConductorHaltAdapter(),
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      // The step outlives its 5 ms deadline; meanwhile another driver takes the lease, so the
      // pass is refused at its first step.
      advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
      now: () => NOW,
      releaseHeldDeadlineMs: 5,
      preflightRunnerPairs: async () => {
        const current = await real.read();
        await real.acquire({ holderId: HOLDER_2, observedFence: current?.fence ?? 0, leaseUntilIso: '2026-10-27T10:11:00.000Z', nowIso: LATER });
        await new Promise((resolve) => setTimeout(resolve, 60));
        events.push('step-settled');
      },
    });
    const result = await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(events).toEqual(['step-settled']);
    await useCase.releaseLeases({ holderId: HOLDER, nowIso: NOW });
    expect(events).toEqual(['step-settled', 'release']);
  });
});
