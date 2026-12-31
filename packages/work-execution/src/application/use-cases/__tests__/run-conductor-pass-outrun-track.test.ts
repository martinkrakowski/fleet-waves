// The pass keeps its leases while work the runner preflight handed over is still running. The clock is faked:
// no test waits for real time.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { RunConductorPassUseCase, type RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const HOLDER = 'driver-example-1';
const RUN = 'run-01JB0000000000000000000000';
const PASS = { holderId: HOLDER, nowIso: NOW };
/** How long a pass waits for the preflight itself, and how long a release waits for tracked work. */
const STEP_DEADLINE_MS = 1_000;
const SETTLE_BOUND_MS = 30_000;

type Preflight = NonNullable<RunConductorPassDependencies['preflightRunnerPairs']>;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function fixture(preflightRunnerPairs: Preflight, deps: Partial<RunConductorPassDependencies> = {}) {
  const driverLease = new ConductorDriverLeaseAdapter();
  const runRepo = new LaneRunRepositoryAdapter();
  const created = LaneRun.create({
    version: 1, runId: RUN, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
    runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  await runRepo.create(created.value.toRecord());
  const releases = [vi.spyOn(driverLease, 'release'), vi.spyOn(runRepo, 'releaseLease')];
  const onDriverLeaseReleaseFailure = vi.fn();
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease,
    runRepo,
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
    now: () => NOW,
    releaseHeldDeadlineMs: STEP_DEADLINE_MS,
    onDriverLeaseReleaseFailure,
    preflightRunnerPairs,
    ...deps,
  });
  const releaseCalls = () => releases.reduce((sum, release) => sum + release.mock.calls.length, 0);
  return { useCase, releaseCalls, onDriverLeaseReleaseFailure };
}

/** Whether the promise has settled, read without waiting for it. */
function watch(promise: Promise<unknown>): () => boolean {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  return () => settled;
}

describe('RunConductorPassUseCase work tracked by the runner preflight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits for a promise tracked by preflightRunnerPairs before releasing pass leases', async () => {
    const work = gate();
    const fx = await fixture(async (_nowIso, track) => track?.(work.promise));
    expect(await fx.useCase.runPass(PASS)).toMatchObject({ outcome: 'completed' });

    const release = fx.useCase.releaseLeases(PASS);
    const isReleased = watch(release);
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS - 1);
    expect(isReleased()).toBe(false);
    expect(fx.releaseCalls()).toBe(0);

    work.open();
    expect(await release).toEqual({ released: 2, releaseFailed: false });
    expect(fx.releaseCalls()).toBe(2);
    expect(fx.onDriverLeaseReleaseFailure).not.toHaveBeenCalled();
  });

  it('refuses to release leases when a promise tracked by preflightRunnerPairs outlasts the settle bound', async () => {
    const work = gate();
    const preflight: Preflight = async (_nowIso, track) => track?.(work.promise);
    const fx = await fixture(preflight);
    await fx.useCase.runPass(PASS);
    const release = fx.useCase.releaseLeases(PASS);
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS);
    expect(await release).toEqual({ released: 0, releaseFailed: true });
    expect(fx.releaseCalls()).toBe(0);
    expect(fx.onDriverLeaseReleaseFailure).toHaveBeenCalledTimes(1);

    // A pass that throws leaves its lease the same way, and still rejects with its own error.
    const error = new Error('example step failure');
    const failing = await fixture(preflight, { advance: { advanceLaneRun: () => Promise.reject(error) } });
    const rejected = expect(failing.useCase.runPass(PASS)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS);
    await rejected;
    expect(failing.releaseCalls()).toBe(0);
    expect(failing.onDriverLeaseReleaseFailure).toHaveBeenCalledTimes(1);
  });

  it('drains a tracked promise added while lease settlement is already awaiting an outrun preflight', async () => {
    const preflight = gate();
    const late = gate();
    const fx = await fixture(async (_nowIso, track) => {
      await preflight.promise;
      track?.(late.promise);
    });
    const pass = fx.useCase.runPass(PASS);
    await vi.advanceTimersByTimeAsync(STEP_DEADLINE_MS);
    expect(await pass).toMatchObject({ outcome: 'completed' });

    const release = fx.useCase.releaseLeases(PASS);
    const isReleased = watch(release);
    preflight.open();
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS - 1);
    expect(isReleased()).toBe(false);
    expect(fx.releaseCalls()).toBe(0);

    late.open();
    expect(await release).toEqual({ released: 2, releaseFailed: false });
  });

  it('handles a rejected tracked promise without an unhandled rejection and still releases leases', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => void process.off('unhandledRejection', unhandled));
    const fx = await fixture(async (_nowIso, track) => track?.(Promise.reject(new Error('example failure'))));
    expect(await fx.useCase.runPass(PASS)).toMatchObject({ outcome: 'completed' });
    expect(await fx.useCase.releaseLeases(PASS)).toEqual({ released: 2, releaseFailed: false });
    vi.useRealTimers();
    // Node reports an unhandled rejection after the microtasks, before the next immediate.
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  });
});
