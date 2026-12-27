// PT1a: the stalled runs derived from run records and journals through the SN1 rule, never a second threshold check.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import { laneRunMergeEnqueueKey, laneRunPremergeKey } from '../lane-run-keys.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';
import {
  blockedReservationStallsOf,
  idleWaitOf,
  STALL_ATTENTION_MAX_JOURNAL_ENTRIES,
  isLegitimateIdleWait,
  narrowRunsForReservations,
  parkedAtIsoOf,
  stallAttentionKey,
  stalledRunsOf,
} from '../stall-attention.js';

/** Ids shaped like `.fleet/state/lane-runs.json` and `run-journal.json`. */
const RUN_A = 'run-01M63WPH4GMF2CA3NQ7JAM4HS1';
const RUN_B = 'run-01M63WPH4GMF2CA3NQ7JAM4HS2';
const RUN_C = 'run-01M63WPH4GMF2CA3NQ7JAM4HS3';
const NOW = '2026-11-06T21:00:00.000Z';

function record(runId: string, workOrderId: string, parked: LaneRunRecord['parked'], prNumber: number | null = null, tier: LaneRunRecord['tier'] = 2): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId,
    workOrderId,
    tier,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB'],
    prNumber,
    parked,
    parkCount: parked === null ? 0 : 1,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy:conductor@7844746b0277',
    schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

const PARK = { reason: 'halted', qualifier: null, parkedFrom: 'ready', questionId: null } as const;

function conduct(id: string, runId: string, state: LaneRunStateValue, iso: string): LaneRunJournalEntryRecord {
  return laneRunConductEntry(id, runId, state, iso);
}

describe('stalledRunsOf (PT1a)', () => {
  const records = [
    record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', { ...PARK, class: 'transport-busy', reason: 'review-seat-unavailable', parkedFrom: 'code-review' }),
    record(RUN_B, 'wo-fleet-v2-co14b-2026-11-06', PARK),
    record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', null),
  ];
  const journals = new Map<string, readonly LaneRunJournalEntryRecord[]>([
    [RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'parked', '2026-11-06T19:00:00.000Z')]],
    [RUN_B, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_B, 'parked', '2026-11-06T20:00:00.000Z')]],
    // RUN_C is not parked; 20 minutes before NOW keeps it under the 30 minute threshold in the tests below.
    [RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'fixing', '2026-11-06T20:40:00.000Z')]],
  ]);

  it('lists parked runs past the threshold oldest first, with class, age and work order', () => {
    const stalled = stalledRunsOf({ records, journals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled.map((view) => [
      view.runId,
      'parkClass' in view ? view.parkClass : null,
      view.ageMinutes,
      view.workOrderId,
      view.key,
    ])).toEqual([
      [RUN_A, 'transport-busy', 120, 'wo-fleet-v2-rv4-2026-11-06', stallAttentionKey(RUN_A)],
      [RUN_B, 'other', 60, 'wo-fleet-v2-co14b-2026-11-06', stallAttentionKey(RUN_B)],
    ]);
  });

  it('uses only the runs over the threshold: a larger threshold drops the younger park', () => {
    const stalled = stalledRunsOf({ records, journals, stallAfterMinutes: 90, nowIso: NOW });
    expect(stalled.map((view) => view.runId)).toEqual([RUN_A]);
  });

  it('a parked run with an open PR is listed too (owned-park), once', () => {
    const withPr = [record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', PARK, 812)];
    const stalled = stalledRunsOf({ records: withPr, journals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled.map((view) => [view.runId, view.ageMinutes])).toEqual([[RUN_A, 120]]);
  });

  it('a non-parked run under the threshold and a parked run with no park time never appear', () => {
    expect(stalledRunsOf({ records: [records[2]!], journals, stallAfterMinutes: 30, nowIso: NOW })).toEqual([]);
    expect(stalledRunsOf({ records: [records[1]!], journals: new Map(), stallAfterMinutes: 1, nowIso: NOW })).toEqual([]);
  });

  it('a record with no class reads as other, and a malformed clock or journal never throws', () => {
    const first = stalledRunsOf({ records: [records[1]!], journals, stallAfterMinutes: 30, nowIso: NOW })[0];
    expect(first !== undefined && 'parkClass' in first ? first.parkClass : undefined).toBe('other');
    expect(stalledRunsOf({ records, journals, stallAfterMinutes: 30, nowIso: 'not a time' })).toEqual([]);
    expect(stalledRunsOf({ records, journals: new Map([[RUN_A, null as never]]), stallAfterMinutes: 30, nowIso: NOW })).toEqual([
      expect.objectContaining({ runId: RUN_A, state: 'unknown', ageMinutes: null, lastAdvancedAtIso: NOW }),
    ]);
  });

  it('an ambiguous/gate parked run is listed by the existing park rule with its row unchanged', () => {
    const ambiguousGate = record(RUN_B, 'wo-fleet-v2-co14b-2026-11-06', { ...PARK, reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating' });
    const ambiguousGateJournals = new Map([
      [RUN_B, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_B, 'parked', '2026-11-06T20:00:00.000Z')]],
    ]);
    const stalled = stalledRunsOf({ records: [ambiguousGate], journals: ambiguousGateJournals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled).toEqual([
      {
        runId: RUN_B,
        key: stallAttentionKey(RUN_B),
        workOrderId: 'wo-fleet-v2-co14b-2026-11-06',
        parkClass: 'other',
        ageMinutes: 60,
        parkedAtIso: '2026-11-06T20:00:00.000Z',
      },
    ]);
  });

  it('parkedAtIsoOf takes the latest parked conduct entry of the run', () => {
    const entries = [
      conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'parked', '2026-11-06T19:00:00.000Z'),
      conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_A, 'fixing', '2026-11-06T19:30:00.000Z'),
      conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_A, 'parked', '2026-11-06T20:30:00.000Z'),
      conduct('01M64PT1PX2MAZVQDYAYMZ7WN4', RUN_B, 'parked', '2026-11-06T20:59:00.000Z'),
    ];
    expect(parkedAtIsoOf(entries, RUN_A)).toBe('2026-11-06T20:30:00.000Z');
    expect(parkedAtIsoOf([], RUN_A)).toBeNull();
  });
});

