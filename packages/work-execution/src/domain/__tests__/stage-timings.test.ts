import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { laneRunConductEntry } from '../lane-run-step-facts.js';
import { aggregateStageTimings, runStageTimings, stageOfState } from '../stage-timings.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const RUN = 'run-01JB0000000000000000000000';
let n = 0;
function conduct(state: LaneRunStateValue, iso: string, runId = RUN): LaneRunJournalEntryRecord {
  n += 1;
  return laneRunConductEntry('01JB' + String(n).padStart(22, '0'), runId, state, iso);
}
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + m * 60_000).toISOString();

describe('stageOfState', () => {
  it('maps states to the six stages and leaves the rest uncovered', () => {
    expect(stageOfState('running')).toBe('implement');
    expect(stageOfState('gating')).toBe('gate');
    expect(stageOfState('code-review')).toBe('review');
    expect(stageOfState('brief-check')).toBe('review');
    expect(stageOfState('fixing')).toBe('fix');
    expect(stageOfState('watching-ci')).toBe('ci');
    expect(stageOfState('merging')).toBe('mergeTrain');
    for (const none of ['parked', 'ready', 'merged', 'stopped', 'accepting', 'bogus', 3]) {
      expect(stageOfState(none)).toBeNull();
    }
  });
});

describe('runStageTimings', () => {
  it('sums every visit of a stage, excludes parked time and reads the merge time', () => {
    const entries = [
      conduct('ready', at(0)),
      conduct('running', at(1)),      // implement 10 min
      conduct('gating', at(11)),      // gate 2 min
      conduct('code-review', at(13)), // review 5 min
      conduct('parked', at(18)),      // parked 60 min: in no stage
      conduct('code-review', at(78)), // review 2 min more
      conduct('fixing', at(80)),      // fix 20 min
      conduct('gating', at(100)),     // gate 1 min more
      conduct('watching-ci', at(101)), // ci 9 min
      conduct('merging', at(110)),    // merge train 3 min
      conduct('merged', at(113)),
    ];
    const result = runStageTimings(entries, RUN, at(500));
    expect(result.stageSeconds).toEqual({
      implement: 600, gate: 180, review: 420, fix: 1200, ci: 540, mergeTrain: 180,
    });
    expect(result.mergedAtIso).toBe(at(113));
  });

  it('counts the open visit of a live run up to now and reports stages never entered as null', () => {
    const entries = [conduct('running', at(0)), conduct('gating', at(4))];
    const result = runStageTimings(entries, RUN, at(10));
    expect(result.stageSeconds).toEqual({ implement: 240, gate: 360, review: null, fix: null, ci: null, mergeTrain: null });
    expect(result.mergedAtIso).toBeNull();
  });

  it('ignores other runs, unreadable times and a clock that runs backwards', () => {
    const entries = [
      conduct('gating', at(0), 'run-01JB0000000000000000000001'),
      conduct('running', 'not-a-date'),
      conduct('gating', at(5)),
      conduct('parked', at(3)),
    ];
    const result = runStageTimings(entries, RUN, at(10));
    expect(result.stageSeconds.implement).toBeNull();
    expect(result.stageSeconds.gate).toBeNull();
  });
});

describe('aggregateStageTimings', () => {
  const run = (mergedAtIso: string | null, review: number | null, ci: number | null = null) => ({
    mergedAtIso,
    stageSeconds: { implement: null, gate: null, review, fix: null, ci, mergeTrain: null },
  });

  it('takes median and nearest-rank p90 over runs merged in the last 24 hours only', () => {
    const now = at(60 * 30);
    const runs = [
      run(at(60 * 29), 10),
      run(at(60 * 28), 20),
      run(at(60 * 27), 30),
      run(at(60 * 26), 40),
      run(at(60 * 25), 1000, 5),     // within 24 h of now (now - 5 h)
      run(at(60 * 2), 99999),        // merged 28 h ago: outside
      run(null, 77777),              // never merged
    ];
    const out = aggregateStageTimings(runs, now);
    expect(out.windowHours).toBe(24);
    expect(out.mergedRuns).toBe(5);
    expect(out.stages.review).toEqual({ count: 5, medianSeconds: 30, p90Seconds: 1000 });
    expect(out.stages.ci).toEqual({ count: 1, medianSeconds: 5, p90Seconds: 5 });
    expect(out.stages.gate).toEqual({ count: 0, medianSeconds: null, p90Seconds: null });
  });

  it('uses the mean of the two middle values for an even count and is empty without runs', () => {
    const now = at(100);
    const out = aggregateStageTimings([run(at(50), 10), run(at(60), 31)], now);
    expect(out.stages.review.medianSeconds).toBe(21);
    expect(aggregateStageTimings([], now).mergedRuns).toBe(0);
  });
});
