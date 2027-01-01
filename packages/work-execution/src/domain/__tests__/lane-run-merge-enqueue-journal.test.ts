/**
 * KS7b: a journal written before the `merge-enqueue` step must still replay. The text below is a
 * recorded pre-change conducted journal (the stored shape: no `detail` key, the one-way
 * `<runId>/r0/merge/0@<head12>` key, the KS7a `premerge` key). It is read entry by entry
 * through the journal reader, never rebuilt from the current builders.
 */

import { describe, expect, it } from 'vitest';

import {
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntry,
  laneRunJournalPendingIntent,
  laneRunJournalState,
} from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { laneRunMergeEnqueueFact, laneRunMergeEnqueueRetryOf } from '../lane-run-step-facts.js';
import { laneRunMergeEnqueueKey, laneRunParkLabelKey, parseLaneRunKey } from '../lane-run-keys.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const HEAD12 = 'aaaaaaaaaaaa';

/** A recorded pre-KS7b journal of a run that reached `merging` and journalled a one-way merge. */
const RECORDED_PRE_KS7B_JOURNAL = [
  { version: 1, entryId: '01JB0000000000000000000001', kind: 'conduct', key: null, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:00.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, grantId: null, state: 'merging' },
  { version: 1, entryId: '01JB0000000000000000000002', kind: 'intent', key: `${RUN_ID}/r0/accept/0@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:01.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, grantId: null, state: null },
  { version: 1, entryId: '01JB0000000000000000000003', kind: 'result', key: `${RUN_ID}/r0/accept/0@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:02.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: 'completed', reasonCode: 'accepted', grantId: null, state: null },
  { version: 1, entryId: '01JB0000000000000000000004', kind: 'intent', key: `${RUN_ID}/r0/premerge@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:03.000Z', mode: null, expectedRevision: null, mintedId: 'forge-01JB0000000000000000000009', outcome: null, reasonCode: null, grantId: null, state: null },
  { version: 1, entryId: '01JB0000000000000000000005', kind: 'result', key: `${RUN_ID}/r0/premerge@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:04.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: 'completed', reasonCode: 'premerge-success', grantId: null, state: null },
  { version: 1, entryId: '01JB0000000000000000000006', kind: 'intent', key: `${RUN_ID}/r0/merge/0@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:05.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, grantId: null, state: null },
] as const;

function replay(raw: readonly unknown[]): LaneRunJournalEntryRecord[] {
  return raw.map((input) => {
    const read = readLaneRunJournalEntry(input);
    expect(read.ok, JSON.stringify(read)).toBe(true);
    if (!read.ok) {
      throw new Error('recorded entry must read');
    }
    return read.entry;
  });
}

describe('a journal written before KS7b still replays', () => {
  it('reads every recorded entry and keeps the one-way merge intent pending for its reconcile', () => {
    const entries = replay(RECORDED_PRE_KS7B_JOURNAL);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('merging');
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toEqual({
      key: `${RUN_ID}/r0/merge/0@${HEAD12}`,
      step: 'merge',
      reconciliation: 'unread',
    });
    // The old keys keep their kinds; none is read as a merge-enqueue key.
    expect(entries.map((entry) => (entry.key === null ? null : parseLaneRunKey(entry.key)?.kind))).toEqual([
      null, 'step', 'step', 'premerge', 'premerge', 'step',
    ]);
    // No merge-enqueue fact is invented from it.
    expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, HEAD12)).toBe('none');
  });

  it('a settled old merge result leaves no pending intent and the same state', () => {
    const entries = replay([
      ...RECORDED_PRE_KS7B_JOURNAL,
      { version: 1, entryId: '01JB0000000000000000000007', kind: 'result', key: `${RUN_ID}/r0/merge/0@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:06.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: 'completed', reasonCode: 'merged', grantId: null, state: null },
    ]);
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(laneRunJournalState(entries, RUN_ID)).toBe('merging');
  });

  it('the new hand-off appends to the same journal: intent pending, then a final answer', () => {
    const key = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    if (!key.ok) {
      throw new Error('fixture key');
    }
    const intent = { version: 1, entryId: '01JB0000000000000000000008', kind: 'intent', key: key.key, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:07.000Z', mode: null, expectedRevision: null, mintedId: '01JB0000000000000000000099', outcome: null, reasonCode: null, detail: null, grantId: null, state: null };
    const settledOld = { version: 1, entryId: '01JB0000000000000000000007', kind: 'result', key: `${RUN_ID}/r0/merge/0@${HEAD12}`, runId: RUN_ID, recordedAtIso: '2026-11-01T10:00:06.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: 'refused', reasonCode: 'merge-not-merged', grantId: null, state: null };
    const open = replay([...RECORDED_PRE_KS7B_JOURNAL, settledOld, intent]);
    expect(laneRunJournalPendingIntent(open, RUN_ID)).toEqual({ key: key.key, step: 'merge-enqueue', reconciliation: 'unread' });
    const dropped = replay([
      ...RECORDED_PRE_KS7B_JOURNAL, settledOld, intent,
      { ...intent, entryId: '01JB0000000000000000000010', kind: 'result', mintedId: null, outcome: 'completed', reasonCode: 'merge-dropped', detail: 'checks' },
    ]);
    expect(laneRunJournalPendingIntent(dropped, RUN_ID)).toBeNull();
    expect(laneRunMergeEnqueueFact(dropped, RUN_ID, 0, HEAD12)).toBe('dropped-fixable');
    // The fact is for one round and one head only.
    expect(laneRunMergeEnqueueFact(dropped, RUN_ID, 1, HEAD12)).toBe('none');
    expect(laneRunMergeEnqueueFact(dropped, RUN_ID, 0, 'bbbbbbbbbbbb')).toBe('none');
  });

  it('a merge-enqueue entry whose run id disagrees with its key is refused', () => {
    const key = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    if (!key.ok) {
      throw new Error('fixture key');
    }
    const read = readLaneRunJournalEntry({
      version: 1, entryId: '01JB0000000000000000000008', kind: 'intent', key: key.key, runId: 'run-01JB0000000000000000000001',
      recordedAtIso: '2026-11-01T10:00:07.000Z', mode: null, expectedRevision: null, mintedId: null, outcome: null,
      reasonCode: null, detail: null, grantId: null, state: null,
    });
    expect(read.ok).toBe(false);
  });
});

