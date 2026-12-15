/** The re-review prompt section (owner decision 2026-12-15). */
import { describe, expect, it } from 'vitest';

import { boundedFixDiff, MAX_RE_REVIEW_FIX_DIFF_BYTES, renderReReviewSection } from '../review-rereview.js';

const NONCE = 'a'.repeat(32);
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);

describe('renderReReviewSection', () => {
  it('states the two checks, the tags, the prior findings and the fix diff, with lane text wrapped', () => {
    const text = renderReReviewSection({
      reReview: {
        fixBaseSha: BASE,
        priorFindings: [{ findingId: 'f-1', severity: 'major', filePath: 'src/a.ts', line: 3, summary: 'old defect' }],
      },
      nonce: NONCE,
      headSha: HEAD,
      fixDiff: 'diff --git a/x b/x',
    });
    expect(text).toContain('RE-REVIEW');
    expect(text).toContain('[prior]');
    expect(text).toContain('[regression]');
    expect(text).toContain('[new]');
    expect(text).toContain(BASE);
    expect(text).toContain('major at src/a.ts:3: old defect');
    expect(text).toContain('Fix diff:');
    expect(text.indexOf('UNTRUSTED')).toBeGreaterThan(text.indexOf('Previous round findings:'));
  });

  it('says so when the fix diff is not embedded', () => {
    const text = renderReReviewSection({
      reReview: { fixBaseSha: BASE, priorFindings: [] },
      nonce: NONCE,
      headSha: HEAD,
      fixDiff: null,
    });
    expect(text).toContain('(none)');
    expect(text).toContain('The fix diff was not embedded');
  });
});

describe('boundedFixDiff', () => {
  it('keeps a diff within the cap and drops a blank, absent or oversize one', () => {
    expect(boundedFixDiff('d')).toBe('d');
    expect(boundedFixDiff('  ')).toBeNull();
    expect(boundedFixDiff(null)).toBeNull();
    expect(boundedFixDiff('x'.repeat(MAX_RE_REVIEW_FIX_DIFF_BYTES + 1))).toBeNull();
  });
});
