// PASSDECIDE-1: the conductor pass times the port calls it awaits inside `decide`
// and reports the total and the longest duration per call kind.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import {
  CONDUCTOR_DECIDE_CALL_KINDS,
  RunConductorPassUseCase,
  type ConductorDecideCallKind,
  type ConductorDecideCallTiming,
  type RunConductorPassResultWithDecideCalls,
} from '../RunConductorPassUseCase.use-case.js';

const HOLDER = 'driver-decide-timing';
const RUN_ID = 'run-01MA837XFEKSQ04SKV41P25VEH';
const SECOND_RUN_ID = 'run-01MA837XFEKSQ04SKV41P25VEJ';
const WORK_ORDER_ID = 'wo-fleet-v2-passdecide-1';
const NOW_ISO = '2026-12-19T12:00:00.000Z';

/** The timing clock the test moves by hand: every read answers the current value. */
class FakeClock {
  value = 0;
  readonly read = (): number => this.value;
  advance(ms: number): void {
    this.value += ms;
  }
}

/** One live run without a lease: the pass takes the lease and advances it once. */
function runRecord(runId: string): LaneRunRecord {
  const created = LaneRun.create({
    runId,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    seatPlanRef: 'b'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    version: 1,
    runPolicyRevision: 'policy:conductor@passdecide1a',
    schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('the fixture run must be a valid record');
  }
  return created.value.toRecord();
}

/** The one entry of a kind, or undefined when the pass did not record that kind. */
function entryOf(
  calls: readonly ConductorDecideCallTiming[],
  kind: ConductorDecideCallKind,
): ConductorDecideCallTiming | undefined {
  return calls.find((entry) => entry.kind === kind);
}

interface Fixture {
  readonly clock: FakeClock;
  /** The port calls the fixture answered, in order. */
  readonly calls: string[];
  readonly pass: () => Promise<RunConductorPassResultWithDecideCalls>;
}

interface FixtureOptions {
  readonly nowMs?: () => number;
  readonly preflightRunnerPairs?: (nowIso: string) => Promise<unknown>;
  readonly releaseHeldDeadlineMs?: number;
}

/**
 * A pass over two live runs. Every port the fixture answers moves the fake
 * clock, so the recorded durations are the fixture's own numbers, and every
 * call is listed so two passes can be compared by the calls they made.
 */
async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const clock = new FakeClock();
  const calls: string[] = [];
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const driverLease = new ConductorDriverLeaseAdapter();
  const haltAdapter = new ConductorHaltAdapter();
  await repo.create(runRecord(RUN_ID));
  await repo.create(runRecord(SECOND_RUN_ID));
  // The two advances take a different time each, so the total and the longest
  // duration of that kind differ.
  const advanceDurations = [120, 30];
  let advanceCalls = 0;
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease,
    runRepo: {
      list: async () => {
        calls.push('run-list');
        clock.advance(5);
        return repo.list();
      },
      acquireLease: (runId, request) => repo.acquireLease(runId, request),
      renewLease: (runId, request) => repo.renewLease(runId, request),
      releaseLease: (runId, request) => repo.releaseLease(runId, request),
    },
    runJournal: {
      listForRun: (runId) => journal.listForRun(runId),
      listForRuns: async (runIds) => {
        calls.push('run-journal');
        clock.advance(3);
        return journal.listForRuns(runIds);
      },
    },
    halt: {
      read: async () => {
        calls.push('halt-read');
        clock.advance(7);
        return haltAdapter.read();
      },
    },
    resume: {
      applyPendingResume: async () => {
        calls.push('resume-apply');
        return { outcome: 'none' };
      },
    },
    advance: {
      advanceLaneRun: async () => {
        calls.push('advance');
        const ms = advanceDurations[advanceCalls] ?? 0;
        advanceCalls += 1;
        clock.advance(ms);
        return { outcome: 'waiting', reason: 'parked' } as const;
      },
    },
    now: () => NOW_ISO,
    nowMs: options.nowMs ?? clock.read,
    ...(options.preflightRunnerPairs === undefined
      ? {}
      : { preflightRunnerPairs: options.preflightRunnerPairs }),
    ...(options.releaseHeldDeadlineMs === undefined
      ? {}
      : { releaseHeldDeadlineMs: options.releaseHeldDeadlineMs }),
  });
  return {
    clock,
    calls,
    pass: async () => await useCase.runPass({ holderId: HOLDER, nowIso: NOW_ISO }),
  };
}

