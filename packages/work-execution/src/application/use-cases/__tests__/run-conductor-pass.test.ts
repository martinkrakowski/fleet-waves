// RunConductorPassUseCase tests — K7-6.
/**
 * One pass of the driver: takes or renews the driver lease, reads the halt
 * marker, and for each non-terminal run takes or renews its run lease, applies
 * a recorded resume, then advances it until it waits, parks, ends or a step is
 * not built, at most eight steps. Leases are released separately on shutdown.
 */

import { describe, expect, it, vi } from 'vitest';
import { types } from 'node:util';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LeaseRenewRequest } from '../../../domain/lane-run-lease.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ConductorDriverLeasePort } from '../../ports/out/ConductorDriverLeasePort.out-port.js';
import type { AdvanceLaneRunPort, AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { RunConductorPassResult } from '../../ports/in/RunConductorPassPort.in-port.js';
import type { KillallHaltMarkerPort } from '../../ports/out/KillallHaltMarkerPort.out-port.js';
import { ReapOrphanReservationsUseCase } from '../ReapOrphanReservationsUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { RequestLaneRunStopUseCase } from '../RequestLaneRunStopUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';
import { ConductorDriverLeaseKeeper } from '../conductor-driver-lease-keeper.js';
import type { RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { DispatchAttemptRequest } from '../../ports/in/DispatchAttemptPort.in-port.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const RUN_ID_2 = 'run-01JB0000000000000000000001';
const NOW = '2026-10-27T10:00:00.000Z';
const SOON = '2026-10-27T10:02:00.000Z';
const LATER = '2026-10-27T10:06:00.000Z';
const HOLDER = 'driver-example-1';
const HOLDER_2 = 'driver-example-2';
const HOLDER_3 = 'driver-example-3';
const ENTRY_1 = '01JB0000000000000000000001';
const ENTRY_2 = '01JB0000000000000000000002';
const LEASE_UNTIL = '2026-10-27T10:10:00.000Z';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  schemaVersion: 1,
};

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function freshUlidFactory(): () => string {
  // Starts after the fixture's constant entry ids (ENTRY_1, ENTRY_2).
  let next = 3;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

interface Stores {
  repo: LaneRunRepositoryAdapter;
  journal: LaneRunJournalAdapter;
  driverLease: ConductorDriverLeaseAdapter;
  halt: ConductorHaltAdapter;
}

function stores(): Stores {
  return {
    repo: new LaneRunRepositoryAdapter(),
    journal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    driverLease: new ConductorDriverLeaseAdapter(),
    halt: new ConductorHaltAdapter(),
  };
}

/** A scripted advance fake: a queue of results per run, recording each request and the run's park then. */
class ScriptedAdvance implements AdvanceLaneRunPort {
  readonly calls: { request: AdvanceLaneRunRequest; parked: LaneRunParkRecord | null }[] = [];
  private readonly used = new Map<string, number>();

  constructor(
    private readonly queue: ReadonlyMap<string, readonly AdvanceLaneRunResult[]>,
    private readonly parkedAt: () => Promise<LaneRunParkRecord | null> = async () => null,
  ) {}

  async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
    this.calls.push({ request, parked: await this.parkedAt() });
    const index = this.used.get(request.runId) ?? 0;
    this.used.set(request.runId, index + 1);
    const results = this.queue.get(request.runId);
    return results !== undefined && index < results.length
      ? results[index]
      : { outcome: 'waiting', reason: 'admission' };
  }
}

async function createRun(repo: LaneRunRepositoryAdapter, overrides: Partial<LaneRunRecord> = {}): Promise<LaneRunRecord> {
  const record = runRecord(overrides);
  expect(await repo.create(record)).toEqual({ outcome: 'saved', record });
  return record;
}

function useCase(fx: Stores, advance: ScriptedAdvance, resume?: ResumeLaneRunUseCase, now: () => string = () => NOW): RunConductorPassUseCase {
  return new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: fx.driverLease,
    runRepo: fx.repo,
    runJournal: fx.journal,
    halt: fx.halt,
    resume: resume ?? { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance,
    now,
  });
}

async function runPass(
  fx: Stores,
  holderId: string,
  nowIso: string,
  advance: ScriptedAdvance,
  resume?: ResumeLaneRunUseCase,
  now: () => string = () => nowIso,
): Promise<RunConductorPassResult> {
  return useCase(fx, advance, resume, now).runPass({ holderId, nowIso });
}

describe('RunConductorPassUseCase driver lease', () => {
  it('a first pass acquires the driver lease at fence 1; a second renews it at the same fence with a later leaseUntilIso', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance(new Map());
    const first = await runPass(fx, HOLDER, NOW, advance);
    expect(first).toMatchObject({ outcome: 'completed', halted: false, progressed: false });
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
    expect((await fx.driverLease.read())?.leaseUntilIso).toBe('2026-10-27T10:05:00.000Z');

    const second = await runPass(fx, HOLDER, SOON, advance);
    expect(second).toMatchObject({ outcome: 'completed' });
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
    expect((await fx.driverLease.read())?.leaseUntilIso).toBe('2026-10-27T10:07:00.000Z');
  });

  it('another holder while the lease is live is refused driver-lease-held and the advance fake is never called', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance(new Map());
    await runPass(fx, HOLDER, NOW, advance);
    expect(await runPass(fx, HOLDER_2, SOON, advance)).toEqual({
      outcome: 'refused',
      reason: 'driver-lease-held',
    });
    expect(advance.calls).toEqual([]);
  });

  it('after the lease lapses, another holder acquires at fence 2', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance(new Map());
    await runPass(fx, HOLDER, NOW, advance);
    const result = await runPass(fx, HOLDER_2, LATER, advance);
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER_2, fence: 2 });
  });
});

describe('RunConductorPassUseCase run leases', () => {
  it('a run another live holder leases is skipped lease-held and never advanced', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await fx.repo.acquireLease(RUN_ID, {
      holderId: HOLDER_2,
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    });
    const advance = new ScriptedAdvance(new Map());
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', progressed: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs).toEqual([{ runId: RUN_ID, outcome: 'skipped', reason: 'lease-held' }]);
    expect(advance.calls).toEqual([]);
    expect((await fx.repo.get(RUN_ID))?.lease).toMatchObject({ holderId: HOLDER_2, fence: 1 });
  });

  it('a lapsed run lease is taken at fence + 1 and advanced with that fence', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await fx.repo.acquireLease(RUN_ID, {
      holderId: HOLDER,
      observedFence: 0,
      leaseUntilIso: SOON,
      nowIso: NOW,
    });
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await runPass(fx, HOLDER_2, LATER, advance);
    expect(result).toMatchObject({ outcome: 'completed' });
    expect((await fx.repo.get(RUN_ID))?.lease).toMatchObject({ holderId: HOLDER_2, fence: 2 });
    expect(advance.calls).toHaveLength(1);
    expect(advance.calls[0].request.lease).toEqual({ holderId: HOLDER_2, fence: 2 });
  });
});

describe('RunConductorPassUseCase step loop', () => {
  it('entered, acted and waiting admission are three calls and report progressed', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const progressResults: AdvanceLaneRunResult[] = [
      { outcome: 'entered', state: 'dispatching' },
      {
        outcome: 'acted',
        step: 'dispatch',
        key: `${RUN_ID}/r0/dispatch/0/a1`,
        result: 'completed',
        reasonCode: 'dispatch-started',
      },
      { outcome: 'waiting', reason: 'admission' },
    ];
    const advance = new ScriptedAdvance(new Map([[RUN_ID, progressResults]]));
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs).toEqual([{ runId: RUN_ID, outcome: 'advanced', steps: progressResults }]);
    expect(advance.calls).toHaveLength(3);
  });

  it('entered steps stop at the eight-step ceiling', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const enteredResults: AdvanceLaneRunResult[] = Array.from({ length: 9 }, () => ({
      outcome: 'entered',
      state: 'dispatching',
    }));
    const advance = new ScriptedAdvance(new Map([[RUN_ID, enteredResults]]));
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    const report = result.runs[0];
    expect(report).toMatchObject({ runId: RUN_ID, outcome: 'advanced' });
    if (report.outcome !== 'advanced') {
      throw new Error('expected advanced');
    }
    expect(report.steps).toHaveLength(8);
    expect(report.steps.every((step) => step.outcome === 'entered')).toBe(true);
    expect(advance.calls).toHaveLength(8);
  });

  it('a not-built step ends the run turn and is reported without progress', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const notBuilt: AdvanceLaneRunResult[] = [{ outcome: 'not-built', decision: 'act', step: 'prepare' }];
    const advance = new ScriptedAdvance(new Map([[RUN_ID, notBuilt]]));
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', progressed: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs).toEqual([{ runId: RUN_ID, outcome: 'advanced', steps: notBuilt }]);
    expect(advance.calls).toHaveLength(1);
  });
});

describe('RunConductorPassUseCase halt', () => {
  it('when halted, every advance request carries halted true', async () => {
    const fx = stores();
    await fx.halt.set({ halted: true, nowIso: NOW });
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
  });

  it('an unreadable halt marker reads as halted', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: { read: async () => ({ state: 'unreadable' }) },
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
    });
    const result = await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
  });
});