describe('isLegitimateIdleWait (PT1a)', () => {
  const tier1 = record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', null, null, 1);
  const tier2 = record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', null);

  it('watching-ci is a legitimate wait for tier 1 and tier 2', () => {
    const entries = [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'watching-ci', '2026-11-06T19:00:00.000Z')];
    expect(isLegitimateIdleWait(tier1, entries)).toBe(true);
    expect(isLegitimateIdleWait(tier2, entries)).toBe(true);
  });

  it('awaiting-premerge is a legitimate wait only for tier 2', () => {
    const entries = [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'awaiting-premerge', '2026-11-06T19:00:00.000Z')];
    const bound = { nowIso: '2026-11-06T20:00:00.000Z' };
    expect(isLegitimateIdleWait(tier2, entries, bound)).toBe(true);
    expect(isLegitimateIdleWait(tier1, entries, bound)).toBe(false);
  });

  it('a Tier 2 merging run holding on an open premerge intent is a legitimate wait; Tier 1 is not', () => {
    const premergeKey = laneRunPremergeKey(RUN_A, 0, 'a'.repeat(12));
    if (!premergeKey.ok) {
      throw new Error('fixture key must build');
    }
    const intent = laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ7WN5', RUN_A, premergeKey.key, null, '2026-11-06T19:00:00.000Z');
    const merging = conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_A, 'merging', '2026-11-06T19:00:00.000Z');
    const bound = { nowIso: '2026-11-06T20:00:00.000Z' };
    expect(isLegitimateIdleWait(tier2, [intent, merging], bound)).toBe(true);
    expect(isLegitimateIdleWait(tier1, [intent, merging], bound)).toBe(false);
  });

  it('merging with an open merge-enqueue intent is legitimate; a final result closes it', () => {
    const mergeEnqueue = laneRunMergeEnqueueKey(RUN_A, 0, 'a'.repeat(12));
    if (!mergeEnqueue.ok) {
      throw new Error('fixture key must build');
    }
    const merging = conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_A, 'merging', '2026-11-06T19:00:00.000Z');
    const intent = laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_A, mergeEnqueue.key, null, '2026-11-06T19:00:00.000Z');
    expect(isLegitimateIdleWait(tier2, [intent, merging])).toBe(true);
    expect(isLegitimateIdleWait(tier2, [merging])).toBe(false);
    const result = laneRunResultEntry('01M64PT1PX2MAZVQDYAYMZ7WN4', RUN_A, mergeEnqueue.key, 'completed', null, '2026-11-06T20:00:00.000Z', 'merged');
    expect(isLegitimateIdleWait(tier2, [intent, result, merging])).toBe(false);
  });

  it('brief-check, gating and running are never legitimate', () => {
    for (const state of ['brief-check', 'gating', 'running'] as const) {
      expect(isLegitimateIdleWait(tier2, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, state, '2026-11-06T19:00:00.000Z')])).toBe(false);
    }
  });
});