/** The decisions of a pass, without the timings the pass measured beside them. */
function decisionsOf(result: RunConductorPassResultWithDecideCalls): unknown {
  return {
    outcome: result.outcome,
    ...(result.outcome === 'completed'
      ? { halted: result.halted, progressed: result.progressed, runs: result.runs, attention: result.attention }
      : { reason: result.reason }),
  };
}

describe('the conductor pass decide timings (PASSDECIDE-1)', () => {
  it('records the total and maximum per call kind inside decide', async () => {
    const fx = await fixture();
    const result = await fx.pass();

    expect(result.outcome).toBe('completed');
    expect(entryOf(result.decideCalls ?? [], 'advance-lane-run')).toEqual({
      kind: 'advance-lane-run',
      count: 2,
      totalMs: 150,
      maxMs: 120,
    });
    expect(entryOf(result.decideCalls ?? [], 'run-list')).toEqual({
      kind: 'run-list',
      count: 1,
      totalMs: 5,
      maxMs: 5,
    });
    expect(entryOf(result.decideCalls ?? [], 'run-journal-read')).toEqual({
      kind: 'run-journal-read',
      count: 1,
      totalMs: 3,
      maxMs: 3,
    });
    // The marker is read at the pass start, before each run's resume, and at each step.
    expect(entryOf(result.decideCalls ?? [], 'halt-read')).toEqual({
      kind: 'halt-read',
      count: 7,
      totalMs: 35,
      maxMs: 7,
    });
    // Every kind is a fixed token, and the record carries no run id or text.
    for (const entry of result.decideCalls ?? []) {
      expect(CONDUCTOR_DECIDE_CALL_KINDS.includes(entry.kind)).toBe(true);
    }
    expect(JSON.stringify(result.decideCalls ?? [])).not.toContain(RUN_ID);
    // Measurement does not become part of the pass's public decision result.
    expect(Object.keys(result)).not.toContain('decideCalls');
  });

  it('records a timed-out call when its deadline wins', async () => {
    const pending = new Promise<never>(() => undefined);
    const fx = await fixture({
      nowMs: () => Date.now(),
      preflightRunnerPairs: async () => await pending,
      releaseHeldDeadlineMs: 25,
    });

    const result = await fx.pass();

    expect(result.outcome).toBe('completed');
    const timedOut = entryOf(result.decideCalls ?? [], 'runner-preflight');
    expect(timedOut?.count).toBe(1);
    expect(timedOut?.totalMs).toBeGreaterThan(0);
    expect(timedOut?.maxMs).toBe(timedOut?.totalMs);
  });

  it('drops a sample from a bad clock', async () => {
    const notFinite = await fixture({ nowMs: () => Number.NaN });
    const dropped = await notFinite.pass();
    expect(dropped.outcome).toBe('completed');
    expect(dropped.decideCalls).toEqual([]);

    const infinite = await fixture({ nowMs: () => Number.POSITIVE_INFINITY });
    const endless = await infinite.pass();
    expect(endless.outcome).toBe('completed');
    expect(endless.decideCalls).toEqual([]);

    const throwing = await fixture({
      nowMs: () => {
        throw new Error('the clock is unreadable');
      },
    });
    const unreadable = await throwing.pass();
    expect(unreadable.outcome).toBe('completed');
    expect(unreadable.decideCalls).toEqual([]);

    const backwards = new FakeClock();
    const stale = await (
      await fixture({
        nowMs: () => {
          backwards.value -= 5;
          return backwards.value;
        },
      })
    ).pass();
    expect(stale.outcome).toBe('completed');
    expect(stale.decideCalls).toEqual([]);
  });

  it('leaves decisions unchanged', async () => {
    const timed = await fixture();
    const result = await timed.pass();

    // The measured pass still decides what the pass decided before the
    // measurement: both runs advanced once, nothing progressed, no attention.
    expect(decisionsOf(result)).toEqual({
      outcome: 'completed',
      halted: false,
      progressed: false,
      runs: [
        { runId: RUN_ID, outcome: 'advanced', steps: [{ outcome: 'waiting', reason: 'parked' }] },
        { runId: SECOND_RUN_ID, outcome: 'advanced', steps: [{ outcome: 'waiting', reason: 'parked' }] },
      ],
      attention: [],
    });
    expect(result.decideCalls?.length ?? 0).toBeGreaterThan(0);

    // A pass whose clock throws decides exactly the same thing, in the same
    // order of port calls.
    const blind = await fixture({
      nowMs: () => {
        throw new Error('the clock is unreadable');
      },
    });
    const withoutSamples = await blind.pass();
    expect(withoutSamples.decideCalls).toEqual([]);
    expect(decisionsOf(withoutSamples)).toEqual(decisionsOf(result));
    expect(blind.calls).toEqual(timed.calls);
  });
});
