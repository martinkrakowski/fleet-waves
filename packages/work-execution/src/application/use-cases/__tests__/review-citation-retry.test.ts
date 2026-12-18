import { describe, expect, it, vi } from 'vitest';

import { citationDecisionOf } from '../advance-lane-run/review-citation.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';

const RUN = 'run-01JB0000000000000000000000';
const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const HEAD12 = 'abcdef012345';
const NOW = '2026-12-17T10:00:00.000Z';

function stepKey(retry: number | null): string {
  const built = buildLaneRunStepKey({
    runId: RUN,
    round: 0,
    step: 'code-review',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: HEAD12,
    retry,
  });
  if (!built.ok) throw new Error('fixture key');
  return built.key;
}

const prior = {
  id: 'attempt-1',
  worktreePath: '/work/tree',
  runner: { hostName: 'host-1' },
} as unknown as AttemptRecord;
const findings = [{
  findingId: 'rr-1:f-1',
  severity: 'blocker',
  summary: 's',
  filePath: 'src/missing.ts',
  line: 1,
}] as never;
const receipt = { receiptId: 'rr-1', findings };

function context(priorResults: readonly string[] = []) {
  const recordSupersession = vi.fn(async () => ({ outcome: 'recorded' as const }));
  const entries = priorResults.map((detail, index) => laneRunResultEntry(
    `01JB${String(index + 1).padStart(22, '0')}`,
    RUN,
    stepKey(index === 0 ? null : index),
    'completed',
    'review-unknown',
    NOW,
    detail,
  ));
  const ctx = {
    deps: {
      runJournal: { listForRun: async () => entries },
      artifactPort: {
        readTrackedPaths: async () => ['src/present.ts'],
        readFileLineCount: async () => 10,
      },
      reviewRequest: { recordSupersession },
    },
  } as unknown as AdvanceStepContext;
  return { ctx, recordSupersession };
}

describe('citationDecisionOf on a retry step key (CRI C7b)', () => {
  it('requests a re-review and records the supersession on the first intent of a head', async () => {
    const { ctx, recordSupersession } = context();
    const decision = await citationDecisionOf(
      ctx,
      RUN,
      'code-review',
      prior,
      HEAD,
      receipt,
      'review-failed',
      stepKey(null),
    );
    expect(decision).toEqual({ reReview: true, stands: false });
    expect(recordSupersession).toHaveBeenCalledTimes(1);
  });

  it('falls through to review-failed instead of re-review when citation-invalid occurs on a retry step key', async () => {
    const { ctx, recordSupersession } = context();
    for (const retry of [1, 2]) {
      const decision = await citationDecisionOf(
        ctx,
        RUN,
        'code-review',
        prior,
        HEAD,
        receipt,
        'review-failed',
        stepKey(retry),
      );
      expect(decision).toEqual({ reReview: false, stands: false });
    }
    expect(recordSupersession).not.toHaveBeenCalled();
  });

  it('keeps stands when the citation re-review was already asked on the head', async () => {
    const { ctx, recordSupersession } = context(['citation-invalid']);
    const decision = await citationDecisionOf(
      ctx,
      RUN,
      'code-review',
      prior,
      HEAD,
      receipt,
      'review-failed',
      stepKey(1),
    );
    expect(decision).toEqual({ reReview: false, stands: true });
    expect(recordSupersession).not.toHaveBeenCalled();
  });

  it('never requests a re-review for a key that is not a step key', async () => {
    const { ctx, recordSupersession } = context();
    const decision = await citationDecisionOf(
      ctx,
      RUN,
      'code-review',
      prior,
      HEAD,
      receipt,
      'review-failed',
      'not-a-key',
    );
    expect(decision).toEqual({ reReview: false, stands: false });
    expect(recordSupersession).not.toHaveBeenCalled();
  });
});
