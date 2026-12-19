import { posix } from 'node:path';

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

/**
 * The hold on one scratch directory for the length of one call AND of every step the call started in it. A
 * step that outlives the call's answer (a writer, an agent-list read, a sleep, a run or an abort that is still
 * unsettled) keeps the directory held, so a second call for it is refused at once instead of starting beside
 * the late step and having its brief overwritten. The hold ends when the call has finished and every tracked
 * step has settled; a step that never settles holds the directory until the process ends.
 */
export interface ScratchLease {
  /** Count one started step: the hold lasts until it has settled, however it settles. */
  track(work: Promise<unknown>): void;
  /** The call has answered: the hold ends as soon as no tracked step is unsettled. */
  finish(): void;
}

const heldScratchDirectories = new Set<string>();

/**
 * Why a scratch directory path is not usable, or null: it must be exactly its own normalised absolute form
 * (POSIX), without a trailing slash, a double slash, a `.` or `..` segment, a control character or a blank at
 * either end, so that one directory has one spelling and one lease. Links are not resolved here; that is the
 * scratch helper's job.
 */
export function scratchDirectoryRefusal(scratchDir: unknown): string | null {
  if (typeof scratchDir !== 'string' || !scratchDir.startsWith('/')) {
    return 'the scratch directory must be an absolute path on the lane host';
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
  if (/[\u0000-\u001f\u007f]/.test(scratchDir) || scratchDir !== scratchDir.trim()) {
    return 'the scratch directory must not contain a control character or a blank at either end';
  }
  if (scratchDir === '/' || scratchDir !== posix.normalize(scratchDir) || scratchDir.endsWith('/')) {
    return 'the scratch directory must be a normalised path without a trailing slash';
  }
  return null;
}

/**
 * Take the hold on a scratch directory, or null when a call or a late step of one still holds it. The key
 * is the checked path under its scope (the tool and, where hosts can share a path, the host), so two
 * hosts that share a path do not hold each other.
 */
export function leaseScratchDirectory(scope: string, scratchDir: string): ScratchLease | null {
  const key = `${scope}\u0000${scratchDir}`;
  if (heldScratchDirectories.has(key)) return null;
  heldScratchDirectories.add(key);
  let pending = 0;
  let finished = false;
  const releaseWhenIdle = (): void => {
    if (finished && pending === 0) heldScratchDirectories.delete(key);
  };
  return {
    track(work) {
      pending += 1;
      const settled = (): void => {
        pending -= 1;
        releaseWhenIdle();
      };
      work.then(settled, settled);
    },
    finish() {
      finished = true;
      releaseWhenIdle();
    },
  };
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
export async function runWithinDeadline<T>(
  endAtMs: number,
  step: () => Promise<T> | T,
  lease?: ScratchLease | null,
): Promise<DeadlineWait<T>> {
  if (endAtMs - Date.now() <= 0) return { kind: 'expired' };
  let work: Promise<T>;
  try {
    work = Promise.resolve(step());
  } catch (error) {
    work = Promise.reject(error);
  }
  work.catch(() => undefined);
  lease?.track(work);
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
