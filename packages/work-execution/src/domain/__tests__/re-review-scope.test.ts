/** The re-review partition (owner decision 2026-12-15): pure, tag-driven, fail closed. */
import { describe, expect, it } from 'vitest';

import { partitionReReviewFindings, reReviewTagOf } from '../re-review-scope.js';

const finding = (severity: 'blocker' | 'major' | 'minor' | 'nit', summary: string) => ({ severity, summary });

describe('reReviewTagOf', () => {
  it('reads a leading tag in any case and nothing else', () => {
    expect(reReviewTagOf('[prior] x')).toBe('prior');
    expect(reReviewTagOf('  [Regression] x')).toBe('regression');
    expect(reReviewTagOf('[NEW] x')).toBe('new');
    expect(reReviewTagOf('see [new] later')).toBeNull();
    expect(reReviewTagOf('[other] x')).toBeNull();
    expect(reReviewTagOf(42)).toBeNull();
  });
});

describe('partitionReReviewFindings', () => {
  it('makes only [new] majors follow-ups', () => {
    const result = partitionReReviewFindings([
      finding('major', '[new] a'),
      finding('major', '[prior] b'),
      finding('major', '[regression] c'),
      finding('major', 'untagged'),
      finding('blocker', '[new] security d'),
      finding('minor', '[new] e'),
      finding('nit', 'f'),
    ]);
    expect(result.followUps.map((entry) => entry.summary)).toEqual(['[new] a']);
    expect(result.blocking.map((entry) => entry.summary)).toEqual([
      '[prior] b',
      '[regression] c',
      'untagged',
      '[new] security d',
    ]);
  });
});
