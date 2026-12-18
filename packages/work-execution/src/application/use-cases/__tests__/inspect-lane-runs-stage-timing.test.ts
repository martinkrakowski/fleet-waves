// Status view: per-stage timings and the aggregate over runs merged in the last 24 hours.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { InspectLaneRunsUseCase, STAGE_AGGREGATE_MAX_RUNS } from '../InspectLaneRunsUseCase.use-case.js';

const NOW = '2026-12-02T12:00:00.000Z';
const at = (minutesBeforeNow: number) => new Date(Date.parse(NOW) - minutesBeforeNow * 60_000).toISOString();
const runIdOf = (n: number) => 'run-01JB0000000000000000000' + String(n).padStart(3, '0');

function record(n: number, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId: runIdOf(n),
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
    ...overrides,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

async function setup() {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const useCase = new InspectLaneRunsUseCase({
    runRepo,
    runJournal,
    halt: new ConductorHaltAdapter(),
    driverLease: new ConductorDriverLeaseAdapter(),
  });
  let entry = 0;
  const conduct = async (n: number, state: LaneRunStateValue, iso: string) => {
    entry += 1;
    await runJournal.append(laneRunConductEntry('01JB' + String(entry).padStart(22, '0'), runIdOf(n), state, iso));
  };
  return { runRepo, useCase, conduct };
}

describe('status: per-stage timings', () => {
  it('reports per-run seconds and a 24-hour median and p90 over merged runs, also under --live', async () => {
    const f = await setup();
    // Run 1: merged 2 h ago. implement 10 min, gate 2 min, review 4 min, merge train 1 min.
    await f.runRepo.create(record(1));
    await f.conduct(1, 'running', at(180));
    await f.conduct(1, 'gating', at(170));
    await f.conduct(1, 'code-review', at(168));
    await f.conduct(1, 'merging', at(164));
    await f.conduct(1, 'merged', at(163));
    // Run 2: merged 30 h ago: outside the window.
    await f.runRepo.create(record(2));
    await f.conduct(2, 'running', at(1900));
    await f.conduct(2, 'gating', at(1800));
    await f.conduct(2, 'merged', at(1790));
    // Run 3: live, 5 minutes into gating.
    await f.runRepo.create(record(3));
    await f.conduct(3, 'gating', at(5));

    const all = await f.useCase.inspectLaneRuns({ nowIso: NOW });
    if (all.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(all.runs[0]!.stageSeconds).toEqual({ implement: 600, gate: 120, review: 240, fix: null, accept: null, ci: null, mergeTrain: 60 });
    expect(all.runs[2]!.stageSeconds.gate).toBe(300);
    expect(all.stageTimings).toMatchObject({
      windowHours: 24,
      mergedRuns: 1,
      stages: { implement: { count: 1, medianSeconds: 600, p90Seconds: 600 }, fix: { count: 0, medianSeconds: null, p90Seconds: null } },
    });

    // --live omits the terminal runs from `runs`, but the aggregate still sees the merged one.
    const live = await f.useCase.inspectLaneRuns({ nowIso: NOW, live: true });
    if (live.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(live.runs.map((run) => run.runId)).toEqual([runIdOf(3)]);
    expect(live.stageTimings?.mergedRuns).toBe(1);

    // One run asked for: its seconds, no aggregate.
    const one = await f.useCase.inspectLaneRuns({ nowIso: NOW, runId: runIdOf(1) });
    expect(one.outcome === 'listed' && one.stageTimings).toBeUndefined();
  });
});

describe('status: aggregate bound', () => {
  it('aggregates only the newest STAGE_AGGREGATE_MAX_RUNS runs and still lists every run', async () => {
    const f = await setup();
    const total = STAGE_AGGREGATE_MAX_RUNS + 2;
    for (let n = 1; n <= total; n += 1) {
      await f.runRepo.create(record(n));
      await f.conduct(n, 'gating', at(60));
      await f.conduct(n, 'merged', at(50));
    }
    const result = await f.useCase.inspectLaneRuns({ nowIso: NOW });
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs).toHaveLength(total);
    expect(result.stageTimings?.mergedRuns).toBe(STAGE_AGGREGATE_MAX_RUNS);
    // The two oldest runs (lowest ids) are outside the aggregate; under --live none are listed but the bound holds.
    const live = await f.useCase.inspectLaneRuns({ nowIso: NOW, live: true });
    expect(live.outcome === 'listed' && live.runs).toHaveLength(0);
    expect(live.outcome === 'listed' && live.stageTimings?.mergedRuns).toBe(STAGE_AGGREGATE_MAX_RUNS);
  });
});
