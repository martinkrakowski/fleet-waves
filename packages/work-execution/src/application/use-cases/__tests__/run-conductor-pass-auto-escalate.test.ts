// B2: the conductor pass requests one automatic resume for an old eligible park.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunParkLabelKey, laneRunResumeKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { AdvanceLaneRunPort } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { RequestResumeRequest, RequestResumeResult } from '../../ports/in/ResumeLaneRunPort.in-port.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const WORK_ORDER_ID = 'wo-fleet-v2-b2-test';
const PARKED_AT = '2026-12-01T10:00:00.000Z';
const OLD = '2026-12-01T10:45:00.000Z';
const YOUNG = '2026-12-01T10:10:00.000Z';
const FOUR_HOURS = '2026-12-01T14:00:00.000Z';
const HOLDER = 'driver-example-1';
const ULID_STEM = '01M63WPH4GMF2CA3NQ7JAM4H';

function runId(n: number): string {
  return 'run-' + ULID_STEM.slice(0, 24) + 'S' + '0123456789AB'[n];
}

function park(reason: string): LaneRunParkRecord {
  return { reason, qualifier: reason === 'ambiguous' || reason === 'step-refused' ? 'dispatch' : null, parkedFrom: 'gating', questionId: null, class: 'other' } as LaneRunParkRecord;
}

function record(id: string, reason: string, parkCount = 1, round = 0): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId: id,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: round >= 1 ? 0 : null, review: null },
    round,
    attemptIds:
      round >= 1
        ? ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB', 'attempt-01M64PT1PX2MAZVQDYAYMZ7WNC']
        : ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB'],
    prNumber: null,
    parked: park(reason),
    parkCount,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy:conductor@7844746b0277',
    schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

const idleAdvance: AdvanceLaneRunPort = {
  advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }),
};

