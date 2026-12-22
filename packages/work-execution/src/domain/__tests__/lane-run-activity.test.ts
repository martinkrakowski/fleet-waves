import { describe, expect, it } from 'vitest';

import type { ConductorScheduleRow } from '../conductor-schedule.js';
import { LANE_RUN_ACTIVITIES, LANE_RUN_ACTIVITY_OF_STATE, summariseLaneActivity } from '../lane-run-activity.js';
import type { LaneActivityFacts } from '../lane-run-activity.js';
import { isTerminalLaneRunState, LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const NOW = '2026-12-22T01:00:00.000Z';

function row(runId: string, state: LaneRunStateValue, slotHost: string | null = null): ConductorScheduleRow {
  return { runId, state, slot: slotHost === null ? null : { hostName: slotHost, slotIndex: 0 } } as ConductorScheduleRow;
}

function facts(rows: readonly ConductorScheduleRow[], overrides: Partial<LaneActivityFacts> = {}): LaneActivityFacts {
  return {
    schedule: { observedAtIso: NOW, halt: 'clear', rows, hosts: [], admission: { active: 0, inFlight: 0, maxActiveRuns: 30 } },
    hostNameByRunId: new Map(),
    laneLimits: [],
    ...overrides,
  };
}

describe('LANE_RUN_ACTIVITY_OF_STATE', () => {
  it('gives every run state exactly one group, and finished to the terminal states only', () => {
    expect(Object.keys(LANE_RUN_ACTIVITY_OF_STATE).sort()).toEqual([...LANE_RUN_STATES].sort());
    for (const state of LANE_RUN_STATES) {
      expect([...LANE_RUN_ACTIVITIES, 'finished']).toContain(LANE_RUN_ACTIVITY_OF_STATE[state]);
      expect(LANE_RUN_ACTIVITY_OF_STATE[state] === 'finished').toBe(isTerminalLaneRunState(state));
    }
  });

  it('counts as coding only the states in which a model session is started', () => {
    expect(LANE_RUN_STATES.filter((state) => LANE_RUN_ACTIVITY_OF_STATE[state] === 'coding')).toEqual(['dispatching', 'running']);
  });
});

describe('summariseLaneActivity', () => {
  it('does not count an unfinished run as a busy lane: 6 unfinished, 2 coding', () => {
    const summary = summariseLaneActivity(
      facts([row('r1', 'running', 'sol'), row('r2', 'running', 'sol'), row('r3', 'gating'), row('r4', 'accepting'), row('r5', 'fixing'), row('r6', 'parked')], {
        laneLimits: [{ hostName: 'sol', maxLanes: 6 }],
      }),
    );
    expect(summary.unfinished).toBe(6);
    expect(summary.total).toEqual({ coding: 2, checking: 2, waiting: 1, parked: 1 });
    expect(summary.line).toBe('2 coding of 6 lanes, 2 checking, 1 waiting, 1 parked (6 unfinished)');
  });

  it('places a run on its held slot, else its latest attempt host, else the unrecorded host listed last', () => {
    const summary = summariseLaneActivity(
      facts([row('r1', 'running', 'sol'), row('r2', 'gating'), row('r3', 'parked')], {
        hostNameByRunId: new Map([['r1', 'moon'], ['r2', 'moon']]),
        laneLimits: [{ hostName: 'sol', maxLanes: 6 }, { hostName: 'moon', maxLanes: 8 }, { hostName: 'idle', maxLanes: 3 }],
      }),
    );
    const zero = { coding: 0, checking: 0, waiting: 0, parked: 0, slotsHeld: 0 };
    expect(summary.hosts).toEqual([
      { ...zero, hostName: 'idle', laneLimit: 3 },
      { ...zero, hostName: 'moon', laneLimit: 8, checking: 1 },
      { ...zero, hostName: 'sol', laneLimit: 6, coding: 1 },
      { ...zero, hostName: null, laneLimit: null, parked: 1 },
    ]);
    expect(summary.laneLimit).toBe(17);
  });

  it('counts held slots apart from coding runs, an in-flight start included', () => {
    const base = facts([row('r1', 'running', 'sol')]);
    const summary = summariseLaneActivity({
      ...base,
      schedule: { ...base.schedule, hosts: [{ hostName: 'sol', slots: [{ slotIndex: 0, runId: 'r1' }, { slotIndex: 1, runId: null }] }] },
    });
    expect(summary).toMatchObject({ slotsHeld: 2, total: { coding: 1 }, laneLimit: null, maxActiveRuns: 30 });
    expect(summary.hosts).toMatchObject([{ hostName: 'sol', coding: 1, slotsHeld: 2, laneLimit: null }]);
    expect(summary.line).toBe('1 coding, 0 checking, 0 waiting, 0 parked (1 unfinished)');
  });

  it('leaves finished runs out of every count', () => {
    expect(summariseLaneActivity(facts([row('r1', 'merged'), row('r2', 'stopped')]))).toMatchObject({ unfinished: 0, hosts: [] });
  });
});
