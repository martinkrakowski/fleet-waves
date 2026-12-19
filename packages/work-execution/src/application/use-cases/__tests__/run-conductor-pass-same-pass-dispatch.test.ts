/**
 * SAMEPASS-START: a run's turn continues past an admission step that reserved capacity in that very
 * step, so the dispatch happens in the same pass. Every other wait ends the turn as before.
 */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { CONDUCTOR_MAX_CONTINUED_STARTS_PER_PASS } from '../../ports/in/RunConductorPassPort.in-port.js';
import type { AdvanceLaneRunPort, AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { RunConductorPassUseCase, type RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-12-19T10:00:00.000Z';
const HOLDER = 'driver-example-1';
const runIdOf = (n: number): string => 'run-01JB00000000000000000000' + String(n).padStart(2, '0');

const admitted: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission', admitted: true };
const waiting: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission' };
const dispatched: AdvanceLaneRunResult = {
  outcome: 'acted', step: 'dispatch', key: 'k', result: 'completed', reasonCode: 'dispatch-started',
};

interface Fx {
  readonly repo: LaneRunRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly driverLease: ConductorDriverLeaseAdapter;
  readonly halt: ConductorHaltAdapter;
}

function fx(): Fx {
  return {
    repo: new LaneRunRepositoryAdapter(),
    journal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    driverLease: new ConductorDriverLeaseAdapter(),
    halt: new ConductorHaltAdapter(),
  };
}

async function createRun(repo: LaneRunRepositoryAdapter, n: number): Promise<void> {
  const created = LaneRun.create({
    version: 1, runId: runIdOf(n), workOrderId: 'wo-example-' + n, tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-' + n], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  const record: LaneRunRecord = created.value.toRecord();
  expect((await repo.create(record)).outcome).toBe('saved');
}

class Scripted implements AdvanceLaneRunPort {
  readonly requests: AdvanceLaneRunRequest[] = [];
  private readonly used = new Map<string, number>();

  constructor(private readonly script: (request: AdvanceLaneRunRequest, call: number) => AdvanceLaneRunResult | Promise<AdvanceLaneRunResult>) {}

  async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
    const call = this.used.get(request.runId) ?? 0;
    this.used.set(request.runId, call + 1);
    this.requests.push(request);
    return this.script(request, call);
  }

  callsOf(runId: string): number {
    return this.requests.filter((request) => request.runId === runId).length;
  }
}

function pass(f: Fx, advance: AdvanceLaneRunPort, extra: Partial<RunConductorPassDependencies> = {}) {
  return new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: f.driverLease,
    runRepo: f.repo,
    runJournal: f.journal,
    halt: f.halt,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance,
    now: () => NOW,
    sleep: async () => undefined,
    ...extra,
  }).runPass({ holderId: HOLDER, nowIso: NOW });
}

function stepsOf(result: Awaited<ReturnType<typeof pass>>, runId: string): AdvanceLaneRunResult[] {
  if (result.outcome !== 'completed') {
    throw new Error('expected a completed pass');
  }
  const report = result.runs.find((run) => run.runId === runId);
  if (report === undefined || report.outcome !== 'advanced') {
    throw new Error('expected an advanced run');
  }
  return [...report.steps];
}

describe('same-pass start after admission', () => {
  it('continues to the dispatch step in the same turn when the admission step reserved capacity', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    const advance = new Scripted((_request, call) => (call === 0 ? admitted : call === 1 ? dispatched : waiting));
    const result = await pass(f, advance);
    expect(advance.requests.map((request) => request.runId)).toEqual([runIdOf(0), runIdOf(0), runIdOf(0)]);
    expect(stepsOf(result, runIdOf(0))).toEqual([admitted, dispatched, waiting]);
  });

  it('ends the turn when the admission answer is no-capacity', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    const blocked: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission', blockedBy: { runIds: ['run-x'], attemptIds: [], unreadable: [], overlaps: [] } };
    const advance = new Scripted(() => blocked);
    const result = await pass(f, advance);
    expect(advance.callsOf(runIdOf(0))).toBe(1);
    expect(stepsOf(result, runIdOf(0))).toEqual([blocked]);
  });

  it('ends the turn when the admission wait did not reserve capacity because the conductor is halted', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    await f.halt.set({ halted: true, nowIso: NOW });
    const advance = new Scripted(() => waiting);
    const result = await pass(f, advance);
    expect(advance.requests.every((request) => request.halted)).toBe(true);
    expect(advance.callsOf(runIdOf(0))).toBeLessThanOrEqual(1);
    expect(stepsOf(result, runIdOf(0)).every((step) => step.outcome === 'waiting')).toBe(true);
  });

  it('continues only once per run per turn', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    const advance = new Scripted(() => admitted);
    const result = await pass(f, advance);
    expect(advance.callsOf(runIdOf(0))).toBe(2);
    expect(stepsOf(result, runIdOf(0))).toEqual([admitted, admitted]);
  });

  it('does not take the continued step after a stop is latched by a sibling worker', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    await createRun(f.repo, 1);
    let release!: (value: AdvanceLaneRunResult) => void;
    const held = new Promise<AdvanceLaneRunResult>((resolve) => {
      release = resolve;
    });
    const advance = new Scripted((request) => {
      if (request.runId === runIdOf(0)) {
        return held;
      }
      // The sibling fails, which latches the pass's stop, then lets the first run's step finish.
      release(admitted);
      throw new Error('sibling failure');
    });
    await expect(pass(f, advance, { passConcurrency: 2 })).rejects.toThrow('sibling failure');
    expect(advance.callsOf(runIdOf(0))).toBe(1);
  });

  it('re-reads the halt marker before the continued step', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    const advance = new Scripted(async (_request, call) => {
      if (call === 0) {
        await f.halt.set({ halted: true, nowIso: NOW });
        return admitted;
      }
      return waiting;
    });
    await pass(f, advance);
    expect(advance.requests[0]).toMatchObject({ halted: false });
    expect(advance.requests[1]).toMatchObject({ halted: true });
  });

  it('does not lengthen the turn of a run that is not admitted', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    const advance = new Scripted(() => waiting);
    const result = await pass(f, advance);
    expect(advance.callsOf(runIdOf(0))).toBe(1);
    expect(stepsOf(result, runIdOf(0))).toEqual([waiting]);
  });

  it('gives one start to two runs racing for the last slot', async () => {
    const f = fx();
    await createRun(f.repo, 0);
    await createRun(f.repo, 1);
    let free = 1;
    let starts = 0;
    const advance = new Scripted(async (_request, call) => {
      if (call === 0) {
        await Promise.resolve();
        if (free > 0) {
          free -= 1;
          return admitted;
        }
        return waiting;
      }
      if (call === 1) {
        starts += 1;
        return dispatched;
      }
      return waiting;
    });
    await pass(f, advance, { passConcurrency: 2 });
    expect(starts).toBe(1);
  });

  it('keeps four workers within the host cap', async () => {
    const f = fx();
    for (let n = 0; n < 8; n += 1) {
      await createRun(f.repo, n);
    }
    const cap = 3;
    let held = 0;
    let starts = 0;
    let peak = 0;
    const advance = new Scripted(async (_request, call) => {
      if (call === 0) {
        await Promise.resolve();
        if (held < cap) {
          held += 1;
          peak = Math.max(peak, held);
          return admitted;
        }
        return waiting;
      }
      if (call === 1) {
        starts += 1;
        return dispatched;
      }
      return waiting;
    });
    await pass(f, advance, { passConcurrency: 4 });
    expect(starts).toBe(cap);
    expect(peak).toBeLessThanOrEqual(cap);
  });

  it('starts at most six runs in one pass with four workers and starts the rest in the next pass', async () => {
    const f = fx();
    for (let n = 0; n < 10; n += 1) {
      await createRun(f.repo, n);
    }
    const reserved = new Set<string>();
    const started: string[] = [];
    const advance = new Scripted(async (request) => {
      await Promise.resolve();
      if (started.includes(request.runId)) {
        return waiting;
      }
      if (reserved.has(request.runId)) {
        started.push(request.runId);
        return dispatched;
      }
      reserved.add(request.runId);
      return admitted;
    });
    await pass(f, advance, { passConcurrency: 4 });
    // The first six runs in the pass's list order are served; the other four keep their reservation and wait.
    expect(started).toEqual([0, 1, 2, 3, 4, 5].map(runIdOf).sort((a, b) => started.indexOf(a) - started.indexOf(b)));
    expect(new Set(started)).toEqual(new Set([0, 1, 2, 3, 4, 5].map(runIdOf)));
    expect(CONDUCTOR_MAX_CONTINUED_STARTS_PER_PASS).toBe(6);
    expect(reserved.size).toBe(10);
    await pass(f, advance, { passConcurrency: 4 });
    expect(new Set(started)).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(runIdOf)));
    expect(started).toHaveLength(10);
  });
});
