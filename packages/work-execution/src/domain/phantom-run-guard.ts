/**
 * PF2: the phantom-run guard. A run in an active state (running, gating,
 * collecting, fixing) must have a worktree on its recorded host. The pass
 * probes that worktree's existence once per run; this module decides what the
 * answer means. Pure: no I/O, no clock (`nowIso` comes in), total (never
 * throws), ids, codes and counts only.
 *
 * Rules, in order:
 * - a state outside the active set is `not-applicable`;
 * - no recorded worktree or host: `within-grace` until the grace window since
 *   the state was entered has passed, then `park`;
 * - a recorded placement whose probe answered `absent`: `park`;
 * - `present`: `healthy`;
 * - a probe that did not answer (`unknown`, or no answer at all) is never a
 *   park: `unknown-retry` until `maxUnknowns` consecutive unknowns, then
 *   `unknown-attention` (still no park).
 */

import { isZonedIsoDateTime } from './conductor-halt.js';

export const PHANTOM_GUARD_STATES = ['running', 'gating', 'collecting', 'fixing'] as const;
export type PhantomGuardState = (typeof PHANTOM_GUARD_STATES)[number];

/** The park reason raised for a phantom run. */
export const PHANTOM_PARK_REASON = 'no-worktree';

export const PHANTOM_GRACE_MINUTES_DEFAULT = 15;
export const PHANTOM_GRACE_MINUTES_BOUNDS = Object.freeze({ min: 1, max: 1440 });
export const PHANTOM_MAX_UNKNOWNS_DEFAULT = 3;
export const PHANTOM_MAX_UNKNOWNS_BOUNDS = Object.freeze({ min: 1, max: 100 });

export type WorktreeExistence = 'present' | 'absent' | 'unknown';

export type PhantomVerdict =
  | 'not-applicable'
  | 'healthy'
  | 'within-grace'
  | 'park'
  | 'unknown-retry'
  | 'unknown-attention';

export interface PhantomRunInput {
  readonly state: string;
  /** When the run entered its current state (the recorded time of its latest conduct entry). */
  readonly enteredAtIso: string | null;
  readonly nowIso: string;
  /** Whether the run's attempt records both a worktree path and a host. */
  readonly hasPlacement: boolean;
  /** The probe's answer for a recorded placement; `null` when no answer came back. */
  readonly existence: WorktreeExistence | null;
  readonly graceMinutes: number;
  /** Consecutive unknown answers for this run before this one. */
  readonly priorUnknowns: number;
  readonly maxUnknowns: number;
}

export function isPhantomGuardState(state: unknown): state is PhantomGuardState {
  return typeof state === 'string' && (PHANTOM_GUARD_STATES as readonly string[]).includes(state);
}

function boundedInt(value: unknown, fallback: number, bounds: { readonly min: number; readonly max: number }): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= bounds.min && value <= bounds.max
    ? value
    : fallback;
}

/** Decides one run. A malformed clock or time reads as inside the grace window: never a park on a guess. */
export function decidePhantomRun(input: PhantomRunInput): PhantomVerdict {
  try {
    if (!isPhantomGuardState(input.state)) return 'not-applicable';
    if (!input.hasPlacement) {
      const grace = boundedInt(input.graceMinutes, PHANTOM_GRACE_MINUTES_DEFAULT, PHANTOM_GRACE_MINUTES_BOUNDS);
      if (!isZonedIsoDateTime(input.nowIso) || input.enteredAtIso === null || !isZonedIsoDateTime(input.enteredAtIso)) {
        return 'within-grace';
      }
      const ageMs = Date.parse(input.nowIso) - Date.parse(input.enteredAtIso);
      return ageMs >= grace * 60_000 ? 'park' : 'within-grace';
    }
    if (input.existence === 'present') return 'healthy';
    if (input.existence === 'absent') return 'park';
    const max = boundedInt(input.maxUnknowns, PHANTOM_MAX_UNKNOWNS_DEFAULT, PHANTOM_MAX_UNKNOWNS_BOUNDS);
    const prior = typeof input.priorUnknowns === 'number' && Number.isSafeInteger(input.priorUnknowns) && input.priorUnknowns >= 0 ? input.priorUnknowns : 0;
    return prior + 1 >= max ? 'unknown-attention' : 'unknown-retry';
  } catch {
    return 'within-grace';
  }
}
