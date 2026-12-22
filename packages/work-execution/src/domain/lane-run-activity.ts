/**
 * What the unfinished lane runs are doing now, counted in total and per host.
 *
 * A run that is not finished is not a busy lane: most unfinished runs are being gated or reviewed,
 * wait for a slot, or are parked. `LANE_RUN_ACTIVITY_OF_STATE` is the one place that assigns each run
 * state to a group; it is typed over the whole state list, so a new state does not compile until it
 * has a group. Pure: no store, no clock, never throws.
 */

import type { ConductorSchedule } from './conductor-schedule.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** The groups of an unfinished run, in the order they are reported. */
export const LANE_RUN_ACTIVITIES = ['coding', 'checking', 'waiting', 'parked'] as const;
export type LaneRunActivity = (typeof LANE_RUN_ACTIVITIES)[number];

/**
 * `coding`: a model session is started for the run. `checking`: its output is collected, gated,
 * reviewed, accepted or in CI. `waiting`: no model and no check works on it, it is queued for a slot
 * (`fixing` is a fix round that is decided but not yet dispatched) or for the merge.
 */
export const LANE_RUN_ACTIVITY_OF_STATE: Readonly<Record<LaneRunStateValue, LaneRunActivity | 'finished'>> = Object.freeze({
  ready: 'waiting',
  dispatching: 'coding',
  running: 'coding',
  'seat-failed': 'waiting',
  collecting: 'checking',
  gating: 'checking',
  'brief-check': 'checking',
  'code-review': 'checking',
  fixing: 'waiting',
  accepting: 'checking',
  'awaiting-premerge': 'checking',
  'opening-pr': 'checking',
  pushing: 'checking',
  'watching-ci': 'checking',
  merging: 'waiting',
  merged: 'finished',
  stopped: 'finished',
  parked: 'parked',
});

export type LaneActivityCounts = { readonly [activity in LaneRunActivity]: number };

/** One configured lane-runner host and the most lanes it may run at once. */
export interface LaneHostLimit {
  readonly hostName: string;
  readonly maxLanes: number;
}

export interface LaneActivityHost extends LaneActivityCounts {
  /** null: the runs whose host is not recorded. */
  readonly hostName: string | null;
  /** Capacity slots held on the host now, whatever holds them. */
  readonly slotsHeld: number;
  /** The configured lane limit; null for a host the installation does not list as a lane runner. */
  readonly laneLimit: number | null;
}

export interface LaneActivitySummary {
  readonly observedAtIso: string;
  readonly halt: ConductorSchedule['halt'];
  /** Every run that is neither merged nor stopped: the sum of the four groups. */
  readonly unfinished: number;
  readonly total: LaneActivityCounts;
  readonly slotsHeld: number;
  /** The sum of the configured host limits; null when no limit is configured. */
  readonly laneLimit: number | null;
  /** The active-run cap of the newest recorded pass; null when none is recorded. */
  readonly maxActiveRuns: number | null;
  readonly hosts: readonly LaneActivityHost[];
  /** The numbers as one sentence for a status message. */
  readonly line: string;
}

export interface LaneActivityFacts {
  readonly schedule: Pick<ConductorSchedule, 'observedAtIso' | 'halt' | 'rows' | 'hosts' | 'admission'>;
  /** Run id to the host of its latest attempt; used for a run that holds no slot now. */
  readonly hostNameByRunId: ReadonlyMap<string, string>;
  readonly laneLimits: readonly LaneHostLimit[];
}

type MutableHost = { -readonly [key in keyof LaneActivityHost]: LaneActivityHost[key] };

const zeroCounts = (): { [activity in LaneRunActivity]: number } => ({ coding: 0, checking: 0, waiting: 0, parked: 0 });

/** Named hosts by code unit, the unrecorded host last. */
function byHostName(left: LaneActivityHost, right: LaneActivityHost): number {
  if (left.hostName === null || right.hostName === null) {
    return left.hostName === right.hostName ? 0 : left.hostName === null ? 1 : -1;
  }
  return left.hostName < right.hostName ? -1 : left.hostName > right.hostName ? 1 : 0;
}

export function summariseLaneActivity(facts: LaneActivityFacts): LaneActivitySummary {
  const { schedule, hostNameByRunId, laneLimits } = facts;
  const hosts = new Map<string | null, MutableHost>();
  const hostOf = (hostName: string | null): MutableHost => {
    let host = hosts.get(hostName);
    if (host === undefined) {
      host = { hostName, ...zeroCounts(), slotsHeld: 0, laneLimit: null };
      hosts.set(hostName, host);
    }
    return host;
  };
  for (const limit of laneLimits) {
    hostOf(limit.hostName).laneLimit = limit.maxLanes;
  }
  let slotsHeld = 0;
  for (const lane of schedule.hosts) {
    hostOf(lane.hostName).slotsHeld += lane.slots.length;
    slotsHeld += lane.slots.length;
  }
  const total = zeroCounts();
  let unfinished = 0;
  for (const row of schedule.rows) {
    const activity = LANE_RUN_ACTIVITY_OF_STATE[row.state];
    if (activity === 'finished') {
      continue;
    }
    unfinished += 1;
    total[activity] += 1;
    hostOf(row.slot?.hostName ?? hostNameByRunId.get(row.runId) ?? null)[activity] += 1;
  }
  const laneLimit = laneLimits.length === 0 ? null : laneLimits.reduce((sum, limit) => sum + limit.maxLanes, 0);
  return {
    observedAtIso: schedule.observedAtIso,
    halt: schedule.halt,
    unfinished,
    total,
    slotsHeld,
    laneLimit,
    maxActiveRuns: schedule.admission.maxActiveRuns,
    hosts: [...hosts.values()].sort(byHostName),
    line:
      `${total.coding} coding${laneLimit === null ? '' : ` of ${laneLimit} lanes`}, ${total.checking} checking, ` +
      `${total.waiting} waiting, ${total.parked} parked (${unfinished} unfinished)`,
  };
}
