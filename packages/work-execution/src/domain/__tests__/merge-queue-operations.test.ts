import { describe, expect, it } from 'vitest';

import {
  decideMergeEnqueue,
  decideMergeDrop,
  decideMergeRetry,
  isSupersedablePredecessor,
  pruneTerminalMergeQueueEntries,
} from '../merge-queue-operations.js';
import type { MergeEnqueueInput } from '../merge-queue-operations.js';
import {
  MERGE_PARK_REASONS,
  MERGE_QUEUE_ENTRY_STATES,
  MERGE_QUEUE_ENTRY_VERSION,
  MERGE_QUEUE_ENTRY_V2_VERSION,
  MERGE_QUEUE_ORDER_CAP,
  createUpdateSuccessorEntry,
  isMergeQueueEntryLive,
  orderMergeQueue,
  readMergeQueueEntryRecord,
} from '../merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../merge-queue-records.js';
import { decideMergeTransition } from '../merge-pass-transitions.js';

const HEAD_A = '0123456789abcdef0123456789abcdef01234567';
const HEAD_B = '0123456789abcdef0123456789abcdef01234568';
const DIGEST = '0123456789ab';

/** A secret-shaped fake assembled from inert pieces (never a literal in this file). */
function fakeSecret(): string {
  return `sk-${'a'.repeat(20)}`;
}

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: nextEntryId(),
    repository: { owner: 'fleet', repo: 'v2' },
    repoDigest: DIGEST,
    pullRequest: 7,
    headOid: HEAD_A,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    enqueuedBy: 'cli',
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

function input(overrides: Partial<MergeEnqueueInput> = {}): MergeEnqueueInput {
  return {
    repository: { owner: 'fleet', repo: 'v2' },
    pullRequest: 7,
    headOid: HEAD_A,
    tier: 2,
    enqueuedBy: 'cli',
    runId: null,
    entryId: nextEntryId(),
    successorEntryId: nextEntryId(),
    enqueuedAtIso: '2026-11-01T11:00:00.000Z',
    repoDigest: DIGEST,
    ...overrides,
  };
}

function expectAllValid(entries: readonly MergeQueueEntryRecord[]): void {
  for (const entry of entries) {
    const read = readMergeQueueEntryRecord(entry);
    expect(read.ok).toBe(true);
  }
}

