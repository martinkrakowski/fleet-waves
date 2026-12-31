/**
 * The periodic forge sync schedule (work-board plan §3.4): the pure decider
 * that says whether a forge observation sync may run now. It reads the halt
 * state, the clock and the time of the last run, and nothing else: no store,
 * no forge, no clock of its own. Never throws.
 *
 * It fails closed. An unknown halt state, a halt, an unreadable clock, an
 * impossible interval and an unreadable last-run time all skip the sync; only
 * a clear halt state and a sound schedule can run it. A last run in the
 * future (the clock was set back) is due, because the sync must not stand
 * still until that time.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';

/** How often the forge is read when the board policy says nothing else. */
export const DEFAULT_FORGE_SYNC_MINUTES = 10;
/** The longest interval the schedule accepts: one day. */
export const MAX_FORGE_SYNC_MINUTES = 1440;

/** The driver's halt state, as the schedule reads it: `unknown` fails closed. */
export type PeriodicForgeSyncHaltState = 'clear' | 'halted' | 'unknown';

export interface PeriodicForgeSyncInput {
  readonly haltState: PeriodicForgeSyncHaltState;
  readonly nowIso: string;
  /** When the sync last ran; null when it never ran. */
  readonly lastRunAtIso: string | null;
  readonly intervalMinutes: number;
}

export type PeriodicForgeSyncDecision =
  | { readonly action: 'run' }
  | {
      readonly action: 'skip';
      readonly reason: 'halted' | 'halt-unknown' | 'not-due' | 'invalid-schedule';
    };

const MINUTE_MS = 60_000;

/** The reason a tick was skipped, as a fixed code. */
function skip(
  reason: 'halted' | 'halt-unknown' | 'not-due' | 'invalid-schedule',
): PeriodicForgeSyncDecision {
  return { action: 'skip', reason };
}

/** True for a whole number of minutes inside the accepted range. */
function isAcceptedInterval(intervalMinutes: number): boolean {
  return (
    Number.isSafeInteger(intervalMinutes) &&
    intervalMinutes >= 1 &&
    intervalMinutes <= MAX_FORGE_SYNC_MINUTES
  );
}

/** The decision itself; `decidePeriodicForgeSync` keeps it from throwing. */
function decide(input: PeriodicForgeSyncInput): PeriodicForgeSyncDecision {
  if (input.haltState === 'unknown') return skip('halt-unknown');
  if (input.haltState === 'halted') return skip('halted');
  // Any other halt state is one this schedule cannot read: it fails closed.
  if (input.haltState !== 'clear') return skip('halt-unknown');
  if (!isZonedIsoDateTime(input.nowIso)) return skip('invalid-schedule');
  if (!isAcceptedInterval(input.intervalMinutes)) return skip('invalid-schedule');
  const lastRunAtIso = input.lastRunAtIso;
  if (lastRunAtIso !== null) {
    if (!isZonedIsoDateTime(lastRunAtIso)) return skip('invalid-schedule');
    const elapsedMs = Date.parse(input.nowIso) - Date.parse(lastRunAtIso);
    // A last run in the future (the clock was set back) is due, not not-due.
    if (elapsedMs >= 0 && elapsedMs < input.intervalMinutes * MINUTE_MS) return skip('not-due');
  }
  return { action: 'run' };
}

/**
 * Whether the periodic forge sync may run now. Never throws: an input it
 * cannot read is a skipped sync, never a failed tick.
 */
export function decidePeriodicForgeSync(input: PeriodicForgeSyncInput): PeriodicForgeSyncDecision {
  try {
    return decide(input);
  } catch {
    return skip('invalid-schedule');
  }
}