describe('RunConductorPassUseCase killall halt marker (LCY4)', () => {
  type KillallRead = Pick<KillallHaltMarkerPort, 'read'>;

  /** A killall marker fake that answers each read from a fixed queue of states. */
  function killallFake(states: readonly ('clear' | 'halted' | 'unreadable')[]): KillallRead & { reads: number; sets: number } {
    const fake = {
      reads: 0,
      sets: 0,
      async read(): Promise<{ state: 'clear' | 'halted' | 'unreadable' }> {
        const state = states[Math.min(fake.reads, states.length - 1)];
        fake.reads += 1;
        return { state };
      },
      async set(): Promise<never> {
        fake.sets += 1;
        throw new Error('the conductor pass never writes a killall marker');
      },
    };
    return fake;
  }

  function killallUseCase(fx: Stores, advance: ScriptedAdvance, deps: { killallHalt?: KillallRead | null; isProxy?: (value: unknown) => boolean }): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      ...(deps.killallHalt === undefined ? {} : { killallHalt: deps.killallHalt }),
      ...('isProxy' in deps ? { isProxy: deps.isProxy as (value: unknown) => boolean } : {}),
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
    });
  }

  async function killallPass(fx: Stores, advance: ScriptedAdvance, deps: { killallHalt?: KillallRead | null; isProxy?: (value: unknown) => boolean }): Promise<RunConductorPassResult> {
    return killallUseCase(fx, advance, deps).runPass({ holderId: HOLDER, nowIso: NOW });
  }

  it('an absent killallHalt reads as not killall-halted: no reason on a clear pass', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', halted: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.reason).toBeUndefined();
  });

  it('a clear killallHalt reads as not killall-halted', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const killall = killallFake(['clear']);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await killallPass(fx, advance, { killallHalt: killall });
    expect(result).toMatchObject({ outcome: 'completed', halted: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.reason).toBeUndefined();
  });

  it('a present killallHalt halts the pass: advance is told halted true and the result carries killall-halted', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const killall = killallFake(['halted']);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await killallPass(fx, advance, { killallHalt: killall });
    expect(result).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
    // The pass never writes or removes the marker.
    expect(killall.sets).toBe(0);
  });

  it('an unreadable killallHalt fails closed as killall-halted', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await killallPass(fx, advance, { killallHalt: killallFake(['unreadable']) });
    expect(result).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
  });

  it('a killall halt recorded mid-pass halts later action admissions only', async () => {
    const fx = stores();
    await createRun(fx.repo);
    // Read order: pass start (clear), step 1 admission (clear), later admissions (halted).
    const killall = killallFake(['clear', 'clear', 'halted']);
    const advance = new ScriptedAdvance(
      new Map([
        [RUN_ID, [{ outcome: 'entered', state: 'dispatching' }, { outcome: 'entered', state: 'dispatching' }, { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const result = await killallPass(fx, advance, { killallHalt: killall });
    expect(result).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    expect(advance.calls.length).toBeGreaterThanOrEqual(3);
    expect(advance.calls[0].request.halted).toBe(false);
    expect(advance.calls.slice(1).every((call) => call.request.halted === true)).toBe(true);
  });

  it.each([['conductor'], ['killall']])('a step can read a %s halt that began after its admission', async (marker) => {
    const fx = stores();
    await createRun(fx.repo);
    let state: 'clear' | 'halted' = 'clear';
    const seen: (boolean | undefined)[] = [];
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      killallHalt: { read: async () => ({ state }) },
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: {
        advanceLaneRun: async (request) => {
          seen.push(request.halted, await request.haltedNow?.());
          if (marker === 'killall') {
            state = 'halted';
          } else {
            await fx.halt.set({ halted: true, nowIso: NOW });
          }
          seen.push(await request.haltedNow?.());
          return { outcome: 'waiting', reason: 'admission' };
        },
      },
      now: () => NOW,
    });
    await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(seen).toEqual([false, false, true]);
  });

  it('a step can read the time that passed since it began', async () => {
    const fx = stores();
    await createRun(fx.repo);
    let clock = NOW;
    const later = new Date(Date.parse(NOW) + 45_000).toISOString();
    const seen: (string | undefined)[] = [];
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      killallHalt: { read: async () => ({ state: 'clear' }) },
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: {
        advanceLaneRun: async (request) => {
          clock = later;
          seen.push(request.nowIso, request.currentNowIso?.());
          return { outcome: 'waiting', reason: 'admission' };
        },
      },
      now: () => clock,
    });
    await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(seen).toEqual([NOW, later]);
  });

  it('a null killallHalt fails closed as killall-halted', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await killallPass(fx, advance, { killallHalt: null });
    expect(result).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
  });

  it('hostile killallHalt ports — explicit undefined read, non-callable read, throwing read, throwing getter, rejected read, malformed answer — all fail closed as killall-halted', async () => {
    const hostile: (unknown)[] = [
      { read: undefined },
      { read: 'not-a-function' },
      { read: () => Promise.reject(new Error('store down')) },
      Object.defineProperty({}, 'read', { get() { throw new Error('getter'); } }),
      { read: async () => ({ state: 'halted', extra: true }) },
      { read: async () => 'clear' },
      { read: async () => null },
      { read: async () => ['clear'] },
    ];
    for (const killallHalt of hostile) {
      const fx = stores();
      await createRun(fx.repo);
      const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
      const result = await killallPass(fx, advance, { killallHalt: killallHalt as KillallRead });
      expect(result, JSON.stringify(killallHalt)).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
      expect(advance.calls.length).toBeGreaterThan(0);
      expect(advance.calls.every((call) => call.request.halted === true), JSON.stringify(killallHalt)).toBe(true);
    }
  });

  it('a Proxy killallHalt fails closed before any trap runs', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const killallHalt = new Proxy(
      {},
      {
        get(): never {
          throw new Error('trap must never run');
        },
      },
    ) as unknown as KillallRead;
    const result = await killallPass(fx, advance, { killallHalt, isProxy: types.isProxy });
    expect(result).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    expect(advance.calls.length).toBeGreaterThan(0);
    expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
  });

  it('a missing, non-function or throwing Proxy detector fails closed as killall-halted instead of passing the guard', async () => {
    const detectors: readonly unknown[] = [undefined, null, 'not-a-function', () => undefined, () => 0, () => { throw new Error('detector failed'); }];
    for (const detector of detectors) {
      const fx = stores();
      await createRun(fx.repo);
      const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
      const result = await killallPass(fx, advance, {
        killallHalt: killallFake(['clear']),
        isProxy: detector as (value: unknown) => boolean,
      });
      expect(result, String(detector)).toMatchObject({ outcome: 'completed', halted: true, reason: 'killall-halted' });
    }
  });

  it('the existing halt marker behaviour is unchanged: a halted ConductorHaltPort with a clear killallHalt reports no killall reason', async () => {
    const fx = stores();
    await fx.halt.set({ halted: true, nowIso: NOW });
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const result = await killallPass(fx, advance, { killallHalt: killallFake(['clear']) });
    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.reason).toBeUndefined();
  });
});

describe('RunConductorPassUseCase state and resume', () => {
  it('a merged run is never leased or advanced', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await fx.journal.append(laneRunConductEntry(ENTRY_1, RUN_ID, 'merged', NOW));
    const advance = new ScriptedAdvance(new Map());
    const result = await runPass(fx, HOLDER, NOW, advance);
    expect(result).toMatchObject({ outcome: 'completed', halted: false, progressed: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs).toEqual([]);
    expect(advance.calls).toEqual([]);
    expect((await fx.repo.get(RUN_ID))?.lease).toBeNull();
  });

  it('applies a recorded resume before the first advance', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await fx.repo.acquireLease(RUN_ID, {
      holderId: HOLDER,
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    });
    const parked: LaneRunParkRecord = { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null };
    await fx.repo.save(
      runRecord({ parked, parkCount: 1, revision: 2, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL } }),
      { holderId: HOLDER, fence: 1, nowIso: NOW },
    );
    await fx.journal.append(laneRunConductEntry(ENTRY_1, RUN_ID, 'parked', NOW));
    const resume = new ResumeLaneRunUseCase({
      runRepo: fx.repo,
      runJournal: fx.journal,
      newUlid: freshUlidFactory(),
    });
    expect(
      await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: ENTRY_2, nowIso: NOW }),
    ).toMatchObject({ outcome: 'resume-recorded' });

    const advance = new ScriptedAdvance(
      new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]),
      async () => (await fx.repo.get(RUN_ID))?.parked ?? null,
    );
    const result = await runPass(fx, HOLDER, NOW, advance, resume);
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(advance.calls).toHaveLength(1);
    expect(advance.calls[0].parked).toBeNull();
    expect((await fx.repo.get(RUN_ID))?.parked).toBeNull();
  });
});

describe('RunConductorPassUseCase grace', () => {
  it('a drain past its grace reports one attention item per pass, naming the run', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const grace: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'stop-grace-exceeded' };
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [grace, grace]]]));
    const first = await runPass(fx, HOLDER, NOW, advance);
    expect(first).toMatchObject({ outcome: 'completed' });
    if (first.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(first.attention).toEqual([{ runId: RUN_ID, kind: 'stop-grace-exceeded' }]);
    const second = await runPass(fx, HOLDER, SOON, advance);
    expect(second).toMatchObject({ outcome: 'completed' });
    if (second.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(second.attention).toEqual([{ runId: RUN_ID, kind: 'stop-grace-exceeded' }]);
  });
});

describe('RunConductorPassUseCase out-of-scope attention (KF-33b2)', () => {
  it('an acted step whose detail is out-of-scope-findings reports the attention item, naming the run', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const passedOutOfScope: AdvanceLaneRunResult = {
      outcome: 'acted',
      step: 'code-review',
      key: 'k-example-1',
      result: 'completed',
      reasonCode: 'review-passed',
      detail: 'out-of-scope-findings',
    };
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [passedOutOfScope, { outcome: 'waiting', reason: 'admission' }]]]));
    const first = await runPass(fx, HOLDER, NOW, advance);
    expect(first).toMatchObject({ outcome: 'completed' });
    if (first.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(first.attention).toEqual([{ runId: RUN_ID, kind: 'out-of-scope-findings' }]);

    // An acted step without the detail raises nothing.
    const fx2 = stores();
    await createRun(fx2.repo);
    const plainActed: AdvanceLaneRunResult = {
      outcome: 'acted',
      step: 'code-review',
      key: 'k-example-2',
      result: 'completed',
      reasonCode: 'review-failed',
    };
    const advance2 = new ScriptedAdvance(new Map([[RUN_ID, [plainActed, { outcome: 'waiting', reason: 'admission' }]]]));
    const second = await runPass(fx2, HOLDER, NOW, advance2);
    expect(second).toMatchObject({ outcome: 'completed' });
    if (second.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(second.attention).toEqual([]);
  });
});

describe('RunConductorPassUseCase releaseLeases', () => {
  it('releases the driver lease and the run leases the holder holds; another holder then acquires both', async () => {
    const fx = stores();
    await createRun(fx.repo, { runId: RUN_ID });
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await fx.repo.acquireLease(RUN_ID_2, {
      holderId: HOLDER_2,
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    });
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    await runPass(fx, HOLDER, NOW, advance);

    const released = await useCase(fx, advance).releaseLeases({ holderId: HOLDER, nowIso: SOON });
    expect(released).toEqual({ released: 2, releaseFailed: false });
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
    expect((await fx.driverLease.read())?.leaseUntilIso).toBe(SOON);
    expect((await fx.repo.get(RUN_ID))?.lease).toMatchObject({ holderId: HOLDER, fence: 1 });
    expect((await fx.repo.get(RUN_ID))?.lease?.leaseUntilIso).toBe(SOON);
    expect((await fx.repo.get(RUN_ID_2))?.lease).toMatchObject({ holderId: HOLDER_2, fence: 1 });
    expect((await fx.repo.get(RUN_ID_2))?.lease?.leaseUntilIso).toBe(LEASE_UNTIL);

    const again = await runPass(fx, HOLDER_3, SOON, advance);
    expect(again).toMatchObject({ outcome: 'completed' });
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER_3, fence: 2 });
    expect((await fx.repo.get(RUN_ID))?.lease).toMatchObject({ holderId: HOLDER_3, fence: 2 });
  });
});

describe('RunConductorPassUseCase per-step lease renewal', () => {
  it('a second holder taking the driver lease between steps ends the pass before its next step', async () => {
    const fx = stores();
    await createRun(fx.repo);
    let advanceCalls = 0;
    const advance: AdvanceLaneRunPort = {
      async advanceLaneRun(_request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
        advanceCalls += 1;
        if (advanceCalls === 1) {
          // After the first step the driver lease lapses; a second driver takes over.
          await fx.driverLease.acquire({
            holderId: HOLDER_2,
            observedFence: 1,
            leaseUntilIso: '2026-10-27T10:11:00.000Z',
            nowIso: LATER,
          });
        }
        return { outcome: 'entered', state: 'dispatching' };
      },
    };
    // The clock reads NOW at the pass start and the first step, then LATER
    // (after the takeover) before the second step.
    const times = [NOW, NOW, LATER];
    let index = 0;
    const clock = () => times[Math.min(index++, times.length - 1)];
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(advanceCalls).toBe(1);
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER_2, fence: 2 });
  });

  it('a normal multi-step run renews the driver and run leases before each step', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const results: AdvanceLaneRunResult[] = [
      { outcome: 'entered', state: 'dispatching' },
      { outcome: 'entered', state: 'dispatching' },
      { outcome: 'waiting', reason: 'admission' },
    ];
    const advance = new ScriptedAdvance(new Map([[RUN_ID, results]]));

    let driverRenews = 0;
    let runRenews = 0;
    const driverLease = fx.driverLease;
    const wrappedDriver: ConductorDriverLeasePort = {
      read: () => driverLease.read(),
      acquire: (request) => driverLease.acquire(request),
      renew: (request) => {
        driverRenews += 1;
        return driverLease.renew(request);
      },
      release: (request) => driverLease.release(request),
      check: (request) => driverLease.check(request),
      verifyFence: (token, nowIso) => driverLease.verifyFence(token, nowIso),
    };
    const repo = fx.repo;
    const wrappedRepo = {
      list: () => repo.list(),
      acquireLease: (runId: string, request: Parameters<typeof repo.acquireLease>[1]) => repo.acquireLease(runId, request),
      renewLease: (runId: string, request: Parameters<typeof repo.renewLease>[1]) => {
        runRenews += 1;
        return repo.renewLease(runId, request);
      },
      releaseLease: (runId: string, request: Parameters<typeof repo.releaseLease>[1]) => repo.releaseLease(runId, request),
    };

    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: wrappedDriver,
      runRepo: wrappedRepo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    expect(advance.calls).toHaveLength(3);
    // Three step renewals plus the renewal directly before the maintenance steps.
    expect(driverRenews).toBe(4);
    expect(runRenews).toBe(3);
  });
});