describe('stalledRunsOf non-parked runs (PT1a)', () => {
  const IDLE = record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', null);

  it('lists a non-parked run past the threshold once, with its journal state, age and last advanced time', () => {
    const journals = new Map([[RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'gating', '2026-11-06T19:00:00.000Z')]]]);
    const stalled = stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled).toEqual([
      {
        runId: RUN_C,
        key: stallAttentionKey(RUN_C),
        workOrderId: 'wo-fleet-v2-t2c-2026-11-06',
        state: 'gating',
        ageMinutes: 120,
        lastAdvancedAtIso: '2026-11-06T19:00:00.000Z',
      },
    ]);
  });

  it('the same run with a recent last-advanced time is absent', () => {
    const journals = new Map([[RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'gating', '2026-11-06T20:40:00.000Z')]]]);
    expect(stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 30, nowIso: NOW })).toEqual([]);
  });

  it('every legitimate long wait is absent even far past the threshold', () => {
    const watchingCi = new Map([[RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'watching-ci', '2026-11-06T19:00:00.000Z')]]]);
    expect(stalledRunsOf({ records: [IDLE], journals: watchingCi, stallAfterMinutes: 1, nowIso: NOW })).toEqual([]);
    // The pre-merge hold is exactly at its 120 minute limit.
    const premerge = new Map([[RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'awaiting-premerge', '2026-11-06T19:00:00.000Z')]]]);
    expect(stalledRunsOf({ records: [IDLE], journals: premerge, stallAfterMinutes: 1, nowIso: NOW })).toEqual([]);
    const mergeEnqueue = laneRunMergeEnqueueKey(RUN_C, 0, 'a'.repeat(12));
    if (!mergeEnqueue.ok) {
      throw new Error('fixture key must build');
    }
    const train = new Map([
      [
        RUN_C,
        [
          laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ7WN4', RUN_C, mergeEnqueue.key, null, '2026-11-06T19:00:00.000Z'),
          conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'merging', '2026-11-06T19:00:00.000Z'),
        ],
      ],
    ]);
    expect(stalledRunsOf({ records: [IDLE], journals: train, stallAfterMinutes: 1, nowIso: NOW })).toEqual([]);
  });

  it('a Tier 2 merging run with an open premerge intent is listed only past premergeHoldMinutes', () => {
    const premergeKey = laneRunPremergeKey(RUN_C, 0, 'a'.repeat(12));
    if (!premergeKey.ok) {
      throw new Error('fixture key must build');
    }
    const journals = new Map([
      [
        RUN_C,
        [
          laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ7WN5', RUN_C, premergeKey.key, null, '2026-11-06T19:00:00.000Z'),
          conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'merging', '2026-11-06T19:00:00.000Z'),
        ],
      ],
    ]);
    expect(stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 1, nowIso: NOW })).toEqual([]);
    expect(
      stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 1, nowIso: '2026-11-06T21:01:00.000Z' }),
    ).toEqual([expect.objectContaining({ runId: RUN_C, state: 'merging', ageMinutes: 121 })]);
  });

  it('a Tier 2 brief-check run with no open intent past the threshold is listed once, end to end', () => {
    const journals = new Map([[RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'brief-check', '2026-11-06T11:30:00.000Z')]]]);
    const stalled = stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled).toEqual([
      {
        runId: RUN_C,
        key: stallAttentionKey(RUN_C),
        workOrderId: 'wo-fleet-v2-t2c-2026-11-06',
        state: 'brief-check',
        ageMinutes: 570,
        lastAdvancedAtIso: '2026-11-06T11:30:00.000Z',
      },
    ]);
  });

  it('a conduct entry at 19:00 and a later result entry at 20:00 lists age 60 and the result timestamp', () => {
    const key = laneRunMergeEnqueueKey(RUN_C, 0, 'a'.repeat(12));
    if (!key.ok) {
      throw new Error('fixture key must build');
    }
    const journals = new Map([
      [
        RUN_C,
        [
          conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'gating', '2026-11-06T19:00:00.000Z'),
          laneRunResultEntry('01M64PT1PX2MAZVQDYAYMZ7WN5', RUN_C, key.key, 'completed', null, '2026-11-06T20:00:00.000Z', 'merged'),
        ],
      ],
    ]);
    const stalled = stalledRunsOf({ records: [IDLE], journals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled).toHaveLength(1);
    const view = stalled[0]!;
    expect(view.ageMinutes).toBe(60);
    expect('lastAdvancedAtIso' in view ? view.lastAdvancedAtIso : undefined).toBe('2026-11-06T20:00:00.000Z');
  });

  it('one older idle run and one younger parked run sort idle first', () => {
    const bothRecords = [
      record(RUN_B, 'wo-fleet-v2-co14b-2026-11-06', PARK),
      record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', null),
    ];
    const bothJournals = new Map([
      [RUN_B, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_B, 'parked', '2026-11-06T20:00:00.000Z')]],
      [RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'running', '2026-11-06T19:00:00.000Z')]],
    ]);
    const stalled = stalledRunsOf({ records: bothRecords, journals: bothJournals, stallAfterMinutes: 30, nowIso: NOW });
    expect(stalled.map((view) => view.runId)).toEqual([RUN_C, RUN_B]);
  });

  it('a parked run still does not appear twice', () => {
    const withPr = [record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', PARK, 812)];
    const withPrJournals = new Map([[RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'parked', '2026-11-06T19:00:00.000Z')]]]);
    expect(stalledRunsOf({ records: withPr, journals: withPrJournals, stallAfterMinutes: 30, nowIso: NOW })).toHaveLength(1);
  });
});

