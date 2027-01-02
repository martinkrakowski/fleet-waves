import { describe, expect, it } from 'vitest';

import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import { predecessorsOf } from '../queue-lineage.js';

const NOW = '2026-12-12T10:00:00.000Z';
const H1 = '2'.repeat(40);
const H2 = '3'.repeat(40);
const H3 = '4'.repeat(40);
const H4 = '5'.repeat(40);

const ID0 = '01JB0000000000000000000000';
const ID1 = '01JB0000000000000000000001';
const ID2 = '01JB0000000000000000000002';
const ID3 = '01JB0000000000000000000003';
const ID4 = '01JB0000000000000000000004';

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ID0,
    repository: { owner: 'o', repo: 'r' },
    repoDigest: '0123456789ab',
    pullRequest: 12,
    headOid: H1,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW,
    enqueuedBy: 'update',
    supersedes: ID1,
    runId: 'run-01JB0000000000000000000000',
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

function collect(values: Iterable<MergeQueueEntryRecord | null>, limit = 10): Array<MergeQueueEntryRecord | null> {
  const out: Array<MergeQueueEntryRecord | null> = [];
  for (const value of values) {
    out.push(value);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

describe('predecessorsOf', () => {
  it('yields the predecessors nearest first', () => {
    const p4 = entry({ entryId: ID1, headOid: H1, supersedes: null });
    const p3 = entry({ entryId: ID2, headOid: H2, supersedes: ID1 });
    const p2 = entry({ entryId: ID3, headOid: H3, supersedes: ID2 });
    const p1 = entry({ entryId: ID4, headOid: H4, supersedes: ID3 });
    const current = entry({ entryId: ID0, headOid: H1, supersedes: ID4 });

    const values = collect(predecessorsOf(current, [p4, p2, current, p1, p3]));
    expect(values).toEqual([p1, p2, p3, p4]);
  });

  it('yields nothing for an entry that replaced none', () => {
    const predecessor = entry({ entryId: ID1, supersedes: null });
    const child = entry({ entryId: ID0, supersedes: ID1 });
    expect(collect(predecessorsOf(child, [predecessor, child]))).toEqual([predecessor]);

    const current = entry({ supersedes: null });
    expect(collect(predecessorsOf(current, [predecessor, current]))).toEqual([]);

    const notText = entry({ supersedes: 7 as unknown as string });
    expect(collect(predecessorsOf(notText, [predecessor, notText]))).toEqual([]);
  });

  it('yields null for a predecessor that is not in the list', () => {
    const current = entry({ entryId: ID0, supersedes: ID4 });
    const mid = entry({ entryId: ID3, headOid: H2, supersedes: ID2 });
    expect(collect(predecessorsOf(current, [mid, current]))).toEqual([null]);

    const present = entry({ entryId: ID4, headOid: H3, supersedes: null });
    expect(collect(predecessorsOf(current, [present, current]))).toEqual([present]);
  });

  it('ends a loop with null', () => {
    const rows = [
      {
        current: entry({ entryId: ID0, supersedes: ID1 }),
        records: [
          entry({ entryId: ID1, headOid: H2, supersedes: ID2 }),
          entry({ entryId: ID2, headOid: H3, supersedes: ID1 }),
        ],
        expected: [ID1, ID2, null],
      },
      {
        current: entry({ entryId: ID0, supersedes: ID1 }),
        records: [entry({ entryId: ID1, headOid: H2, supersedes: ID0 })],
        expected: [ID1, null],
      },
    ];

    for (const row of rows) {
      const values = collect(predecessorsOf(row.current, row.records)).map((value) =>
        value === null ? null : value.entryId,
      );
      expect(values).toEqual(row.expected);
    }
  });

  it('skips elements that are no entries and takes the last of two with one id', () => {
    const first = entry({ entryId: ID1, headOid: H1, supersedes: null });
    const last = entry({ entryId: ID1, headOid: H2, supersedes: null });
    const mid = entry({ entryId: ID2, headOid: H3, supersedes: ID1 });
    const current = entry({ entryId: ID3, headOid: H4, supersedes: ID2 });
    const records = [null, {}, { entryId: 7 }, 7, mid, first, last, current] as unknown as MergeQueueEntryRecord[];

    expect(collect(predecessorsOf(current, records))).toEqual([mid, last]);
  });
});