describe('RunConductorPassUseCase driver lease renewal before maintenance steps', () => {
  function maintenanceSpies() {
    return {
      releaseHeldWorkOrders: vi.fn(async (): Promise<void> => undefined),
      startWaitingUnits: vi.fn(async (): Promise<void> => undefined),
      expireApprovedWorkOrders: vi.fn(async (): Promise<void> => undefined),
    };
  }

  function passWithMaintenanceSpies(
    fx: Stores,
    advance: AdvanceLaneRunPort,
    now: () => string,
    spies: ReturnType<typeof maintenanceSpies>,
    driverLease: ConductorDriverLeasePort = fx.driverLease,
  ): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now,
      ...spies,
    });
  }

  it('runs no maintenance step after the driver lease is taken over', async () => {
    const fx = stores();
    await createRun(fx.repo);
    let advanceCalls = 0;
    const advance: AdvanceLaneRunPort = {
      async advanceLaneRun(): Promise<AdvanceLaneRunResult> {
        advanceCalls += 1;
        // The second holder takes over inside the advance that ends the run's turn.
        await fx.driverLease.acquire({
          holderId: HOLDER_2,
          observedFence: 1,
          leaseUntilIso: '2026-10-27T10:11:00.000Z',
          nowIso: LATER,
        });
        return { outcome: 'waiting', reason: 'admission' };
      },
    };
    // NOW at pass start and the run's step, LATER at the renewal before maintenance.
    const times = [NOW, NOW, LATER];
    let index = 0;
    const clock = () => times[Math.min(index++, times.length - 1)];
    const spies = maintenanceSpies();
    const pass = passWithMaintenanceSpies(fx, advance, clock, spies);
    expect(await pass.runPass({ holderId: HOLDER, nowIso: NOW })).toEqual({
      outcome: 'refused',
      reason: 'driver-lease-held',
    });
    expect(advanceCalls).toBe(1);
    expect(spies.releaseHeldWorkOrders).not.toHaveBeenCalled();
    expect(spies.startWaitingUnits).not.toHaveBeenCalled();
    expect(spies.expireApprovedWorkOrders).not.toHaveBeenCalled();
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER_2, fence: 2 });
  });

  it('runs no maintenance step when the clock is invalid after the runs', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    // NOW at pass start and the run's step, then an invalid clock before maintenance.
    const times = [NOW, NOW, 'not-an-iso-time'];
    let index = 0;
    const clock = () => times[Math.min(index++, times.length - 1)];
    const spies = maintenanceSpies();
    const pass = passWithMaintenanceSpies(fx, advance, clock, spies);
    expect(await pass.runPass({ holderId: HOLDER, nowIso: NOW })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(advance.calls).toHaveLength(1);
    expect(spies.releaseHeldWorkOrders).not.toHaveBeenCalled();
    expect(spies.startWaitingUnits).not.toHaveBeenCalled();
    expect(spies.expireApprovedWorkOrders).not.toHaveBeenCalled();
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER, fence: 1 });
  });

  it('renews the driver lease once more before the maintenance steps', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(
      new Map([
        [
          RUN_ID,
          [
            { outcome: 'entered', state: 'dispatching' },
            { outcome: 'entered', state: 'dispatching' },
            { outcome: 'waiting', reason: 'admission' },
          ] as AdvanceLaneRunResult[],
        ],
      ]),
    );
    const events: string[] = [];
    const driverLease = fx.driverLease;
    const wrappedDriver: ConductorDriverLeasePort = {
      read: () => driverLease.read(),
      acquire: (request) => driverLease.acquire(request),
      renew: (request) => {
        events.push('driver-lease');
        return driverLease.renew(request);
      },
      release: (request) => driverLease.release(request),
      check: (request) => driverLease.check(request),
      verifyFence: (token, nowIso) => driverLease.verifyFence(token, nowIso),
    };
    const spies = {
      releaseHeldWorkOrders: vi.fn(async () => { events.push('held-release'); }),
      startWaitingUnits: vi.fn(async () => { events.push('waiting-start'); }),
      expireApprovedWorkOrders: vi.fn(async () => { events.push('approved-expiry'); }),
    };
    const pass = passWithMaintenanceSpies(fx, advance, () => NOW, spies, wrappedDriver);
    expect(await pass.runPass({ holderId: HOLDER, nowIso: NOW })).toMatchObject({ outcome: 'completed' });
    expect(advance.calls).toHaveLength(3);
    expect(events).toEqual([
      'driver-lease', 'driver-lease', 'driver-lease', 'driver-lease',
      'held-release', 'waiting-start', 'approved-expiry',
    ]);
    expect((await fx.driverLease.read())?.leaseUntilIso).toBe('2026-10-27T10:05:00.000Z');
  });

  it('a throwing renewal before the maintenance steps propagates', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map([[RUN_ID, [{ outcome: 'waiting', reason: 'admission' }]]]));
    const failure = new Error('lease record unreadable');
    const driverLease = fx.driverLease;
    let renews = 0;
    const wrappedDriver: ConductorDriverLeasePort = {
      read: () => driverLease.read(),
      acquire: (request) => driverLease.acquire(request),
      renew: (request) => {
        renews += 1;
        if (renews === 2) {
          throw failure;
        }
        return driverLease.renew(request);
      },
      release: (request) => driverLease.release(request),
      check: (request) => driverLease.check(request),
      verifyFence: (token, nowIso) => driverLease.verifyFence(token, nowIso),
    };
    const spies = maintenanceSpies();
    const pass = passWithMaintenanceSpies(fx, advance, () => NOW, spies, wrappedDriver);
    await expect(pass.runPass({ holderId: HOLDER, nowIso: NOW })).rejects.toBe(failure);
    expect(renews).toBe(2);
    expect(advance.calls).toHaveLength(1);
    expect(spies.releaseHeldWorkOrders).not.toHaveBeenCalled();
    expect(spies.startWaitingUnits).not.toHaveBeenCalled();
    expect(spies.expireApprovedWorkOrders).not.toHaveBeenCalled();
  });
});

describe('RunConductorPassUseCase run lease lost mid-pass', () => {
  function refusingRepo(fx: Stores, refuseFromCall: number) {
    const repo = fx.repo;
    let renews = 0;
    return {
      list: () => repo.list(),
      acquireLease: (runId: string, request: Parameters<typeof repo.acquireLease>[1]) => repo.acquireLease(runId, request),
      renewLease: async (runId: string, request: Parameters<typeof repo.renewLease>[1]) => {
        renews += 1;
        if (renews >= refuseFromCall) {
          return { outcome: 'refused', reason: 'lease-not-held' } as never;
        }
        return repo.renewLease(runId, request);
      },
      releaseLease: (runId: string, request: Parameters<typeof repo.releaseLease>[1]) => repo.releaseLease(runId, request),
    };
  }

  it('a run lease refused before the second step stops that run; the pass completes and reports the step that ran', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(
      new Map([[RUN_ID, [{ outcome: 'entered', state: 'dispatching' }, { outcome: 'entered', state: 'running' }] as AdvanceLaneRunResult[]]]),
    );
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: refusingRepo(fx, 2),
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(advance.calls).toHaveLength(1);
    if (result.outcome !== 'completed') return;
    expect(result.runs).toEqual([{ runId: RUN_ID, outcome: 'advanced', steps: [{ outcome: 'entered', state: 'dispatching' }] }]);
  });

  it('a run lease refused before the first step skips the run lease-refused and never advances it', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(new Map());
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: refusingRepo(fx, 1),
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(advance.calls).toHaveLength(0);
    if (result.outcome !== 'completed') return;
    expect(result.runs).toEqual([{ runId: RUN_ID, outcome: 'skipped', reason: 'lease-refused' }]);
  });
});

describe('RunConductorPassUseCase stops from inside a run (KF-34a2)', () => {
  it('a mid-run invalid clock ends the pass with the same refusal', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new ScriptedAdvance(
      new Map([
        [RUN_ID, [{ outcome: 'entered', state: 'dispatching' }, { outcome: 'entered', state: 'running' }] as AdvanceLaneRunResult[]],
      ]),
    );
    // Reads: the pass start, step 1, then an invalid clock before step 2.
    const times = [NOW, NOW, 'not-an-iso-time'];
    let index = 0;
    const clock = () => times[Math.min(index++, times.length - 1)];
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(advance.calls).toHaveLength(1);
  });

  it('a mid-run driver loss still returns the same refusal, with the earlier runs\' reports unchanged', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const runIds: string[] = [];
    let nowValue = NOW;
    const advance: AdvanceLaneRunPort = {
      async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
        runIds.push(request.runId);
        if (request.runId === RUN_ID_2) {
          // After run A's full turn, on B's first step the driver lease lapses
          // and a second driver takes over before B's next step.
          nowValue = LATER;
          await fx.driverLease.acquire({
            holderId: HOLDER_2,
            observedFence: 1,
            leaseUntilIso: '2026-10-27T10:11:00.000Z',
            nowIso: LATER,
          });
          return { outcome: 'entered', state: 'dispatching' };
        }
        return runIds.filter((runId) => runId === RUN_ID).length === 1
          ? { outcome: 'entered', state: 'dispatching' }
          : { outcome: 'waiting', reason: 'admission' };
      },
    };
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => nowValue,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    // Run A's full turn (entered, then waiting admission) ran before B started.
    expect(runIds).toEqual([RUN_ID, RUN_ID, RUN_ID_2]);
    expect(await fx.driverLease.read()).toMatchObject({ holderId: HOLDER_2, fence: 2 });
  });
});

