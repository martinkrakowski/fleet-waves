import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { IsProxy } from '@fleet/shared';

import {
  DEFAULT_SETTLE_READS_PER_PASS,
  MAX_SETTLE_READS_PER_PASS,
  decideLiveQueueSettlement,
  selectLiveEntriesForSettlement,
  spreadTurn,
} from '../merge-queue-settle.js';
import type { MergeQueuePrObservation } from '../merge-queue-settle.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../merge-queue-records.js';
import type { MergeQueueEntryRecord, MergeQueueEntryState } from '../merge-queue-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const MERGE_OID = 'fedcba9876543210fedcba9876543210fedcba98';
const MERGED_AT = '2026-11-01T11:00:00.000Z';
const isProxy: IsProxy = types.isProxy;

const ulid = (n: number): string => '01JD' + String(n).padStart(22, '0');

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ulid(1),
    repository: { owner: 'fleet', repo: 'v2' },
    repoDigest: '0123456789ab',
    pullRequest: 1,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

const mergedObservation: MergeQueuePrObservation = {
  kind: 'merged',
  headOid: HEAD,
  mergeCommitOid: MERGE_OID,
  mergedAtIso: MERGED_AT,
};

describe('live merge-queue settlement decider', () => {
  it('settles live entries proven merged with audit fields and drops entries proven closed', () => {
    const liveStates: MergeQueueEntryState[] = ['queued', 'ready', 'parked', 'updating', 'merging'];
    for (const [index, state] of liveStates.entries()) {
      const current = entry({
        entryId: ulid(index + 1),
        pullRequest: index + 1,
        state,
        reason: state === 'parked' ? 'checks' : null,
        attempt: state === 'parked' ? 2 : 0,
        revision: 3 + index,
      });
      const merged = decideLiveQueueSettlement(current, mergedObservation, isProxy);
      expect(merged).toEqual({
        action: 'settle',
        targetState: 'merged',
        nextRecord: {
          ...current,
          state: 'merged',
          reason: null,
          mergeCommitOid: MERGE_OID,
          mergedAtIso: MERGED_AT,
          revision: current.revision + 1,
        },
      });
      const dropped = decideLiveQueueSettlement(current, { kind: 'closed' }, isProxy);
      expect(dropped).toEqual({
        action: 'settle',
        targetState: 'dropped',
        nextRecord: { ...current, state: 'dropped', reason: 'closed', revision: current.revision + 1 },
      });
    }
  });

  it('keeps entries untouched when open, unread, missing merge audit fields, or already terminal', () => {
    const live = entry({ state: 'ready', revision: 4 });
    expect(decideLiveQueueSettlement(live, { kind: 'open' }, isProxy)).toEqual({ action: 'keep', reason: 'open' });
    expect(decideLiveQueueSettlement(live, { kind: 'unread' }, isProxy)).toEqual({ action: 'keep', reason: 'unread' });

    const incomplete: MergeQueuePrObservation[] = [
      { kind: 'merged', headOid: HEAD, mergeCommitOid: null, mergedAtIso: MERGED_AT },
      { kind: 'merged', headOid: HEAD, mergeCommitOid: MERGE_OID, mergedAtIso: null },
      { kind: 'merged', headOid: HEAD, mergeCommitOid: 'short', mergedAtIso: MERGED_AT },
      { kind: 'merged', headOid: HEAD, mergeCommitOid: MERGE_OID, mergedAtIso: '2026-11-01 11:00:00' },
      { kind: 'merged', headOid: HEAD, mergeCommitOid: null, mergedAtIso: null },
    ];
    for (const observation of incomplete) {
      expect(decideLiveQueueSettlement(live, observation, isProxy)).toEqual({
        action: 'keep',
        reason: 'missing-merge-audit',
      });
    }

    const terminal = [
      entry({ state: 'merged', mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT }),
      entry({ state: 'dropped', reason: 'closed' }),
      entry({ state: 'superseded' }),
    ];
    for (const settled of terminal) {
      expect(decideLiveQueueSettlement(settled, mergedObservation, isProxy)).toEqual({
        action: 'keep',
        reason: 'not-live',
      });
      expect(decideLiveQueueSettlement(settled, { kind: 'closed' }, isProxy)).toEqual({
        action: 'keep',
        reason: 'not-live',
      });
    }

    const hostile: unknown[] = [
      null,
      undefined,
      7,
      [],
      { ...entry(), extra: 'x' },
      { ...entry(), state: 'bogus' },
      Object.defineProperty({}, '__proto__', { value: 1, enumerable: true }),
      new Proxy(entry(), { get() { throw new Error('trap'); } }),
    ];
    for (const bad of hostile) {
      expect(decideLiveQueueSettlement(bad as MergeQueueEntryRecord, mergedObservation, isProxy)).toEqual({
        action: 'keep',
        reason: 'invalid-entry',
      });
      expect(decideLiveQueueSettlement(bad as MergeQueueEntryRecord, { kind: 'closed' }, isProxy)).toEqual({
        action: 'keep',
        reason: 'invalid-entry',
      });
    }
  });

  it('never records a merge for a row whose head is not the one that was merged', () => {
    const live = entry({ state: 'ready', revision: 4 });
    const otherHead = { kind: 'merged', headOid: 'b'.repeat(40), mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT } as const;
    expect(decideLiveQueueSettlement(live, otherHead, isProxy)).toEqual({
      action: 'settle',
      targetState: 'dropped',
      nextRecord: { ...live, state: 'dropped', reason: 'closed', revision: 5 },
    });
    expect(decideLiveQueueSettlement(live, { ...otherHead, headOid: 'short' }, isProxy)).toEqual({ action: 'keep', reason: 'unread' });
  });

  it('selects oldest live entries deterministically up to the per-pass cap', () => {
    expect(DEFAULT_SETTLE_READS_PER_PASS).toBe(5);
    expect(MAX_SETTLE_READS_PER_PASS).toBe(20);

    const olderTie = entry({ entryId: ulid(2), enqueuedAtIso: '2026-11-01T10:00:00.000Z' });
    const newerTie = entry({ entryId: ulid(1), enqueuedAtIso: '2026-11-01T10:00:00.000Z' });
    const earliest = entry({ entryId: ulid(9), enqueuedAtIso: '2026-11-01T09:00:00.000Z' });
    const later = entry({ entryId: ulid(3), enqueuedAtIso: '2026-11-01T12:00:00.000Z' });
    const dropped = entry({ entryId: ulid(0), state: 'dropped', reason: 'closed' });
    const mixed: unknown[] = [later, dropped, { ...newerTie, pullRequest: 'bad' }, olderTie, earliest, newerTie];
    expect(selectLiveEntriesForSettlement(mixed as readonly MergeQueueEntryRecord[])).toEqual([
      earliest,
      newerTie,
      olderTie,
      later,
    ]);

    const many = Array.from({ length: MAX_SETTLE_READS_PER_PASS + 5 }, (_, index) =>
      entry({
        entryId: ulid(index + 1),
        pullRequest: index + 1,
        enqueuedAtIso: new Date(Date.parse('2026-11-01T10:00:00.000Z') + index * 1_000).toISOString(),
      }),
    );
    expect(selectLiveEntriesForSettlement(many, MAX_SETTLE_READS_PER_PASS + 5, 0)).toEqual(
      many.slice(0, MAX_SETTLE_READS_PER_PASS),
    );
    expect(selectLiveEntriesForSettlement(many, 0, 0)).toEqual([]);
    expect(selectLiveEntriesForSettlement(many, -3, 0)).toEqual([]);
    expect(selectLiveEntriesForSettlement(many, 2.9, 0)).toEqual(many.slice(0, 2));
    expect(selectLiveEntriesForSettlement(null as never, 5, 0)).toEqual([]);
    expect(selectLiveEntriesForSettlement('not an array' as never, 5, 0)).toEqual([]);
  });

  it('spreads clock values so that evenly spaced ones meet every remainder', () => {
    for (const step of [1, 5, 12, 30, 60, 1440]) {
      const met = new Set(Array.from({ length: 1_000 }, (_, index) => spreadTurn(29_000_000 + index * step) % 60));
      expect(met.size).toBe(60);
    }
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(spreadTurn(bad)).toBe(0);
    }
  });

  it('reaches every live row over successive turns when the oldest rows stay open', () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      entry({
        entryId: ulid(index + 1),
        pullRequest: index + 1,
        enqueuedAtIso: new Date(Date.parse('2026-11-01T10:00:00.000Z') + index * 1_000).toISOString(),
      }),
    );
    const seen = new Set<string>();
    for (let turn = 0; turn < 8; turn += 1) {
      const selected = selectLiveEntriesForSettlement(rows, 3, turn);
      expect(selected.length).toBe(3);
      expect(new Set(selected.map((row) => row.entryId)).size).toBe(3);
      for (const row of selected) {
        seen.add(row.entryId);
      }
    }
    expect([...seen].sort()).toEqual(rows.map((row) => row.entryId).sort());
    expect(selectLiveEntriesForSettlement(rows, 3, 0)).toEqual(rows.slice(0, 3));
    expect(selectLiveEntriesForSettlement(rows, 3, 1)).toEqual([rows[3], rows[4], rows[5]]);
    expect(selectLiveEntriesForSettlement(rows, 3, 3)).toEqual([rows[1], rows[2], rows[3]]);
    expect(selectLiveEntriesForSettlement(rows, 3, -1)).toEqual(rows.slice(0, 3));
    expect(selectLiveEntriesForSettlement(rows, 3, Number.NaN)).toEqual(rows.slice(0, 3));
    expect(selectLiveEntriesForSettlement(rows, 3, Number.MAX_SAFE_INTEGER).length).toBe(3);
  });
});
