/**
 * Per-stage timing of a lane run, derived from the run's conduct entries only (each records the
 * state entered and when): the time between one conduct entry and the next is spent in the state
 * the first entered. No new writes. A stage's seconds are the sum over every visit (a fix round or
 * a resume enters a state again); time spent parked is in no stage. The open visit of a live run
 * counts up to `nowIso`. Pure: no I/O, no clock, total (never throws).
 *
 * Mapping (every state a live run is in is covered, so the stages sum to its non-parked wall time):
 * implement = dispatching, running, seat-failed, collecting of the first pass; gate = gating;
 * review = brief-check, code-review; fix = fixing plus every dispatching, running, seat-failed and
 * collecting after a `fixing` entry until the next `gating` (a fix round's own implementation);
 * accept = accepting, awaiting-premerge, opening-pr, pushing; ci = watching-ci; mergeTrain = merging.
 */

import { medianOf } from './conductor-pass-timing.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

export const TIMING_STAGES = ['implement', 'gate', 'review', 'fix', 'accept', 'ci', 'mergeTrain'] as const;
export type TimingStage = (typeof TIMING_STAGES)[number];

/** Whole seconds per stage; null for a stage the run never entered. */
export type StageSeconds = { readonly [stage in TimingStage]: number | null };

const STAGE_OF_STATE: Readonly<Partial<Record<LaneRunStateValue, TimingStage>>> = {
  dispatching: 'implement',
  running: 'implement',
  'seat-failed': 'implement',
  collecting: 'implement',
  gating: 'gate',
  'brief-check': 'review',
  'code-review': 'review',
  fixing: 'fix',
  accepting: 'accept',
  'awaiting-premerge': 'accept',
  'opening-pr': 'accept',
  pushing: 'accept',
  'watching-ci': 'ci',
  merging: 'mergeTrain',
};

/** The stage a state belongs to, or null for a state no stage covers. */
export function stageOfState(state: unknown): TimingStage | null {
  return typeof state === 'string' ? (STAGE_OF_STATE[state as LaneRunStateValue] ?? null) : null;
}

export interface RunStageTimings {
  readonly stageSeconds: StageSeconds;
  /** When the run's last `merged` conduct entry was recorded; null when it never merged. */
  readonly mergedAtIso: string | null;
}

function emptySeconds(): { -readonly [stage in TimingStage]: number | null } {
  return { implement: null, gate: null, review: null, fix: null, accept: null, ci: null, mergeTrain: null };
}

/** The run's per-stage seconds and merge time from its conduct entries, in journal order. */
export function runStageTimings(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  nowIso: string,
): RunStageTimings {
  const seconds = emptySeconds();
  let mergedAtIso: string | null = null;
  try {
    const conducts = entries.filter((entry) => entry.kind === 'conduct' && entry.runId === runId && entry.state !== null);
    const totalsMs = new Map<TimingStage, number>();
    // After a `fixing` entry the implementation states belong to the fix round, until the next gating.
    let inFixRound = false;
    for (let i = 0; i < conducts.length; i += 1) {
      const entry = conducts[i]!;
      if (entry.state === 'merged') {
        mergedAtIso = entry.recordedAtIso;
      }
      if (entry.state === 'fixing') {
        inFixRound = true;
      } else if (entry.state === 'gating') {
        inFixRound = false;
      }
      const base = stageOfState(entry.state);
      const stage = inFixRound && base === 'implement' ? 'fix' : base;
      if (stage === null) {
        continue;
      }
      const startMs = Date.parse(entry.recordedAtIso);
      const next = conducts[i + 1];
      const endMs = next === undefined ? Date.parse(nowIso) : Date.parse(next.recordedAtIso);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
        continue;
      }
      totalsMs.set(stage, (totalsMs.get(stage) ?? 0) + (endMs - startMs));
    }
    for (const [stage, ms] of totalsMs) {
      seconds[stage] = Math.round(ms / 1000);
    }
  } catch {
    return { stageSeconds: emptySeconds(), mergedAtIso: null };
  }
  return { stageSeconds: seconds, mergedAtIso };
}

export interface StageStat {
  readonly count: number;
  readonly medianSeconds: number | null;
  readonly p90Seconds: number | null;
}

export interface StageTimingAggregate {
  readonly windowHours: number;
  readonly mergedRuns: number;
  readonly stages: { readonly [stage in TimingStage]: StageStat };
}

/** Nearest-rank 90th percentile. `sorted` is ascending and non-empty. */
function p90Of(sorted: readonly number[]): number {
  return sorted[Math.max(0, Math.ceil(0.9 * sorted.length) - 1)]!;
}

/**
 * Median and p90 per stage over the runs merged within `windowHours` before `nowIso`
 * (a run counts toward a stage only when it entered it).
 */
export function aggregateStageTimings(
  runs: readonly RunStageTimings[],
  nowIso: string,
  windowHours = 24,
): StageTimingAggregate {
  const nowMs = Date.parse(nowIso);
  const cutoffMs = nowMs - windowHours * 3_600_000;
  const inWindow = runs.filter((run) => {
    if (run.mergedAtIso === null) {
      return false;
    }
    const mergedMs = Date.parse(run.mergedAtIso);
    return Number.isFinite(mergedMs) && Number.isFinite(nowMs) && mergedMs >= cutoffMs && mergedMs <= nowMs;
  });
  const stat = (stage: TimingStage): StageStat => {
    const values = inWindow
      .map((run) => run.stageSeconds[stage])
      .filter((value): value is number => value !== null)
      .sort((a, b) => a - b);
    return values.length === 0
      ? { count: 0, medianSeconds: null, p90Seconds: null }
      : { count: values.length, medianSeconds: Math.round(medianOf(values) ?? 0), p90Seconds: p90Of(values) };
  };
  return {
    windowHours,
    mergedRuns: inWindow.length,
    stages: {
      implement: stat('implement'),
      gate: stat('gate'),
      review: stat('review'),
      fix: stat('fix'),
      accept: stat('accept'),
      ci: stat('ci'),
      mergeTrain: stat('mergeTrain'),
    },
  };
}