describe('RunConductorPassUseCase session-start gate (KF-34a1)', () => {
  const dispatchStarted = (runId: string): AdvanceLaneRunResult => ({
    outcome: 'acted',
    step: 'dispatch',
    key: `${runId}/r0/dispatch/0/a1`,
    result: 'completed',
    reasonCode: 'dispatch-started',
  });

  const reviewStarted = (runId: string): AdvanceLaneRunResult => ({
    outcome: 'acted',
    step: 'brief-check',
    key: `${runId}/r0/brief-check/0@0123456789ab`,
    result: 'completed',
    reasonCode: 'review-passed',
  });

  /**
   * A scripted advance whose session-start results consult the request's
   * start gate: a denied start is answered `waiting session-stagger` without
   * consuming the queue, exactly like the real advance before its one-way
   * intent. Results that are not session starts (a waiting tail, a reconciled
   * dispatch) are never gated.
   */
  class GatedScriptedAdvance implements AdvanceLaneRunPort {
    readonly calls: { request: AdvanceLaneRunRequest; result: AdvanceLaneRunResult }[] = [];
    private readonly used = new Map<string, number>();
    private gateAsks = 0;

    constructor(
      private readonly queue: ReadonlyMap<string, readonly AdvanceLaneRunResult[]>,
      private readonly parkedAt: () => Promise<LaneRunParkRecord | null> = async () => null,
    ) {}

    get gateAskCount(): number {
      return this.gateAsks;
    }

    private static isSessionStart(result: AdvanceLaneRunResult): boolean {
      return (
        result.outcome === 'acted' &&
        result.result === 'completed' &&
        (result.step === 'dispatch' || result.step === 'brief-check' || result.step === 'code-review')
      );
    }

    async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
      const index = this.used.get(request.runId) ?? 0;
      const results = this.queue.get(request.runId);
      const next: AdvanceLaneRunResult =
        results !== undefined && index < results.length
          ? results[index]
          : { outcome: 'waiting', reason: 'admission' };
      if (GatedScriptedAdvance.isSessionStart(next) && request.startGate !== undefined) {
        this.gateAsks += 1;
        if (!request.startGate.tryStart(request.runId, request.nowIso).ok) {
          this.calls.push({ request, result: { outcome: 'waiting', reason: 'session-stagger' } });
          return { outcome: 'waiting', reason: 'session-stagger' };
        }
      }
      this.calls.push({ request, result: next });
      this.used.set(request.runId, index + 1);
      return next;
    }
  }

  /**
   * A deterministic clock: `sleep` advances it by the awaited amount and
   * records the ms, so no real timer ever runs and the waits are exact.
   */
  function steppingClock(startIso: string) {
    const sleeps: number[] = [];
    let current = Date.parse(startIso);
    return {
      sleeps,
      now: () => new Date(current).toISOString(),
      sleep: async (ms: number): Promise<void> => {
        sleeps.push(ms);
        current += ms;
      },
    };
  }

  function gateUseCase(
    fx: Stores,
    advance: AdvanceLaneRunPort,
    clock: { now: () => string; sleep: (ms: number) => Promise<void> },
    dispatchStaggerMs?: number,
  ): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock.now,
      sleep: clock.sleep,
      ...(dispatchStaggerMs === undefined ? {} : { dispatchStaggerMs }),
    });
  }

  it('two runs that both start a session at concurrency 1: A:start, B:waiting, sleep(20000), B:start', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [dispatchStarted(RUN_ID_2), { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([20_001]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID_2, RUN_ID_2, RUN_ID_2]);
    expect(advance.calls.slice(2).map((call) => call.result)).toEqual([
      { outcome: 'waiting', reason: 'session-stagger' },
      dispatchStarted(RUN_ID_2),
      { outcome: 'waiting', reason: 'admission' },
    ]);
  });

  it('a run whose next step is a review after another run\'s dispatch also waits', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [reviewStarted(RUN_ID_2), { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([20_001]);
    expect(advance.calls.slice(2).map((call) => call.result)).toEqual([
      { outcome: 'waiting', reason: 'session-stagger' },
      reviewStarted(RUN_ID_2),
      { outcome: 'waiting', reason: 'admission' },
    ]);
  });

  it('a single starting run never sleeps', async () => {
    const fx = stores();
    await createRun(fx.repo);
    const advance = new GatedScriptedAdvance(
      new Map([[RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]]]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID]);
  });

  it('a run whose dispatch is the last in the pass causes no trailing sleep (the KF-31 sleep is gone)', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID_2]);
  });

  it('the journal seed makes the first start wait the remainder', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    // A dispatch intent recorded 5 s ago by the previous pass or process
    // seeds the gate: the next start is due 20 s after it, so 15 s remain.
    const seededKeyBuilt = buildLaneRunStepKey({
      runId: RUN_ID_2,
      round: 0,
      step: 'dispatch',
      seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    });
    expect(seededKeyBuilt.ok).toBe(true);
    if (!seededKeyBuilt.ok) throw new Error('fixture must build a step key');
    const seeded = laneRunIntentEntry(
      '01JB0000000000000000000009',
      RUN_ID_2,
      seededKeyBuilt.key,
      'seeded-attempt-1',
      new Date(Date.parse(NOW) - 5_000).toISOString(),
    );
    expect(await fx.journal.append(seeded)).toMatchObject({ outcome: 'appended' });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([15_001]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID, RUN_ID_2]);
    expect(advance.calls[0]!.result).toEqual({ outcome: 'waiting', reason: 'session-stagger' });
    expect(advance.calls[1]!.result).toEqual(dispatchStarted(RUN_ID));
    expect(advance.calls[2]!.result).toEqual({ outcome: 'waiting', reason: 'admission' });
  });

  it('a reconciled dispatch-started result (crash recovery) does not consult the gate', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [{ ...dispatchStarted(RUN_ID), result: 'reconciled' }, { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([]);
    expect(advance.gateAskCount).toBe(0);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID_2]);
  });

  it('after the wait the next run decides its lease on fresh time: a lease that expired during the pause is taken', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await fx.repo.acquireLease(RUN_ID_2, {
      holderId: HOLDER_2,
      observedFence: 0,
      leaseUntilIso: new Date(Date.parse(NOW) + 10_000).toISOString(),
      nowIso: NOW,
    });
    // A dispatch intent the previous pass recorded 5 s ago (with its final
    // result, so the run stays live without a pending action) seeds the gate:
    // the pass's first start waits 15 s, so the pause really happens.
    const seededKeyBuilt = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'dispatch',
      seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    });
    expect(seededKeyBuilt.ok).toBe(true);
    if (!seededKeyBuilt.ok) throw new Error('fixture must build a step key');
    const seedIso = new Date(Date.parse(NOW) - 5_000).toISOString();
    expect(
      await fx.journal.append(
        laneRunIntentEntry('01JB0000000000000000000009', RUN_ID, seededKeyBuilt.key, 'a1', seedIso),
      ),
    ).toMatchObject({ outcome: 'appended' });
    expect(
      await fx.journal.append(
        laneRunResultEntry('01JB0000000000000000000010', RUN_ID, seededKeyBuilt.key, 'refused', null, seedIso),
      ),
    ).toMatchObject({ outcome: 'appended' });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    if (result.outcome !== 'completed') return;
    expect(result.runs.map((run) => run.outcome)).toEqual(['advanced', 'advanced']);
    expect(clock.sleeps).toEqual([15_001]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID, RUN_ID_2]);
  });

  it('a custom dispatchStaggerMs is honoured', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [dispatchStarted(RUN_ID_2), { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock, 500).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([501]);
  });

  const codeReviewStarted = (runId: string): AdvanceLaneRunResult => ({
    outcome: 'acted',
    step: 'code-review',
    key: `${runId}/r0/code-review/0@0123456789ab`,
    result: 'completed',
    reasonCode: 'review-passed',
  });

  it('a run whose next step is a code review after another run\'s dispatch also waits', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [codeReviewStarted(RUN_ID_2), { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([20_001]);
    expect(advance.calls.slice(2).map((call) => call.result)).toEqual([
      { outcome: 'waiting', reason: 'session-stagger' },
      codeReviewStarted(RUN_ID_2),
      { outcome: 'waiting', reason: 'admission' },
    ]);
  });

  it('a timer that fires a millisecond early does not spend an extra stagger step', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [dispatchStarted(RUN_ID_2), { outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    // The fake sleep lands one millisecond short of the requested wait, mimicking
    // a real timer that fires a millisecond early; the +1 overshoot still crosses
    // the slot, so B grants on the immediate retry (no extra stagger step).
    let current = Date.parse(NOW);
    const sleeps: number[] = [];
    const earlyClock = {
      now: () => new Date(current).toISOString(),
      sleep: async (ms: number): Promise<void> => {
        sleeps.push(ms);
        current += ms - 1;
      },
    };
    const result = await gateUseCase(fx, advance, earlyClock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(sleeps).toEqual([20_001]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID_2, RUN_ID_2, RUN_ID_2]);
  });

  it('a journal seed in the future is clamped to this pass\'s now, so the first wait is at most the stagger', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    // A dispatch intent the previous pass recorded 10 minutes in the FUTURE
    // (clock stepped back, skewed process) seeds the gate; clamping to the
    // pass's now makes the first wait the full stagger, not 10 minutes + stagger.
    const seededKeyBuilt = buildLaneRunStepKey({
      runId: RUN_ID_2,
      round: 0,
      step: 'dispatch',
      seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    });
    expect(seededKeyBuilt.ok).toBe(true);
    if (!seededKeyBuilt.ok) throw new Error('fixture must build a step key');
    const futureIso = new Date(Date.parse(NOW) + 600_000).toISOString();
    const seeded = laneRunIntentEntry(
      '01JB0000000000000000000009',
      RUN_ID_2,
      seededKeyBuilt.key,
      'seeded-attempt-1',
      futureIso,
    );
    expect(await fx.journal.append(seeded)).toMatchObject({ outcome: 'appended' });
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const result = await gateUseCase(fx, advance, clock).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(clock.sleeps).toEqual([20_001]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID, RUN_ID_2]);
  });

  it('an unparseable journalled lastStartIso seeds the gate with no seed, not the pass time', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const seededKeyBuilt = buildLaneRunStepKey({
      runId: RUN_ID_2,
      round: 0,
      step: 'dispatch',
      seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    });
    expect(seededKeyBuilt.ok).toBe(true);
    if (!seededKeyBuilt.ok) throw new Error('fixture must build a step key');
    const base = laneRunIntentEntry('01JB0000000000000000000009', RUN_ID_2, seededKeyBuilt.key, 'a1', NOW);
    const unparseable = { ...base, recordedAtIso: 'not-an-iso-time' };
    const advance = new GatedScriptedAdvance(
      new Map([
        [RUN_ID, [dispatchStarted(RUN_ID), { outcome: 'waiting', reason: 'admission' }]],
        [RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]],
      ]),
    );
    const clock = steppingClock(NOW);
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: {
        listForRun: async (runId: string) =>
          runId === RUN_ID_2 ? [unparseable] : await fx.journal.listForRun(runId),
      },
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock.now,
      sleep: clock.sleep,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed' });
    // No seed at all: the first start is granted at once, never seeded with
    // the pass time (which would force a full stagger wait).
    expect(clock.sleeps).toEqual([]);
    expect(advance.calls.map((call) => call.request.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID_2]);
  });
});

describe('RunConductorPassUseCase real advance (KF-34a2)', () => {
  const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
  const COMMIT = 'a'.repeat(40);
  // SEC-5b-2: the frozen brief the harness serves, and the digest that verifies it.
  const BRIEF_PROSE = '# Task\n\nExample lane brief.\n';
  const FROZEN_MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
  const BRIEF_DIGEST = simpleDeterministicHexDigest(BRIEF_PROSE + '\n' + FROZEN_MANIFEST_JSON);
  const CONDUCTED_RUNNER: AttemptRunnerRecord = {
    kind: 'opencode',
    remotePort: 4166,
    host: 'lane-alias-example',
    hostName: 'lane-host-example',
    agent: null,
    model: null,
    variant: null,
  };
  const SEAT_PLAN = {
    version: 1 as const,
    'first-pass': [
      { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
      { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
    ],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  };
  const SEAT_SELECTION = {
    role: 'first-pass' as const,
    seatIndex: 0,
    seatId: 'fp-1',
    model: 'model-example-1',
    tool: 'opencode',
    variant: null,
    agent: null,
  };

  function attemptFixture(id: string): AttemptRecord {
    return {
      id,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: WORKTREE,
      baseCommit: COMMIT,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: BRIEF_DIGEST,
      briefPackagePath: '.lane/brief-package',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      runner: CONDUCTED_RUNNER,
      seatPlan: SEAT_PLAN,
      seatSelection: SEAT_SELECTION,
      stopReason: 'none',
      createdAtIso: NOW,
      updatedAtIso: NOW,
    };
  }

  interface RealHarness {
    readonly runRepo: LaneRunRepositoryAdapter;
    readonly runJournal: LaneRunJournalAdapter;
    readonly attemptRepo: AttemptRepositoryAdapter;
    readonly executionJournal: ExecutionJournalAdapter;
    readonly driverLease: ConductorDriverLeaseAdapter;
    readonly halt: ConductorHaltAdapter;
    readonly dispatchRequests: DispatchAttemptRequest[];
    readonly deps: AdvanceLaneRunDependencies;
  }

  async function realHarness(runs: { runId: string; attemptId: string }[]): Promise<RealHarness> {
    const runRepo = new LaneRunRepositoryAdapter();
    const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attemptRepo = new AttemptRepositoryAdapter();
    const executionJournal = new ExecutionJournalAdapter();
    const driverLease = new ConductorDriverLeaseAdapter();
    const halt = new ConductorHaltAdapter();
    const dispatchRequests: DispatchAttemptRequest[] = [];
    const ulid = freshUlidFactory();
    for (const { runId, attemptId } of runs) {
      const record = runRecord({ runId, attemptIds: [attemptId] });
      expect((await runRepo.create(record)).outcome).toBe('saved');
      await attemptRepo.saveAttempt(attemptFixture(attemptId));
      await executionJournal.saveCapacityReservation({
        id: ulid(),
        attemptId,
        hostId: 'host-example-1',
        slotIndex: 0,
        held: true,
        seatTool: 'opencode',
        reservedAtIso: NOW,
        releasedAtIso: null,
      });
    }
    const deps: AdvanceLaneRunDependencies = {
      runRepo,
      runJournal,
      attemptRepo,
      executionJournal,
      artifactPort: {
        readBriefManifest: async () => FROZEN_MANIFEST_JSON,
        readBriefFile: async () => BRIEF_PROSE,
        verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      },
      reconcileAttempt: {
        reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not-found' }),
      },
      admission: { admit: async () => ({ outcome: 'admitted' }) },
      newUlid: ulid,
      dispatchAttempt: {
        dispatchAttempt: async (request) => {
          dispatchRequests.push(request);
          return { outcome: 'started', attempt: attemptFixture(request.attemptId), sessionId: 'session-example-1' };
        },
      },
      cancelPreparedAttempt: {
        cancelPreparedAttempt: async () => ({ outcome: 'cancelled', attempt: attemptFixture('attempt-cancelled'), capacity: 'released' }),
      },
    };
    return { runRepo, runJournal, attemptRepo, executionJournal, driverLease, halt, dispatchRequests, deps };
  }

  function steppingClockRealAdvance(startIso: string) {
    const sleeps: number[] = [];
    let current = Date.parse(startIso);
    return {
      sleeps,
      now: () => new Date(current).toISOString(),
      sleep: async (ms: number): Promise<void> => {
        sleeps.push(ms);
        current += ms;
      },
    };
  }

  it('two ready runs dispatch through the real advance: first grants, second is denied, sleeps, then grants and dispatches', async () => {
    const h = await realHarness([
      { runId: RUN_ID, attemptId: 'attempt-A' },
      { runId: RUN_ID_2, attemptId: 'attempt-B' },
    ]);
    const clock = steppingClockRealAdvance(NOW);
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: h.driverLease,
      runRepo: h.runRepo,
      runJournal: h.runJournal,
      halt: h.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: new AdvanceLaneRunUseCase(h.deps),
      now: clock.now,
      sleep: clock.sleep,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed, got ' + JSON.stringify(result));
    }
    expect(result.runs.map((run) => run.outcome)).toEqual(['advanced', 'advanced']);
    expect(h.dispatchRequests.map((request) => request.attemptId)).toEqual(['attempt-A', 'attempt-B']);
    expect(result.runs[0]).toMatchObject({ runId: RUN_ID, outcome: 'advanced' });
    if (result.runs[0].outcome !== 'advanced' || result.runs[1].outcome !== 'advanced') {
      throw new Error('expected advanced runs');
    }
    expect(result.runs[0].steps.map((step) => step.outcome)).toEqual(['acted', 'waiting']);
    expect(result.runs[1].steps.map((step) => step.outcome)).toEqual(['waiting', 'acted', 'waiting']);
    expect(clock.sleeps).toEqual([20_001]);
  });

  it('a stop recorded mid-pass is derived fresh at each admission, also in a pool (KF-34b pin)', async () => {
    const h = await realHarness([
      { runId: RUN_ID, attemptId: 'attempt-A' },
      { runId: RUN_ID_2, attemptId: 'attempt-B' },
    ]);
    const realAdvance = new AdvanceLaneRunUseCase({
      ...h.deps,
      runJournal: h.runJournal,
      stopAttempt: {
        stopAttempt: async (request) => ({
          outcome: 'cancelled' as const,
          attempt: attemptFixture(request.attemptId),
          capacityReleased: true,
        }),
      },
    });
    // Run 2's first admission is held, so the stop is recorded while it waits.
    const hold2 = deferredIn<void>();
    let run2Calls = 0;
    const advance: AdvanceLaneRunPort = {
      advanceLaneRun: async (request) => {
        if (request.runId === RUN_ID_2 && run2Calls === 0) {
          run2Calls += 1;
          await hold2.promise;
        }
        return await realAdvance.advanceLaneRun(request);
      },
    };
    const clock = steppingClockRealAdvance(NOW);
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: h.driverLease,
      runRepo: h.runRepo,
      runJournal: h.runJournal,
      halt: h.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock.now,
      sleep: clock.sleep,
      passConcurrency: 2,
    });
    const passPromise = pass.runPass({ holderId: HOLDER, nowIso: NOW });
    // Run 1 dispatches through the real advance while run 2 waits.
    await untilRuns(() => h.dispatchRequests.some((request) => request.attemptId === 'attempt-A'));
    const stop = new RequestLaneRunStopUseCase({ runRepo: h.runRepo, runJournal: h.runJournal });
    expect(
      await stop.requestLaneRunStop({ runId: RUN_ID_2, mode: 'graceful', via: 'cli', entryId: '01JC0000000000000000000001', nowIso: NOW }),
    ).toMatchObject({ outcome: 'stop-recorded' });
    hold2.resolveIn();
    const result = await passPromise;
    expect(result).toMatchObject({ outcome: 'completed' });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    // Run 2's next admission re-derived the stop facts from the journal: the
    // pass passed no cached stop state, and the stop was obeyed mid-pass.
    const run2Report = result.runs.find((run) => run.runId === RUN_ID_2);    expect(run2Report).toBeDefined();
    if (run2Report === undefined || run2Report.outcome !== 'advanced') {
      throw new Error('expected an advanced run 2 report');
    }
    expect(run2Report.steps.some((step) => step.outcome === 'acted' && step.step === 'stop')).toBe(true);  });
});

