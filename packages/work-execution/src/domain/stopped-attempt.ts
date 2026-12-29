/**
 * Pure facts about an attempt that was stopped by request and whose session is proved over.
 */
import type { AttemptRecord } from './execution-records.js';

/** How many prior attempts a start-head walk follows before it gives no answer. */
const MAX_LINEAGE = 64;

const RESUMED_HEAD_PATTERN = /^[0-9a-f]{40}$/;

/** A valid 40-hex resumed head on a fix attempt, or null for an absent or malformed one. */
export function resumedFixHeadOf(attempt: AttemptRecord): string | null {
  if (attempt.kind !== 'fix') {
    return null;
  }
  const head: unknown = attempt.resumedFromHead;
  return typeof head === 'string' && RESUMED_HEAD_PATTERN.test(head) ? head : null;
}

/**
 * True when the attempt was cancelled by a stop that recorded the runner's authoritative end of its own
 * session. A record-only cancel, or a worktree abort without a session, carries no such receipt.
 */
export function isStoppedWithReceipt(attempt: AttemptRecord): boolean {
  const receipt = attempt.completionReceipt;
  return (
    attempt.state === 'cancelled' &&
    receipt !== null &&
    receipt.authoritative === true &&
    receipt.attemptId === attempt.id &&
    attempt.sessionId !== null &&
    receipt.sessionId === attempt.sessionId
  );
}

/**
 * The commit the attempt started from: the head its dispatch adopted, else for a fix attempt its
 * resumed head or the nearest recorded head along its prior attempts, else the resumed head of the
 * oldest prior read or the base commit. Null when a resumed fix has no head, or when the lineage
 * cannot be read (a missing record, one of another work order or worktree, a cycle, more than
 * `MAX_LINEAGE` records).
 */
export function attemptStartHead(
  attempt: AttemptRecord,
  records: readonly (AttemptRecord | null)[],
): string | null {
  if (typeof attempt.adoptedHeadCommit === 'string') {
    return attempt.adoptedHeadCommit;
  }
  if (attempt.kind !== 'fix') {
    return attempt.baseCommit;
  }
  if (attempt.priorAttemptId === null) {
    return resumedFixHeadOf(attempt);
  }
  const seen = new Set<string>([attempt.id]);
  let oldestResumedHead: string | null = null;
  let nextId: string | null = attempt.priorAttemptId;
  while (nextId !== null) {
    if (seen.has(nextId) || seen.size >= MAX_LINEAGE) {
      return null;
    }
    seen.add(nextId);
    const wanted: string = nextId;
    const prior = records.find((candidate) => candidate?.id === wanted) ?? null;
    if (prior?.workOrderId !== attempt.workOrderId || prior.worktreePath !== attempt.worktreePath) {
      return null;
    }
    if (prior.artifacts !== null) {
      return prior.artifacts.headCommit;
    }
    const priorResumedHead = resumedFixHeadOf(prior);
    if (priorResumedHead !== null) {
      oldestResumedHead = priorResumedHead;
    }
    nextId = prior.priorAttemptId;
  }
  return resumedFixHeadOf(attempt) ?? oldestResumedHead ?? attempt.baseCommit;
}