/** 45 minutes before NOW. */
const HELD_AT = '2026-11-06T20:15:00.000Z';

function reservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'lane-example',
    slotIndex: 3,
    held: true,
    workOrderId: 'wo-1',
    reservedAtIso: HELD_AT,
    releasedAtIso: null,
    ...overrides,
  };
}

function derive(reservations: unknown, runs: unknown = [], minutes: unknown = 30, nowIso: unknown = NOW) {
  return blockedReservationStallsOf(reservations, runs, minutes, nowIso, types.isProxy);
}

const NOTHING = { outcome: 'listed', stalls: [], unknownIds: [] };
const refused = (reason: string) => ({ outcome: 'refused', reason });

describe('the pre-merge hold bound', () => {
  const HELD = record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', null);
  const TIER1 = record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', null, null, 1);
  const SINCE = '2026-11-06T19:00:00.000Z';
  const AT_LIMIT = '2026-11-06T21:00:00.000Z';
  const PAST = '2026-11-06T21:01:00.000Z';
  const holdEntry = conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'awaiting-premerge', SINCE);
  const hold = [holdEntry];
  const UNREADABLE = { legitimate: false, reason: 'unreadable-run' };

  function list(entries: unknown, nowIso = PAST, stallAfterMinutes = 30, extra: object = {}) {
    const journals = new Map([[RUN_C, entries as LaneRunJournalEntryRecord[]]]);
    return stalledRunsOf({ records: [HELD], journals, stallAfterMinutes, nowIso, ...extra });
  }

  it('a Tier 2 awaiting-premerge hold inside premergeHoldMinutes is absent and one minute past it is listed once', () => {
    expect(list(hold, AT_LIMIT)).toEqual([]);
    expect(list(hold)).toEqual([
      {
        runId: RUN_C,
        key: stallAttentionKey(RUN_C),
        workOrderId: 'wo-fleet-v2-t2c-2026-11-06',
        state: 'awaiting-premerge',
        ageMinutes: 121,
        lastAdvancedAtIso: SINCE,
      },
    ]);
    expect(idleWaitOf(HELD, hold, { nowIso: AT_LIMIT })).toEqual({ legitimate: true, reason: 'premerge-within-bound' });
    expect(idleWaitOf(HELD, hold, { nowIso: PAST })).toEqual({ legitimate: false, reason: 'premerge-past-bound' });
  });

  it('a Tier 2 pre-merge hold past its own threshold is listed even when stallAfterMinutes is longer', () => {
    expect(list(hold, PAST, 600)).toHaveLength(1);
    expect(list(hold, PAST, 600, { premergeHoldMinutes: 600 })).toEqual([]);
    expect(list(hold, '2026-11-06T19:01:00.000Z', 600, { premergeHoldMinutes: 0 })).toHaveLength(1);
  });

  it('watching-ci stays a legitimate wait past the pre-merge threshold for tier 1 and tier 2', () => {
    const entries = [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'watching-ci', SINCE)];
    for (const run of [HELD, TIER1]) {
      expect(idleWaitOf(run, entries, { nowIso: PAST })).toEqual({ legitimate: true, reason: 'watching-ci' });
    }
  });

  it('merging with an open merge-enqueue intent stays legitimate past the pre-merge threshold, and a final result closes it', () => {
    const key = laneRunMergeEnqueueKey(RUN_C, 0, 'a'.repeat(12));
    if (!key.ok) {
      throw new Error('fixture key must build');
    }
    const open = [
      laneRunIntentEntry('01M64PT1PX2MAZVQDYAYMZ7WN4', RUN_C, key.key, null, SINCE),
      conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'merging', SINCE),
    ];
    expect(idleWaitOf(HELD, open, { nowIso: PAST })).toEqual({ legitimate: true, reason: 'merge-enqueue' });
    const closed = [...open, laneRunResultEntry('01M64PT1PX2MAZVQDYAYMZ7WN6', RUN_C, key.key, 'completed', null, SINCE)];
    expect(idleWaitOf(HELD, closed, { nowIso: PAST })).toEqual({ legitimate: false, reason: 'not-legitimate' });
  });

  it('a Tier 1 awaiting-premerge hold is not legitimate inside the bound', () => {
    expect(idleWaitOf(TIER1, hold, { nowIso: AT_LIMIT })).toEqual({ legitimate: false, reason: 'not-legitimate' });
  });

  it('a null journal is not a legitimate pre-merge wait and the run is listed', () => {
    for (const bad of [null, {}, 'entries', { length: 1e12 }]) {
      expect(idleWaitOf(HELD, bad as never, { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
      expect(list(bad)).toHaveLength(1);
    }
    expect(idleWaitOf(HELD, undefined as never)).toEqual(UNREADABLE);
    expect(idleWaitOf(null as never, hold)).toEqual(UNREADABLE);
    expect(idleWaitOf(undefined as never, hold)).toEqual(UNREADABLE);
  });

  it('an unreadable journal is listed with state unknown', () => {
    expect(list([null])).toEqual([
      expect.objectContaining({ runId: RUN_C, state: 'unknown', ageMinutes: null, lastAdvancedAtIso: PAST }),
    ]);
    const parked = record(RUN_C, 'wo-fleet-v2-t2c-2026-11-06', PARK);
    const journals = new Map([[RUN_C, null as never]]);
    expect(stalledRunsOf({ records: [parked], journals, stallAfterMinutes: 30, nowIso: PAST })).toEqual([
      expect.objectContaining({ state: 'unknown' }),
    ]);
    const bogus = [{ ...holdEntry, state: 'no-such-state' }];
    expect(idleWaitOf(HELD, bogus as never)).toEqual(UNREADABLE);
  });

  it('a journal array hole is not a legitimate wait', () => {
    // eslint-disable-next-line no-sparse-arrays
    const holed = [, holdEntry];
    expect(idleWaitOf(HELD, holed as never, { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
    expect(list(holed)).toHaveLength(1);
  });

  it('a throwing getter on a journal entry is not a legitimate wait', () => {
    let ran = false;
    const entry = Object.defineProperty({ ...holdEntry }, 'state', {
      enumerable: true,
      get: () => {
        ran = true;
        throw new Error('getter');
      },
    });
    expect(idleWaitOf(HELD, [entry], { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
    expect(ran).toBe(false);
  });

  it('a Proxy that throws from getOwnPropertyDescriptor is not a legitimate wait', () => {
    const trap = {
      getOwnPropertyDescriptor: () => {
        throw new Error('trap');
      },
    };
    expect(idleWaitOf(HELD, [new Proxy(holdEntry, trap)], { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
    expect(idleWaitOf(new Proxy(HELD, trap), hold, { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
  });

  it('a malformed run id reads as not a legitimate wait', () => {
    for (const runId of ['not-a-run', 7]) {
      const bad = { ...HELD, runId } as never;
      expect(idleWaitOf(bad, hold, { nowIso: AT_LIMIT })).toEqual({ legitimate: false, reason: 'malformed-run-id' });
      const journals = new Map([[runId as string, null as never]]);
      expect(stalledRunsOf({ records: [bad], journals, stallAfterMinutes: 30, nowIso: PAST })).toEqual([]);
    }
  });

  it('a prototype-inherited tier does not make a pre-merge hold legitimate', () => {
    const own: Record<string, unknown> = { ...HELD };
    delete own['tier'];
    const inherited = Object.assign(Object.create({ tier: 2 }) as object, own) as unknown as LaneRunRecord;
    expect(idleWaitOf(inherited, hold, { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
    expect(idleWaitOf(own as never, hold, { nowIso: AT_LIMIT })).toEqual({ legitimate: false, reason: 'not-legitimate' });
  });

  it('a non-numeric premerge threshold uses the default of 120', () => {
    for (const premergeHoldMinutes of ['600', Number.NaN, -1, undefined]) {
      const bound = { nowIso: AT_LIMIT, premergeHoldMinutes: premergeHoldMinutes as never };
      expect(idleWaitOf(HELD, hold, bound).reason).toBe('premerge-within-bound');
      expect(idleWaitOf(HELD, hold, { ...bound, nowIso: PAST }).reason).toBe('premerge-past-bound');
    }
  });

  it('a pre-merge hold with an unreadable clock is listed and is not a legitimate wait', () => {
    const unproven = { legitimate: false, reason: 'premerge-bound-unproven' };
    expect(idleWaitOf(HELD, hold)).toEqual(unproven);
    expect(idleWaitOf(HELD, hold, { nowIso: 'not a time' })).toEqual(unproven);
    const undated = [{ ...holdEntry, recordedAtIso: 'not a time' }];
    expect(idleWaitOf(HELD, undated, { nowIso: AT_LIMIT })).toEqual(unproven);
    const unknown = (atIso: string) => [expect.objectContaining({ state: 'unknown', lastAdvancedAtIso: atIso })];
    expect(list(undated)).toEqual(unknown(PAST));
    expect(list(hold, 'not a time')).toEqual(unknown('1970-01-01T00:00:00.000Z'));
  });

  it('one unreadable run is listed and a parked sibling past the threshold is still listed', () => {
    const parked = record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', PARK);
    const hostile = Object.defineProperty({}, 'runId', {
      get: () => {
        throw new Error('getter');
      },
    }) as LaneRunRecord;
    const journals = new Map([
      [RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'parked', SINCE)]],
      [RUN_C, null as never],
    ]);
    const stalled = stalledRunsOf({ records: [hostile, HELD, parked], journals, stallAfterMinutes: 30, nowIso: PAST });
    expect(stalled.map((view) => view.runId).sort()).toEqual([RUN_A, RUN_C]);
  });

  it.each([
    ['an inherited tier', () => {
      const own: Record<string, unknown> = { ...HELD };
      delete own['tier'];
      return Object.assign(Object.create({ tier: 2 }) as object, own);
    }],
    ['a throwing parked', () => throwingField('parked')],
    ['a throwing workOrderId', () => throwingField('workOrderId')],
  ])('a record with %s is listed as unknown beside a stalled sibling', (_name, build) => {
    const bad = build() as LaneRunRecord;
    const sibling = record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', null);
    const journals = new Map([
      [RUN_C, hold],
      [RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'gating', SINCE)]],
    ]);
    const stalled = stalledRunsOf({ records: [bad, sibling], journals, stallAfterMinutes: 30, nowIso: PAST });
    expect(stalled.map(({ runId }) => runId).sort()).toEqual([RUN_A, RUN_C]);
    expect(stalled.find(({ runId }) => runId === RUN_C)).toMatchObject({ state: 'unknown' });
  });

  it('a journal entry that throws while the end of a run is read lists it as unknown beside a stalled sibling', () => {
    const trap = new Proxy(holdEntry, {
      getPrototypeOf: () => {
        throw new Error('trap');
      },
    });
    const sibling = record(RUN_A, 'wo-fleet-v2-rv4-2026-11-06', null);
    const journals = new Map([
      [RUN_C, [trap]],
      [RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'gating', SINCE)]],
    ]);
    const stalled = stalledRunsOf({ records: [HELD, sibling], journals, stallAfterMinutes: 30, nowIso: PAST });
    expect(stalled.map((view) => [view.runId, 'state' in view ? view.state : null])).toEqual([
      [RUN_C, 'unknown'],
      [RUN_A, 'gating'],
    ]);
  });

  it('parked and idle views carry a work order id the adapter accepts', () => {
    const parked = record(RUN_A, 'x y', PARK);
    const idle = record(RUN_C, 'x y', null);
    const journals = new Map([
      [RUN_A, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_A, 'parked', SINCE)]],
      [RUN_C, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN3', RUN_C, 'gating', SINCE)]],
    ]);
    const stalled = stalledRunsOf({ records: [parked, idle], journals, stallAfterMinutes: 30, nowIso: PAST });
    expect(stalled.map(({ workOrderId }) => workOrderId)).toEqual(['redacted', 'redacted']);
  });

  function throwingField(key: string): object {
    return Object.defineProperty({ ...HELD }, key, {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
  }

  it('a merged or stopped run with more than STALL_ATTENTION_MAX_JOURNAL_ENTRIES entries is not listed', () => {
    const long = Array.from({ length: STALL_ATTENTION_MAX_JOURNAL_ENTRIES }, () => holdEntry);
    for (const state of ['merged', 'stopped'] as const) {
      expect(list([...long, conduct('01M64PT1PX2MAZVQDYAYMZ7WN6', RUN_C, state, SINCE)])).toEqual([]);
    }
    expect(list([...long, holdEntry])).toHaveLength(1);
  });

  it('still lists a stalled run that appears after more than 10000 terminal runs', () => {
    const done = Array.from({ length: 10_001 }, (_, index) => ({ ...HELD, runId: `run-01M63WPH4GMF2CA3NQ7J${String(index).padStart(6, '0')}` }));
    const journals = new Map(done.map((run) => [run.runId, [conduct('01M64PT1PX2MAZVQDYAYMZ7WN1', run.runId, 'merged', SINCE)]]));
    journals.set(RUN_C, hold);
    const stalled = stalledRunsOf({ records: [...done, HELD], journals, stallAfterMinutes: 30, nowIso: PAST });
    expect(stalled.map((view) => view.runId)).toEqual([RUN_C]);
  });

  it('a journal longer than STALL_ATTENTION_MAX_JOURNAL_ENTRIES is not a legitimate wait', () => {
    const full = Array.from({ length: STALL_ATTENTION_MAX_JOURNAL_ENTRIES }, () => holdEntry);
    expect(idleWaitOf(HELD, full, { nowIso: AT_LIMIT }).legitimate).toBe(true);
    expect(idleWaitOf(HELD, [...full, holdEntry], { nowIso: AT_LIMIT })).toEqual(UNREADABLE);
  });
});

describe('blockedReservationStallsOf', () => {
  it('a held reservation past the stall threshold is listed with its reservation, slot, attempt and blocked minutes', () => {
    expect(derive([reservation()])).toEqual({
      outcome: 'listed',
      stalls: [
        { reservationId: 'res-1', slotIndex: 3, attemptId: 'attempt-1', blockedMinutes: 45, reservedAtIso: HELD_AT, workOrderId: 'wo-1' },
      ],
      unknownIds: [],
    });
  });

  it('lists stalls oldest first and breaks an age tie by reservation id', () => {
    const result = derive([
      reservation({ id: 'res-c', attemptId: 'attempt-c' }),
      reservation({ id: 'res-b', attemptId: 'attempt-b' }),
      reservation({ id: 'res-d', attemptId: 'attempt-d', reservedAtIso: '2026-11-06T19:00:00.000Z', workOrderId: 7 }),
    ]);
    expect(result).toMatchObject({
      stalls: [
        { reservationId: 'res-d', blockedMinutes: 120, workOrderId: null },
        { reservationId: 'res-b', blockedMinutes: 45 },
        { reservationId: 'res-c', blockedMinutes: 45 },
      ],
    });
  });

  it('a reservation held for exactly the stall threshold is not a stall row', () => {
    expect(derive([reservation()], [], 45)).toEqual(NOTHING);
    expect(derive([reservation()], [], 44)).toMatchObject({ stalls: [{ reservationId: 'res-1' }] });
  });

  it('a larger stallAfterMinutes drops a hold the default would list', () => {
    expect(derive([reservation()], [], undefined)).toMatchObject({ stalls: [{ reservationId: 'res-1' }] });
    expect(derive([reservation()], [], 0)).toMatchObject({ stalls: [{ reservationId: 'res-1' }] });
    expect(derive([reservation()], [], 90)).toEqual(NOTHING);
  });

  it('a released reservation still present in the input is not a stall row', () => {
    expect(derive([reservation({ held: false, releasedAtIso: NOW })])).toEqual(NOTHING);
  });

  it('a reservation with no timestamp is unknown and not a stall', () => {
    const bare = reservation();
    delete bare['reservedAtIso'];
    expect(derive([bare])).toEqual({ outcome: 'listed', stalls: [], unknownIds: ['res-1'] });
  });

  it('a non-boolean held, a string slot index and a malformed attempt id are unknown, and primitive entries are skipped', () => {
    const result = derive([
      7,
      'res-x',
      null,
      reservation({ id: 'res-held', held: 'true' }),
      reservation({ id: 'res-slot', slotIndex: '3' }),
      reservation({ id: 'res-attempt', attemptId: 9 }),
    ]);
    expect(result).toEqual({ outcome: 'listed', stalls: [], unknownIds: ['res-attempt', 'res-held', 'res-slot'] });
  });

  it('a reservation timestamp in the future is not a stall and is not unknown', () => {
    expect(derive([reservation({ reservedAtIso: '2026-11-06T22:00:00.000Z' })])).toEqual(NOTHING);
  });

  it('a clock that moves backwards below the threshold drops the stall and is not unknown', () => {
    expect(derive([reservation()])).toMatchObject({ stalls: [{ reservationId: 'res-1' }] });
    expect(derive([reservation()], [], 30, '2026-11-06T20:30:00.000Z')).toEqual(NOTHING);
  });

  it('a held reservation whose attempt a run lists is not a stall row', () => {
    expect(derive([reservation()], [{ attemptIds: ['attempt-1'] }])).toEqual(NOTHING);
  });

  it('a held reservation that also carries a release time is unknown and not a stall', () => {
    expect(derive([reservation({ releasedAtIso: NOW })])).toEqual({ outcome: 'listed', stalls: [], unknownIds: ['res-1'] });
  });

  it('a held reservation with any non-null release marker is unknown and not a stall', () => {
    for (const releasedAtIso of [0, 1, false, true, '', {}, []]) {
      expect(derive([reservation({ releasedAtIso })])).toEqual({ outcome: 'listed', stalls: [], unknownIds: ['res-1'] });
    }
  });

  it('two held records with the same reservation id are unknown and produce no stall row', () => {
    const result = derive([reservation(), reservation({ attemptId: 'attempt-2' }), reservation({ attemptId: 'attempt-3' })]);
    expect(result).toEqual({ outcome: 'listed', stalls: [], unknownIds: ['res-1'] });
  });

  it('accepts 1000 valid run records and lists only the unmatched held reservation', () => {
    const runs = Array.from({ length: 1000 }, (_, index) => ({ attemptIds: ['attempt-' + String(index)] }));
    const reservations = [
      reservation({ id: 'res-matched', attemptId: 'attempt-999' }),
      reservation({ id: 'res-loose', attemptId: 'attempt-1000' }),
    ];
    const result = derive(reservations, runs);
    expect(result.outcome === 'listed' && result.stalls.map((stall) => stall.reservationId)).toEqual(['res-loose']);
  });

  it('refuses null, undefined, non-iterable, and array-like reservations with invalid-input', () => {
    for (const bad of [null, undefined, {}, 5, { 0: reservation(), length: 1 }]) {
      expect(derive(bad)).toEqual(refused('invalid-input'));
      expect(blockedReservationStallsOf([reservation()], bad, 30, NOW, types.isProxy)).toEqual(refused('invalid-input'));
    }
  });

  it('refuses sparse arrays, throwing getters, and transparent Proxies with hostile without invoking getters', () => {
    let reads = 0;
    const trap = {
      enumerable: true,
      get(): never {
        reads += 1;
        throw new Error('getter ran');
      },
    };
    const getterEntry = Object.defineProperty(reservation(), 'held', trap);
    const getterIndex = Object.defineProperty([] as unknown[], 0, trap);
    const sparse = new Array<unknown>(2);
    sparse[1] = reservation();
    const trapProxy = new Proxy(reservation(), { getPrototypeOf: () => { throw new Error('trap'); } });
    for (const bad of [sparse, [getterEntry], getterIndex, [new Proxy(reservation(), {})], new Proxy([reservation()], {})]) {
      expect(derive(bad)).toEqual(refused('hostile'));
    }
    expect(blockedReservationStallsOf([trapProxy], [], 30, NOW)).toEqual(refused('hostile'));
    expect(derive([], [{ attemptIds: new Array<string>(1) }])).toEqual(refused('hostile'));
    expect(derive([], [{ attemptIds: 'attempt-1' }])).toEqual(refused('hostile'));
    expect(reads).toBe(0);
  });

  it('refuses more than 1000 reservations or runs with too-large', () => {
    const many = Array.from({ length: 1001 }, () => reservation());
    expect(derive(many)).toEqual(refused('too-large'));
    expect(derive([], Array.from({ length: 1001 }, () => ({ attemptIds: [] })))).toEqual(refused('too-large'));
    expect(derive([], [{ attemptIds: Array.from({ length: 65 }, () => 'attempt-1') }])).toEqual(refused('too-large'));
  });

  it('a non-canonical clock refuses invalid-clock and is not an empty stall list', () => {
    for (const clock of ['yesterday', 1_798_000_000_000, undefined]) {
      expect(blockedReservationStallsOf([reservation()], [], 30, clock)).toEqual(refused('invalid-clock'));
    }
  });

  it('a prototype-polluting reservation id is skipped and does not mutate Object.prototype', () => {
    const before = Object.getOwnPropertyNames(Object.prototype);
    const polluting = ['__proto__', 'constructor', 'prototype'].map((id) => reservation({ id }));
    expect(derive(polluting)).toEqual(NOTHING);
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before);
  });
});

describe('narrowRunsForReservations', () => {
  it('keeps one projection per held attempt id a run lists, from more than 1000 runs', () => {
    const runs = Array.from({ length: 1500 }, (_, index) => ({ attemptIds: ['attempt-' + String(index), 'attempt-1'] }));
    const result = narrowRunsForReservations([reservation({ attemptId: 'attempt-1' })], runs, types.isProxy);
    expect(result).toMatchObject({ outcome: 'narrowed', runs: [{ attemptIds: ['attempt-1'] }] });
    expect(result.outcome === 'narrowed' && result.runs).toHaveLength(1);
  });

  it('refuses a non-array runs value, a hostile reservation list and more than 1000 reservations', () => {
    expect(narrowRunsForReservations([], null as never)).toEqual(refused('invalid-input'));
    expect(narrowRunsForReservations(null, [])).toEqual(refused('invalid-input'));
    expect(narrowRunsForReservations(new Proxy([], {}), [], types.isProxy)).toEqual(refused('hostile'));
    expect(narrowRunsForReservations(Array.from({ length: 1001 }, () => reservation()), [])).toEqual(refused('too-large'));
  });
});
