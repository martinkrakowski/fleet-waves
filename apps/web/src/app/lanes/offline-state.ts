import { NOT_CONFIGURED_REASON } from "./use-auto-refresh";

const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 120_000;
const MILLISECONDS_PER_MINUTE = 60_000;
const MILLISECONDS_PER_HOUR = 60 * MILLISECONDS_PER_MINUTE;
const MILLISECONDS_PER_DAY = 24 * MILLISECONDS_PER_HOUR;
const FALLBACK_SOURCE = "fixture-fallback";

/** The delay before the next retry, bounded to two minutes. */
export function nextBackoffMs(attempt: number): number {
  if (!Number.isFinite(attempt) || !Number.isInteger(attempt) || attempt < 0) {
    return BASE_RETRY_MS;
  }
  return Math.min(BASE_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
}

export interface RetrySchedule {
  readonly failed: (run: () => void) => void;
  readonly opened: () => void;
  readonly cancel: () => void;
}

/**
 * Schedules one retry after each failed connection. Consecutive failures wait
 * longer; a successful connection starts the next delay at one second.
 */
export function createRetrySchedule<Timer>(
  setTimer: (run: () => void, delayMs: number) => Timer,
  clearTimer: (timer: Timer) => void,
): RetrySchedule {
  let attempt = 0;
  let pending: { readonly handle: Timer } | null = null;

  const cancel = (): void => {
    if (pending !== null) {
      clearTimer(pending.handle);
      pending = null;
    }
  };

  return {
    failed: (run: () => void): void => {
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
    opened: (): void => {
      attempt = 0;
    },
    cancel,
  };
}

/** A human-readable age for a valid ISO time, or null for an invalid time. */
export function formatLastKnownAge(iso: string, nowMs: number): string | null {
  const observedAtMs = Date.parse(iso);
  if (!Number.isFinite(observedAtMs) || !Number.isFinite(nowMs)) {
    return null;
  }

  const ageMs = nowMs - observedAtMs;
  if (ageMs < MILLISECONDS_PER_MINUTE) {
    return "just now";
  }
  if (ageMs < MILLISECONDS_PER_HOUR) {
    return `${Math.floor(ageMs / MILLISECONDS_PER_MINUTE)}m ago`;
  }
  if (ageMs < MILLISECONDS_PER_DAY) {
    return `${Math.floor(ageMs / MILLISECONDS_PER_HOUR)}h ago`;
  }
  return `${Math.floor(ageMs / MILLISECONDS_PER_DAY)}d ago`;
}

export interface LastKnownSnapshot {
  readonly source: string;
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

/**
 * Keeps the most recent live snapshot in client state. A fallback read never
 * replaces what the API last answered.
 */
export function rememberLive<T extends LastKnownSnapshot>(
  incoming: T,
  previous: T | null,
): T | null {
  return incoming.source === "api" ? incoming : previous;
}

/** The offline notice, with the age counted to the failed read's server time. */
export function offlineNotice(observedAtIso: string, nowMs: number): string {
  const age = formatLastKnownAge(observedAtIso, nowMs);
  return `offline, last known ${age ?? "at an unknown time"}, retrying`;
}

export interface ResolvedLastKnown<T> {
  readonly shown: T;
  readonly stale: boolean;
  readonly reason: string | null;
}

/**
 * Keeps a live snapshot visible when a configured API fails. Sample data is
 * never labelled as the last known live snapshot.
 */
export function resolveLastKnown<T extends LastKnownSnapshot>(
  incoming: T,
  lastKnown: T | null,
): ResolvedLastKnown<T> {
  const failedConfiguredApi =
    incoming.source === FALLBACK_SOURCE &&
    incoming.fallbackReason !== null &&
    incoming.fallbackReason !== NOT_CONFIGURED_REASON;

  if (failedConfiguredApi && lastKnown?.source === "api") {
    return {
      shown: lastKnown,
      stale: true,
      reason: incoming.fallbackReason,
    };
  }

  return {
    shown: incoming,
    stale: false,
    reason: null,
  };
}
