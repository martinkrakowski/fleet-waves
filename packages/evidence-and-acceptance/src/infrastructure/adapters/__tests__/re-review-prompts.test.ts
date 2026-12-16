/** The re-review section reaches the cli and ocm prompts of a code-review only (owner decision 2026-12-15). */
import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { buildEmbeddedReviewPrompt } from '../CliReviewTransport.adapter.js';
import { buildReviewPrompt } from '../OcmReviewTransport.adapter.js';

const NONCE = 'a'.repeat(32);
const HEAD = 'c'.repeat(40);
const REREVIEW = {
  fixBaseSha: 'b'.repeat(40),
  priorFindings: [{ findingId: 'f-1', severity: 'major' as const, filePath: 'src/a.ts', line: 3, summary: 'old defect' }],
};

function request(overrides: Partial<RunIndependentReviewRequest>): RunIndependentReviewRequest {
  return {
    attemptId: 'attempt-1',
    candidateHeadSha: HEAD,
    implementerModel: 'impl',
    reviewerModel: 'rev',
    kind: 'code-review',
    ...overrides,
  };
}

describe('re-review prompts', () => {
  it('the cli prompt carries the section for a re-review and not for a first review', () => {
    expect(buildEmbeddedReviewPrompt(request({ reReview: REREVIEW }), 'diff text', NONCE, 'fix diff text')).toContain('RE-REVIEW');
    expect(buildEmbeddedReviewPrompt(request({ reReview: REREVIEW }), 'diff text', NONCE, 'fix diff text')).toContain('fix diff text');
    expect(buildEmbeddedReviewPrompt(request({}), 'diff text', NONCE)).not.toContain('RE-REVIEW');
  });

  it('the ocm prompt carries the section for a re-review and not for a first review or another kind', () => {
    expect(buildReviewPrompt(request({ reReview: REREVIEW }), NONCE, 'diff text', undefined, null)).toContain('RE-REVIEW');
    expect(buildReviewPrompt(request({}), NONCE, 'diff text')).not.toContain('RE-REVIEW');
    expect(buildReviewPrompt(request({ kind: 'pre-merge', reReview: REREVIEW }), NONCE, 'diff text')).not.toContain('RE-REVIEW');
  });
});
