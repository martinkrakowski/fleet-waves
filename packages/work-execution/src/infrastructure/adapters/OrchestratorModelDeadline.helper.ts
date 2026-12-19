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
 * (undefined) means the seat's budget; an explicit null is not absent.
 */
export function callBudgetMs(requestTimeoutMs: unknown, seatTimeoutMs: number): number | null {
  if (requestTimeoutMs === undefined) return seatTimeoutMs;
  if (typeof requestTimeoutMs !== 'number' || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    return null;
  }
  return Math.min(requestTimeoutMs, seatTimeoutMs);
}

/** The outcome of one step run against the deadline. */
export type DeadlineWait<T> = { readonly kind: 'done'; readonly value: T } | { readonly kind: 'expired' };

/**
 * Run one step of a call against its ABSOLUTE end time (fixed once, at the start of the call). First the
 * time left is checked: nothing left, and the step is not started. Then the step is started, and only
 * then is the wait's length computed, from the end time: a step that blocks synchronously (moves the
 * clock) cannot be interrupted, but it never gets a fresh budget either, and the next step sees the true
 * time left. The step may throw or reject; that is passed on unchanged. The timer is always cleared and
 * work that outlives the end time is abandoned (its result is never read).
 */
export async function runWithinDeadline<T>(endAtMs: number, step: () => Promise<T> | T): Promise<DeadlineWait<T>> {
  if (endAtMs - Date.now() <= 0) return { kind: 'expired' };
  let work: Promise<T>;
  try {
    work = Promise.resolve(step());
  } catch (error) {
    work = Promise.reject(error);
  }
  work.catch(() => undefined);
  const remainingMs = endAtMs - Date.now();
  if (remainingMs <= 0) return { kind: 'expired' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<DeadlineWait<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'expired' }), remainingMs);
  });
  try {
    // A tagged result, never a sentinel value: a real value can never be mistaken for the expiry.
    return await Promise.race([work.then((value): DeadlineWait<T> => ({ kind: 'done', value })), expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
