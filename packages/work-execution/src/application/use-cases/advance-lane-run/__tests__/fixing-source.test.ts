import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { fixingFailureSourceOf } from '../fixing-source.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const HEAD12_A = 'a'.repeat(12);
const HEAD12_B = 'b'.repeat(12);

function stepKey(step: 'gate' | 'code-review', head12: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step, seatIndex: 0, attemptOrdinal: null, head12, retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

/** Only the fields the walk reads. */
function result(key: string, reasonCode: string): LaneRunJournalEntryRecord {
  return { kind: 'result', key, outcome: 'completed', runId: RUN_ID, reasonCode, detail: null } as
    unknown as LaneRunJournalEntryRecord;
}

const REVIEW_KEY = stepKey('code-review', HEAD12_A);
const GATE_KEY = stepKey('gate', HEAD12_A);
const reviewFailed = result(REVIEW_KEY, 'review-failed');
const gateFailed = result(GATE_KEY, 'gate-failed');
const reviewSource = { key: REVIEW_KEY, acceptHead12: null, source: 'review', reasonCode: 'review-failed' };
const gateSource = { key: GATE_KEY, acceptHead12: null, source: 'gate', reasonCode: 'gate-failed' };

describe('fixingFailureSourceOf', () => {
  it('answers the newest failure that sent the run to fixing', () => {
    expect(fixingFailureSourceOf([reviewFailed, gateFailed], RUN_ID)).toEqual(gateSource);
    expect(fixingFailureSourceOf([gateFailed, reviewFailed], RUN_ID)).toEqual(reviewSource);
  });

  it('skips a gate failure that a later pass at the same head replaced', () => {
    const passedSameHead = result(GATE_KEY, 'gate-passed');
    const passedOtherHead = result(stepKey('gate', HEAD12_B), 'gate-passed');

    expect(fixingFailureSourceOf([reviewFailed, gateFailed, passedSameHead], RUN_ID)).toEqual(reviewSource);
    expect(fixingFailureSourceOf([reviewFailed, gateFailed, passedOtherHead], RUN_ID)).toEqual(gateSource);
  });

  it('answers no cause for an unreadable or oversize journal list', () => {
    const listOfLength = (length: number): LaneRunJournalEntryRecord[] => {
      const list = new Array<LaneRunJournalEntryRecord>(length);
      list[0] = gateFailed;
      return list;
    };
    const arrayLike = { 0: gateFailed, length: 1 } as unknown as LaneRunJournalEntryRecord[];
    const revoked = Proxy.revocable<LaneRunJournalEntryRecord[]>([gateFailed], {});
    revoked.revoke();

    expect(fixingFailureSourceOf(listOfLength(10_000), RUN_ID)).toEqual(gateSource);
    expect(fixingFailureSourceOf(listOfLength(10_001), RUN_ID)).toBeNull();
    expect(fixingFailureSourceOf(arrayLike, RUN_ID)).toBeNull();
    expect(fixingFailureSourceOf(revoked.proxy, RUN_ID)).toBeNull();
  });
});
