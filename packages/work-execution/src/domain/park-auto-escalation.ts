/**
 * B2: when a parked run is due one automatic resume. Pure: no I/O, no clock
 * (`nowIso` comes in), total (never throws). The retry is bounded to one per
 * run by `webResumeRecorded`, which the pass reads from the run's journal.
 */

import type { LaneRunRecord } from './lane-run-records.js';

/** The park reasons worth one automatic retry. */
export const PARK_AUTO_ESCALATION_REASONS = [
  'blocker-after-round-2',
  'seat-plan-exhausted',
  'fix-no-progress',
  'step-refused',
  'ambiguous',
  // CB43: the reviewer seat stayed busy for the whole window; the resumed review is the recovery probe.
  'review-seat-unavailable',
] as const;

export interface ParkAutoEscalationInput {
  readonly record: LaneRunRecord;
  /** When the current park began; null when unknown. */
  readonly parkedAtIso: string | null;
  readonly nowIso: string;
  readonly afterMinutes: number;
  /** True when the run's journal already holds a `web` resume intent: the one retry is spent. */
  readonly webResumeRecorded: boolean;
}

/** Whether the run's park is old enough, eligible and not yet retried. Anything unreadable is false. */
export function parkAutoEscalationDue(input: ParkAutoEscalationInput): boolean {
  try {
    if (input.webResumeRecorded !== false) {
      return false;
    }
    const parked = input.record.parked;
    if (parked === null || parked === undefined) {
      return false;
    }
    if (!(PARK_AUTO_ESCALATION_REASONS as readonly unknown[]).includes(parked.reason)) {
      return false;
    }
    const after = input.afterMinutes;
    if (typeof after !== 'number' || !Number.isFinite(after) || after <= 0) {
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
    return nowMs - parkedMs >= after * 60_000;
  } catch {
    return false;
  }
}
