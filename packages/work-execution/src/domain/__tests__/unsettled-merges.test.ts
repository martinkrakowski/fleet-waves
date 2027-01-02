import { describe, expect, it } from 'vitest';

import { readLaneRunJournalEntry } from '../lane-run-journal.js';
import type { LaneRunJournalEntryKind, LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../lane-run-journal.js';
import { buildMergeKey } from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import { MERGE_SETTLE_MS } from '../merge-pass-transitions.js';
import { holdsNextStep, openLiveMerges, readUnsettledMerge } from '../unsettled-merges.js';
import type { OpenLiveMerge, UnsettledMerge } from '../unsettled-merges.js';

const REPO = '0123456789ab';
const BASE = Date.parse('2026-11-05T10:00:00.000Z');
const at = (ms: number): string => new Date(BASE + ms).toISOString();

function mustKey(result: LaneRunKeyResult): string {
  if (!result.ok) throw new Error('unreachable: merge key builder');
  return result.key;
}
function mergeKey(pullRequest: number, head12: string, action: 'merge-pr' | 'update-branch' | 'post-status' = 'merge-pr', retry: number | null = null): string {
  return mustKey(buildMergeKey({
    repoDigest: REPO, pullRequest, head12, action, attemptOrdinal: null, retry,
    ...(retry === null ? {} : { retryProof: { priorOutcome: 'not-started', postconditionAbsent: true } }),
  }));
}

let counter = 0;
function make(kind: LaneRunJournalEntryKind, key: string | null, recordedAtIso: string, extra: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  counter += 1;
  const read = readLaneRunJournalEntry({
    version: 1, entryId: '01JB' + String(counter).padStart(22, '0'), kind, key, runId: null,
    recordedAtIso, mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null,
    detail: null, grantId: null, state: null, ...extra,
  });
  if (!read.ok) throw new Error(`invalid test entry: ${read.error}`);
  return read.entry;
}
const intent = (key: string, atIso: string, mintedId: string | null = 'minted-1'): LaneRunJournalEntryRecord =>
  make('intent', key, atIso, { mintedId });
const result = (key: string, atIso: string, outcome: LaneRunJournalOutcome): LaneRunJournalEntryRecord =>
  make('result', key, atIso, { outcome });

describe('openLiveMerges', () => {
  it('lists only live merges without a known result', () => {
    expect(openLiveMerges([])).toEqual([]);

    const alone = mergeKey(1, '111111111111');
    const ambiguousOnce = mergeKey(2, '222222222222', 'merge-pr', 1);
    const ambiguousTwice = mergeKey(3, '333333333333', 'merge-pr', 2);
    const uncertain = mergeKey(4, '444444444444', 'merge-pr', 3);
    const settled = mergeKey(5, '555555555555', 'merge-pr', 4);
    const noMinted = mergeKey(6, '666666666666');
    const updateBranch = mergeKey(7, '777777777777', 'update-branch');
    const postStatus = mergeKey(8, '888888888888', 'post-status');
    const closedBase = mergeKey(9, '999999999999');
    const retryBehindClosed = mergeKey(9, '999999999999', 'merge-pr', 2);
    const closingOutcomes: readonly LaneRunJournalOutcome[] = [
      'completed', 'refused', 'not-started', 'cancelled-unstarted', 'reconciled', 'overtaken', 'dry-run',
    ];
    const closingKeys = closingOutcomes.map((_o, index) => mergeKey(20 + index, 'aaaaaaaaaaaa'));
    const closingEntries = closingOutcomes.map((outcome, index) => result(closingKeys[index], at(1_000), outcome));

    // Out of time order on purpose.
    const entries: LaneRunJournalEntryRecord[] = [
      intent(retryBehindClosed, at(4_000)), result(retryBehindClosed, at(4_001), 'ambiguous'),
      result(closedBase, at(4_002), 'reconciled'), intent(closedBase, at(4_003)),
      intent(noMinted, at(3_000), null), intent(updateBranch, at(3_000)), intent(postStatus, at(3_000)),
      { ...intent(mergeKey(10, '101010101010'), at(3_000)), key: 'merge/xyz/10/abcdefabcdef/merge-pr' },
      make('conduct', null, at(3_000), { runId: 'run-01JB0000000000000000000000', state: 'merging' }),
      ...closingKeys.map((key) => intent(key, at(2_000))), ...closingEntries,
      intent(settled, at(1_000)), result(settled, at(1_001), 'ambiguous'), result(settled, at(1_002), 'reconciled'),
      intent(uncertain, at(2_000)), result(uncertain, at(2_001), 'uncertain'),
      intent(alone, at(3_000)),
      intent(ambiguousOnce, at(1_000)), result(ambiguousOnce, at(1_001), 'ambiguous'),
      intent(ambiguousTwice, at(1_000)), result(ambiguousTwice, at(1_001), 'ambiguous'), result(ambiguousTwice, at(1_002), 'ambiguous'),
    ];
    expect(openLiveMerges(entries)).toEqual([
      { key: ambiguousOnce, pullRequest: 2, head12: '222222222222', sinceIso: at(1_000) },
      { key: ambiguousTwice, pullRequest: 3, head12: '333333333333', sinceIso: at(1_000) },
      { key: uncertain, pullRequest: 4, head12: '444444444444', sinceIso: at(2_000) },
      { key: alone, pullRequest: 1, head12: '111111111111', sinceIso: at(3_000) },
      { key: retryBehindClosed, pullRequest: 9, head12: '999999999999', sinceIso: at(4_000) },
    ]);
  });
});

describe('holdsNextStep', () => {
  it('holds the next step for ten minutes or while the forge is silent', () => {
    const sinceIso = at(0);
    const base: OpenLiveMerge = { key: mergeKey(1, '111111111111'), pullRequest: 1, head12: '111111111111', sinceIso };
    const times = [at(MERGE_SETTLE_MS - 1), at(MERGE_SETTLE_MS), at(MERGE_SETTLE_MS * 2), at(-60_000), 'not-a-time'];
    expect(times.map((nowIso) => holdsNextStep({ ...base, forge: 'merged' }, nowIso))).toEqual([false, false, false, false, false]);
    expect(times.map((nowIso) => holdsNextStep({ ...base, forge: 'unknown' }, nowIso))).toEqual([true, true, true, true, true]);
    expect(times.map((nowIso) => holdsNextStep({ ...base, forge: 'not-merged' }, nowIso))).toEqual([true, false, false, true, true]);
    const silentForges = [undefined, 'error', '', 'unknown-state'] as unknown as UnsettledMerge['forge'][];
    for (const forge of silentForges) {
      expect(times.map((nowIso) => holdsNextStep({ ...base, forge }, nowIso))).toEqual([true, true, true, true, true]);
    }
    expect(holdsNextStep(null as unknown as UnsettledMerge, at(MERGE_SETTLE_MS * 2))).toBe(true);
  });
});

describe('readUnsettledMerge', () => {
  it('keeps only the five known fields and refuses malformed elements', () => {
    const expected: UnsettledMerge = {
      key: mergeKey(7, '777777777777'), pullRequest: 7, head12: '777777777777', sinceIso: at(0), forge: 'unknown',
    };
    expect(readUnsettledMerge({ ...expected, extra: 'not-yours' })).toEqual(expected);
    for (const forge of ['merged', 'not-merged', 'unknown', undefined, 'error']) {
      expect(readUnsettledMerge({ ...expected, forge })).toEqual({ ...expected, forge: forge === 'merged' || forge === 'not-merged' ? forge : 'unknown' });
    }
    for (const bad of [null, undefined, 7, 'merge', [], { ...expected, pullRequest: null }, { ...expected, sinceIso: 7 }, { ...expected, key: 7 }, { ...expected, head12: null }]) {
      expect(readUnsettledMerge(bad)).toBe(null);
    }
  });
});
