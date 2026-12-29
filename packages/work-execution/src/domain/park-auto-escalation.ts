/**
 * When a parked run is due one automatic resume. Pure: no I/O, no clock
 * (`nowIso` comes in), total (never throws). The retry is bounded to one per
 * run by `webResumeRecorded`, which the pass reads from the run's journal.
 */

import type { LaneRunRecord } from './lane-run-records.js';

/** The park reasons worth one automatic retry. */
export const PARK_AUTO_ESCALATION_REASONS = [
  'ambiguous',
  // The reviewer seat stayed busy for the whole window; the resumed review is the recovery probe.
  'review-seat-unavailable',
  'seat-plan-exhausted',
] as const;

/** Minutes a fix-round seat-plan-exhausted park waits before its one automatic resume. */
export const SEAT_PLAN_RESUME_AFTER_MINUTES = 240;

export interface ParkAutoEscalationInput {
  readonly record: LaneRunRecord;
  /** When the current park began; null when unknown. */
  readonly parkedAtIso: string | null;
  readonly nowIso: string;
  readonly afterMinutes: number;
  /** True when the run's journal already holds a `web` resume intent: the one retry is spent. */
  readonly webResumeRecorded: boolean;
}

/**
 * The wait in minutes before an eligible park's automatic resume, or null when
 * the park is not eligible. A first-pass seat-plan-exhausted park repeats the
 * same work with the same answer; only a fix round can pass by itself.
 */
function autoResumeWaitMinutes(input: ParkAutoEscalationInput): number | null {
  const parked = input.record.parked;
  if (parked === null || parked === undefined) {
    return null;
  }
  if (!(PARK_AUTO_ESCALATION_REASONS as readonly unknown[]).includes(parked.reason)) {
    return null;
  }
  if (parked.reason !== 'seat-plan-exhausted') {
    return input.afterMinutes;
  }
  const round = input.record.round;
  if (typeof round !== 'number' || !Number.isFinite(round) || round < 1) {
    return null;
  }
  return Math.max(input.afterMinutes, SEAT_PLAN_RESUME_AFTER_MINUTES);
}

/** Whether the run's park is old enough, eligible and not yet retried. Anything unreadable is false. */
export function parkAutoEscalationDue(input: ParkAutoEscalationInput): boolean {
  try {
    if (input.webResumeRecorded !== false) {
      return false;
    }
    const after = input.afterMinutes;
    if (typeof after !== 'number' || !Number.isFinite(after) || after <= 0) {
      return false;
    }
    const wait = autoResumeWaitMinutes(input);
    if (wait === null) {
      return false;
    }
    if (typeof input.parkedAtIso !== 'string' || typeof input.nowIso !== 'string') {
      return false;
    }
    const parkedMs = Date.parse(input.parkedAtIso);
    const nowMs = Date.parse(input.nowIso);
    if (!Number.isFinite(parkedMs) || !Number.isFinite(nowMs)) {
      return false;
    }
    return nowMs - parkedMs >= wait * 60_000;
  } catch {
    return false;
  }
}
