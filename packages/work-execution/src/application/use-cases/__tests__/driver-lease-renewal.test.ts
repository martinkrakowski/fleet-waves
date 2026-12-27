// The driver lease is renewed on a timer while a step of the pass runs. The clock and the timers are
// injected; no test waits for real time.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ConductorDriverLeasePort } from '../../ports/out/ConductorDriverLeasePort.out-port.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';
import type { RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

const START_MS = Date.parse('2026-10-27T10:00:00.000Z');
const HOLDER = 'driver-example-1';
const HOLDER_2 = 'driver-example-2';
const RUN_1 = 'run-01JB0000000000000000000000';
const RUN_2 = 'run-01JB0000000000000000000001';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DONE: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission' };

/** Let every settled promise run its continuations; no real time is waited for. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One injected clock with its timers: `advance` moves the clock and fires what is due, in order. */
class FakeTime {
  private ms = START_MS;
  private nextId = 1;
  private readonly timers = new Map<number, { readonly atMs: number; readonly run: () => void }>();

  readonly nowIso = (): string => new Date(this.ms).toISOString();
  readonly setTimer = (run: () => void, delayMs: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { atMs: this.ms + delayMs, run });
    return id;
  };
  readonly clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  armed(): number {
    return this.timers.size;
  }

  /** Move the clock without firing a timer, as when the process was suspended. */
  jump(ms: number): void {
    this.ms += ms;
  }

  async advance(ms: number): Promise<void> {
    const endMs = this.ms + ms;
    await settle();
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.atMs <= endMs).sort((a, b) => a[1].atMs - b[1].atMs)[0];
      if (due === undefined) {
        break;
      }
      this.timers.delete(due[0]);
      this.ms = Math.max(this.ms, due[1].atMs);
      due[1].run();
      await settle();
    }
    this.ms = endMs;
    await settle();
  }
}

