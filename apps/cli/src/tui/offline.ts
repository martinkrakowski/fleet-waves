/**
 * The terminal shell's offline display rules: how long to wait before reading
 * again and how old the last good read is. Pure: the timers are passed in.
 */

const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 120_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** The delay before the next retry: one second, doubling to two minutes. */
export function nextBackoffMs(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 0) {
    return BASE_RETRY_MS;
  }
  return Math.min(BASE_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
}

/** A human-readable age for an ISO time, or null when a time cannot be read. */
export function formatLastKnownAge(iso: string, nowMs: number): string | null {
  const ageMs = nowMs - Date.parse(iso);
  if (!Number.isFinite(ageMs)) {
    return null;
  }
  if (ageMs < MS_PER_MINUTE) {
    return 'just now';
  }
  if (ageMs < MS_PER_HOUR) {
    return `${Math.floor(ageMs / MS_PER_MINUTE)}m ago`;
  }
  if (ageMs < MS_PER_DAY) {
    return `${Math.floor(ageMs / MS_PER_HOUR)}h ago`;
  }
  return `${Math.floor(ageMs / MS_PER_DAY)}d ago`;
}

export interface RetrySchedule {
  /** Schedules `run`, unless a retry is already pending. */
  readonly failed: (run: () => void) => void;
  /** A read answered: the next delay starts at one second again. */
  readonly opened: () => void;
  readonly cancel: () => void;
}

export function createRetrySchedule<Timer>(
  setTimer: (run: () => void, delayMs: number) => Timer,
  clearTimer: (timer: Timer) => void,
): RetrySchedule {
  let attempt = 0;
  let pending: { readonly handle: Timer } | null = null;

  return {
    failed: (run) => {
      if (pending !== null) {
        return;
      }
      const delayMs = nextBackoffMs(attempt);
      attempt += 1;
      pending = {
        handle: setTimer(() => {
          pending = null;
          run();
        }, delayMs),
      };
    },
    opened: () => {
      attempt = 0;
    },
    cancel: () => {
      if (pending !== null) {
        clearTimer(pending.handle);
        pending = null;
      }
    },
  };
}
