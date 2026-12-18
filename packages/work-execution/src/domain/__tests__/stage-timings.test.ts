import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { laneRunConductEntry } from '../lane-run-step-facts.js';
import { canEnterLaneRunState, LANE_RUN_EXITS } from '../lane-run-transitions.js';
import { aggregateStageTimings, runStageTimings, stageOfState } from '../stage-timings.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const RUN = 'run-01JB0000000000000000000000';
const LANE_STATES = Object.keys(LANE_RUN_EXITS) as LaneRunStateValue[];
let n = 0;
function conduct(state: LaneRunStateValue, iso: string, runId = RUN): LaneRunJournalEntryRecord {
  n += 1;
  return laneRunConductEntry('01JB' + String(n).padStart(22, '0'), runId, state, iso);
}
/**
 * A conduct path whose every step is legal under the lane-run transition rules, so a fixture cannot
 * drift from the real state machine.
 */
function legalPath(steps: ReadonlyArray<readonly [LaneRunStateValue, number]>): LaneRunJournalEntryRecord[] {
  let parkedFrom: LaneRunStateValue | null = null;
  for (let i = 1; i < steps.length; i += 1) {
    const from = steps[i - 1]![0];
    const to = steps[i]![0];
    if (!canEnterLaneRunState(from, to, parkedFrom)) {
      throw new Error(`illegal transition ${from} -> ${to} in a timing fixture`);
    }
    if (to === 'parked') {
      parkedFrom = from;
    } else if (from === 'parked') {
      parkedFrom = null;
    }
  }
  return steps.map(([state, minute]) => conduct(state, at(minute)));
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
    for (const accept of ['accepting', 'awaiting-premerge', 'opening-pr', 'pushing']) {
      expect(stageOfState(accept)).toBe('accept');
    }
    for (const none of ['parked', 'ready', 'merged', 'stopped', 'bogus', 3]) {
      expect(stageOfState(none)).toBeNull();
    }
  });
});

describe('runStageTimings', () => {
  it('attributes a fix round\'s implementation to fix and every state to a stage, parked time to none', () => {
    const entries = legalPath([
      ['ready', 0],
      ['dispatching', 1],    // implement 1 min
      ['running', 2],        // implement 8 min
      ['collecting', 10],    // implement 1 min
      ['gating', 11],        // gate 2 min
      ['brief-check', 13],   // review 1 min
      ['code-review', 14],   // review 4 min
      ['parked', 18],        // parked 60 min: in no stage
      ['code-review', 78],   // review 2 min more
      ['fixing', 80],        // fix 3 min
      ['dispatching', 83],   // fix round: 1 min
      ['running', 84],       // fix round: 15 min
      ['collecting', 99],    // fix round: 1 min
      ['gating', 100],       // gate 1 min more
      ['brief-check', 101],  // review 1 min more
      ['code-review', 102],  // review 1 min more
      ['accepting', 103],    // accept 1 min
      ['opening-pr', 104],   // accept 2 min
      ['watching-ci', 106],  // ci 6 min
      ['merging', 112],      // merge train 3 min
      ['merged', 115],
    ]);
    const result = runStageTimings(entries, RUN, at(500));
    expect(result.stageSeconds).toEqual({
      implement: 600, gate: 180, review: 540, fix: 1200, accept: 180, ci: 360, mergeTrain: 180,
    });
    expect(result.mergedAtIso).toBe(at(115));
  });

  it('keeps a later fix round separate from the first implementation across a resume', () => {
    const entries = legalPath([
      ['running', 0],       // implement 5 min
      ['collecting', 5],    // implement 1 min
      ['gating', 6],        // gate 1 min
      ['fixing', 7],        // fix 1 min
      ['parked', 8],
      ['fixing', 18],       // fix 1 min (resume)
      ['dispatching', 19],  // fix round 2 min
      ['running', 21],      // fix round 1 min
      ['collecting', 22],   // fix round 1 min
      ['gating', 23],       // gate 1 min more
    ]);
    const result = runStageTimings(entries, RUN, at(24));
    expect(result.stageSeconds.implement).toBe(360);
    expect(result.stageSeconds.fix).toBe(360);
    expect(result.stageSeconds.gate).toBe(120);
  });

  it('refuses an illegal path in a fixture', () => {
    expect(() => legalPath([['running', 0], ['gating', 1]])).toThrow(/illegal transition/);
    expect(() => legalPath([['fixing', 0], ['seat-failed', 1]])).toThrow(/illegal transition/);
  });

  it('legalPath refuses a park from a state that may not park', () => {
    const illegalFrom = LANE_STATES.find((state) => !canEnterLaneRunState(state, 'parked'));
    if (illegalFrom === undefined) throw new Error('no state that may not park was found');
    expect(() => legalPath([[illegalFrom, 0], ['parked', 1]])).toThrow(
      `illegal transition ${illegalFrom} -> parked in a timing fixture`,
    );
  });

  it('legalPath refuses a return from parked to a different state', () => {
    const parkedFrom = LANE_STATES.find((state) => canEnterLaneRunState(state, 'parked'));
    if (parkedFrom === undefined) throw new Error('no state that may park was found');
    const differentReturn = LANE_STATES.find((state) => !canEnterLaneRunState('parked', state, parkedFrom));
    if (differentReturn === undefined) throw new Error('no illegal return from parked was found');
    expect(() => legalPath([[parkedFrom, 0], ['parked', 1], [differentReturn, 2]])).toThrow(
      `illegal transition parked -> ${differentReturn} in a timing fixture`,
    );
    expect(() => legalPath([['parked', 0], [differentReturn, 1]])).toThrow(
      `illegal transition parked -> ${differentReturn} in a timing fixture`,
    );
    for (const unknown of ['', 'unknown']) {
      expect(() => legalPath([[unknown as LaneRunStateValue, 0], [parkedFrom, 1]])).toThrow(/illegal transition/);
    }
  });

  it('counts the open visit of a live run up to now and reports stages never entered as null', () => {
    const entries = [conduct('running', at(0)), conduct('gating', at(4))];
    const result = runStageTimings(entries, RUN, at(10));
    expect(result.stageSeconds).toEqual({ implement: 240, gate: 360, review: null, fix: null, accept: null, ci: null, mergeTrain: null });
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
    stageSeconds: { implement: null, gate: null, review, fix: null, accept: null, ci, mergeTrain: null },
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
