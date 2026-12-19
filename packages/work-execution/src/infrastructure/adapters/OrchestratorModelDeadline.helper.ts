/**
 * The one deadline of an orchestrator model call, shared by the agy and the
 * opencode ports: how long the call may take (the caller's bound, never more
 * than the seat's own budget) and a bounded wait on work that has no timeout
 * of its own. Pure; no I/O.
 */

/**
 * The budget of one call in milliseconds, or null when the caller's bound is
 * present but cannot be kept (zero, negative or not a finite number): such a
 * call is a timeout at once and starts nothing. Only an ABSENT bound
 * (undefined or null) means the seat's budget.
 */
export function callBudgetMs(requestTimeoutMs: unknown, seatTimeoutMs: number): number | null {
  if (requestTimeoutMs === undefined || requestTimeoutMs === null) return seatTimeoutMs;
  if (typeof requestTimeoutMs !== 'number' || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    return null;
  }
  return Math.min(requestTimeoutMs, seatTimeoutMs);
}

/** The outcome of waiting on work that may never finish. */
export type DeadlineWait<T> = { readonly kind: 'done'; readonly value: T } | { readonly kind: 'expired' };

/**
 * Wait for `work` for at most `remainingMs`. A rejection of `work` is passed on
 * unchanged; the timer is always cleared; work that outlives the deadline is
 * abandoned (its result is never read).
 */
export async function waitWithinDeadline<T>(work: Promise<T>, remainingMs: number): Promise<DeadlineWait<T>> {
  if (remainingMs <= 0) {
    work.catch(() => undefined);
    return { kind: 'expired' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), remainingMs);
  });
  try {
    const outcome = await Promise.race([work, expired]);
    return outcome === 'expired' ? { kind: 'expired' } : { kind: 'done', value: outcome };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    work.catch(() => undefined);
  }
}
