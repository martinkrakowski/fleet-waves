import { describe, expect, it, vi } from 'vitest';

import { citationDecisionOf } from '../advance-lane-run/review-citation.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';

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

/**
 * One seat's journal: `intents` are the step keys of the seat in order, `results` the final reason of each
 * (undefined = still pending); the last intent is the one under review.
 */
function context(
  priorResults: readonly string[] = [],
  intents: readonly (number | null)[] = [],
  finals: readonly (string | undefined)[] = [],
) {
  const recordSupersession = vi.fn(async () => ({ outcome: 'recorded' as const }));
  const entries = [
    ...intents.flatMap((retry, index) => {
      const key = stepKey(retry);
      const intent = laneRunIntentEntry(`01JA${String(index + 1).padStart(22, '0')}`, RUN, key, null, NOW);
      const final = finals[index];
      return final === undefined
        ? [intent]
        : [intent, laneRunResultEntry(`01JC${String(index + 1).padStart(22, '0')}`, RUN, key, 'completed', final as never, NOW, null)];
    }),
    ...priorResults.map((detail, index) => laneRunResultEntry(
      `01JB${String(index + 1).padStart(22, '0')}`,
      RUN,
      stepKey(index === 0 ? null : index),
      'completed',
      'review-unknown',
      NOW,
      detail,
    )),
  ];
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

async function decide(ctx: AdvanceStepContext, retry: number | null) {
  return citationDecisionOf(ctx, RUN, 'code-review', prior, HEAD, receipt, 'review-failed', stepKey(retry));
}

describe('citationDecisionOf on a retry step key (CRI C7b)', () => {
  it('requests a re-review and records the supersession on the first intent of a head', async () => {
    const { ctx, recordSupersession } = context([], [null]);
    expect(await decide(ctx, null)).toEqual({ reReview: true, stands: false });
    expect(recordSupersession).toHaveBeenCalledTimes(1);
  });

  it('requests a re-review for a first verdict recorded under /retry1 after a seat-busy reopen', async () => {
    const { ctx, recordSupersession } = context([], [null, 1], ['seat-busy']);
    expect(await decide(ctx, 1)).toEqual({ reReview: true, stands: false });
    expect(recordSupersession).toHaveBeenCalledTimes(1);
  });

  it('requests a re-review for a first verdict recorded under /retry2 after two busy intents', async () => {
    const { ctx, recordSupersession } = context([], [null, 1, 2], ['seat-busy', 'seat-busy']);
    expect(await decide(ctx, 2)).toEqual({ reReview: true, stands: false });
    expect(recordSupersession).toHaveBeenCalledTimes(1);
  });

  it('falls through to review-failed for a genuine retry after the seat already gave a verdict', async () => {
    const { ctx, recordSupersession } = context([], [null, 1, 2], ['review-unknown', 'review-unknown']);
    expect(await decide(ctx, 2)).toEqual({ reReview: false, stands: false });
    const retry1 = context([], [null, 1], ['review-unknown']);
    expect(await decide(retry1.ctx, 1)).toEqual({ reReview: false, stands: false });
    expect(recordSupersession).not.toHaveBeenCalled();
    expect(retry1.recordSupersession).not.toHaveBeenCalled();
  });

  it('never re-reviews when the reviewed key is not the latest counted intent', async () => {
    const { ctx, recordSupersession } = context([], [null, 1]);
    expect(await decide(ctx, null)).toEqual({ reReview: false, stands: false });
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
