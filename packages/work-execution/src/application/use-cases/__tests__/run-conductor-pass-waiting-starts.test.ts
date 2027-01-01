// The conductor pass runs the waiting start step: after the held release, before
// the approved expiry, also when the pass is halted (then nothing may start).
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { WaitingStartPassAdapter } from '../../../infrastructure/adapters/WaitingStartPassAdapter.adapter.js';
import { WaitingStartStoreAdapter } from '../../../infrastructure/adapters/WaitingStartStoreAdapter.adapter.js';
import type { StartLaneRunResult } from '../../ports/in/StartLaneRunPort.in-port.js';
import type { WaitingStartRecord } from '../../ports/out/WaitingStartStorePort.out-port.js';
import { PromoteWaitingStartsUseCase } from '../PromoteWaitingStartsUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

// The passes work on real store files: up to 4.8 s when the disk is busy, next to the default limit of 5 s.
vi.setConfig({ testTimeout: 30_000 });

type Dependencies = ConstructorParameters<typeof RunConductorPassUseCase>[0];
type Step = NonNullable<Dependencies['startWaitingUnits']>;
type MayStart = Parameters<Step>[1];

const NOW = '2026-12-01T10:00:00.000Z';
const BASE = 'a'.repeat(40);
const RUN_A = 'run-01JB000000000000000000000A';
const RUN_B = 'run-01JB000000000000000000000B';

let stateDir: string;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(tmpdir(), 'pass-waiting-'));
});

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

function passWith(overrides: Partial<Dependencies>) {
  const repo = new LaneRunRepositoryAdapter();
  const useCase = new RunConductorPassUseCase({
    isProxy: types.isProxy,
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: repo,
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }) as const },
    now: () => NOW,
    ...overrides,
  });
  return () => useCase.runPass({ holderId: 'driver-waiting', nowIso: NOW });
}

const payloadOf = (workOrderId: string) => JSON.stringify({ workOrderId, projectId: 'project-1', baseCommit: BASE });

async function seed(store: WaitingStartStoreAdapter, workOrderId: string, runId: string): Promise<void> {
  const record: WaitingStartRecord = {
    workOrderId,
    projectId: 'project-1',
    tier: 1,
    runId,
    attemptId: runId.replace('run-', 'attempt-'),
    holdCode: null,
    releasedAtIso: NOW,
    payloadSha256: createHash('sha256').update(payloadOf(workOrderId)).digest('hex'),
    status: 'waiting',
    lastCode: null,
    lastCheckedAtIso: null,
    startCalledAtIso: null,
    settledAtIso: null,
    noticedAtIso: null,
  };
  await store.release(record, payloadOf(workOrderId));
}

const order = (id: string): WorkOrderRecord => ({
  id,
  projectId: 'project-1',
  taskId: `task-${id}`,
  laneId: `lane-${id}`,
  repository: 'owner/repo',
  baseCommit: BASE,
  ownedPaths: [`src/${id}`],
  policyRevision: 'policy-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
});

/** The real use case over the real store and lock; the start port is a fake. */
function promotion(enabled: boolean, startLaneRun: () => Promise<StartLaneRunResult>) {
  const store = new WaitingStartStoreAdapter({ stateDir });
  const lock = new WaitingStartPassAdapter({ stateDir });
  const start = {
    startLaneRun: vi.fn(startLaneRun),
    abandonStart: vi.fn(async () => ({ outcome: 'abandoned', capacity: 'held', attemptCancelled: true }) as const),
  };
  const useCase = new PromoteWaitingStartsUseCase({
    enabled,
    store,
    pass: lock,
    runs: { list: async () => [] },
    start,
    maxPerPass: 3,
    workOrders: { listWorkOrdersByProject: async () => [order('wo-a'), order('wo-b')] },
    openPrOverlap: async () => 'clear',
    runPolicyRevision: 'run-policy-1',
    isProxy: types.isProxy,
  });
  const step: Step = (nowIso, mayStart) => useCase.execute(nowIso, mayStart);
  return { store, lock, start, step };
}