describe('RunConductorPassUseCase ambiguous intent stop and resume (PT1b3a / HN1)', () => {
  const COMMIT = '0123456789abcdef0123456789abcdef01234567';
  const HEAD12 = '0123456789ab';
  const GATE_KEY = `${RUN_ID}/r0/gate/0@${HEAD12}`;
  const STOP_KEY = `${RUN_ID}/r0/stop/0`;
  const RESUME_KEY = `${RUN_ID}/park/1/resume@cli`;
  const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
  const BRIEF_PROSE = '# Task\n\nExample lane brief.\n';
  const FROZEN_MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
  const BRIEF_DIGEST = simpleDeterministicHexDigest(BRIEF_PROSE + '\n' + FROZEN_MANIFEST_JSON);
  const RUNNER: AttemptRunnerRecord = {
    kind: 'opencode',
    remotePort: 4166,
    host: 'lane-alias-example',
    hostName: 'lane-host-example',
    agent: null,
    model: null,
    variant: null,
  };
  const SEAT_PLAN = {
    version: 1 as const,
    'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  };
  const GATE_PARK: LaneRunParkRecord = { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null };
  const STOP_PARK: LaneRunParkRecord = { reason: 'ambiguous', qualifier: 'stop', parkedFrom: 'running', questionId: null };

  function attempt(overrides: Partial<AttemptRecord>): AttemptRecord {
    return {
      id: 'attempt-example-1',
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: WORKTREE,
      baseCommit: COMMIT,
      state: 'collected',
      outcome: null,
      briefDigest: BRIEF_DIGEST,
      briefPackagePath: '.lane/brief-package',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      runner: RUNNER,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      stopReason: 'none',
      createdAtIso: NOW,
      updatedAtIso: NOW,
      ...overrides,
    };
  }

  const COLLECTED = attempt({
    state: 'collected',
    artifacts: { headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present' },
  });
  const RUNNING = attempt({ state: 'running', sessionId: 'session-example-1', dispatchedTimeLimitSeconds: 2700 });

  function stepKeyOf(step: 'dispatch' | 'stop', attemptOrdinal: number | null): string {
    const built = buildLaneRunStepKey({ runId: RUN_ID, round: 0, step, seatIndex: 0, attemptOrdinal, head12: null, retry: null });
    if (!built.ok) {
      throw new Error('fixture must build a step key');
    }
    return built.key;
  }

  interface Hn1 {
    readonly runRepo: LaneRunRepositoryAdapter;
    readonly journal: LaneRunJournalAdapter;
    readonly workOrderRepo: WorkOrderRepositoryAdapter;
    readonly driverLease: ConductorDriverLeaseAdapter;
    readonly halt: ConductorHaltAdapter;
    readonly ulid: () => string;
    readonly advanceDeps: AdvanceLaneRunDependencies;
  }

  /** HN1's exact shape (or its running twin): a run parked `ambiguous` over an open, ambiguous pending intent. */
  async function hn1(shape: 'gate' | 'stop'): Promise<Hn1> {
    const runRepo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attemptRepo = new AttemptRepositoryAdapter();
    const executionJournal = new ExecutionJournalAdapter();
    const workOrderRepo = new WorkOrderRepositoryAdapter();
    const ulid = freshUlidFactory();
    await workOrderRepo.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: COMMIT,
      ownedPaths: ['src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    expect((await runRepo.create(runRecord())).outcome).toBe('saved');
    expect(
      (await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
    ).toBe('saved');
    expect(
      (
        await runRepo.save(
          runRecord({
            parked: shape === 'gate' ? GATE_PARK : STOP_PARK,
            parkCount: 1,
            revision: 2,
            lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL },
          }),
          { holderId: HOLDER, fence: 1, nowIso: NOW },
        )
      ).outcome,
    ).toBe('saved');
    await attemptRepo.saveAttempt(shape === 'gate' ? COLLECTED : RUNNING);
    await executionJournal.saveCapacityReservation({
      id: ulid(),
      attemptId: 'attempt-example-1',
      hostId: 'host-example-1',
      slotIndex: 0,
      held: false,
      seatTool: 'opencode',
      reservedAtIso: NOW,
      releasedAtIso: NOW,
    });
    const entries =
      shape === 'gate'
        ? [
            laneRunConductEntry(ulid(), RUN_ID, 'gating', NOW),
            laneRunIntentEntry(ulid(), RUN_ID, GATE_KEY, null, NOW),
            laneRunResultEntry(ulid(), RUN_ID, GATE_KEY, 'ambiguous', 'gate-unknown', NOW),
            laneRunConductEntry(ulid(), RUN_ID, 'parked', NOW),
          ]
        : [
            laneRunConductEntry(ulid(), RUN_ID, 'running', NOW),
            laneRunIntentEntry(ulid(), RUN_ID, stepKeyOf('dispatch', 1), 'attempt-example-1', NOW),
            laneRunResultEntry(ulid(), RUN_ID, stepKeyOf('dispatch', 1), 'completed', 'dispatch-started', NOW),
            laneRunIntentEntry(ulid(), RUN_ID, STOP_KEY, null, NOW),
            laneRunResultEntry(ulid(), RUN_ID, STOP_KEY, 'ambiguous', 'stop-unconfirmed', NOW),
            laneRunConductEntry(ulid(), RUN_ID, 'parked', NOW),
          ];
    for (const entry of entries) {
      expect((await journal.append(entry)).outcome).toBe('appended');
    }
    const advanceDeps: AdvanceLaneRunDependencies = {
      runRepo,
      runJournal: journal,
      attemptRepo,
      executionJournal,
      artifactPort: {
        readBriefManifest: async () => FROZEN_MANIFEST_JSON,
        readBriefFile: async () => BRIEF_PROSE,
        verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      },
      reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not-found' }) },
      admission: { admit: async () => ({ outcome: 'admitted' }) },
      workOrderRepo,
      workOrderRelease: workOrderRepo,
      newUlid: ulid,
    };
    return { runRepo, journal, workOrderRepo, driverLease: new ConductorDriverLeaseAdapter(), halt: new ConductorHaltAdapter(), ulid, advanceDeps };
  }

  /** A journal that refuses the first conduct entry for `state`, as a crash would; every other call passes through. */
  function crashOnConduct(journal: LaneRunJournalAdapter, state: string): LaneRunJournalPort {
    let armed = true;
    return {
      append: async (entry) => {
        if (armed && entry.kind === 'conduct' && entry.state === state) {
          armed = false;
          return { outcome: 'refused', reason: 'invalid-entry', detail: null };
        }
        return journal.append(entry);
      },
      listForRun: (runId) => journal.listForRun(runId),
      listForKey: (key) => journal.listForKey(key),
    };
  }

  function passOf(h: Hn1, journals: { advance?: LaneRunJournalPort; resume?: LaneRunJournalPort } = {}): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: h.driverLease,
      runRepo: h.runRepo,
      runJournal: h.journal,
      halt: h.halt,
      resume: new ResumeLaneRunUseCase({ runRepo: h.runRepo, runJournal: journals.resume ?? h.journal, newUlid: h.ulid }),
      advance: new AdvanceLaneRunUseCase({ ...h.advanceDeps, runJournal: journals.advance ?? h.journal }),
      now: () => NOW,
    });
  }

  async function recordStop(h: Hn1): Promise<void> {
    const stop = new RequestLaneRunStopUseCase({ runRepo: h.runRepo, runJournal: h.journal });
    expect(await stop.requestLaneRunStop({ runId: RUN_ID, mode: 'force', via: 'cli', entryId: ENTRY_1, nowIso: NOW })).toMatchObject({
      outcome: 'stop-recorded',
    });
  }

  async function recordResume(h: Hn1): Promise<void> {
    const resume = new ResumeLaneRunUseCase({ runRepo: h.runRepo, runJournal: h.journal, newUlid: h.ulid });
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: ENTRY_1, nowIso: NOW })).toMatchObject({
      outcome: 'resume-recorded',
      key: RESUME_KEY,
    });
  }

  function stepsOf(result: RunConductorPassResult): readonly AdvanceLaneRunResult[] {
    if (result.outcome !== 'completed') {
      throw new Error('expected a completed pass, got ' + JSON.stringify(result));
    }
    const run = result.runs.find((report) => report.runId === RUN_ID);
    if (run === undefined || run.outcome !== 'advanced') {
      throw new Error('expected an advanced run report');
    }
    return run.steps;
  }

  const finalsOf = (entries: readonly LaneRunJournalEntryRecord[], key: string): readonly LaneRunJournalEntryRecord[] =>
    entries.filter((entry) => entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous');

  it('HN1 stop-force: a recorded force stop abandons the ambiguous gate intent, stops the run and releases the work order', async () => {
    const h = await hn1('gate');
    expect(laneRunJournalPendingIntent(await h.journal.listForRun(RUN_ID), RUN_ID)).toEqual({
      key: GATE_KEY,
      step: 'gate',
      reconciliation: 'ambiguous',
    });
    await recordStop(h);

    const result = await passOf(h).runPass({ holderId: HOLDER, nowIso: NOW });

    expect(result).toMatchObject({ outcome: 'completed' });
    expect(stepsOf(result)).toEqual([{ outcome: 'entered', state: 'stopped' }, { outcome: 'done' }]);
    const entries = await h.journal.listForRun(RUN_ID);
    const finals = finalsOf(entries, GATE_KEY);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect((await h.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect((await h.workOrderRepo.findWorkOrderById('wo-example-1'))?.state).toBe('stopped');
  });

  it('HN1 resume: a recorded resume abandons the ambiguous gate intent, conducts to gating and re-gates under a retry key without a duplicate-key write', async () => {
    const h = await hn1('gate');
    await recordResume(h);

    const result = await passOf(h).runPass({ holderId: HOLDER, nowIso: NOW });

    const steps = stepsOf(result);
    expect(steps.some((step) => step.outcome === 'refused')).toBe(false);
    expect(steps[0]).toMatchObject({ outcome: 'not-wired', step: 'gate' });
    const entries = await h.journal.listForRun(RUN_ID);
    const finals = finalsOf(entries, GATE_KEY);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    const abandonedAt = entries.indexOf(finals[0]!);
    const gatingAt = entries.findIndex((entry) => entry.kind === 'conduct' && entry.state === 'gating' && entries.indexOf(entry) > abandonedAt);
    expect(gatingAt).toBeGreaterThan(abandonedAt);
    expect(entries.find((entry) => entry.kind === 'result' && entry.key === RESUME_KEY)).toMatchObject({
      outcome: 'completed',
      reasonCode: 'resumed',
    });
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === GATE_KEY)).toHaveLength(1);
  });

  it('HN1-shape ambiguous stop intent in running resumes and stays running', async () => {
    const h = await hn1('stop');
    await recordResume(h);

    const result = await passOf(h).runPass({ holderId: HOLDER, nowIso: NOW });

    expect(stepsOf(result)).toEqual([{ outcome: 'waiting', reason: 'lane-running' }]);
    const entries = await h.journal.listForRun(RUN_ID);
    const finals = finalsOf(entries, STOP_KEY);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect((await h.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('running');
  });

  it('Crash replay idempotence through real driver pass: a crash after the abandon result on a stop completes the stop on the next pass', async () => {
    const h = await hn1('gate');
    await recordStop(h);

    const crashed = await passOf(h, { advance: crashOnConduct(h.journal, 'stopped') }).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(stepsOf(crashed)).toEqual([expect.objectContaining({ outcome: 'refused', reason: 'journal-refused' })]);
    const afterCrash = await h.journal.listForRun(RUN_ID);
    expect(finalsOf(afterCrash, GATE_KEY)).toHaveLength(1);
    expect(laneRunJournalState(afterCrash, RUN_ID)).toBe('parked');

    const second = await passOf(h).runPass({ holderId: HOLDER, nowIso: SOON });
    expect(stepsOf(second)).toEqual([{ outcome: 'entered', state: 'stopped' }, { outcome: 'done' }]);
    const entries = await h.journal.listForRun(RUN_ID);
    const finals = finalsOf(entries, GATE_KEY);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect((await h.workOrderRepo.findWorkOrderById('wo-example-1'))?.state).toBe('stopped');
  });

  it('Crash replay idempotence through real driver pass: a crash after the abandon result on a resume finishes the resume on the next pass', async () => {
    const h = await hn1('gate');
    await recordResume(h);

    const crashed = await passOf(h, { resume: crashOnConduct(h.journal, 'gating') }).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(crashed).toMatchObject({ outcome: 'completed' });
    const afterCrash = await h.journal.listForRun(RUN_ID);
    expect(finalsOf(afterCrash, GATE_KEY)).toHaveLength(1);
    expect(laneRunJournalState(afterCrash, RUN_ID)).toBe('parked');
    expect((await h.runRepo.get(RUN_ID))?.parked).toEqual(GATE_PARK);

    const second = await passOf(h).runPass({ holderId: HOLDER, nowIso: SOON });
    expect(stepsOf(second).some((step) => step.outcome === 'refused')).toBe(false);
    const entries = await h.journal.listForRun(RUN_ID);
    const finals = finalsOf(entries, GATE_KEY);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'intent-abandoned-by-operator' });
    expect(entries.find((entry) => entry.kind === 'result' && entry.key === RESUME_KEY)).toMatchObject({
      outcome: 'completed',
      reasonCode: 'resumed',
    });
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'gating')).toBe(true);
  });
});