async function setup(
  runs: ReadonlyArray<{ id: string; reason: string; spent?: boolean; parkCount?: number; label?: string; round?: number }>,
) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const driverLease = new ConductorDriverLeaseAdapter();
  const halt = new ConductorHaltAdapter();
  let n = 0;
  for (const run of runs) {
    await repo.create(record(run.id, run.reason, run.parkCount ?? 1, run.round ?? 0));
    n += 1;
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7W' + String(n).padStart(2, '0'), run.id, 'parked', PARKED_AT));
    if (run.label !== undefined) {
      const labelKey = laneRunParkLabelKey(run.id, '01M64PT1PX2MAZVQDYAYMZ9W' + String(n).padStart(2, '0'));
      if (!labelKey.ok) {
        throw new Error('key');
      }
      await journal.append(laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZAW' + String(n).padStart(2, '0'), run.id, labelKey.key, null, PARKED_AT));
      await journal.append(laneRunResultEntry('01M64PT1PX2MAZVQDYAYMZBW' + String(n).padStart(2, '0'), run.id, labelKey.key, 'completed', 'park-labelled', PARKED_AT, run.label));
    }
    if (run.spent === true) {
      const key = laneRunResumeKey(run.id, 1, 'web');
      if (!key.ok) {
        throw new Error('key');
      }
      const appended = await journal.append({ ...laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ8W' + String(n).padStart(2, '0'), run.id, key.key, null, PARKED_AT), expectedRevision: 1 });
      if (appended.outcome !== 'appended') {
        throw new Error('fixture journal append refused: ' + JSON.stringify(appended));
      }
    }
  }
  const calls: RequestResumeRequest[] = [];
  let answer: (request: RequestResumeRequest) => Promise<RequestResumeResult> = async (request) => ({
    outcome: 'resume-recorded',
    runId: request.runId,
    to: 'gating',
    key: 'k',
  });
  let ulid = 0;
  let currentNow = PARKED_AT;
  let killall: 'clear' | 'halted' = 'clear';
  const useCase = new RunConductorPassUseCase({
    driverLease,
    runRepo: repo,
    runJournal: journal,
    halt,
    isProxy: () => false,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: idleAdvance,
    now: () => currentNow,
    killallHalt: { read: async () => ({ state: killall }) },
    autoEscalate: {
      afterMinutes: 30,
      newUlid: () => '01M64PT1PX2MAZVQDYAYM' + String(10000 + ulid++),
      resume: {
        requestResume: async (request: RequestResumeRequest) => {
          calls.push(request);
          return answer(request);
        },
      },
    },
  });
  const pass = async (nowIso: string) => {
    currentNow = nowIso;
    return useCase.runPass({ holderId: HOLDER, nowIso });
  };
  return { repo, journal, pass, calls, setKillall: (state: 'clear' | 'halted') => { killall = state; }, setAnswer: (fn: typeof answer) => (answer = fn), halt };
}

describe('RunConductorPassUseCase automatic park resume (B2)', () => {
  it('requests one web resume for an old ambiguous park and reports a park-auto-escalated item', async () => {
    const f = await setup([{ id: runId(0), reason: 'ambiguous' }]);
    const result = await f.pass(OLD);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ runId: runId(0), via: 'web', nowIso: OLD });
    expect(result).toMatchObject({ outcome: 'completed', attention: [{ runId: runId(0), kind: 'park-auto-escalated' }] });
  });

  it('skips a run whose journal already holds a web resume intent while still resuming the eligible one', async () => {
    const f = await setup([
      { id: runId(0), reason: 'ambiguous', spent: true },
      { id: runId(1), reason: 'ambiguous' },
    ]);
    await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(1)]);
  });

  it('spends the automatic resume per run: a later park of a run that was already auto-resumed is not resumed again', async () => {
    // The intent is the one a first park's automatic resume wrote (park ordinal 1); the run has since parked again (parkCount 2).
    const f = await setup([
      { id: runId(0), reason: 'ambiguous', spent: true, parkCount: 2 },
      { id: runId(1), reason: 'ambiguous', parkCount: 2 },
    ]);
    await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(1)]);
  });

  it('skips a young park and a reason outside the list while still resuming the eligible one', async () => {
    const f = await setup([
      { id: runId(0), reason: 'one-way-door' },
      { id: runId(1), reason: 'ambiguous' },
    ]);
    await f.pass(YOUNG);
    expect(f.calls).toHaveLength(0);
    await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(1)]);
  });

  it('never auto-resumes a park carrying a seat-park cap label, and still resumes one below it', async () => {
    const f = await setup([
      { id: runId(0), reason: 'review-seat-unavailable', label: 'seat-park-cap-review', parkCount: 3 },
      { id: runId(1), reason: 'review-seat-unavailable', label: 'seat-park-review', parkCount: 2 },
    ]);
    await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(1)]);
  });

  it('fails closed: a seat-unavailable park with no code label (a failed write or read) is never auto-resumed and is surfaced', async () => {
    const f = await setup([
      { id: runId(0), reason: 'review-seat-unavailable' },
      { id: runId(1), reason: 'second-review-unavailable' },
      { id: runId(2), reason: 'ambiguous' },
    ]);
    const result = await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(2)]);
    expect(result).toMatchObject({
      attention: expect.arrayContaining([
        { runId: runId(0), kind: 'seat-park-capped' },
        { runId: runId(1), kind: 'seat-park-capped' },
      ]),
    });
  });

  it('keeps a capped park blocked after an operator relabels it', async () => {
    const f = await setup([{ id: runId(0), reason: 'review-seat-unavailable', label: 'seat-park-cap-review', parkCount: 3 }]);
    // The operator label lands after the code's.
    const key = laneRunParkLabelKey(runId(0), '01M64PT1PX2MAZVQDYAYMZCW01');
    if (!key.ok) throw new Error('key');
    await f.journal.append(laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZDW01', runId(0), key.key, null, PARKED_AT));
    await f.journal.append(laneRunResultEntry('01M64PT1PX2MAZVQDYAYMZEW01', runId(0), key.key, 'completed', 'park-labelled-by-operator', PARKED_AT, 'false-positive'));
    await f.pass(OLD);
    expect(f.calls).toHaveLength(0);
  });

  it('requests nothing while the conductor is halted', async () => {
    const f = await setup([{ id: runId(0), reason: 'ambiguous' }]);
    await f.halt.set({ halted: true, nowIso: OLD });
    const halted = await f.pass(OLD);
    expect(halted).toMatchObject({ outcome: 'completed', halted: true });
    expect(f.calls).toHaveLength(0);
  });

  it('requests nothing while the killall marker is halted, and resumes once it clears', async () => {
    const f = await setup([{ id: runId(0), reason: 'ambiguous' }]);
    f.setKillall('halted');
    await f.pass(OLD);
    expect(f.calls).toHaveLength(0);
    f.setKillall('clear');
    await f.pass(OLD);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(0)]);
  });

  it.each([
    ['rejects', async (): Promise<RequestResumeResult> => { throw new Error('boom'); }],
    ['is refused', async (): Promise<RequestResumeResult> => ({ outcome: 'refused', reason: 'not-parked' })],
    ['is already requested', async (request: RequestResumeRequest): Promise<RequestResumeResult> => ({ outcome: 'already-requested', runId: request.runId, key: 'k' })],
  ])('keeps the pass completed and raises no item when the resume request %s', async (_name, answer) => {
    const f = await setup([{ id: runId(0), reason: 'ambiguous' }]);
    f.setAnswer(answer as never);
    const result = await f.pass(OLD);
    expect(f.calls).toHaveLength(1);
    expect(result).toMatchObject({ outcome: 'completed', attention: [] });
  });

  it('does not auto-resume an old blocker-after-round-2 park', async () => {
    // SR1: a blocker-after-round-2 park is operator-only; the conductor pass leaves it alone.
    const f = await setup([{ id: runId(0), reason: 'blocker-after-round-2' }]);
    const result = await f.pass(OLD);
    expect(f.calls).toHaveLength(0);
    expect(result).toMatchObject({ outcome: 'completed', attention: [] });
  });

  it('resumes a fix-round seat-plan-exhausted park once after four hours and never a first-pass one', async () => {
    const f = await setup([
      { id: runId(0), reason: 'seat-plan-exhausted', round: 1 },
      { id: runId(1), reason: 'seat-plan-exhausted', round: 0 },
    ]);
    await f.pass(OLD);
    expect(f.calls).toHaveLength(0);
    await f.pass(FOUR_HOURS);
    expect(f.calls.map((c) => c.runId)).toEqual([runId(0)]);
    await f.pass('2026-12-01T18:00:00.000Z');
    expect(f.calls).toHaveLength(1);
  });

  it('requests nothing when autoEscalate is not wired', async () => {
    const f = await setup([{ id: runId(0), reason: 'ambiguous' }]);
    const bare = new RunConductorPassUseCase({
      driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: f.repo,
      runJournal: f.journal,
      halt: new ConductorHaltAdapter(),
      isProxy: () => false,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: idleAdvance,
      now: () => OLD,
    });
    await bare.runPass({ holderId: HOLDER, nowIso: OLD });
    expect(f.calls).toHaveLength(0);
    // Positive control: the wired use case over the same stores does request.
    await f.pass(OLD);
    expect(f.calls).toHaveLength(1);
  });

  it('requests exactly 10 in the first pass, the other 2 in the second, and never retries a refused run', async () => {
    const f = await setup(Array.from({ length: 12 }, (_, i) => ({ id: runId(i), reason: 'ambiguous' })));
    f.setAnswer(async () => ({ outcome: 'refused', reason: 'not-parked' }));
    await f.pass(OLD);
    expect(f.calls).toHaveLength(10);
    await f.pass(OLD);
    expect(f.calls).toHaveLength(12);
    expect(new Set(f.calls.map((c) => c.runId)).size).toBe(12);
    await f.pass(OLD);
    expect(f.calls).toHaveLength(12);
  });
});