describe('laneRunMergeEnqueueFact', () => {
  const key = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
  const result = (outcome: string, reasonCode: string | null, detail: string | null): LaneRunJournalEntryRecord => {
    if (!key.ok) {
      throw new Error('fixture key');
    }
    return Object.freeze({
      version: 1, entryId: '01JB0000000000000000000011', kind: 'result', key: key.key, runId: RUN_ID,
      recordedAtIso: '2026-11-01T10:00:07.000Z', mode: null, expectedRevision: null, mintedId: null,
      outcome, reasonCode, detail, grantId: null, state: null,
    }) as unknown as LaneRunJournalEntryRecord;
  };

  it.each([
    ['merged', 'completed', 'merged', null, 'merged'],
    ['a conflict drop', 'completed', 'merge-dropped', 'conflict', 'dropped-conflict'],
    ['a macos drop', 'completed', 'merge-dropped', 'macos', 'dropped-fixable'],
    ['a forge-error drop', 'completed', 'merge-dropped', 'forge-error-exhausted', 'stuck'],
    ['an unknown drop token', 'completed', 'merge-dropped', 'unknown', 'stuck'],
    ['a drop without a detail', 'completed', 'merge-dropped', null, 'stuck'],
    ['a veto hold', 'completed', 'merge-held', 'veto-hold', 'held'],
    ['an enqueue refusal', 'refused', 'merge-enqueue-refused', 'invalid-head', 'stuck'],
    ['an unrecognised reason', 'completed', 'something-new', null, 'stuck'],
    ['an overtaken result', 'overtaken', 'merge-overtaken', null, 'none'],
    ['an ambiguous result', 'ambiguous', 'forge-ambiguous', null, 'none'],
  ] as const)('%s reads %s', (_name, outcome, reasonCode, detail, expected) => {
    expect(laneRunMergeEnqueueFact([result(outcome, reasonCode, detail)], RUN_ID, 0, HEAD12)).toBe(expected);
  });

  it('never throws on a bad head or run and reads none', () => {
    expect(laneRunMergeEnqueueFact([], RUN_ID, 0, null)).toBe('none');
    expect(laneRunMergeEnqueueFact([result('completed', 'merged', null)], RUN_ID, 0, 'xyz')).toBe('none');
    expect(laneRunMergeEnqueueFact([result('completed', 'merged', null)], 'run-other', 0, HEAD12)).toBe('none');
  });
});