/** A deferred for the KF-34b pool tests: resolve-only, no real timer. */
function deferredIn<T>(): {
  readonly promise: Promise<T>;
  readonly resolveIn: (value: T) => void;
} {
  let resolveIn!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolveIn = res;
  });
  return { promise, resolveIn };
}

/** Yield to the event loop until `condition` holds; scheduling only, no real timer. */
async function untilRuns(condition: () => boolean): Promise<void> {
  for (let turns = 0; turns < 1000 && !condition(); turns += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(condition()).toBe(true);
}

describe('RunConductorPassUseCase pass pool (KF-34b)', () => {
  const RUN_ID_3 = 'run-01JB0000000000000000000002';

  function deferred<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
  } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  /** Yield to the event loop until `condition` holds; scheduling only, no real timer. */
  async function until(condition: () => boolean): Promise<void> {
    for (let turns = 0; turns < 1000 && !condition(); turns += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(condition()).toBe(true);
  }

  type AdvanceStep = AdvanceLaneRunResult | Promise<AdvanceLaneRunResult>;

  /**
   * A traced advance fake for the pool: every call records `in:<run>` before
   * awaiting its handler and `out:<run>` after, so an ordered trace pins what
   * overlapped and in which order things finished.
   */
  class ConcurrentAdvance implements AdvanceLaneRunPort {
    readonly trace: string[] = [];
    readonly requests: AdvanceLaneRunRequest[] = [];
    private readonly used = new Map<string, number>();

    constructor(private readonly handler: (request: AdvanceLaneRunRequest, call: number) => AdvanceStep) {}

    callsOf(runId: string): number {
      return this.requests.filter((request) => request.runId === runId).length;
    }

    async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
      const call = this.used.get(request.runId) ?? 0;
      this.used.set(request.runId, call + 1);
      this.requests.push(request);
      this.trace.push(`in:${request.runId}`);
      const result = await this.handler(request, call);
      this.trace.push(`out:${request.runId}`);
      return result;
    }
  }

  function poolUseCase(
    fx: Stores,
    advance: AdvanceLaneRunPort,
    extra: Partial<RunConductorPassDependencies> = {},
  ): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
      ...extra,
    });
  }

  const admission: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission' };

  /** A deferred that can also reject: a held step that later throws. */
  function settleable<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (error: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /**
   * An advance port with no async wrapper: a held step's promise is returned
   * as is, so the microtask hops between a settle and the pass's resumption
   * are the pass's own. The microtask tests below depend on that.
   */
  class DirectAdvance implements AdvanceLaneRunPort {
    readonly requests: AdvanceLaneRunRequest[] = [];
    private readonly used = new Map<string, number>();

    constructor(private readonly handler: (request: AdvanceLaneRunRequest, call: number) => Promise<AdvanceLaneRunResult>) {}

    callsOf(runId: string): number {
      return this.requests.filter((request) => request.runId === runId).length;
    }

    advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
      const call = this.used.get(request.runId) ?? 0;
      this.used.set(request.runId, call + 1);
      this.requests.push(request);
      return this.handler(request, call);
    }
  }

  const clearHalt: ConductorHaltState = { state: 'clear', record: null };

  /**
   * A halt port whose next read, once armed, returns a held promise as is (no
   * async wrapper), so the reader resumes exactly one microtask after the hold
   * is released.
   */
  function heldHalt(fx: Stores): {
    readonly port: { read: () => Promise<ConductorHaltState> };
    readonly hold: ReturnType<typeof settleable<ConductorHaltState>>;
    arm: () => void;
    readonly held: () => boolean;
  } {
    const hold = settleable<ConductorHaltState>();
    let armed = false;
    let held = false;
    return {
      port: {
        read: (): Promise<ConductorHaltState> => {
          if (armed) {
            armed = false;
            held = true;
            return hold.promise;
          }
          return fx.halt.read();
        },
      },
      hold,
      arm: () => {
        armed = true;
      },
      held: () => held,
    };
  }

  it('at concurrency 2 the third run enters only after one of the first two finishes', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await createRun(fx.repo, { runId: RUN_ID_3 });
    const hold1 = deferred<AdvanceLaneRunResult>();
    const hold2 = deferred<AdvanceLaneRunResult>();
    const advance = new ConcurrentAdvance((request, call) => {
      if (call === 0 && request.runId === RUN_ID) {
        return hold1.promise;
      }
      if (call === 0 && request.runId === RUN_ID_2) {
        return hold2.promise;
      }
      return admission;
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2 }).runPass({ holderId: HOLDER, nowIso: NOW });
    await until(() => advance.trace.includes(`in:${RUN_ID}`) && advance.trace.includes(`in:${RUN_ID_2}`));
    // Both workers are busy; the third run waits in the queue.
    expect(advance.trace.some((entry) => entry.includes(RUN_ID_3))).toBe(false);
    hold1.resolve(admission);
    await until(() => advance.trace.includes(`in:${RUN_ID_3}`));
    expect(advance.trace.indexOf(`in:${RUN_ID_3}`)).toBeGreaterThan(advance.trace.indexOf(`out:${RUN_ID}`));
    hold2.resolve(admission);
    const result = await passPromise;
    expect(result).toMatchObject({ outcome: 'completed', progressed: false });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs.map((run) => run.runId)).toEqual([RUN_ID, RUN_ID_2, RUN_ID_3]);
  });

  it('runs finishing in reverse order still report and draw attention in list order', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const hold1 = deferred<AdvanceLaneRunResult>();
    const grace: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'stop-grace-exceeded' };
    const advance = new ConcurrentAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      // RUN_ID_2 also drains past its grace, and finishes while run 1's first
      // step is still held.
      return request.runId === RUN_ID_2 && call === 0 ? grace : admission;
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2 }).runPass({ holderId: HOLDER, nowIso: NOW });
    // Run 2 finishes completely while run 1's first step is still held.
    await until(() => advance.trace.includes(`out:${RUN_ID_2}`));
    hold1.resolve(grace);
    const result = await passPromise;
    expect(result).toMatchObject({ outcome: 'completed' });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    expect(result.runs.map((run) => run.runId)).toEqual([RUN_ID, RUN_ID_2]);
    // Both runs drained past their grace; the attention entries follow list
    // order even though RUN_ID_2 finished first.
    expect(result.attention).toEqual([
      { runId: RUN_ID, kind: 'stop-grace-exceeded' },
      { runId: RUN_ID_2, kind: 'stop-grace-exceeded' },
    ]);
  });

  it('a worker whose advance rejects: the sibling finishes, no new step starts, and the pass rejects after the join', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await createRun(fx.repo, { runId: RUN_ID_3 });
    const releases: string[] = [];
    const repo = fx.repo;
    const wrappedRepo = {
      list: () => repo.list(),
      acquireLease: (runId: string, request: Parameters<typeof repo.acquireLease>[1]) => repo.acquireLease(runId, request),
      renewLease: (runId: string, request: Parameters<typeof repo.renewLease>[1]) => repo.renewLease(runId, request),
      releaseLease: (runId: string, request: Parameters<typeof repo.releaseLease>[1]) => {
        releases.push(runId);
        return repo.releaseLease(runId, request);
      },
    };
    const hold1 = deferred<AdvanceLaneRunResult>();
    const error = new Error('advance exploded');
    const advance = new ConcurrentAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      if (request.runId === RUN_ID_2) {
        throw error;
      }
      return admission;
    });
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: wrappedRepo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
      passConcurrency: 2,
    });
    const passPromise = pass.runPass({ holderId: HOLDER, nowIso: NOW });
    let settled = false;
    passPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await until(() => advance.trace.includes(`in:${RUN_ID}`) && advance.trace.includes(`in:${RUN_ID_2}`));
    // The rejection latched the stop while run 1's step is still in flight;
    // the pass is still pending.
    expect(advance.trace).not.toContain(`out:${RUN_ID}`);
    for (let turns = 0; turns < 25; turns += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(settled).toBe(false);
    // The sibling's held step resolves with a non-finishing step: the latched
    // stop must end its turn without a second call, and the queued run 3 is
    // never advanced.
    hold1.resolve({ outcome: 'entered', state: 'dispatching' });
    const caught = await passPromise.then(
      () => 'resolved' as const,
      (thrown: unknown) => thrown,
    );
    expect(caught).toBe(error);
    // The sibling's in-flight step finished and is its only step; nothing new started.
    expect(advance.callsOf(RUN_ID)).toBe(1);
    expect(advance.callsOf(RUN_ID_2)).toBe(1);
    expect(advance.callsOf(RUN_ID_3)).toBe(0);
    expect(advance.trace).toContain(`out:${RUN_ID}`);
    // No lease was released before (or by) the pass: they are still held.
    expect(releases).toEqual([]);
    expect(await pass.releaseLeases({ holderId: HOLDER, nowIso: SOON })).toEqual({ released: 3, releaseFailed: false });
  });

  it('a driver-lease loss while a sibling sleeps on the start gate: the pass joins it, it never advances again and no further run is leased', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await createRun(fx.repo, { runId: RUN_ID_3 });
    const dispatchStarted = (runId: string): AdvanceLaneRunResult => ({
      outcome: 'acted',
      step: 'dispatch',
      key: `${runId}/r0/dispatch/0/a1`,
      result: 'completed',
      reasonCode: 'dispatch-started',
    });
    // Run 2 really waits on the start gate: its sleep is held until released.
    const holdSleep = deferred<void>();
    let sleepCalls = 0;
    const sleep = (): Promise<void> => {
      sleepCalls += 1;
      return holdSleep.promise;
    };
    // Run 1 claims the start, then holds inside its first step.
    const holdRun1 = deferred<void>();
    const advance = new ConcurrentAdvance(async (request, call) => {
      if (call === 0 && request.startGate !== undefined) {
        if (!request.startGate.tryStart(request.runId, request.nowIso).ok) {
          return { outcome: 'waiting', reason: 'session-stagger' };
        }
        if (request.runId === RUN_ID) {
          await holdRun1.promise;
        }
        return dispatchStarted(request.runId);
      }
      return admission;
    });
    const acquired: string[] = [];
    const repo = fx.repo;
    const runRepo = {
      list: () => repo.list(),
      acquireLease: (runId: string, request: Parameters<typeof repo.acquireLease>[1]) => {
        acquired.push(runId);
        return repo.acquireLease(runId, request);
      },
      renewLease: (runId: string, request: Parameters<typeof repo.renewLease>[1]) => repo.renewLease(runId, request),
      releaseLease: (runId: string, request: Parameters<typeof repo.releaseLease>[1]) => repo.releaseLease(runId, request),
    };
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2, sleep, runRepo }).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });
    let settled = false;
    const outcome = passPromise.then(
      (result) => {
        settled = true;
        return result;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      },
    );
    // Run 1 holds the start; run 2 was denied and is asleep on the gate.
    await until(() => advance.trace.includes(`in:${RUN_ID}`) && sleepCalls === 1);
    // A second driver takes the lease over while run 2 sleeps; run 1's next
    // renewal loses it and ends the pass.
    expect(
      await fx.driverLease.acquire({
        holderId: HOLDER_2,
        observedFence: 1,
        leaseUntilIso: '2026-10-27T10:11:00.000Z',
        nowIso: LATER,
      }),
    ).toMatchObject({ outcome: 'ok' });
    holdRun1.resolve();
    await until(() => advance.trace.includes(`out:${RUN_ID}`));
    for (let turns = 0; turns < 25; turns += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // The pass waits for the sleeping worker: it has not returned yet.
    expect(settled).toBe(false);
    holdSleep.resolve();
    expect(await outcome).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    // The woken worker never advanced again, and no worker leased run 3.
    expect(advance.callsOf(RUN_ID_2)).toBe(1);
    expect(sleepCalls).toBe(1);
    expect(acquired).not.toContain(RUN_ID_3);
  });

  it('an invalid clock latches the stop in the same microtask: a sibling woken in that turn never starts a step', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    await createRun(fx.repo, { runId: RUN_ID_3 });
    const halt = heldHalt(fx);
    // The clock read that turns invalid also releases run 1's held halt read,
    // so run 1 resumes in the very next microtask after the invalid read.
    let failNextClock = false;
    const now = (): string => {
      if (failNextClock) {
        failNextClock = false;
        halt.hold.resolve(clearHalt);
        return 'not-an-iso-time';
      }
      return NOW;
    };
    const hold1 = settleable<AdvanceLaneRunResult>();
    const hold2 = settleable<AdvanceLaneRunResult>();
    const advance = new DirectAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      if (request.runId === RUN_ID_2 && call === 0) {
        return hold2.promise;
      }
      return Promise.resolve(admission);
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2, halt: halt.port, now }).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });
    await until(() => advance.callsOf(RUN_ID) === 1 && advance.callsOf(RUN_ID_2) === 1);
    // Run 1 moves on to its second step and parks on the held halt read.
    halt.arm();
    hold1.resolve({ outcome: 'entered', state: 'dispatching' });
    await until(() => halt.held());
    // Run 2 finishes; its worker takes run 3, whose fresh clock read is invalid.
    failNextClock = true;
    hold2.resolve(admission);
    expect(await passPromise).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(advance.callsOf(RUN_ID)).toBe(1);
    expect(advance.callsOf(RUN_ID_3)).toBe(0);
  });

  it('a throw in one worker latches the stop in the same microtask: a sibling woken in that turn never starts a step', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const halt = heldHalt(fx);
    const hold1 = settleable<AdvanceLaneRunResult>();
    const holdThrow = settleable<AdvanceLaneRunResult>();
    const advance = new DirectAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      if (request.runId === RUN_ID_2 && call === 0) {
        return holdThrow.promise;
      }
      return Promise.resolve(admission);
    });
    const error = new Error('advance exploded');
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2, halt: halt.port }).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });
    const caught = passPromise.then(
      () => 'resolved' as const,
      (thrown: unknown) => thrown,
    );
    await until(() => advance.callsOf(RUN_ID) === 1 && advance.callsOf(RUN_ID_2) === 1);
    // Run 1 moves on to its second step and parks on the held halt read.
    halt.arm();
    hold1.resolve({ outcome: 'entered', state: 'dispatching' });
    await until(() => halt.held());
    // One synchronous turn: run 2's step rejects, then run 1's halt read resolves.
    holdThrow.reject(error);
    halt.hold.resolve(clearHalt);
    expect(await caught).toBe(error);
    // Run 1 resumed after the throw and saw the latched stop: no second step.
    expect(advance.callsOf(RUN_ID)).toBe(1);
  });

  it('a worker whose sibling latched the stop does not sleep on the start gate', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const hold2 = deferred<AdvanceLaneRunResult>();
    const holdThrow = deferred<void>();
    let sleepCalls = 0;
    const sleep = async (): Promise<void> => {
      sleepCalls += 1;
    };
    const error = new Error('advance exploded');
    const advance = new ConcurrentAdvance(async (request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        // Held, then thrown, only after the sibling's step is in flight too.
        await holdThrow.promise;
        throw error;
      }
      if (request.runId === RUN_ID_2 && call === 0) {
        return hold2.promise;
      }
      return admission;
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2, sleep }).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });
    await until(() => advance.trace.includes(`in:${RUN_ID}`) && advance.trace.includes(`in:${RUN_ID_2}`));
    holdThrow.resolve();
    // Run 1's rejection latched the stop while run 2's step is still held.
    for (let turns = 0; turns < 5; turns += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Run 2's held step now denies the start: the latched stop must be checked
    // before the sleep, so the worker never sleeps.
    hold2.resolve({ outcome: 'waiting', reason: 'session-stagger' });
    const caught = await passPromise.then(
      () => 'resolved' as const,
      (thrown: unknown) => thrown,
    );
    expect(caught).toBe(error);
    expect(sleepCalls).toBe(0);
    expect(advance.callsOf(RUN_ID_2)).toBe(1);
  });

  it('a run-lease loss stops only that run; the sibling keeps advancing', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const repo = fx.repo;
    const renewCounts = new Map<string, number>([
      [RUN_ID, 0],
      [RUN_ID_2, 0],
    ]);
    const wrappedRepo = {
      list: () => repo.list(),
      acquireLease: (runId: string, request: Parameters<typeof repo.acquireLease>[1]) => repo.acquireLease(runId, request),
      renewLease: (runId: string, request: Parameters<typeof repo.renewLease>[1]) => {
        renewCounts.set(runId, (renewCounts.get(runId) ?? 0) + 1);
        if (runId === RUN_ID && (renewCounts.get(runId) ?? 0) >= 2) {
          return Promise.resolve({ outcome: 'refused', reason: 'lease-not-held' } as never);
        }
        return repo.renewLease(runId, request);
      },
      releaseLease: (runId: string, request: Parameters<typeof repo.releaseLease>[1]) => repo.releaseLease(runId, request),
    };
    const entered = (state: 'dispatching' | 'running'): AdvanceLaneRunResult => ({ outcome: 'entered', state });
    const advance = new ConcurrentAdvance((request, call) => {
      if (request.runId === RUN_ID) {
        return entered(call === 0 ? 'dispatching' : 'running');
      }
      return call < 2 ? entered(call === 0 ? 'dispatching' : 'running') : admission;
    });
    const pass = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: wrappedRepo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
      passConcurrency: 2,
    });
    const result = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    if (result.outcome !== 'completed') {
      throw new Error('expected completed');
    }
    // Run 1 lost its lease before its second step and keeps the step that ran;
    // run 2 was never touched by that loss.
    expect(result.runs[0]).toMatchObject({ runId: RUN_ID, outcome: 'advanced' });
    if (result.runs[0].outcome !== 'advanced') {
      throw new Error('expected advanced');
    }
    expect(result.runs[0].steps).toEqual([entered('dispatching')]);
    expect(advance.callsOf(RUN_ID)).toBe(1);
    expect(advance.callsOf(RUN_ID_2)).toBe(3);
  });

  it('the pass promise stays pending while an in-flight step is unresolved, even after the sibling stopped', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const hold1 = deferred<AdvanceLaneRunResult>();
    const advance = new ConcurrentAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      return admission;
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2 }).runPass({ holderId: HOLDER, nowIso: NOW });
    let settled = false;
    passPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // Run 2's worker is done; run 1's step is still in flight.
    await until(() => advance.trace.includes(`out:${RUN_ID_2}`));
    for (let turns = 0; turns < 25; turns += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(settled).toBe(false);
    hold1.resolve(admission);
    const result = await passPromise;
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(settled).toBe(true);
  });

  it('a halt recorded during run 1\'s long step: run 2\'s next advance receives halted true', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const hold1 = deferred<AdvanceLaneRunResult>();
    const hold2 = deferred<AdvanceLaneRunResult>();
    const advance = new ConcurrentAdvance((request, call) => {
      if (request.runId === RUN_ID && call === 0) {
        return hold1.promise;
      }
      if (request.runId === RUN_ID_2 && call === 0) {
        return hold2.promise;
      }
      return admission;
    });
    const passPromise = poolUseCase(fx, advance, { passConcurrency: 2 }).runPass({ holderId: HOLDER, nowIso: NOW });
    // Both workers are inside their first advance (each already read the halt
    // marker as false for that step).
    await until(() => advance.trace.includes(`in:${RUN_ID}`) && advance.trace.includes(`in:${RUN_ID_2}`));
    await fx.halt.set({ halted: true, nowIso: NOW });
    hold1.resolve(admission);
    hold2.resolve({ outcome: 'entered', state: 'dispatching' });
    const result = await passPromise;
    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    // Run 1's step was admitted before the halt; run 2's next admission read it fresh.
    expect(advance.requests[0]).toMatchObject({ runId: RUN_ID, halted: false });
    expect(advance.requests[1]).toMatchObject({ runId: RUN_ID_2, halted: false });
    expect(advance.requests[2]).toMatchObject({ runId: RUN_ID_2, halted: true });
  });

  it('two dispatching runs at concurrency 2 start at least dispatchStaggerMs apart', async () => {
    const fx = stores();
    await createRun(fx.repo);
    await createRun(fx.repo, { runId: RUN_ID_2 });
    const dispatchStarted = (runId: string): AdvanceLaneRunResult => ({
      outcome: 'acted',
      step: 'dispatch',
      key: `${runId}/r0/dispatch/0/a1`,
      result: 'completed',
      reasonCode: 'dispatch-started',
    });
    const grantedStarts: { readonly runId: string; readonly nowIso: string }[] = [];
    // A per-run index managed here: a denied session start does not consume
    // the queue, exactly like the real advance before its one-way intent.
    const nextIndex = new Map<string, number>();
    const advance = new ConcurrentAdvance((request) => {
      const index = nextIndex.get(request.runId) ?? 0;
      const next = index === 0 ? dispatchStarted(request.runId) : admission;
      if (next.outcome === 'acted' && request.startGate !== undefined) {
        if (!request.startGate.tryStart(request.runId, request.nowIso).ok) {
          return { outcome: 'waiting', reason: 'session-stagger' };
        }
        grantedStarts.push({ runId: request.runId, nowIso: request.nowIso });
      }
      nextIndex.set(request.runId, index + 1);
      return next;
    });
    // The fake sleep advances the clock by the awaited amount, so the wait is
    // exact and no real timer runs.
    let current = Date.parse(NOW);
    const clock = {
      now: () => new Date(current).toISOString(),
      sleep: async (ms: number): Promise<void> => {
        current += ms;
      },
    };
    const staggerMs = 500;
    const result = await new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: clock.now,
      sleep: clock.sleep,
      dispatchStaggerMs: staggerMs,
      passConcurrency: 2,
    }).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'completed', progressed: true });
    expect(grantedStarts).toHaveLength(2);
    const ordered = [...grantedStarts].sort((left, right) => left.nowIso.localeCompare(right.nowIso));
    const gap = Date.parse(ordered[1]!.nowIso) - Date.parse(ordered[0]!.nowIso);
    expect(gap).toBeGreaterThanOrEqual(staggerMs);
  });
});

