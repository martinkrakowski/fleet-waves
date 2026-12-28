// CRI C6: the one shared check that the workspace under review is based on the run's recorded base.
// Every review transport (opencode, api, cli) runs it before it reads the diff, so a stale base never
// reaches a reviewer. Pure orchestration over two optional location hooks; no I/O of its own.

import { ReviewTransportError } from './transport-errors.js';

/** What the guard needs from a review location. */
export interface RecordedBaseSource {
  /** The run's recorded base sha. */
  readonly baseCommit: string;
  /** Whether the workspace at `headSha` is based on `baseCommit`; absent: not checked. */
  readonly verifyBase?: (baseCommit: string, headSha: string) => Promise<boolean | null> | boolean | null;
  /** Re-derives the base after a mismatch (a fresh read, never a cached value); null when it cannot. */
  readonly reprepare?: (headSha: string) => Promise<string | null> | string | null;
}

async function verified(source: RecordedBaseSource, base: string, headSha: string): Promise<boolean> {
  try {
    return (await source.verifyBase!(base, headSha)) === true;
  } catch {
    return false;
  }
}

/**
 * The base the diff is computed against: the recorded base when the workspace is built on it, else
 * the base re-prepared once and verified again. Null is a `review-base-mismatch`: nothing is sent.
 */
export async function resolveReviewBase(source: RecordedBaseSource, headSha: string): Promise<string | null> {
  if (source.verifyBase === undefined || (await verified(source, source.baseCommit, headSha))) {
    return source.baseCommit;
  }
  if (source.reprepare === undefined) {
    return null;
  }
  let again: string | null = null;
  try {
    again = await source.reprepare(headSha);
  } catch {
    again = null;
  }
  if (again === null || again === '') {
    return null;
  }
  return (await verified(source, again, headSha)) ? again : null;
}

/**
 * The diff under review, for every transport: a read that throws, answers nothing or comes back blank is refused
 * typed before a reviewer is asked, because the fault is the input's and not the seat's.
 */
export async function readReviewDiff(read: () => Promise<string | null> | string | null): Promise<string> {
  let diff: string | null = null;
  try {
    diff = await read();
  } catch {
    diff = null;
  }
  if (typeof diff !== 'string') {
    throw new ReviewTransportError('The diff under review could not be read', 'review-input-unreadable');
  }
  if (diff.trim() === '') {
    // Reachable in production: when the recorded base equals the head, git prints nothing and exits 0.
    throw new ReviewTransportError('The diff under review is empty, so the change could not be seen', 'review-input-unreadable');
  }
  return diff;
}