function gate<T>() {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

/** A lease port over the real store, with single calls replaced. */
function portOver(real: ConductorDriverLeaseAdapter, replaced: Partial<ConductorDriverLeasePort>): ConductorDriverLeasePort {
  return {
    read: () => real.read(),
    acquire: (request) => real.acquire(request),
    renew: (request) => real.renew(request),
    release: (request) => real.release(request),
    check: (request) => real.check(request),
    verifyFence: (token, nowIso) => real.verifyFence(token, nowIso),
    ...replaced,
  };
}

async function fixture(options: {
  readonly runIds: readonly string[];
  readonly advance: (runId: string) => Promise<AdvanceLaneRunResult>;
  readonly port?: (real: ConductorDriverLeaseAdapter) => Partial<ConductorDriverLeasePort>;
  readonly deps?: Partial<RunConductorPassDependencies>;
}) {
  const time = new FakeTime();
  const lease = new ConductorDriverLeaseAdapter();
  const repo = new LaneRunRepositoryAdapter();
  for (const runId of options.runIds) {
    const created = LaneRun.create({
      version: 1, runId, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'],
      prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
      runPolicyRevision: 'policy-example-1', schemaVersion: 1,
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    await repo.create(created.value.toRecord());
  }
  const started: string[] = [];
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: portOver(lease, options.port?.(lease) ?? {}),
    runRepo: repo,
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: {
      advanceLaneRun: (request) => {
        started.push(request.runId);
        return options.advance(request.runId);
      },
    },
    now: time.nowIso,
    leaseTimers: { setTimer: time.setTimer, clearTimer: time.clearTimer },
    ...options.deps,
  });
  const run = () => useCase.runPass({ holderId: HOLDER, nowIso: time.nowIso() });
  /** Whether another driver would be refused the lease right now. */
  const isLive = async (): Promise<boolean> => Date.parse((await lease.read())!.leaseUntilIso) > Date.parse(time.nowIso());
  /** Another driver takes the lapsed or released lease at its current fence. */
  const takeOver = async () =>
    lease.acquire({
      holderId: HOLDER_2,
      observedFence: (await lease.read())!.fence,
      leaseUntilIso: new Date(Date.parse(time.nowIso()) + 5 * MINUTE).toISOString(),
      nowIso: time.nowIso(),
    });
  return { time, lease, started, useCase, run, isLive, takeOver };
}

/** Replace the stored lease by another holder's, whatever its expiry (a take-over the driver slept through). */
async function replaceHolder(lease: ConductorDriverLeaseAdapter, nowIso: string): Promise<void> {
  const current = (await lease.read())!;
  await lease.release({ holderId: current.holderId, fence: current.fence, nowIso });
  const taken = await lease.acquire({
    holderId: HOLDER_2,
    observedFence: current.fence,
    leaseUntilIso: new Date(Date.parse(nowIso) + 5 * MINUTE).toISOString(),
    nowIso,
  });
  expect(taken.outcome).toBe('ok');
}

describe('RunConductorPassUseCase driver lease renewal while a step runs', () => {
  it('keeps the lease live, at the same fence, through a step of nine minutes', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const fx = await fixture({ runIds: [RUN_1], advance: () => step.promise });
    const pass = fx.run();
    for (let minute = 1; minute <= 9; minute += 1) {
      await fx.time.advance(MINUTE);
      expect(await fx.isLive()).toBe(true);
      expect((await fx.takeOver()).outcome).toBe('refused');
    }
    expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: '2026-10-27T10:14:00.000Z' });
    step.open(DONE);
    expect(await pass).toMatchObject({ outcome: 'completed' });
  });

  it('stops renewing when the pass completes', async () => {
    const fx = await fixture({ runIds: [RUN_1], advance: async () => DONE });
    expect(await fx.run()).toMatchObject({ outcome: 'completed' });
    expect(fx.time.armed()).toBe(0);
    await fx.time.advance(6 * MINUTE);
    expect(await fx.isLive()).toBe(false);
  });

  it('stops renewing when the pass throws, and leaves the lease released', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const fx = await fixture({ runIds: [RUN_1], advance: () => step.promise });
    const pass = fx.run();
    await fx.time.advance(2 * MINUTE);
    const error = new Error('step failed');
    step.fail(error);
    await expect(pass).rejects.toBe(error);
    expect(fx.time.armed()).toBe(0);
    expect(await fx.isLive()).toBe(false);
    expect((await fx.takeOver()).outcome).toBe('ok');
  });

  it('settles a renewal still in flight before a failed pass releases the lease', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    const events: string[] = [];
    const fx = await fixture({
      runIds: [RUN_1],
      advance: () => step.promise,
      port: (real) => ({
        renew: async (request) => {
          if (events.push('renew') > 1) {
            await answer.promise;
          }
          const result = await real.renew(request);
          events.push('renewed');
          return result;
        },
        release: (request) => {
          events.push('release');
          return real.release(request);
        },
      }),
    });
    const pass = fx.run();
    const failed = expect(pass).rejects.toThrow('step failed');
    await fx.time.advance(MINUTE);
    step.fail(new Error('step failed'));
    await settle();
    expect(events).not.toContain('release');
    answer.open();
    await failed;
    expect(events).toEqual(['renew', 'renewed', 'renew', 'renewed', 'release']);
    expect(await fx.isLive()).toBe(false);
  });

  it('starts no further step and leaves the lease alone when another driver holds it', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const fx = await fixture({ runIds: [RUN_1, RUN_2], advance: () => step.promise });
    const pass = fx.run();
    await fx.time.advance(30 * SECOND);
    await replaceHolder(fx.lease, fx.time.nowIso());
    const taken = await fx.lease.read();
    await fx.time.advance(30 * SECOND);
    expect(fx.time.armed()).toBe(0);
    // The other driver's lease lapses before the step ends: it is still not taken back.
    await fx.time.advance(6 * MINUTE);
    step.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(fx.started).toEqual([RUN_1]);
    expect(await fx.lease.read()).toEqual(taken);
  });

  it('starts no further step once a renewal is refused, although the lease has not expired', async () => {
    const step = gate<AdvanceLaneRunResult>();
    let refusing = false;
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: () => step.promise,
      port: (real) => ({
        renew: async (request) => (refusing ? { outcome: 'refused', reason: 'lease-moved' } : real.renew(request)),
      }),
    });
    const pass = fx.run();
    await settle();
    refusing = true;
    await fx.time.advance(MINUTE);
    refusing = false;
    expect(await fx.isLive()).toBe(true);
    expect(fx.time.armed()).toBe(0);
    step.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
    expect(fx.started).toEqual([RUN_1]);
  });

  it.each(['read', 'renew'] as const)('goes on after one failed %s: the next tick renews and the pass completes', async (call) => {
    const step = gate<AdvanceLaneRunResult>();
    let failing = false;
    const fail = async () => { throw new Error('store failed'); };
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: (runId) => (runId === RUN_1 ? step.promise : Promise.resolve(DONE)),
      port: (real) => ({
        read: () => (failing && call === 'read' ? fail() : real.read()),
        renew: (request) => (failing && call === 'renew' ? fail() : real.renew(request)),
      }),
    });
    const pass = fx.run();
    // Past the expiry the pass started with: what counts is the expiry the last renewal confirmed.
    await fx.time.advance(6 * MINUTE);
    failing = true;
    await fx.time.advance(MINUTE);
    failing = false;
    await fx.time.advance(2 * MINUTE);
    expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: '2026-10-27T10:14:00.000Z' });
    step.open(DONE);
    expect(await pass).toMatchObject({ outcome: 'completed' });
    expect(fx.started).toEqual([RUN_1, RUN_2]);
  });

  it.each(['read', 'renew'] as const)('counts a %s that fails until the confirmed expiry as a lost lease, without an unhandled rejection', async (call) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const step = gate<AdvanceLaneRunResult>();
      let failing = false;
      const fail = async () => { throw new Error('store failed'); };
      const fx = await fixture({
        runIds: [RUN_1, RUN_2],
        advance: () => step.promise,
        port: (real) => ({
          read: () => (failing && call === 'read' ? fail() : real.read()),
          renew: (request) => (failing && call === 'renew' ? fail() : real.renew(request)),
        }),
      });
      const pass = fx.run();
      await settle();
      failing = true;
      await fx.time.advance(4 * MINUTE);
      expect(fx.time.armed()).toBe(1);
      await fx.time.advance(MINUTE);
      expect(fx.time.armed()).toBe(0);
      failing = false;
      step.open(DONE);
      expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
      expect(fx.started).toEqual([RUN_1]);
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
  });

  it('sends no second renewal beside one that takes minutes, and goes on once it is answered', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let hang = false;
    let calls = 0;
    const fx = await fixture({
      runIds: [RUN_1],
      advance: () => step.promise,
      port: (real) => ({
        renew: async (request) => {
          calls += 1;
          if (hang) {
            await answer.promise;
          }
          return real.renew(request);
        },
      }),
    });
    const pass = fx.run();
    await settle();
    hang = true;
    calls = 0;
    await fx.time.advance(4 * MINUTE);
    expect(calls).toBe(1);
    hang = false;
    answer.open();
    await fx.time.advance(MINUTE);
    expect(calls).toBe(2);
    expect(await fx.lease.read()).toMatchObject({ fence: 1, leaseUntilIso: '2026-10-27T10:10:00.000Z' });
    step.open(DONE);
    expect(await pass).toMatchObject({ outcome: 'completed' });
  });

  it('leaves the lease of another driver as it is when a renewal reaches the file store late', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'driver-lease-'));
    try {
      const store = new ConductorDriverLeaseAdapter({ stateDir });
      const at = (ms: number) => new Date(START_MS + ms).toISOString();
      await store.acquire({ holderId: HOLDER, observedFence: 0, leaseUntilIso: at(5 * MINUTE), nowIso: at(0) });
      const late = { holderId: HOLDER, fence: 1, leaseUntilIso: at(6 * MINUTE), nowIso: at(MINUTE) };
      const taken = await store.acquire({ holderId: HOLDER_2, observedFence: 1, leaseUntilIso: at(11 * MINUTE), nowIso: at(6 * MINUTE) });
      expect(taken.outcome).toBe('ok');
      const file = join(stateDir, 'conductor-driver-lease.json');
      const before = await readFile(file, 'utf8');
      expect(await store.renew(late)).toEqual({ outcome: 'refused', reason: 'lease-not-held' });
      expect(await readFile(file, 'utf8')).toBe(before);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('releases no lease while a given-up renewal is open; its late answer extends to five minutes from its start', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    const released = vi.fn();
    let hang = false;
    const fx = await fixture({
      runIds: [RUN_1],
      advance: () => step.promise,
      port: (real) => ({
        renew: async (request) => {
          if (hang) {
            await answer.promise;
          }
          return real.renew(request);
        },
        release: (request) => {
          released();
          return real.release(request);
        },
      }),
    });
    // Only the pass's own bounded wait for open work uses the system timers here.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pass = fx.run();
      await settle();
      hang = true;
      await fx.time.advance(5 * MINUTE);
      step.open(DONE);
      await settle();
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
      const shutdown = fx.useCase.releaseLeases({ holderId: HOLDER, nowIso: fx.time.nowIso() });
      await settle();
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      expect(await shutdown).toEqual({ released: 0, releaseFailed: true });
      expect(released).not.toHaveBeenCalled();
      answer.open();
      await settle();
      expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: '2026-10-27T10:06:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the lease through the steps of two workers at once, and a loss stops both from starting more', async () => {
    const RUN_3 = 'run-01JB0000000000000000000002';
    const steps = new Map([[RUN_1, gate<AdvanceLaneRunResult>()], [RUN_2, gate<AdvanceLaneRunResult>()]]);
    const fx = await fixture({
      runIds: [RUN_1, RUN_2, RUN_3],
      advance: (runId) => steps.get(runId)?.promise ?? Promise.resolve(DONE),
      deps: { passConcurrency: 2 },
    });
    const pass = fx.run();
    await fx.time.advance(9 * MINUTE);
    expect(fx.started).toEqual([RUN_1, RUN_2]);
    expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 1, leaseUntilIso: '2026-10-27T10:14:00.000Z' });
    await replaceHolder(fx.lease, fx.time.nowIso());
    await fx.time.advance(MINUTE);
    steps.get(RUN_1)!.open(DONE);
    steps.get(RUN_2)!.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(fx.started).toEqual([RUN_1, RUN_2]);
  });

  it('starts no further step when a renewal is not answered by the expiry, and returns only once it settled', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let hang = false;
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: () => step.promise,
      port: (real) => ({
        renew: async (request) => {
          if (hang) {
            await answer.promise;
          }
          return real.renew(request);
        },
      }),
    });
    let returned = false;
    const pass = fx.run().finally(() => { returned = true; });
    await settle();
    hang = true;
    await fx.time.advance(5 * MINUTE);
    expect(fx.time.armed()).toBe(0);
    step.open(DONE);
    await settle();
    expect(fx.started).toEqual([RUN_1]);
    expect(returned).toBe(false);
    answer.open();
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
  });

  it('writes nothing when the lease read of a renewal answers after the renewal was given up', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let hang = false;
    const renew = vi.fn();
    const fx = await fixture({
      runIds: [RUN_1],
      advance: () => step.promise,
      port: (real) => ({
        read: async () => {
          if (hang) {
            await answer.promise;
          }
          return real.read();
        },
        renew: (request) => {
          renew();
          return real.renew(request);
        },
      }),
    });
    const pass = fx.run();
    await settle();
    hang = true;
    renew.mockClear();
    await fx.time.advance(5 * MINUTE);
    answer.open();
    await settle();
    step.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('never has two lease calls open at once when a step ends during a renewal', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let hang = false;
    let open = 0;
    let most = 0;
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: (runId) => (runId === RUN_1 ? step.promise : Promise.resolve(DONE)),
      port: (real) => ({
        renew: async (request) => {
          open += 1;
          most = Math.max(most, open);
          if (hang) {
            await answer.promise;
          }
          const result = await real.renew(request);
          open -= 1;
          return result;
        },
      }),
    });
    const pass = fx.run();
    await settle();
    hang = true;
    await fx.time.advance(MINUTE);
    step.open(DONE);
    await settle();
    expect(fx.started).toEqual([RUN_1]);
    hang = false;
    answer.open();
    expect(await pass).toMatchObject({ outcome: 'completed' });
    expect(fx.started).toEqual([RUN_1, RUN_2]);
    expect(most).toBe(1);
  });

  it('does not begin the next run, not even its resume, after the timer found the lease lost', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const resumed: string[] = [];
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: () => step.promise,
      deps: {
        resume: {
          applyPendingResume: async (request) => {
            resumed.push(request.runId);
            return { outcome: 'none' };
          },
        },
      },
    });
    const pass = fx.run();
    await settle();
    await replaceHolder(fx.lease, fx.time.nowIso());
    await fx.time.advance(MINUTE);
    step.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(resumed).toEqual([RUN_1]);
  });

  it('waits at the end of the pass for a renewal in flight, and refuses the pass when that renewal fails', async () => {
    const answer = gate<void>();
    const last = gate<void>();
    let hang = false;
    const fx = await fixture({
      runIds: [],
      advance: async () => DONE,
      port: (real) => ({
        renew: async (request) => {
          if (hang) {
            await answer.promise;
            return { outcome: 'refused', reason: 'lease-moved' };
          }
          return real.renew(request);
        },
      }),
      deps: { expireApprovedWorkOrders: () => last.promise },
    });
    let returned = false;
    const pass = fx.run().finally(() => { returned = true; });
    await settle();
    hang = true;
    await fx.time.advance(MINUTE);
    last.open();
    await settle();
    expect(returned).toBe(false);
    answer.open();
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-refused' });
  });

  it('holds the timer renewal back while the renewal before a step is still open', async () => {
    const first = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let hang = false;
    let calls = 0;
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: (runId) => (runId === RUN_1 ? first.promise : Promise.resolve(DONE)),
      port: (real) => ({
        renew: async (request) => {
          calls += 1;
          if (hang) {
            await answer.promise;
          }
          return real.renew(request);
        },
      }),
    });
    const pass = fx.run();
    await fx.time.advance(30 * SECOND);
    hang = true;
    calls = 0;
    first.open(DONE);
    await fx.time.advance(MINUTE);
    expect(calls).toBe(1);
    hang = false;
    answer.open();
    expect(await pass).toMatchObject({ outcome: 'completed' });
  });

  it('holds the lease through a step of 92 minutes and lets it lapse in a step that never ends', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const fx = await fixture({ runIds: [RUN_1], advance: () => step.promise });
    const pass = fx.run();
    await fx.time.advance(92 * MINUTE);
    expect(await fx.isLive()).toBe(true);
    await fx.time.advance(28 * MINUTE);
    expect(await fx.lease.read()).toMatchObject({ leaseUntilIso: '2026-10-27T12:05:00.000Z' });
    await fx.time.advance(5 * MINUTE);
    expect(await fx.isLive()).toBe(false);
    expect((await fx.takeOver()).outcome).toBe('ok');
    step.open(DONE);
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
  });

  it('counts the limit anew for each step', async () => {
    const steps = new Map([[RUN_1, gate<AdvanceLaneRunResult>()], [RUN_2, gate<AdvanceLaneRunResult>()]]);
    const fx = await fixture({ runIds: [RUN_1, RUN_2], advance: (runId) => steps.get(runId)!.promise });
    const pass = fx.run();
    for (const runId of [RUN_1, RUN_2]) {
      await fx.time.advance(100 * MINUTE);
      expect(fx.started.at(-1)).toBe(runId);
      expect(await fx.isLive()).toBe(true);
      steps.get(runId)!.open(DONE);
      await settle();
    }
    expect(await pass).toMatchObject({ outcome: 'completed' });
    expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
  });

  it('does not take back a lapsed lease on the timer; the next step takes it as before', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const fx = await fixture({
      runIds: [RUN_1, RUN_2],
      advance: (runId) => (runId === RUN_1 ? step.promise : Promise.resolve(DONE)),
    });
    const pass = fx.run();
    await settle();
    const before = await fx.lease.read();
    fx.time.jump(6 * MINUTE);
    await fx.time.advance(MINUTE);
    expect(await fx.lease.read()).toEqual(before);
    step.open(DONE);
    expect(await pass).toMatchObject({ outcome: 'completed' });
    expect(await fx.lease.read()).toMatchObject({ holderId: HOLDER, fence: 2 });
  });

  it('gives a lease read time to answer after the lease lapsed while the process slept', async () => {
    const step = gate<AdvanceLaneRunResult>();
    const answer = gate<void>();
    let slow = false;
    const fx = await fixture({
      runIds: [RUN_1],
      advance: () => step.promise,
      port: (real) => ({
        read: async () => {
          if (slow) {
            await answer.promise;
          }
          return real.read();
        },
      }),
    });
    const pass = fx.run();
    await settle();
    slow = true;
    fx.time.jump(6 * MINUTE);
    await fx.time.advance(10 * SECOND);
    slow = false;
    answer.open();
    await settle();
    step.open(DONE);
    expect(await pass).toMatchObject({ outcome: 'completed' });
  });

  it('starts no further maintenance step once the lease is lost in one of them', async () => {
    const release = gate<void>();
    const expire = vi.fn(async () => undefined);
    const fx = await fixture({
      runIds: [],
      advance: async () => DONE,
      deps: {
        releaseHeldWorkOrders: () => release.promise,
        expireApprovedWorkOrders: expire,
      },
    });
    const pass = fx.run();
    await settle();
    await replaceHolder(fx.lease, fx.time.nowIso());
    await fx.time.advance(MINUTE);
    release.open();
    expect(await pass).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(expire).not.toHaveBeenCalled();
  });

  it('uses a timer that does not keep the process alive when none is injected', async () => {
    const armed = vi.spyOn(globalThis, 'setTimeout');
    try {
      const step = gate<AdvanceLaneRunResult>();
      const fx = await fixture({ runIds: [RUN_1], advance: () => step.promise, deps: { leaseTimers: undefined } });
      const pass = fx.run();
      await settle();
      const index = armed.mock.calls.findIndex(([, delayMs]) => delayMs === MINUTE);
      expect(index).toBeGreaterThanOrEqual(0);
      expect((armed.mock.results[index]!.value as NodeJS.Timeout).hasRef()).toBe(false);
      step.open(DONE);
      expect(await pass).toMatchObject({ outcome: 'completed' });
    } finally {
      armed.mockRestore();
    }
  });
});