describe('ConductorDriverLeaseKeeper loss latch and expiry monotonicity (KF-34b)', () => {
  it('a throwing port latches a driver-lease-refused loss before rethrowing, and a later call never retries it', async () => {
    let portCalls = 0;
    const driverLease: ConductorDriverLeasePort = {
      read: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
      acquire: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
      renew: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
      release: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
      check: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
      verifyFence: async () => {
        portCalls += 1;
        throw new Error('storage exploded');
      },
    };
    const keeper = new ConductorDriverLeaseKeeper({ driverLease, holderId: HOLDER, now: () => NOW });
    await expect(keeper.renew()).rejects.toThrow('storage exploded');
    expect(portCalls).toBe(1);
    // The sibling worker's call answers the latched loss without touching the port.
    await expect(keeper.renew()).resolves.toEqual({ outcome: 'lost', reason: 'driver-lease-refused' });
    expect(portCalls).toBe(1);
  });

  it('a clock set backwards between two renewals never shortens the lease the keeper sends', async () => {
    const fx = stores();
    const renews: LeaseRenewRequest[] = [];
    const driverLease = fx.driverLease;
    const wrappedDriver: ConductorDriverLeasePort = {
      read: () => driverLease.read(),
      acquire: (request) => driverLease.acquire(request),
      renew: (request) => {
        renews.push(request);
        return driverLease.renew(request);
      },
      release: (request) => driverLease.release(request),
      check: (request) => driverLease.check(request),
      verifyFence: (token, nowIso) => driverLease.verifyFence(token, nowIso),
    };
    let current = Date.parse(NOW);
    const keeper = new ConductorDriverLeaseKeeper({
      driverLease: wrappedDriver,
      holderId: HOLDER,
      now: () => new Date(current).toISOString(),
    });
    const first = await keeper.renew();
    expect(first).toMatchObject({ outcome: 'held' });
    expect((await driverLease.read())?.leaseUntilIso).toBe(new Date(Date.parse(NOW) + 5 * 60 * 1000).toISOString());
    // The clock steps back a minute between the two renewals.
    current -= 60_000;
    const second = await keeper.renew();
    expect(second).toMatchObject({ outcome: 'held' });
    expect(renews).toHaveLength(1);
    // The renewal sends the last sent expiry, never the stepped-back one.
    expect(renews[0]!.leaseUntilIso).toBe(new Date(Date.parse(NOW) + 5 * 60 * 1000).toISOString());
  });
});