const NOW = '2026-11-01T10:00:00.000Z';
const FIRST_MINTED = '01JB0000000000000000000051';
const SECOND_MINTED = '01JB0000000000000000000052';

function must(built: { readonly ok: boolean }): { readonly ok: true; readonly key: string } {
  expect(built.ok).toBe(true);
  return built as { readonly ok: true; readonly key: string };
}

function rawEntry(
  entryId: string,
  kind: 'conduct' | 'intent' | 'result',
  key: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1, entryId, kind, key, runId: RUN_ID, recordedAtIso: NOW,
    mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null,
    detail: null, grantId: null, state: null,
    ...overrides,
  };
}

/** Append each raw entry through the journal rules, so the fixture proves the entries are valid. */
function appendAll(raws: readonly Record<string, unknown>[]): LaneRunJournalEntryRecord[] {
  const entries: LaneRunJournalEntryRecord[] = [];
  for (const raw of raws) {
    const decided = prepareLaneRunJournalAppend(entries, raw);
    expect(decided.ok, JSON.stringify(decided)).toBe(true);
    if (!decided.ok) {
      throw new Error('fixture entry must append');
    }
    entries.push(decided.entry);
  }
  return entries;
}

describe('a repeated merge hand-off of the same head', () => {
  const first = must(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12));
  const second = must(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12, 1));
  const firstIntent = rawEntry('01JB0000000000000000000061', 'intent', first.key, { mintedId: FIRST_MINTED });
  const firstResult = rawEntry('01JB0000000000000000000062', 'result', first.key, {
    outcome: 'completed', reasonCode: 'merge-dropped', detail: 'checks',
  });
  const secondIntent = rawEntry('01JB0000000000000000000063', 'intent', second.key, { mintedId: SECOND_MINTED });

  it('reads the last hand-off of a head and not an earlier result', () => {
    expect(laneRunMergeEnqueueFact(appendAll([firstIntent, firstResult]), RUN_ID, 0, HEAD12)).toBe('dropped-fixable');
    expect(laneRunMergeEnqueueFact(appendAll([firstIntent, firstResult, secondIntent]), RUN_ID, 0, HEAD12)).toBe('none');
    for (const [outcome, reasonCode, detail, expected] of [
      ['completed', 'merged', null, 'merged'],
      ['completed', 'merge-held', 'veto-hold', 'held'],
      ['completed', 'merge-dropped', 'conflict', 'dropped-conflict'],
      ['refused', 'merge-enqueue-refused', 'invalid-head', 'stuck'],
      ['overtaken', 'merge-overtaken', null, 'none'],
      ['ambiguous', 'forge-ambiguous', null, 'none'],
    ] as const) {
      const entries = appendAll([
        firstIntent, firstResult, secondIntent,
        rawEntry('01JB0000000000000000000064', 'result', second.key, { outcome, reasonCode, detail }),
      ]);
      expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, HEAD12)).toBe(expected);
      // A result of another round, head or run is ignored.
      expect(laneRunMergeEnqueueFact(entries, RUN_ID, 1, HEAD12)).toBe('none');
      expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, 'bbbbbbbbbbbb')).toBe('none');
      expect(laneRunMergeEnqueueFact(entries, 'run-01JB0000000000000000000001', 0, HEAD12)).toBe('none');
    }
  });

  it('a late result of an earlier hand-off does not answer for the newest one', () => {
    const entries = appendAll([
      firstIntent,
      secondIntent,
      rawEntry('01JB0000000000000000000066', 'result', second.key, {
        outcome: 'completed', reasonCode: 'merge-held', detail: 'veto-hold',
      }),
      rawEntry('01JB0000000000000000000067', 'result', first.key, {
        outcome: 'completed', reasonCode: 'merge-dropped', detail: 'checks',
      }),
    ]);
    expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, HEAD12)).toBe('held');
  });

  it('an open repeated hand-off is the pending step of the run', () => {
    const raws = [
      rawEntry('01JB0000000000000000000060', 'conduct', null, { state: 'merging' }),
      firstIntent, firstResult, secondIntent,
    ];
    const open = appendAll(raws);
    expect(laneRunJournalPendingIntent(open, RUN_ID)).toEqual({
      key: second.key, step: 'merge-enqueue', reconciliation: 'unread',
    });
    expect(laneRunJournalState(open, RUN_ID)).toBe('merging');
    const closed = appendAll([
      ...raws,
      rawEntry('01JB0000000000000000000065', 'result', second.key, {
        outcome: 'completed', reasonCode: 'merge-held', detail: 'veto-hold',
      }),
    ]);
    expect(laneRunJournalPendingIntent(closed, RUN_ID)).toBeNull();
    expect(laneRunMergeEnqueueFact(closed, RUN_ID, 0, HEAD12)).toBe('held');
  });
});

