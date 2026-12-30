import { describe, expect, it } from 'vitest';

import { isLaneRunReviewUnreachableDetail } from '../lane-run-review-facts.js';

describe('review-base-mismatch journal detail (CRI C6)', () => {
  it('is exempt from the review-retry budget like seat-busy: no review round is spent', () => {
    expect(isLaneRunReviewUnreachableDetail('review-base-mismatch')).toBe(true);
    expect(isLaneRunReviewUnreachableDetail('seat-busy')).toBe(true);
    expect(isLaneRunReviewUnreachableDetail('quota-exhausted')).toBe(true);
    expect(isLaneRunReviewUnreachableDetail('timeout')).toBe(false);
  });
});
