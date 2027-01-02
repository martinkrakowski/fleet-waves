import { describe, expect, it } from 'vitest';

import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEnqueuedBy, MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import { hasOrdinaryOrigin, predecessorsOf } from '../queue-lineage.js';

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
        records: [
          entry({ entryId: ID1, headOid: H2, supersedes: ID0 }),
          entry({ entryId: ID0, supersedes: ID1 }),
        ],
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

const START_MS = Date.parse('2026-12-12T10:00:00.000Z');
const ULID_DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RUN_ID = 'run-01JB0000000000000000000000';

const isoAt = (minute: number): string => new Date(START_MS + minute * 60_000).toISOString();
const LATER_NOW = isoAt(60);

/** An id whose first ten characters are the ULID time of `minute`, with a distinct tail per row. */
function idAt(minute: number, serial = 0): string {
  let value = START_MS + minute * 60_000;
  let head = '';
  for (let i = 0; i < 10; i += 1) {
    head = ULID_DIGITS[value % 32] + head;
    value = Math.floor(value / 32);
  }
  return head + String(serial).padStart(16, '0');
}

const lineEntry = (overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord =>
  entry({ entryId: idAt(60), enqueuedAtIso: isoAt(60), enqueuedBy: 'conductor', supersedes: null, ...overrides });

function droppedAt(minute: number, enqueuedBy: 'adopt' | 'operator', serial: number, overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return lineEntry({
    entryId: idAt(minute, serial), enqueuedAtIso: isoAt(minute), enqueuedBy, state: 'dropped',
    reason: enqueuedBy === 'operator' ? 'operator-dropped' : 'closed', runId: null,
    attempt: enqueuedBy === 'adopt' ? 1 : 0, ...overrides,
  });
}

const mergedFields = (minute: number): Partial<MergeQueueEntryRecord> =>
  ({ state: 'merged', reason: null, mergeCommitOid: H1, mergedAtIso: isoAt(minute) });

function linkAt(minute: number, serial: number, enqueuedBy: MergeQueueEnqueuedBy, supersedes: string | null): MergeQueueEntryRecord {
  return lineEntry({ entryId: idAt(minute, serial), enqueuedAtIso: isoAt(minute), enqueuedBy, supersedes, runId: enqueuedBy === 'conductor' ? RUN_ID : null });
}

describe('hasOrdinaryOrigin', () => {
  it('refuses a fresh entry beside an adopted entry without a later operator entry', () => {
    const current = lineEntry();
    expect(hasOrdinaryOrigin(current, [current], LATER_NOW)).toBe(true);

    const adopt = droppedAt(3, 'adopt', 1);
    expect(hasOrdinaryOrigin(current, [current, adopt], LATER_NOW)).toBe(false);

    const earlyOperator = droppedAt(2, 'operator', 3);
    expect(hasOrdinaryOrigin(current, [earlyOperator, current, adopt], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(current, [current, adopt, earlyOperator], LATER_NOW)).toBe(false);

    const equalMade = droppedAt(3, 'operator', 9);
    expect(hasOrdinaryOrigin(current, [current, adopt, equalMade], LATER_NOW)).toBe(false);

    const lateAdopt = droppedAt(5, 'adopt', 4, { enqueuedAtIso: isoAt(1) });
    expect(hasOrdinaryOrigin(current, [current, lateAdopt, droppedAt(4, 'operator', 2)], LATER_NOW)).toBe(false);

    const secondAdopt = droppedAt(5, 'adopt', 5);
    expect(hasOrdinaryOrigin(current, [current, adopt, droppedAt(4, 'operator', 2), secondAdopt], LATER_NOW)).toBe(false);
  });

  it('accepts an entry again after a later operator entry, as a retry makes one, and refuses without it', () => {
    const current = lineEntry();
    const adopt = droppedAt(3, 'adopt', 1);
    const operate = droppedAt(4, 'operator', 2, { state: 'queued', reason: null, attempt: 1 });
    const records = [adopt, operate, current];
    expect(hasOrdinaryOrigin(current, records, LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(operate, records, LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(current, [adopt, current], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(current, [adopt, droppedAt(2, 'operator', 3), current], LATER_NOW)).toBe(false);
  });

  it('does not take a later cli entry, as an import makes one, for an operator entry', () => {
    const cli = linkAt(4, 3, 'cli', null);
    const adopt = droppedAt(3, 'adopt', 1);
    expect(hasOrdinaryOrigin(cli, [cli], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(cli, [cli, adopt], LATER_NOW)).toBe(false);
    const current = lineEntry();
    expect(hasOrdinaryOrigin(current, [current, adopt, cli], LATER_NOW)).toBe(false);
  });

  it('refuses an operator entry that was made in the future', () => {
    const current = lineEntry();
    const records = [droppedAt(3, 'adopt', 1), droppedAt(4, 'operator', 2), current];
    expect(hasOrdinaryOrigin(current, records, isoAt(4))).toBe(true);
    expect(hasOrdinaryOrigin(current, records, isoAt(3))).toBe(false);
    expect(hasOrdinaryOrigin(current, records, 'not-a-time')).toBe(false);
  });

  it('refuses when the times of the two entries contradict each other', () => {
    const current = lineEntry();
    const adopt = droppedAt(3, 'adopt', 1, mergedFields(3));
    const operate = droppedAt(4, 'operator', 2, mergedFields(5));
    expect(hasOrdinaryOrigin(current, [adopt, operate, current], LATER_NOW)).toBe(true);

    const rows = [
      [adopt, droppedAt(4, 'operator', 2, { ...mergedFields(5), enqueuedAtIso: isoAt(5) }), current],
      [adopt, droppedAt(4, 'operator', 2, { ...mergedFields(5), enqueuedAtIso: isoAt(2) }), current],
      [adopt, droppedAt(4, 'operator', 2, mergedFields(2)), current],
      [droppedAt(3, 'adopt', 1, { ...mergedFields(3), enqueuedAtIso: isoAt(6) }), operate, current],
      [droppedAt(3, 'adopt', 1, mergedFields(6)), operate, current],
    ];
    for (const records of rows) {
      expect(hasOrdinaryOrigin(current, records, LATER_NOW)).toBe(false);
    }
  });

  it('keeps an entry ordinary beside an adopted entry of another pull request or repository, and refuses one of its own', () => {
    const current = lineEntry();
    expect(hasOrdinaryOrigin(current, [current, droppedAt(3, 'adopt', 1, { pullRequest: 99 })], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(current, [current, droppedAt(3, 'adopt', 1, { pullRequest: 12 })], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(current, [current, droppedAt(3, 'adopt', 1, { repository: { owner: 'o', repo: 'other' }, repoDigest: 'fedcba987654' })], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(current, [current, droppedAt(3, 'adopt', 1, { repository: current.repository, repoDigest: 'fedcba987654' })], LATER_NOW)).toBe(false);
  });

  it('counts an adopted entry under the other name of the repository', () => {
    const current = lineEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-waves' } });
    const adopt = droppedAt(3, 'adopt', 1, { repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: 'abcdef012345' });
    expect(hasOrdinaryOrigin(current, [current, adopt], LATER_NOW)).toBe(false);
    const operate = droppedAt(4, 'operator', 2, { repository: current.repository });
    expect(hasOrdinaryOrigin(current, [current, adopt, operate], LATER_NOW)).toBe(true);
  });

  it('refuses while a record of the list cannot be read', () => {
    const current = lineEntry();
    const unreadable = { ...linkAt(50, 7, 'conductor', null), extra: 1 } as unknown as MergeQueueEntryRecord;
    expect(hasOrdinaryOrigin(current, [current, unreadable], LATER_NOW)).toBe(false);
  });

  it('accepts an entry whose chain reaches an operator entry or ends without an adopted one, and refuses beside an unlifted adopt', () => {
    const absent = idAt(60, 99);
    const laterAdopt = droppedAt(65, 'adopt', 98);
    const rows: MergeQueueEntryRecord[][] = [
      [linkAt(60, 10, 'cli', null)],
      [linkAt(60, 10, 'conductor', null)],
      [linkAt(60, 10, 'operator', null)],
      [linkAt(60, 10, 'update', idAt(60, 11)), linkAt(60, 11, 'conductor', null)],
      [linkAt(60, 10, 'update', idAt(60, 11)), linkAt(60, 11, 'cli', null)],
      [linkAt(60, 10, 'update', idAt(60, 11)), linkAt(60, 11, 'update', idAt(60, 12)), linkAt(60, 12, 'conductor', null)],
      [linkAt(60, 10, 'conductor', idAt(60, 11)), linkAt(60, 11, 'conductor', null)],
      [linkAt(60, 10, 'update', idAt(60, 11)), linkAt(60, 11, 'operator', absent)],
    ];
    for (const records of rows) {
      expect(hasOrdinaryOrigin(records[0], records, LATER_NOW)).toBe(true);
      expect(hasOrdinaryOrigin(records[0], [...records, laterAdopt], LATER_NOW)).toBe(false);
    }
  });

  it('refuses an adopted entry and every entry whose chain leads to one', () => {
    const a = idAt(30, 11);
    const b = idAt(30, 12);
    const rows: MergeQueueEntryRecord[][] = [
      [linkAt(30, 10, 'adopt', null)],
      [linkAt(30, 10, 'update', a), linkAt(30, 11, 'adopt', null)],
      [linkAt(30, 10, 'update', a), linkAt(30, 11, 'update', b), linkAt(30, 12, 'adopt', null)],
      [linkAt(30, 10, 'conductor', a), linkAt(30, 11, 'adopt', null)],
      [linkAt(30, 10, 'cli', a), linkAt(30, 11, 'adopt', null)],
      [linkAt(30, 10, 'update', a), linkAt(30, 11, 'conductor', b), linkAt(30, 12, 'adopt', null)],
    ];
    const laterOperator = droppedAt(50, 'operator', 20);
    for (const records of rows) {
      expect(hasOrdinaryOrigin(records[0], records, LATER_NOW)).toBe(false);
      expect(hasOrdinaryOrigin(records[0], [...records, laterOperator], LATER_NOW)).toBe(false);
    }
  });

  it('ends the walk at an operator entry, also when that one replaced an adopted entry, and goes on past a cli one', () => {
    const adopt = droppedAt(3, 'adopt', 1);
    const lift = droppedAt(4, 'operator', 3);
    const operate = droppedAt(4, 'operator', 2, { state: 'queued', reason: null, attempt: 1, supersedes: adopt.entryId });
    const cliInstead = { ...operate, enqueuedBy: 'cli' as const };
    const update = lineEntry({ entryId: idAt(60, 30), enqueuedBy: 'update', supersedes: operate.entryId });
    expect(hasOrdinaryOrigin(operate, [adopt, lift, operate], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(update, [adopt, lift, operate, update], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(cliInstead, [adopt, lift, cliInstead], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(update, [adopt, lift, cliInstead, update], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(update, [adopt, lift, update], LATER_NOW)).toBe(false);
  });

  it('refuses an empty or stale queue list that does not contain the entry', () => {
    const current = lineEntry();
    expect(hasOrdinaryOrigin(current, [current], LATER_NOW)).toBe(true);
    expect(hasOrdinaryOrigin(current, [], LATER_NOW)).toBe(false);
    expect(hasOrdinaryOrigin(current, [lineEntry({ entryId: idAt(60, 77), pullRequest: 99 })], LATER_NOW)).toBe(false);
  });

  it('refuses a predecessor that is missing, unreadable, in a loop or of another pull request', () => {
    const cId = idAt(60, 40);
    const current = linkAt(60, 40, 'conductor', idAt(60, 41));
    const predecessor = linkAt(60, 41, 'conductor', null);
    expect(hasOrdinaryOrigin(current, [current, predecessor], LATER_NOW)).toBe(true);

    const rows = [
      [current],
      [current, { ...predecessor, extra: 1 } as unknown as MergeQueueEntryRecord],
      [current, { ...predecessor, supersedes: cId }],
      [current, { ...predecessor, pullRequest: 99 }],
      [current, { ...predecessor, repoDigest: 'fedcba987654' }],
    ];
    for (const records of rows) {
      expect(hasOrdinaryOrigin(current, records, LATER_NOW)).toBe(false);
    }
  });

  it('refuses a link whose supersedes is no text', () => {
    for (const bad of [7, undefined, {}] as unknown as string[]) {
      const predecessor = linkAt(60, 50, 'conductor', null);
      const current = linkAt(60, 51, 'conductor', predecessor.entryId);
      const badPred = { ...predecessor, supersedes: bad };
      expect(collect(predecessorsOf(current, [current, badPred]))).toEqual([badPred]);
      expect(hasOrdinaryOrigin(current, [current, badPred], LATER_NOW)).toBe(false);

      const badEntry = lineEntry({ supersedes: bad });
      expect(hasOrdinaryOrigin(badEntry, [], LATER_NOW)).toBe(false);
    }
  });
});