describe('decideMergeEnqueue', () => {
  it('refuses a non-40-hex head', () => {
    const decision = decideMergeEnqueue([], input({ headOid: 'not-a-real-head' }));
    expect(decision).toEqual({ outcome: 'refused', reason: 'invalid-head' });
  });

  it('refuses non-ULID entry ids', () => {
    expect(decideMergeEnqueue([], input({ entryId: 'not-a-ulid' }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-entry-id',
    });
    expect(decideMergeEnqueue([], input({ successorEntryId: 'not-a-ulid' }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-entry-id',
    });
  });

  it('refuses a tier outside 0|1|2', () => {
    expect(decideMergeEnqueue([], input({ tier: 3 }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-tier',
    });
    expect(decideMergeEnqueue([], input({ tier: '2' }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-tier',
    });
  });

  it('refuses an invalid enqueuedAtIso', () => {
    expect(decideMergeEnqueue([], input({ enqueuedAtIso: 'not-an-instant' }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-enqueued-at',
    });
  });

  it('creates a queued record with supersedes null', () => {
    const decision = decideMergeEnqueue([], input());
    expect(decision.outcome).toBe('created');
    if (decision.outcome === 'created') {
      expect(decision.record.state).toBe('queued');
      expect(decision.record.supersedes).toBeNull();
      expect(decision.record.enqueuedBy).toBe('cli');
      expect(decision.record.revision).toBe(1);
      expect(decision.entries).toEqual([decision.record]);
      expectAllValid(decision.entries);
    }
  });

  it('creates a version 1 entry with no baseBranch when the input omits it', () => {
    const decision = decideMergeEnqueue([], input());
    expect(decision.outcome).toBe('created');
    if (decision.outcome === 'created') {
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_VERSION);
      expect(Object.hasOwn(decision.record, 'baseBranch')).toBe(false);
    }
  });

  it('creates a version 2 entry on chain/example when that base is supplied', () => {
    const decision = decideMergeEnqueue([], input({ baseBranch: 'chain/example' }));
    expect(decision.outcome).toBe('created');
    if (decision.outcome === 'created') {
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_V2_VERSION);
      expect(decision.record.baseBranch).toBe('chain/example');
      expectAllValid(decision.entries);
    }
  });

  it('refuses a malformed baseBranch with invalid-base and does not create', () => {
    for (const baseBranch of ['Main', null]) {
      const decision = decideMergeEnqueue([], input({ baseBranch }));
      expect(decision).toEqual({ outcome: 'refused', reason: 'invalid-base' });
    }
  });

  it('refuses a secret-shaped baseBranch with invalid-base and does not echo it', () => {
    const secret = fakeSecret();
    const decision = decideMergeEnqueue([], input({ baseBranch: secret }));
    expect(decision).toEqual({ outcome: 'refused', reason: 'invalid-base' });
  });

  it('does not take a prototype baseBranch as supplied', () => {
    const protoInput = Object.assign(Object.create({ baseBranch: 'chain/example' }), input());
    const decision = decideMergeEnqueue([], protoInput as MergeEnqueueInput);
    expect(decision.outcome).toBe('created');
    if (decision.outcome === 'created') {
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_VERSION);
      expect(Object.hasOwn(decision.record, 'baseBranch')).toBe(false);
    }
  });

  it('does not treat a live main entry as the duplicate of the same head enqueued on chain/example', () => {
    const mainEntry = makeEntry();
    const decision = decideMergeEnqueue([mainEntry], input({ baseBranch: 'chain/example' }));
    expect(decision.outcome).toBe('created');
  });

  it('does not supersede a main entry when the new head is enqueued on chain/example', () => {
    const mainEntry = makeEntry();
    const decision = decideMergeEnqueue([mainEntry], input({ headOid: HEAD_B, baseBranch: 'chain/example' }));
    expect(decision.outcome).toBe('created');
  });

  it('supersedes an earlier head on the same chain base', () => {
    const first = decideMergeEnqueue([], input({ baseBranch: 'chain/example' }));
    expect(first.outcome).toBe('created');
    if (first.outcome !== 'created') {
      return;
    }
    const second = decideMergeEnqueue(
      first.entries,
      input({ headOid: HEAD_B, successorEntryId: nextEntryId(), baseBranch: 'chain/example' }),
    );
    expect(second.outcome).toBe('supersedes');
    if (second.outcome === 'supersedes') {
      expect(second.record.version).toBe(MERGE_QUEUE_ENTRY_V2_VERSION);
      expect(second.record.baseBranch).toBe('chain/example');
      expectAllValid(second.entries);
    }
  });

  it('refuses an entry list longer than 5000 instead of creating', () => {
    const first = makeEntry();
    const sparse = new Array(5001) as unknown as MergeQueueEntryRecord[];
    sparse[0] = first;
    expect(decideMergeEnqueue(sparse, input())).toEqual({ outcome: 'refused', reason: 'invalid-entry-id' });
    expect(decideMergeDrop(sparse, first.entryId)).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
    expect(
      decideMergeRetry(sparse, first.entryId, { entryId: nextEntryId(), enqueuedAtIso: '2026-11-01T12:00:00.000Z' }),
    ).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('returns the first live entry on a duplicate and keeps the list unchanged', () => {
    const first = decideMergeEnqueue([], input());
    expect(first.outcome).toBe('created');
    if (first.outcome !== 'created') {
      return;
    }
    const second = decideMergeEnqueue(first.entries, input());
    expect(second.outcome).toBe('duplicate');
    if (second.outcome === 'duplicate') {
      expect(second.record.entryId).toBe(first.record.entryId);
      expect(second.entries).toEqual(first.entries);
    }
  });

  it('an adopt entry is ordered and deduplicated like a cli entry', () => {
    const cli = makeEntry({ pullRequest: 8, headOid: HEAD_B, enqueuedAtIso: '2026-11-01T09:00:00.000Z' });
    const created = decideMergeEnqueue([cli], input({ enqueuedBy: 'adopt' }));
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') {
      return;
    }
    expect(created.record.enqueuedBy).toBe('adopt');
    expect(created.record.supersedes).toBeNull();
    expectAllValid(created.entries);

    const ordered = orderMergeQueue(created.entries);
    expect(ordered.map((entry) => entry.entryId)).toEqual([cli.entryId, created.record.entryId]);

    const second = decideMergeEnqueue(created.entries, input({ enqueuedBy: 'adopt' }));
    expect(second.outcome).toBe('duplicate');
    if (second.outcome === 'duplicate') {
      expect(second.record.entryId).toBe(created.record.entryId);
      expect(second.entries).toEqual(created.entries);
    }
  });

  it('ignores terminal entries with the same identity', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const decision = decideMergeEnqueue([dropped], input());
    expect(decision.outcome).toBe('created');
    if (decision.outcome === 'created') {
      expect(decision.entries).toHaveLength(2);
      expectAllValid(decision.entries);
    }
  });

  it('supersedes an earlier head and inherits its position', () => {
    const first = decideMergeEnqueue([], input());
    expect(first.outcome).toBe('created');
    if (first.outcome !== 'created') {
      return;
    }
    const second = decideMergeEnqueue(first.entries, input({ headOid: HEAD_B, successorEntryId: nextEntryId() }));
    expect(second.outcome).toBe('supersedes');
    if (second.outcome === 'supersedes') {
      expect(second.supersededEntryId).toBe(first.record.entryId);
      expect(second.entries).toHaveLength(2);
      const superseded = second.entries.find((entry) => entry.entryId === first.record.entryId)!;
      const successor = second.entries.find((entry) => entry.entryId === second.record.entryId)!;
      expect(superseded.state).toBe('superseded');
      expect(superseded.revision).toBe(first.record.revision + 1);
      expect(successor.state).toBe('queued');
      expect(successor.supersedes).toBe(first.record.entryId);
      expect(successor.enqueuedAtIso).toBe(first.record.enqueuedAtIso);
      expect(successor.enqueuedBy).toBe('cli');
      expect(successor.headOid).toBe(HEAD_B);
      expect(successor.revision).toBe(1);
      expect(successor.attempt).toBe(0);
      expect(successor.runId).toBeNull();
      expect(successor.attemptId).toBeNull();
      expect(successor.workOrderId).toBeNull();
      expect(successor.verifiedHeadOid).toBeNull();
      expect(successor.verifiedBy).toBeNull();
      expect(successor.veto).toBeNull();
      expectAllValid(second.entries);
    }
  });

  it('uses successorEntryId on supersede avoiding collision when entryId matches a terminal record', () => {
    const terminalRecord = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const liveRecord = makeEntry({ headOid: HEAD_A });
    const successorId = nextEntryId();

    const decision = decideMergeEnqueue(
      [terminalRecord, liveRecord],
      input({
        entryId: terminalRecord.entryId,
        successorEntryId: successorId,
        headOid: HEAD_B,
      }),
    );

    expect(decision.outcome).toBe('supersedes');
    if (decision.outcome === 'supersedes') {
      expect(decision.record.entryId).toBe(successorId);
      expect(decision.record.entryId).not.toBe(terminalRecord.entryId);
      const recordsWithTerminalId = decision.entries.filter(
        (entry) => entry.entryId === terminalRecord.entryId,
      );
      expect(recordsWithTerminalId).toHaveLength(1);
      expect(recordsWithTerminalId[0].state).toBe('dropped');
      const recordsWithSuccessorId = decision.entries.filter(
        (entry) => entry.entryId === successorId,
      );
      expect(recordsWithSuccessorId).toHaveLength(1);
      expect(recordsWithSuccessorId[0].state).toBe('queued');
      expectAllValid(decision.entries);
    }
  });

  it('a successor carries who asked for it and never takes operator over from the entry it replaces', () => {
    const liveOperator = makeEntry({ enqueuedBy: 'operator' });
    const wanted = ['cli', 'conductor', 'adopt', 'operator'] as const;
    const seen: string[] = [];
    for (const enqueuedBy of wanted) {
      const decision = decideMergeEnqueue([liveOperator], input({ headOid: HEAD_B, enqueuedBy, entryId: nextEntryId(), successorEntryId: nextEntryId() }));
      expect(decision.outcome).toBe('supersedes');
      if (decision.outcome !== 'supersedes') continue;
      expect(decision.record.enqueuedBy).toBe(enqueuedBy);
      expect(decision.record.supersedes).toBe(liveOperator.entryId);
      expect(decision.entries.find((entry) => entry.entryId === liveOperator.entryId)?.enqueuedBy).toBe('operator');
      expectAllValid(decision.entries);
      seen.push(decision.record.enqueuedBy);
    }
    expect(seen).toEqual([...wanted]);
    const update = createUpdateSuccessorEntry(liveOperator, { entryId: nextEntryId(), headOid: HEAD_B });
    expect(update.ok && update.record.enqueuedBy).toBe('update');
  });
});

describe('decideMergeDrop', () => {
  it('refuses an unknown entry id', () => {
    const decision = decideMergeDrop([makeEntry()], '01JB0000000000000000000000');
    expect(decision).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('drops the matching live entry', () => {
    const entry = makeEntry();
    const decision = decideMergeDrop([entry], entry.entryId);
    expect(decision.outcome).toBe('dropped');
    if (decision.outcome === 'dropped') {
      expect(decision.record.state).toBe('dropped');
      expect(decision.record.reason).toBe('operator-dropped');
      expect(decision.record.revision).toBe(entry.revision + 1);
      expect(decision.entries).toHaveLength(1);
      expect(decision.entries[0]).toBe(decision.record);
      expectAllValid(decision.entries);
    }
  });

  it('never drops a terminal entry', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const decision = decideMergeDrop([dropped], dropped.entryId);
    expect(decision).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('drops a chain entry and keeps version 2 and baseBranch', () => {
    const entry = makeEntry({ version: MERGE_QUEUE_ENTRY_V2_VERSION, baseBranch: 'chain/example' });
    const decision = decideMergeDrop([entry], entry.entryId);
    expect(decision.outcome).toBe('dropped');
    if (decision.outcome === 'dropped') {
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_V2_VERSION);
      expect(decision.record.baseBranch).toBe('chain/example');
      expectAllValid(decision.entries);
    }
  });

  it('refuses to drop an entry that is merging', () => {
    const merging = makeEntry({ state: 'merging' });
    const decision = decideMergeDrop([merging], merging.entryId);
    expect(decision).toEqual({ outcome: 'refused', reason: 'merge-in-progress' });
  });
});

describe('decideMergeRetry', () => {
  it('refuses an unknown entry id', () => {
    const decision = decideMergeRetry([makeEntry()], '01JB0000000000000000000000', {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('refuses an entry that is not dropped', () => {
    const entry = makeEntry();
    const decision = decideMergeRetry([entry], entry.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision).toEqual({ outcome: 'refused', reason: 'not-dropped' });
  });

  it('refuses a malformed entry that matches the requested entry id instead of rebuilding it', () => {
    const entry = makeEntry({ state: 'dropped', reason: 'operator-dropped', attempt: 1 });
    // A v1 record carrying an extra baseBranch key is malformed by the exact
    // key rule, so the reader refuses it.
    const malformed = { ...entry, baseBranch: 'chain/example' as const };
    expect(readMergeQueueEntryRecord(malformed).ok).toBe(false);
    const decision = decideMergeRetry([malformed], entry.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision).toEqual({ outcome: 'refused', reason: 'invalid-entry' });
  });

  it('retries a dropped entry with a fresh queued record', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped', attempt: 1 });
    const retryEntryId = nextEntryId();
    const decision = decideMergeRetry([dropped], dropped.entryId, {
      entryId: retryEntryId,
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('retried');
    if (decision.outcome === 'retried') {
      expect(decision.record.entryId).toBe(retryEntryId);
      expect(decision.record.state).toBe('queued');
      expect(decision.record.attempt).toBe(dropped.attempt + 1);
      expect(decision.record.enqueuedBy).toBe('operator');
      expect(decision.record.supersedes).toBeNull();
      expect(decision.record.revision).toBe(1);
      expect(decision.record.headOid).toBe(dropped.headOid);
      expect(decision.record.tier).toBe(dropped.tier);
      expect(decision.record.runId).toBeNull();
      expect(decision.record.attemptId).toBeNull();
      expect(decision.record.workOrderId).toBeNull();
      expect(decision.record.verifiedHeadOid).toBeNull();
      expect(decision.record.verifiedBy).toBeNull();
      expect(decision.record.veto).toBeNull();
      expect(decision.entries).toHaveLength(2);
      expectAllValid(decision.entries);
    }
  });

  it('returns duplicate when a live twin already exists', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const liveTwin = makeEntry({
      repository: dropped.repository,
      pullRequest: dropped.pullRequest,
      headOid: dropped.headOid,
      state: 'queued',
    });
    const decision = decideMergeRetry([dropped, liveTwin], dropped.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('duplicate');
    if (decision.outcome === 'duplicate') {
      expect(decision.record.entryId).toBe(liveTwin.entryId);
      expect(decision.entries).toEqual([dropped, liveTwin]);
    }
  });

  it('retries a dropped chain entry even when a live main entry matches the same head', () => {
    const dropped = makeEntry({
      version: MERGE_QUEUE_ENTRY_V2_VERSION,
      baseBranch: 'chain/example',
      state: 'dropped',
      reason: 'operator-dropped',
    });
    const liveMain = makeEntry({
      repository: dropped.repository,
      pullRequest: dropped.pullRequest,
      headOid: dropped.headOid,
      state: 'queued',
    });
    const retryEntryId = nextEntryId();
    const decision = decideMergeRetry([dropped, liveMain], dropped.entryId, {
      entryId: retryEntryId,
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('retried');
    if (decision.outcome === 'retried') {
      expect(decision.record.entryId).toBe(retryEntryId);
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_V2_VERSION);
      expect(decision.record.baseBranch).toBe('chain/example');
      expect(decision.entries).toHaveLength(3);
      expectAllValid(decision.entries);
    }
  });

  it('still returns duplicate when a live twin shares the dropped chain entry base', () => {
    const dropped = makeEntry({
      version: MERGE_QUEUE_ENTRY_V2_VERSION,
      baseBranch: 'chain/example',
      state: 'dropped',
      reason: 'operator-dropped',
    });
    const liveTwin = makeEntry({
      version: MERGE_QUEUE_ENTRY_V2_VERSION,
      baseBranch: 'chain/example',
      repository: dropped.repository,
      pullRequest: dropped.pullRequest,
      headOid: dropped.headOid,
      state: 'queued',
    });
    const decision = decideMergeRetry([dropped, liveTwin], dropped.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('duplicate');
    if (decision.outcome === 'duplicate') {
      expect(decision.record.entryId).toBe(liveTwin.entryId);
      expect(decision.entries).toEqual([dropped, liveTwin]);
    }
  });

  it('retries a dropped main entry even when a live chain entry matches the same head', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const liveChain = makeEntry({
      version: MERGE_QUEUE_ENTRY_V2_VERSION,
      baseBranch: 'chain/example',
      repository: dropped.repository,
      pullRequest: dropped.pullRequest,
      headOid: dropped.headOid,
      state: 'queued',
    });
    const retryEntryId = nextEntryId();
    const decision = decideMergeRetry([dropped, liveChain], dropped.entryId, {
      entryId: retryEntryId,
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('retried');
    if (decision.outcome === 'retried') {
      expect(decision.record.entryId).toBe(retryEntryId);
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_VERSION);
      expect(Object.hasOwn(decision.record, 'baseBranch')).toBe(false);
      expect(decision.entries).toHaveLength(3);
      expectAllValid(decision.entries);
    }
  });

  it('retries a dropped chain entry onto version 2 and the same baseBranch', () => {
    const dropped = makeEntry({
      version: MERGE_QUEUE_ENTRY_V2_VERSION,
      baseBranch: 'chain/example',
      state: 'dropped',
      reason: 'operator-dropped',
    });
    const decision = decideMergeRetry([dropped], dropped.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision.outcome).toBe('retried');
    if (decision.outcome === 'retried') {
      expect(decision.record.version).toBe(MERGE_QUEUE_ENTRY_V2_VERSION);
      expect(decision.record.baseBranch).toBe('chain/example');
      expectAllValid(decision.entries);
    }
  });

  it('refuses invalid-entry when the retry record fails validation', () => {
    const dropped = makeEntry({ state: 'dropped', reason: 'operator-dropped', attempt: 32 });
    const decision = decideMergeRetry([dropped], dropped.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    });
    expect(decision).toEqual({ outcome: 'refused', reason: 'invalid-entry' });
  });

  it('lifts a held entry in place', () => {
    const first = makeEntry({ entryId: idOf(1) });
    const held = makeEntry({
      entryId: idOf(2),
      state: 'parked',
      reason: 'forge-refused',
      runId: `run-${idOf(4)}`,
      attempt: 5,
      notBeforeIso: '2026-11-01T12:00:00.000Z',
      verifiedHeadOid: HEAD_A,
      verifiedBy: 'contexts',
      policyRevision: 'policy-1',
      premergeReceiptHeadOid: HEAD_A,
      revision: 4,
    });
    const third = makeEntry({ entryId: idOf(3) });
    const entries = [first, held, third];
    const snapshot = structuredClone(entries);
    const decision = decideMergeRetry(entries, held.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: RETRY_AT,
    });
    const expected: MergeQueueEntryRecord = {
      ...held,
      state: 'queued',
      reason: null,
      notBeforeIso: null,
      attempt: 0,
      revision: held.revision + 1,
    };
    expect(decision).toEqual({ outcome: 'retried', entries: [first, expected, third], record: expected });
    if (decision.outcome === 'retried') {
      expect(decision.record.entryId).toBe(held.entryId);
      expect(decision.record.runId).toBe(held.runId);
      expect(decision.record.verifiedHeadOid).toBe(HEAD_A);
      expect(decision.record.verifiedBy).toBe('contexts');
      expect(decision.entries.map((entry) => entry.entryId)).toEqual([first.entryId, held.entryId, third.entryId]);
      expectAllValid(decision.entries);
    }
    expect(entries).toEqual(snapshot);
  });

  it('a lifted entry keeps who enqueued it', () => {
    for (const enqueuedBy of ['conductor', 'cli', 'adopt', 'operator'] as const) {
      const held = makeEntry({ state: 'parked', reason: 'forge-refused', enqueuedBy, runId: `run-${idOf(4)}`, revision: 3 });
      const decision = decideMergeRetry([held], held.entryId, { entryId: nextEntryId(), enqueuedAtIso: RETRY_AT });
      expect(decision.outcome).toBe('retried');
      if (decision.outcome !== 'retried') continue;
      expect(decision.record.entryId).toBe(held.entryId);
      expect(decision.record.enqueuedBy).toBe(enqueuedBy);
      expect(decision.record.revision).toBe(held.revision + 1);
      expectAllValid(decision.entries);
    }
  });

  it('lifts nothing but a held entry', () => {
    for (const reason of MERGE_PARK_REASONS) {
      const entry = makeEntry({ state: 'parked', reason });
      const decision = decideMergeRetry([entry], entry.entryId, {
        entryId: nextEntryId(),
        enqueuedAtIso: RETRY_AT,
      });
      if (reason === 'forge-refused') {
        expect(decision.outcome).toBe('retried');
      } else {
        expect(decision).toEqual({ outcome: 'refused', reason: 'not-dropped' });
      }
    }
    const otherLiveStates = MERGE_QUEUE_ENTRY_STATES.filter(
      (state) => state !== 'parked' && isMergeQueueEntryLive({ state }),
    );
    for (const state of otherLiveStates) {
      const entry = makeEntry({ state });
      const decision = decideMergeRetry([entry], entry.entryId, {
        entryId: nextEntryId(),
        enqueuedAtIso: RETRY_AT,
      });
      expect(decision).toEqual({ outcome: 'refused', reason: 'not-dropped' });
    }
  });

  it('a write with the old revision loses against the lift', () => {
    const held = makeEntry({ state: 'parked', reason: 'forge-refused', revision: 4 });
    const retried = decideMergeRetry([held], held.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: RETRY_AT,
    });
    expect(retried.outcome).toBe('retried');
    if (retried.outcome !== 'retried') {
      return;
    }
    const stale = decideMergeTransition(retried.entries, {
      entryId: held.entryId,
      expectedRevision: held.revision,
      next: { ...held, state: 'queued', reason: null, revision: held.revision + 1 },
      successor: null,
    });
    expect(stale).toEqual({ outcome: 'refused', reason: 'revision-conflict' });
  });
});

describe('isSupersedablePredecessor', () => {
  const target = { repository: { owner: 'fleet', repo: 'v2' }, pullRequest: 7, headOid: HEAD_B };

  it('is true for the same repository and PR at a different head', () => {
    expect(isSupersedablePredecessor(makeEntry({ headOid: HEAD_A }), target)).toBe(true);
  });

  it('is false for the same head', () => {
    expect(isSupersedablePredecessor(makeEntry({ headOid: HEAD_B }), target)).toBe(false);
  });

  it('is false for another PR, another owner or another repo', () => {
    expect(isSupersedablePredecessor(makeEntry({ pullRequest: 8 }), target)).toBe(false);
    expect(
      isSupersedablePredecessor(makeEntry({ repository: { owner: 'other', repo: 'v2' } }), target),
    ).toBe(false);
    expect(
      isSupersedablePredecessor(makeEntry({ repository: { owner: 'fleet', repo: 'other' } }), target),
    ).toBe(false);
  });

  it('is false rather than throwing when a getter throws', () => {
    const bad = makeEntry();
    Object.defineProperty(bad, 'headOid', {
      get() {
        throw new Error('boom');
      },
    });
    expect(isSupersedablePredecessor(bad, target)).toBe(false);
    const badTarget = { ...target };
    Object.defineProperty(badTarget, 'pullRequest', {
      get() {
        throw new Error('boom');
      },
    });
    expect(isSupersedablePredecessor(makeEntry(), badTarget)).toBe(false);
  });
});

const MERGE_OID = '9'.repeat(40);
const RETRY_AT = '2026-11-01T12:00:00.000Z';

function idOf(ordinal: number): string {
  return '01JB' + String(ordinal).padStart(22, '0');
}

function terminalEntry(
  state: 'merged' | 'dropped' | 'superseded',
  overrides: Partial<MergeQueueEntryRecord> = {},
): MergeQueueEntryRecord {
  const mergeFields =
    state === 'merged'
      ? { mergeCommitOid: MERGE_OID, mergedAtIso: '2026-11-20T00:00:00.000Z' }
      : { mergeCommitOid: null, mergedAtIso: null };
  return makeEntry({
    state,
    reason: state === 'dropped' ? 'operator-dropped' : null,
    ...mergeFields,
    ...overrides,
  });
}

function liveEntries(count: number, startPullRequest = 100): MergeQueueEntryRecord[] {
  return Array.from({ length: count }, (_, index) =>
    makeEntry({
      pullRequest: startPullRequest + index,
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    }),
  );
}

describe('merge queue cap pruning', () => {
  it('prunes the oldest terminal entry at the 5000 cap instead of exceeding it on enqueue', () => {
    const oldest = terminalEntry('dropped', { enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
    const entries = [...liveEntries(MERGE_QUEUE_ORDER_CAP - 1), oldest];
    const decision = decideMergeEnqueue(entries, input({ pullRequest: 90000, headOid: HEAD_B }));
    expect(decision.outcome).toBe('created');
    if (decision.outcome !== 'created') {
      return;
    }
    expect(decision.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    expect(decision.entries.some((entry) => entry.entryId === oldest.entryId)).toBe(false);
    expect(decision.entries[decision.entries.length - 1]).toBe(decision.record);
    expectAllValid(decision.entries);
  });

  it('keeps every terminal entry up to the 5000 cap and removes only the oldest one past it', () => {
    const oldest = terminalEntry('merged', { mergedAtIso: '2026-10-01T00:00:00.000Z' });
    const others = [
      terminalEntry('dropped', { enqueuedAtIso: '2026-11-02T00:00:00.000Z' }),
      terminalEntry('superseded', { enqueuedAtIso: '2026-11-03T00:00:00.000Z' }),
    ];
    const live = liveEntries(MERGE_QUEUE_ORDER_CAP - 4);
    const entries = [...others, oldest, ...live];
    const atCap = decideMergeEnqueue(entries, input({ pullRequest: 90000, headOid: HEAD_B }));
    expect(atCap.outcome).toBe('created');
    if (atCap.outcome !== 'created') {
      return;
    }
    expect(atCap.entries).toEqual([...entries, atCap.record]);
    expect(atCap.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    const pastCap = decideMergeEnqueue(atCap.entries, input({
      pullRequest: 90001,
      headOid: HEAD_B,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
    }));
    expect(pastCap.outcome).toBe('created');
    if (pastCap.outcome !== 'created') {
      return;
    }
    expect(pastCap.entries).toEqual([...others, ...live, atCap.record, pastCap.record]);
  });

  it('keeps a merged entry while an older dropped one exists and removes it when it is the only terminal entry', () => {
    const merged = terminalEntry('merged', {
      enqueuedAtIso: '2026-10-01T00:00:00.000Z',
      mergedAtIso: '2026-11-25T00:00:00.000Z',
    });
    const dropped = terminalEntry('dropped', { enqueuedAtIso: '2026-11-24T00:00:00.000Z' });
    const first = decideMergeEnqueue(
      [merged, ...liveEntries(MERGE_QUEUE_ORDER_CAP - 2), dropped],
      input({ pullRequest: 90000, headOid: HEAD_B }),
    );
    expect(first.outcome).toBe('created');
    if (first.outcome !== 'created') {
      return;
    }
    expect(first.entries.filter((entry) => !isMergeQueueEntryLive(entry))).toEqual([merged]);
    const second = decideMergeEnqueue(first.entries, input({
      pullRequest: 90001,
      headOid: HEAD_B,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
    }));
    expect(second.outcome).toBe('created');
    if (second.outcome !== 'created') {
      return;
    }
    expect(second.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    expect(second.entries.every((entry) => isMergeQueueEntryLive(entry))).toBe(true);
  });

  it('moves a dropped entry to the end and a superseded one to just before its successor', () => {
    const [first, second, third] = liveEntries(3) as [MergeQueueEntryRecord, MergeQueueEntryRecord, MergeQueueEntryRecord];
    const dropped = decideMergeDrop([first, second, third], first.entryId);
    expect(dropped.outcome).toBe('dropped');
    if (dropped.outcome === 'dropped') {
      expect(dropped.entries).toEqual([second, third, dropped.record]);
    }
    const superseded = decideMergeEnqueue([first, second, third], input({
      pullRequest: second.pullRequest,
      headOid: HEAD_B,
    }));
    expect(superseded.outcome).toBe('supersedes');
    if (superseded.outcome === 'supersedes') {
      expect(superseded.entries.map((entry) => entry.entryId)).toEqual([
        first.entryId, third.entryId, second.entryId, superseded.record.entryId,
      ]);
      expect(superseded.record.supersedes).toBe(second.entryId);
    }
  });

  it('keeps the most recently merged entry when pruning terminal entries at the cap', () => {
    const oldMerged = terminalEntry('merged', {
      enqueuedAtIso: '2026-11-10T00:00:00.000Z',
      mergedAtIso: '2026-11-12T00:00:00.000Z',
    });
    const recentMerged = terminalEntry('merged', {
      enqueuedAtIso: '2026-10-01T00:00:00.000Z',
      mergedAtIso: '2026-11-25T00:00:00.000Z',
    });
    const entries = [oldMerged, ...liveEntries(MERGE_QUEUE_ORDER_CAP - 2), recentMerged];
    const decision = decideMergeEnqueue(entries, input({ pullRequest: 90000, headOid: HEAD_B }));
    expect(decision.outcome).toBe('created');
    if (decision.outcome !== 'created') {
      return;
    }
    expect(decision.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    expect(decision.entries.some((entry) => entry.entryId === oldMerged.entryId)).toBe(false);
    expect(decision.entries.some((entry) => entry.entryId === recentMerged.entryId)).toBe(true);
    expectAllValid(decision.entries);
  });

  it('refuses with queue-full when all 5000 entries are live on create', () => {
    const entries = liveEntries(MERGE_QUEUE_ORDER_CAP);
    expect(decideMergeEnqueue(entries, input({ pullRequest: 90000, headOid: HEAD_B }))).toEqual({
      outcome: 'refused',
      reason: 'queue-full',
    });
  });

  it('allows duplicate and supersede at 5000 live entries without exceeding the cap', () => {
    const entries = liveEntries(MERGE_QUEUE_ORDER_CAP);
    const duplicate = entries[10]!;
    const duplicateDecision = decideMergeEnqueue(entries, input({
      pullRequest: duplicate.pullRequest,
      headOid: duplicate.headOid,
    }));
    expect(duplicateDecision.outcome).toBe('duplicate');
    if (duplicateDecision.outcome === 'duplicate') {
      expect(duplicateDecision.entries).toEqual(entries);
      expect(duplicateDecision.record.entryId).toBe(duplicate.entryId);
    }

    const predecessor = entries[20]!;
    const supersedeDecision = decideMergeEnqueue(entries, input({
      pullRequest: predecessor.pullRequest,
      headOid: HEAD_B,
    }));
    expect(supersedeDecision.outcome).toBe('supersedes');
    if (supersedeDecision.outcome === 'supersedes') {
      expect(supersedeDecision.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(supersedeDecision.entries.some((entry) => entry.entryId === predecessor.entryId)).toBe(false);
      expect(supersedeDecision.entries.every((entry) => isMergeQueueEntryLive(entry))).toBe(true);
      expect(supersedeDecision.entries.some((entry) => entry.entryId === supersedeDecision.record.entryId)).toBe(true);
      expectAllValid(supersedeDecision.entries);
    }
  });

  it('prunes an older terminal entry before the superseded predecessor at the cap', () => {
    const older = terminalEntry('dropped', { enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
    const live = liveEntries(MERGE_QUEUE_ORDER_CAP - 1);
    const predecessor = live[20]!;
    const decision = decideMergeEnqueue([...live, older], input({
      pullRequest: predecessor.pullRequest,
      headOid: HEAD_B,
    }));
    expect(decision.outcome).toBe('supersedes');
    if (decision.outcome !== 'supersedes') {
      return;
    }
    expect(decision.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    expect(decision.entries.some((entry) => entry.entryId === older.entryId)).toBe(false);
    expect(decision.entries.some((entry) => entry.entryId === predecessor.entryId && entry.state === 'superseded')).toBe(true);
    expect(decision.entries.some((entry) => entry.entryId === decision.record.entryId)).toBe(true);
    expectAllValid(decision.entries);
  });

  it('prunes an older terminal entry before the retried target at the cap and drops the target when it is the only terminal row', () => {
    const older = terminalEntry('dropped', { enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
    const target = terminalEntry('dropped', { enqueuedAtIso: '2026-10-02T00:00:00.000Z' });
    const withOlder = [...liveEntries(MERGE_QUEUE_ORDER_CAP - 2), older, target];
    const first = decideMergeRetry(withOlder, target.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: RETRY_AT,
    });
    expect(first.outcome).toBe('retried');
    if (first.outcome === 'retried') {
      expect(first.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(first.entries.some((entry) => entry.entryId === older.entryId)).toBe(false);
      expect(first.entries.some((entry) => entry.entryId === target.entryId)).toBe(true);
      expectAllValid(first.entries);
    }

    const targetOnly = [...liveEntries(MERGE_QUEUE_ORDER_CAP - 1), target];
    const second = decideMergeRetry(targetOnly, target.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: RETRY_AT,
    });
    expect(second.outcome).toBe('retried');
    if (second.outcome === 'retried') {
      expect(second.entries).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(second.entries.some((entry) => entry.entryId === target.entryId)).toBe(false);
      expect(second.entries.some((entry) => entry.entryId === second.record.entryId)).toBe(true);
      expectAllValid(second.entries);
    }
  });

  it('refuses an entry list longer than 5000 instead of creating', () => {
    const entries = liveEntries(MERGE_QUEUE_ORDER_CAP + 1);
    expect(decideMergeEnqueue(entries, input({ pullRequest: 90000, headOid: HEAD_B }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-entry-id',
    });
    expect(decideMergeDrop(entries, entries[0]!.entryId)).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
    expect(decideMergeRetry(entries, entries[0]!.entryId, {
      entryId: nextEntryId(),
      enqueuedAtIso: RETRY_AT,
    })).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });
});

describe('pruneTerminalMergeQueueEntries', () => {
  it('returns the input unchanged for unsafe limits and never throws', () => {
    const entries = [terminalEntry('dropped'), liveEntries(1)[0]!];
    expect(pruneTerminalMergeQueueEntries(entries, MERGE_QUEUE_ORDER_CAP)).toBe(entries);
    expect(pruneTerminalMergeQueueEntries(entries, -1)).toBe(entries);
    expect(pruneTerminalMergeQueueEntries(entries, Number.NaN)).toBe(entries);
    expect(pruneTerminalMergeQueueEntries(entries, 1.5)).toBe(entries);
    expect(pruneTerminalMergeQueueEntries(null as never, 1)).toBeNull();
  });

  it('never evicts malformed elements, live entries or array holes', () => {
    const terminal = terminalEntry('superseded');
    const live = makeEntry();
    const malformed = { entryId: 'not-a-record' } as unknown as MergeQueueEntryRecord;
    const sparse = new Array<MergeQueueEntryRecord>(5);
    sparse[0] = terminal;
    sparse[1] = live;
    sparse[2] = malformed;
    sparse[4] = terminalEntry('dropped');
    const pruned = pruneTerminalMergeQueueEntries(sparse, 2);
    expect(pruned).toHaveLength(3);
    expect(pruned[0]).toBe(live);
    expect(pruned[1]).toBe(malformed);
    expect(Object.hasOwn(pruned, 2)).toBe(false);
  });

  it('orders eviction by the newest enqueue time up to each place, then by place, with the preserved id last', () => {
    const preserved = terminalEntry('superseded', { entryId: idOf(1), enqueuedAtIso: '2026-09-01T00:00:00.000Z' });
    const earliest = terminalEntry('dropped', { entryId: idOf(9), enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
    const live = makeEntry({ entryId: idOf(8), enqueuedAtIso: '2026-11-01T00:00:00.000Z' });
    const firstAfter = terminalEntry('dropped', { entryId: idOf(3), enqueuedAtIso: '2026-10-20T00:00:00.000Z' });
    const secondAfter = terminalEntry('superseded', { entryId: idOf(2), enqueuedAtIso: '2026-08-01T00:00:00.000Z' });
    // Merged before the live row was queued, so before the two rows behind that live row settled.
    const merged = terminalEntry('merged', {
      entryId: idOf(4), enqueuedAtIso: '2026-10-22T00:00:00.000Z', mergedAtIso: '2026-10-25T00:00:00.000Z',
    });
    const entries = [preserved, earliest, merged, live, firstAfter, secondAfter];
    const prune = (maxLength: number) => pruneTerminalMergeQueueEntries(entries, maxLength, preserved.entryId);
    expect(prune(5)).toEqual([preserved, merged, live, firstAfter, secondAfter]);
    expect(prune(4)).toEqual([preserved, live, firstAfter, secondAfter]);
    expect(prune(3)).toEqual([preserved, live, secondAfter]);
    expect(prune(2)).toEqual([preserved, live]);
    expect(prune(1)).toEqual([live]);
  });
});