describe('RunConductorPassUseCase run discovery', () => {
  it('a run created between two passes by the same holder is advanced by the second pass and not by the first', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance(new Map([[RUN_ID_2, [{ outcome: 'waiting', reason: 'admission' }]]]));
    let clock = NOW;
    const pass = useCase(fx, advance, undefined, () => clock);

    const first = await pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(first).toMatchObject({ outcome: 'completed', runs: [] });
    expect(advance.calls).toEqual([]);

    await createRun(fx.repo, { runId: RUN_ID_2 });
    clock = SOON;

    const second = await pass.runPass({ holderId: HOLDER, nowIso: SOON });
    if (second.outcome !== 'completed') {
      throw new Error(`expected the second pass to complete, got: ${second.outcome} / ${second.reason}`);
    }
    expect(second.runs).toEqual([{ runId: RUN_ID_2, outcome: 'advanced', steps: [{ outcome: 'waiting', reason: 'admission' }] }]);
    expect(advance.calls).toHaveLength(1);
    expect(advance.calls[0]!.request.runId).toBe(RUN_ID_2);
  });
});

describe('RunConductorPassUseCase orphan capacity reservations (ORR1)', () => {
  const REAP_REQUEST_AT = (nowIso: string) => ({ dryRun: false, nowIso, releaseUnstartedNoAttempt: true });

  function passOver(
    fx: Stores,
    orphanReservations: RunConductorPassDependencies['orphanReservations'],
    options: { readonly now?: () => string; readonly orphanReservationsDeadlineMs?: number } = {},
  ): RunConductorPassUseCase {
    return new RunConductorPassUseCase({
      isProxy: types.isProxy,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: new ScriptedAdvance(new Map()),
      now: options.now ?? (() => NOW),
      ...(orphanReservations === undefined ? {} : { orphanReservations }),
      ...(options.orphanReservationsDeadlineMs === undefined ? {} : { orphanReservationsDeadlineMs: options.orphanReservationsDeadlineMs }),
    });
  }

  function claim(attemptId: string, id: string) {
    return {
      id,
      attemptId,
      hostId: 'host-1',
      held: true,
      seatTool: 'opencode' as const,
      reservedAtIso: NOW,
      releasedAtIso: null,
    };
  }

  it('releases a reservation whose start crashed before the attempt write on the next pass past the grace window', async () => {
    const fx = stores();
    const executionJournal = new ExecutionJournalAdapter();
    const attemptRepo = new AttemptRepositoryAdapter();
    const reaper = new ReapOrphanReservationsUseCase({
      executionJournal,
      runRepo: fx.repo,
      runJournal: fx.journal,
      attemptRepo,
      newUlid: freshUlidFactory(),
    });
    // The crash: the start reserved the only slot and died before it wrote its attempt record.
    const reserved = await executionJournal.reserveCapacityAtomically({
      attemptId: 'attempt-crashed',
      maxSlots: 1,
      record: claim('attempt-crashed', 'res-crashed'),
    });
    expect(reserved.outcome).toBe('reserved');
    expect(await attemptRepo.findAttemptById('attempt-crashed')).toBeNull();
    // The queued start of the same work order finds no free slot.
    const queuedBefore = await executionJournal.reserveCapacityAtomically({
      attemptId: 'attempt-queued',
      maxSlots: 1,
      record: claim('attempt-queued', 'res-queued'),
    });
    expect(queuedBefore).toMatchObject({ outcome: 'no-free-slot', heldCount: 1, maxSlots: 1 });

    let clock = SOON;
    const pass = passOver(fx, reaper, { now: () => clock });

    // Inside the grace window (2 minutes) the pass leaves the reservation alone.
    expect(await pass.runPass({ holderId: HOLDER, nowIso: SOON })).toMatchObject({ outcome: 'completed' });
    expect((await executionJournal.listActiveReservations()).map((entry) => entry.id)).toEqual(['res-crashed']);

    // Past the grace window (6 minutes) the next completed pass releases it.
    clock = LATER;
    expect(await pass.runPass({ holderId: HOLDER, nowIso: LATER })).toMatchObject({ outcome: 'completed' });
    expect(await executionJournal.listActiveReservations()).toEqual([]);
    const queuedAfter = await executionJournal.reserveCapacityAtomically({
      attemptId: 'attempt-queued',
      maxSlots: 1,
      record: claim('attempt-queued', 'res-queued'),
    });
    expect(queuedAfter).toMatchObject({ outcome: 'reserved' });
  });

  it('does not release the reservation of an attempt that was written, however old the reservation is', async () => {
    const fx = stores();
    const executionJournal = new ExecutionJournalAdapter();
    const attemptRepo = new AttemptRepositoryAdapter();
    const reaper = new ReapOrphanReservationsUseCase({
      executionJournal,
      runRepo: fx.repo,
      runJournal: fx.journal,
      attemptRepo,
      newUlid: freshUlidFactory(),
    });
    await executionJournal.reserveCapacityAtomically({ attemptId: 'attempt-live', maxSlots: 1, record: claim('attempt-live', 'res-live') });
    await attemptRepo.saveAttempt({
      id: 'attempt-live',
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/wt',
      baseCommit: 'a'.repeat(40),
      state: 'running',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
      outcome: null,
      briefDigest: null,
      briefPackagePath: null,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
    } as AttemptRecord);

    expect(await passOver(fx, reaper, { now: () => LATER }).runPass({ holderId: HOLDER, nowIso: LATER })).toMatchObject({ outcome: 'completed' });
    expect((await executionJournal.listActiveReservations()).map((entry) => entry.id)).toEqual(['res-live']);
  });

  it('calls the reaper once per completed pass with releaseUnstartedNoAttempt set and never on a refused pass', async () => {
    const fx = stores();
    const reap = vi.fn(async () => ({ outcome: 'unknown', reason: 'runs-unreadable' }) as const);
    const pass = passOver(fx, { reapOrphanReservations: reap });

    expect(await pass.runPass({ holderId: HOLDER, nowIso: NOW })).toMatchObject({ outcome: 'completed' });
    expect(reap).toHaveBeenCalledTimes(1);
    expect(reap).toHaveBeenLastCalledWith(REAP_REQUEST_AT(NOW));

    // Another holder while the driver lease is live: the pass is refused and reaps nothing.
    expect(await pass.runPass({ holderId: HOLDER_2, nowIso: SOON })).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(reap).toHaveBeenCalledTimes(1);
  });

  it('completes the pass even when orphanReservations throws or exceeds its deadline', async () => {
    const outcomes: readonly (readonly [string, () => Promise<unknown>, number | undefined])[] = [
      ['a rejection', () => Promise.reject(new Error('store down')), undefined],
      ['a refusal', () => Promise.resolve({ outcome: 'refused', reason: 'invalid-request' }), undefined],
      ['an unknown outcome', () => Promise.resolve({ outcome: 'unknown', reason: 'reservations-unreadable' }), undefined],
      ['an answer that never comes', () => new Promise(() => undefined), 20],
    ];
    for (const [name, answer, deadlineMs] of outcomes) {
      const fx = stores();
      const reap = vi.fn(answer);
      let settled = false;
      vi.useFakeTimers();
      try {
        const passing = passOver(fx, { reapOrphanReservations: reap as never }, deadlineMs === undefined ? {} : { orphanReservationsDeadlineMs: deadlineMs })
          .runPass({ holderId: HOLDER, nowIso: NOW })
          .finally(() => {
            settled = true;
          });
        if (deadlineMs !== undefined) {
          await vi.advanceTimersByTimeAsync(deadlineMs - 1);
          expect(settled, name).toBe(false);
        }
        // An answer needs no time to pass, a missing one only the deadline.
        await vi.advanceTimersByTimeAsync(deadlineMs === undefined ? 0 : 1);
        expect(settled, name).toBe(true);
        expect(await passing, name).toMatchObject({ outcome: 'completed', halted: false });
      } finally {
        vi.useRealTimers();
      }
      expect(reap, name).toHaveBeenCalledTimes(1);
    }
    // A port that throws before it returns a promise is swallowed the same way.
    const synchronous = vi.fn(() => {
      throw new Error('boom');
    });
    expect(await passOver(stores(), { reapOrphanReservations: synchronous as never }).runPass({ holderId: HOLDER, nowIso: NOW })).toMatchObject({
      outcome: 'completed',
    });
    expect(synchronous).toHaveBeenCalledTimes(1);
  });

  it('completes the pass normally when orphanReservations is not wired', async () => {
    expect(await passOver(stores(), undefined).runPass({ holderId: HOLDER, nowIso: NOW })).toMatchObject({ outcome: 'completed', halted: false });
  });
});