describe('the waiting start step of the conductor pass', () => {
  it('does not begin a second start while the step is still running', async () => {
    let started: () => void = () => undefined;
    const reachedStart = new Promise<void>((resolve) => { started = resolve; });
    const { store, start, step } = promotion(true, () => {
      started();
      return new Promise<never>(() => undefined);
    });
    await seed(store, 'wo-a', RUN_A);
    const answers: unknown[] = [];
    const pass = passWith({
      releaseHeldDeadlineMs: 500,
      startWaitingUnits: async (nowIso, mayStart) => {
        const run = step(nowIso, mayStart);
        answers.push(run);
        return run;
      },
    });

    // The first pass stops waiting at its deadline. A pass that is over allows no start, so the deadline comes only
    // once the step has reached its start, however slow the host.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const first = pass();
    await reachedStart;
    vi.advanceTimersByTime(500);
    expect((await first).outcome).toBe('completed');
    expect((await pass()).outcome).toBe('completed');

    await expect(answers[1]).resolves.toEqual({ outcome: 'busy' });
    expect(start.startLaneRun).toHaveBeenCalledTimes(1);
  });

  it('calls the step with a false mayStart when the pass is halted', async () => {
    for (const halted of ['halt', 'killall', 'neither'] as const) {
      const halt = new ConductorHaltAdapter();
      if (halted === 'halt') await halt.set({ halted: true, nowIso: NOW });
      const calls: string[] = [];
      const answers: boolean[] = [];
      const pass = passWith({
        halt,
        killallHalt: { read: async () => ({ state: halted === 'killall' ? 'halted' : 'clear' }) },
        releaseHeldWorkOrders: async () => calls.push('held-release'),
        startWaitingUnits: async (_nowIso, mayStart) => {
          calls.push('waiting-start');
          answers.push(await mayStart());
        },
        expireApprovedWorkOrders: async () => calls.push('approved-expiry'),
      });

      expect((await pass()).outcome).toBe('completed');

      expect(answers).toEqual([halted === 'neither']);
      expect(calls).toEqual(
        halted === 'neither' ? ['held-release', 'waiting-start', 'approved-expiry'] : ['waiting-start'],
      );
    }
  });

  it('keeps mayStart false for a pass that saw a halt which was lifted during it', async () => {
    const real = new ConductorHaltAdapter();
    await real.set({ halted: true, nowIso: NOW });
    const answers: boolean[] = [];
    const pass = passWith({
      halt: { read: () => real.read() },
      startWaitingUnits: async (_nowIso, mayStart) => {
        await real.set({ halted: false, nowIso: NOW });
        answers.push(await mayStart());
      },
    });

    await pass();

    expect(answers).toEqual([false]);
  });

  it('answers false when a halt marker cannot be read', async () => {
    const broken = { halt: false, killall: false };
    const real = new ConductorHaltAdapter();
    const answers: boolean[] = [];
    const ask = async (mayStart: MayStart) => {
      answers.push(await mayStart());
    };
    const pass = passWith({
      halt: {
        read: async () => {
          if (broken.halt) throw new Error('unreadable');
          return real.read();
        },
      },
      killallHalt: {
        read: async () => {
          if (broken.killall) throw new Error('unreadable');
          return { state: 'clear' };
        },
      },
      startWaitingUnits: async (_nowIso, mayStart) => {
        await ask(mayStart);
        broken.halt = true;
        await ask(mayStart);
        broken.halt = false;
        broken.killall = true;
        await ask(mayStart);
        broken.killall = false;
        await real.set({ halted: true, nowIso: NOW });
        await ask(mayStart);
      },
    });

    await pass();

    expect(answers).toEqual([true, false, false, false]);
  });

  it('completes the pass when the step throws or times out', async () => {
    const failing: Step[] = [
      () => {
        throw new Error('sync');
      },
      async () => {
        throw new Error('async');
      },
      () => new Promise<never>(() => undefined),
    ];
    for (const callback of failing) {
      const startWaitingUnits = vi.fn(callback);
      const expire = vi.fn(async () => undefined);
      const pass = passWith({ releaseHeldDeadlineMs: 20, startWaitingUnits, expireApprovedWorkOrders: expire });

      const result = await pass();

      expect(result).toMatchObject({ outcome: 'completed', halted: false });
      expect(startWaitingUnits).toHaveBeenCalledTimes(1);
      expect(expire).toHaveBeenCalledTimes(1);
    }
  });

  it('starts no further record once the pass has stopped waiting for the step', async () => {
    const started: StartLaneRunResult = { outcome: 'started', runId: RUN_A, attemptId: 'a', hostName: 'h', worktreePath: '/w' };
    let finishFirst: (() => void) | undefined;
    // The first start stays open until the test ends it; any further one answers at once.
    let reachedStart: (() => void) | undefined;
    const atStart = new Promise<void>((resolve) => (reachedStart = resolve));
    const { store, start, step } = promotion(true, () => {
      reachedStart!();
      return finishFirst === undefined
        ? new Promise<StartLaneRunResult>((resolve) => (finishFirst = () => resolve(started)))
        : Promise.resolve(started);
    });
    await seed(store, 'wo-a', RUN_A);
    await seed(store, 'wo-b', RUN_B);
    let answer: Promise<unknown> | undefined;
    const pass = passWith({
      releaseHeldDeadlineMs: 500,
      startWaitingUnits: (nowIso, mayStart) => (answer = step(nowIso, mayStart)),
    });

    // The pass stops waiting at its deadline, which comes only once the step has reached its start, however slow the host.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const first = pass();
    await atStart;
    vi.advanceTimersByTime(500);
    expect((await first).outcome).toBe('completed');
    expect(start.startLaneRun).toHaveBeenCalledTimes(1);
    finishFirst!();
    await answer;

    expect(start.startLaneRun).toHaveBeenCalledTimes(1);
  });

  it('answers false for a halt read that returns after the step was given up', async () => {
    const real = new ConductorHaltAdapter();
    let hold: Promise<void> = Promise.resolve();
    let release = (): void => undefined;
    const read = vi.fn(async () => {
      await hold;
      return real.read();
    });
    let inFlight: Promise<boolean> | undefined;
    let ask: MayStart | undefined;
    const pass = passWith({
      releaseHeldDeadlineMs: 20,
      halt: { read },
      startWaitingUnits: async (_nowIso, mayStart) => {
        ask = mayStart;
        hold = new Promise<void>((resolve) => (release = resolve));
        inFlight = mayStart();
        await inFlight;
      },
    });

    await pass();
    release();

    await expect(inFlight).resolves.toBe(false);
    const reads = read.mock.calls.length;
    await expect(ask!()).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(reads);
  });

  it('starts nothing and holds no lock across the pass when disabled', async () => {
    const { store, lock, start, step } = promotion(false, async () => {
      throw new Error('a disabled step must not start');
    });
    // One plain waiting record and one whose start was called and has no run.
    await seed(store, 'wo-a', RUN_A);
    await seed(store, 'wo-b', RUN_B);
    await store.markStartCalled('wo-b', RUN_B, NOW);
    const later: string[] = [];
    const pass = passWith({
      startWaitingUnits: step,
      expireApprovedWorkOrders: async () => {
        later.push((await lock.withStartLock(async () => undefined)).outcome);
      },
    });

    expect((await pass()).outcome).toBe('completed');
    expect((await pass()).outcome).toBe('completed');

    expect(start.startLaneRun).not.toHaveBeenCalled();
    expect(start.abandonStart).toHaveBeenCalled();
    expect(later).toEqual(['ran', 'ran']);
    const listed = await store.list();
    expect(listed.outcome === 'ok' && listed.records.map((record) => [record.workOrderId, record.status])).toEqual([
      ['wo-a', 'waiting'],
      ['wo-b', 'dropped'],
    ]);
  });
});