describe('laneRunMergeEnqueueRetryOf', () => {
  const OTHER_HEAD = 'bbbbbbbbbbbb';
  const OTHER_RUN = 'run-01JB0000000000000000000001';
  let minted = 0;
  const id = (): string => '01JB' + '1'.repeat(19) + String((minted += 1)).padStart(3, '0');
  const enqueueKey = (retry: number | null, runId = RUN_ID, round = 0, head = HEAD12): string =>
    must(laneRunMergeEnqueueKey(runId, round, head, retry)).key;
  const intent = (key: string, runId = RUN_ID): Record<string, unknown> =>
    rawEntry(id(), 'intent', key, { runId });
  const drop = (key: string, detail: string, runId = RUN_ID): Record<string, unknown> =>
    rawEntry(id(), 'result', key, { runId, outcome: 'completed', reasonCode: 'merge-dropped', detail });
  /** The record of the cause of the park: an intent and its `completed` result on a park-label key. */
  const cause = (runId = RUN_ID): Record<string, unknown>[] => {
    const key = must(laneRunParkLabelKey(runId, id())).key;
    return [
      rawEntry(id(), 'intent', key, { runId }),
      rawEntry(id(), 'result', key, { runId, outcome: 'completed', reasonCode: 'park-labelled', detail: 'pr-merge-conflict' }),
    ];
  };

  it('names the next hand-off only after the run parked for the conflict', () => {
    const key = enqueueKey(null);
    const dropped = appendAll([intent(key), drop(key, 'conflict')]);
    expect(laneRunMergeEnqueueFact(dropped, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(dropped, RUN_ID, 0, HEAD12)).toBeNull();
    const parked = appendAll([intent(key), drop(key, 'conflict'), ...cause()]);
    expect(laneRunMergeEnqueueFact(parked, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(parked, RUN_ID, 0, HEAD12)).toBe(1);
  });

  it('a late answer of an earlier hand-off gives no number', () => {
    const first = enqueueKey(null);
    const second = enqueueKey(1);
    const late = appendAll([intent(first), intent(second), drop(first, 'conflict'), ...cause()]);
    expect(laneRunMergeEnqueueFact(late, RUN_ID, 0, HEAD12)).toBe('none');
    expect(laneRunMergeEnqueueRetryOf(late, RUN_ID, 0, HEAD12)).toBeNull();
    const answered = appendAll([
      intent(first), intent(second), drop(first, 'conflict'), ...cause(),
      drop(second, 'conflict'), ...cause(),
    ]);
    expect(laneRunMergeEnqueueFact(answered, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(answered, RUN_ID, 0, HEAD12)).toBe(2);
  });

  it('a hand-off without a final result is never followed by another one', () => {
    const first = enqueueKey(null);
    const second = enqueueKey(1);
    const withoutFinal = (extra: readonly Record<string, unknown>[]) =>
      appendAll([intent(first), intent(second), ...extra]);
    for (const extra of [
      [rawEntry(id(), 'result', second, { outcome: 'ambiguous', reasonCode: 'forge-ambiguous' })],
      [rawEntry(id(), 'result', second, { outcome: 'uncertain', reasonCode: 'forge-ambiguous' })],
      [rawEntry(id(), 'result', first, { outcome: 'ambiguous', reasonCode: 'forge-ambiguous' })],
      [],
      [rawEntry(id(), 'result', second, { outcome: 'overtaken', reasonCode: 'merge-overtaken' })],
    ]) {
      const entries = withoutFinal(extra);
      expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, HEAD12)).toBe('none');
      expect(laneRunMergeEnqueueRetryOf(entries, RUN_ID, 0, HEAD12)).toBeNull();
    }
    const answered = appendAll([
      intent(first), intent(second),
      rawEntry(id(), 'result', second, { outcome: 'ambiguous', reasonCode: 'forge-ambiguous' }),
      drop(second, 'conflict'), ...cause(),
    ]);
    expect(laneRunMergeEnqueueFact(answered, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(answered, RUN_ID, 0, HEAD12)).toBe(2);
  });

  it('a park for another reason gives no number', () => {
    const key = enqueueKey(null);
    const parked = appendAll([
      rawEntry(id(), 'conduct', null, { state: 'parked' }),
      intent(key), drop(key, 'conflict'),
    ]);
    expect(laneRunMergeEnqueueFact(parked, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(parked, RUN_ID, 0, HEAD12)).toBeNull();
    const before = appendAll([...cause(), intent(key), drop(key, 'conflict')]);
    expect(laneRunMergeEnqueueFact(before, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
    expect(laneRunMergeEnqueueRetryOf(before, RUN_ID, 0, HEAD12)).toBeNull();
  });

  it('numbers are given in ascending order and end at the limit', () => {
    const raws: Record<string, unknown>[] = [];
    for (let ordinal = 0; ordinal <= 9; ordinal += 1) {
      const key = enqueueKey(ordinal === 0 ? null : ordinal);
      raws.push(intent(key), drop(key, 'conflict'), ...cause());
      const entries = appendAll(raws);
      expect(laneRunMergeEnqueueFact(entries, RUN_ID, 0, HEAD12)).toBe('dropped-conflict');
      expect(laneRunMergeEnqueueRetryOf(entries, RUN_ID, 0, HEAD12)).toBe(ordinal >= 9 ? 'used-up' : ordinal + 1);
    }
  });

  it('gives no number for another drop, round, head or run', () => {
    const key = enqueueKey(null);
    const fixable = appendAll([intent(key), drop(key, 'checks'), ...cause()]);
    expect(laneRunMergeEnqueueFact(fixable, RUN_ID, 0, HEAD12)).toBe('dropped-fixable');
    expect(laneRunMergeEnqueueRetryOf(fixable, RUN_ID, 0, HEAD12)).toBeNull();
    const roundKey = enqueueKey(null, RUN_ID, 1);
    const round = appendAll([intent(roundKey), drop(roundKey, 'conflict'), ...cause()]);
    expect(laneRunMergeEnqueueFact(round, RUN_ID, 0, HEAD12)).toBe('none');
    expect(laneRunMergeEnqueueRetryOf(round, RUN_ID, 0, HEAD12)).toBeNull();
    const headKey = enqueueKey(null, RUN_ID, 0, OTHER_HEAD);
    const head = appendAll([intent(headKey), drop(headKey, 'conflict'), ...cause()]);
    expect(laneRunMergeEnqueueFact(head, RUN_ID, 0, HEAD12)).toBe('none');
    expect(laneRunMergeEnqueueRetryOf(head, RUN_ID, 0, HEAD12)).toBeNull();
    const runKey = enqueueKey(null, OTHER_RUN);
    const run = appendAll([intent(runKey, OTHER_RUN), drop(runKey, 'conflict', OTHER_RUN), ...cause(OTHER_RUN)]);
    expect(laneRunMergeEnqueueFact(run, RUN_ID, 0, HEAD12)).toBe('none');
    expect(laneRunMergeEnqueueRetryOf(run, RUN_ID, 0, HEAD12)).toBeNull();
  });
});
