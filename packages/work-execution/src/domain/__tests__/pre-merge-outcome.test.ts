import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { buildLaneRunStepKey, laneRunPremergeKey } from '../lane-run-keys.js';
import { preMergeOutcomeOf } from '../pre-merge-outcome.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const RECORD = { runId: RUN_ID, tier: 2 as const, round: 0 };

/** A minor-only `failed` receipt that answers the request `review-1`. */
function receipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'review-1',
    candidateHeadSha: HEAD,
    verdict: 'failed',
    findings: [{ severity: 'minor' }],
    ...overrides,
  };
}

function successFor(head: string, runId = RUN_ID, round = 0): LaneRunJournalEntryRecord {
  const built = laneRunPremergeKey(runId, round, head.slice(0, 12));
  if (!built.ok) throw new Error('key');
  return { kind: 'result', runId, key: built.key, reasonCode: 'premerge-success' } as LaneRunJournalEntryRecord;
}

function requestBy(runId: string): LaneRunJournalEntryRecord {
  const built = buildLaneRunStepKey({
    runId, round: 0, step: 'pre-merge', seatIndex: 0, attemptOrdinal: null, head12: HEAD.slice(0, 12), retry: null,
  });
  if (!built.ok) throw new Error('key');
  return { kind: 'intent', runId, key: built.key, mintedId: 'review-1' } as LaneRunJournalEntryRecord;
}

describe('preMergeOutcomeOf', () => {
  it('a success posted for another head of the round does not release the fail', () => {
    expect(preMergeOutcomeOf(receipt(), RECORD, [successFor(OTHER_HEAD)])).toBe('failed');
  });

  it('a success posted for this head releases the fail', () => {
    expect(preMergeOutcomeOf(receipt(), RECORD, [])).toBe('failed');
    expect(preMergeOutcomeOf(receipt(), RECORD, [successFor(HEAD)])).toBe('passed');
  });

  it('a success carried to the pull request head does not release a receipt of the lane head', () => {
    // The key of a carried release names the pull request head, the receipt the lane head.
    const carried = successFor(OTHER_HEAD);
    expect(preMergeOutcomeOf(receipt({ candidateHeadSha: HEAD }), RECORD, [carried])).toBe('failed');
    expect(preMergeOutcomeOf(receipt({ candidateHeadSha: OTHER_HEAD }), RECORD, [carried])).toBe('passed');
  });

  it('a receipt without a full head is not released by a posted success', () => {
    for (const candidateHeadSha of [undefined, null, 12, '', HEAD.slice(0, 12), HEAD.slice(0, 39), `${HEAD}a`]) {
      expect(preMergeOutcomeOf(receipt({ candidateHeadSha }), RECORD, [successFor(HEAD)])).toBe('failed');
    }
  });

  it('a request made by another run counts as one from outside', () => {
    expect(preMergeOutcomeOf(receipt(), RECORD, [requestBy(RUN_ID)])).toBe('passed');
    expect(preMergeOutcomeOf(receipt(), RECORD, [requestBy(OTHER_RUN_ID)])).toBe('failed');
  });

  it('a success of another round or another run does not release the fail', () => {
    expect(preMergeOutcomeOf(receipt(), RECORD, [successFor(HEAD, RUN_ID, 1)])).toBe('failed');
    expect(preMergeOutcomeOf(receipt(), RECORD, [successFor(HEAD, OTHER_RUN_ID)])).toBe('failed');
    expect(preMergeOutcomeOf(receipt(), RECORD, [successFor(HEAD)])).toBe('passed');
  });
});
