/**
 * F4: pure review queue cap. A new admission is deferred while the number of unfinished reviews is
 * greater than a threshold: the override when one is given, else the review seat count times 3.
 * Zero review seats means no cap; an override is read only with a non-zero seat count.
 * Domain-only: two integers and one policy number the caller has already read; no port, no I/O.
 * Any input that is not a non-negative safe integer defers (fail closed).
 */

import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** The run states in which a review is unfinished (`gating` may already hold both review intents in flight). */
export const LANE_RUN_REVIEW_STATES = ['gating', 'brief-check', 'code-review'] as const satisfies readonly LaneRunStateValue[];

export type ReviewQueueCapVerdict = 'admit' | 'defer';

/** Review seats times this many unfinished reviews is the default threshold. */
const REVIEWS_PER_SEAT = 3;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function reviewQueueCap(depth: number, seatCount: number, override: number | undefined): ReviewQueueCapVerdict {
  if (!isCount(depth) || !isCount(seatCount) || (override !== undefined && !isCount(override))) {
    return 'defer';
  }
  if (seatCount === 0) {
    return 'admit';
  }
  const threshold = override ?? seatCount * REVIEWS_PER_SEAT;
  return depth > threshold ? 'defer' : 'admit';
}
