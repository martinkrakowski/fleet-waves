import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from '../../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import { buildMergeKey, head12Of } from '../../../../domain/lane-run-keys.js';
import {
  MERGE_SETTLE_MS,
  buildExternallyMergedEntry,
  buildReadyEntry,
  decideMergingSettle,
} from '../../../../domain/merge-pass-transitions.js';
import type { MergeSettlePr } from '../../../../domain/merge-pass-transitions.js';
import type { MergeRepoPolicy } from '../../../../domain/merge-queue-decider.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import type { MergePassEntryReport } from '../../../ports/in/RunMergePassPort.in-port.js';
import type { ReadForgeMergeResult } from '../../../ports/out/ForgeMergeReadPort.out-port.js';
import { RunMergePassUseCase } from '../../RunMergePassUseCase.use-case.js';
import type { LaneRunJournalPort } from '../../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import {
  markEntryMerging,
  readLastMergeIntentAt,
  releaseEntryMerging,
} from '../merging-state.js';

const REPOSITORY = { owner: 'fleet', repo: 'v2' } as const;
const DIGEST = mergeQueueRepositoryDigest(REPOSITORY);
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER_HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MERGE_OID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DEADLINE = '2099-01-01T00:00:00.000Z';

function idOf(n: number): string {
  return '01JB' + String(n).padStart(22, '0');
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: idOf(1),
    repository: REPOSITORY,
    repoDigest: DIGEST,
    pullRequest: 7,
    headOid: HEAD,
    state: 'ready',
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
    verifiedHeadOid: HEAD,
    verifiedBy: 'contexts',
    policyRevision: 'rev-1',
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

async function withStore(
  entries: readonly MergeQueueEntryRecord[],
  fn: (adapter: MergeQueueRepositoryAdapter, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-merge-state-'));
  try {
    await writeFile(
      join(dir, 'merge-queue.json'),
      JSON.stringify(entries),
      'utf8',
    );
    const adapter = new MergeQueueRepositoryAdapter({ stateDir: dir });
    await fn(adapter, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function onlyEntry(adapter: MergeQueueRepositoryAdapter): Promise<MergeQueueEntryRecord> {
  const listed = await adapter.listMergeEntries({ repository: REPOSITORY, deadlineIso: DEADLINE });
  expect(listed).toHaveLength(1);
  return listed[0] as MergeQueueEntryRecord;
}

function journalWith(entries: readonly LaneRunJournalEntryRecord[]): Pick<LaneRunJournalPort, 'listForKey'> {
  return {
    async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
      return entries.filter((entry) => entry.key === key);
    },
  };
}

function intentEntry(key: string, recordedAtIso: string, entryId: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'intent',
    key,
    runId: null,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

describe('merge merging-state', () => {
  it('a drop before the mark wins', async () => {
    const seeded = makeEntry({ state: 'ready', revision: 3 });
    await withStore([seeded], async (adapter) => {
      const dropped = await adapter.dropMergeEntry({ entryId: seeded.entryId, deadlineIso: DEADLINE });
      expect(dropped.outcome).toBe('dropped');

      const mark = await markEntryMerging({ queueWriter: adapter }, seeded, DEADLINE);
      expect(mark).toEqual({ outcome: 'refused' });

      const stored = await onlyEntry(adapter);
      expect(stored.state).toBe('dropped');
      expect(stored.revision).toBe(4);
    });

    // Control: the same entry without the drop is marked, so the drop is what refused it.
    await withStore([seeded], async (adapter) => {
      const mark = await markEntryMerging({ queueWriter: adapter }, seeded, DEADLINE);
      expect(mark).toMatchObject({ outcome: 'marked', entry: { state: 'merging', revision: 4 } });
    });
  });

  it('a marked entry cannot be dropped', async () => {
    const seeded = makeEntry({ state: 'ready', revision: 2 });
    await withStore([seeded], async (adapter) => {
      const mark = await markEntryMerging({ queueWriter: adapter }, seeded, DEADLINE);
      expect(mark.outcome).toBe('marked');
      if (mark.outcome !== 'marked') return;
      expect(mark.entry.state).toBe('merging');
      expect(mark.entry.revision).toBe(3);

      const dropped = await adapter.dropMergeEntry({ entryId: seeded.entryId, deadlineIso: DEADLINE });
      expect(dropped).toEqual({ outcome: 'refused', reason: 'merge-in-progress' });

      const stored = await onlyEntry(adapter);
      expect(stored.state).toBe('merging');
      expect(stored.revision).toBe(3);
    });
  });

  it('marks only a verified live entry', async () => {
    const queuedAudited = makeEntry({ state: 'queued', revision: 1 });
    await withStore([queuedAudited], async (adapter) => {
      const mark = await markEntryMerging({ queueWriter: adapter }, queuedAudited, DEADLINE);
      expect(mark.outcome).toBe('marked');
      if (mark.outcome !== 'marked') return;
      expect(mark.entry.state).toBe('merging');
    });

    const badCases: MergeQueueEntryRecord[] = [
      makeEntry({ state: 'ready', verifiedHeadOid: null, verifiedBy: null, policyRevision: 'rev-1', revision: 1 }),
      makeEntry({ state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: null, revision: 1 }),
      makeEntry({ state: 'ready', verifiedHeadOid: null, verifiedBy: null, policyRevision: null, revision: 1 }),
      makeEntry({ state: 'ready', verifiedHeadOid: OTHER_HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1', revision: 1 }),
      makeEntry({ state: 'parked', reason: 'checks', revision: 1 }),
      makeEntry({ state: 'merging', revision: 1 }),
      makeEntry({ state: 'merged', mergeCommitOid: MERGE_OID, mergedAtIso: '2026-11-01T11:00:00.000Z', revision: 1 }),
      makeEntry({ state: 'dropped', reason: 'closed', revision: 1 }),
    ];

    for (const seeded of badCases) {
      await withStore([seeded], async (adapter) => {
        const mark = await markEntryMerging({ queueWriter: adapter }, seeded, DEADLINE);
        expect(mark).toEqual({ outcome: 'refused' });
        const stored = await onlyEntry(adapter);
        expect(stored.state).toBe(seeded.state);
        expect(stored.revision).toBe(seeded.revision);
      });
    }
  });

  it('returns only a marked entry', async () => {
    const merging = makeEntry({ state: 'merging', revision: 5 });
    await withStore([merging], async (adapter) => {
      const released = await releaseEntryMerging({ queueWriter: adapter }, merging, DEADLINE);
      expect(released.outcome).toBe('marked');
      if (released.outcome !== 'marked') return;
      expect(released.entry.state).toBe('ready');
      expect(released.entry.reason).toBeNull();
      expect(released.entry.revision).toBe(6);
      expect(released.entry.verifiedHeadOid).toBe(HEAD);
    });

    const notMerging = makeEntry({ state: 'ready', revision: 2 });
    await withStore([notMerging], async (adapter) => {
      const released = await releaseEntryMerging({ queueWriter: adapter }, notMerging, DEADLINE);
      expect(released).toEqual({ outcome: 'refused' });
      const stored = await onlyEntry(adapter);
      expect(stored.state).toBe('ready');
      expect(stored.revision).toBe(2);
    });
  });

  it('a mark the store did not take is refused', async () => {
    const seeded = makeEntry({ state: 'ready', revision: 1 });
    await withStore([seeded], async (adapter) => {
      const stale = { ...seeded, revision: 999 };
      const mark = await markEntryMerging({ queueWriter: adapter }, stale, DEADLINE);
      expect(mark).toEqual({ outcome: 'refused' });
      const stored = await onlyEntry(adapter);
      expect(stored.state).toBe('ready');
      expect(stored.revision).toBe(1);

      // The same entry and store, but the write throws.
      const throwing = {
        applyMergeTransition: async () => {
          throw new Error('boom');
        },
      };
      await expect(markEntryMerging({ queueWriter: throwing }, seeded, DEADLINE)).resolves.toEqual({
        outcome: 'refused',
      });

      // Control: with the stored revision and a working store the entry is marked.
      await expect(markEntryMerging({ queueWriter: adapter }, seeded, DEADLINE)).resolves.toMatchObject({
        outcome: 'marked',
        entry: { state: 'merging', revision: 2 },
      });
    });
  });
});

describe('decideMergingSettle', () => {
  it('settles a merging entry by the pull request and the age of its intent', () => {
    const entry = makeEntry({ state: 'merging', headOid: HEAD, revision: 2 });
    const nowIso = '2026-11-01T10:10:00.000Z';
    const nine59 = '2026-11-01T10:00:01.000Z';
    const ten00 = '2026-11-01T10:00:00.000Z';
    const future = '2026-11-01T10:10:01.000Z';

    const cases = [
      {
        name: 'merged pull request records merge',
        input: { entry, pr: { status: 'merged' as const, headOid: HEAD }, lastIntentAtIso: 'unreadable' as const, nowIso },
        expected: 'record-merge' as const,
      },
      {
        name: 'merged pull request at a different head returns to ready',
        input: { entry, pr: { status: 'merged' as const, headOid: OTHER_HEAD }, lastIntentAtIso: 'unreadable' as const, nowIso },
        expected: 'return-to-ready' as const,
      },
      {
        name: 'merged pull request at a different head returns to ready with a recent intent',
        input: { entry, pr: { status: 'merged' as const, headOid: OTHER_HEAD }, lastIntentAtIso: nine59, nowIso },
        expected: 'return-to-ready' as const,
      },
      {
        name: 'closed pull request returns to ready',
        input: { entry, pr: { status: 'closed' as const, headOid: HEAD }, lastIntentAtIso: 'unreadable' as const, nowIso },
        expected: 'return-to-ready' as const,
      },
      {
        name: 'open pull request with a different head returns to ready',
        input: { entry, pr: { status: 'open' as const, headOid: OTHER_HEAD }, lastIntentAtIso: 'unreadable' as const, nowIso },
        expected: 'return-to-ready' as const,
      },
      {
        name: 'open same-head with unreadable intent waits',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: 'unreadable' as const, nowIso },
        expected: 'wait' as const,
      },
      {
        name: 'unknown pull request waits',
        input: { entry, pr: { status: 'unknown' as const }, lastIntentAtIso: ten00, nowIso },
        expected: 'wait' as const,
      },
      {
        name: 'open same-head with no intent returns to ready',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: null, nowIso },
        expected: 'return-to-ready' as const,
      },
      {
        name: 'open same-head with future intent waits',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: future, nowIso },
        expected: 'wait' as const,
      },
      {
        name: 'open same-head with an intent time that does not parse waits',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: 'not-a-time', nowIso },
        expected: 'wait' as const,
      },
      {
        name: 'open same-head with a clock that does not parse waits',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: ten00, nowIso: 'not-a-time' },
        expected: 'wait' as const,
      },
      {
        name: 'open same-head at 9 minutes 59 seconds waits',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: nine59, nowIso },
        expected: 'wait' as const,
      },
      {
        name: 'open same-head at 10 minutes returns to ready',
        input: { entry, pr: { status: 'open' as const, headOid: HEAD }, lastIntentAtIso: ten00, nowIso },
        expected: 'return-to-ready' as const,
      },
    ];

    expect(MERGE_SETTLE_MS).toBe(600_000);
    for (const row of cases) {
      expect(decideMergingSettle(row.input), row.name).toBe(row.expected);
    }
  });
});

describe('readLastMergeIntentAt', () => {
  it('returns the newest recordedAtIso across the base key and retry keys', async () => {
    const entry = makeEntry();
    const head12 = head12Of(entry.headOid);
    expect(head12).not.toBeNull();
    if (head12 === null) return;

    const base = buildMergeKey({
      repoDigest: entry.repoDigest,
      pullRequest: entry.pullRequest,
      head12,
      action: 'merge-pr',
      attemptOrdinal: null,
      retry: null,
    });
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const r2Key = `${base.key}/r2`;

    const journal = journalWith([
      intentEntry(base.key, '2026-11-01T10:00:00.000Z', idOf(10)),
      intentEntry(r2Key, '2026-11-01T10:05:00.000Z', idOf(11)),
    ]);

    await expect(readLastMergeIntentAt(journal, entry)).resolves.toBe('2026-11-01T10:05:00.000Z');
  });

  it('returns null when there is no intent and unreadable on bad data', async () => {
    const entry = makeEntry();
    await expect(readLastMergeIntentAt(journalWith([]), entry)).resolves.toBeNull();

    const head12 = head12Of(entry.headOid);
    if (head12 === null) throw new Error('head12');
    const base = buildMergeKey({
      repoDigest: entry.repoDigest,
      pullRequest: entry.pullRequest,
      head12,
      action: 'merge-pr',
      attemptOrdinal: null,
      retry: null,
    });
    if (!base.ok) throw new Error('key');

    const badTime = journalWith([intentEntry(base.key, 'not-a-time', idOf(12))]);
    await expect(readLastMergeIntentAt(badTime, entry)).resolves.toBe('unreadable');

    const throwing = {
      async listForKey(): Promise<readonly LaneRunJournalEntryRecord[]> {
        throw new Error('boom');
      },
    };
    await expect(readLastMergeIntentAt(throwing, entry)).resolves.toBe('unreadable');
  });

  it('reads the intents of the named action only', async () => {
    const entry = makeEntry();
    const head12 = head12Of(entry.headOid);
    if (head12 === null) throw new Error('head12');
    const parts = { repoDigest: entry.repoDigest, pullRequest: entry.pullRequest, head12, attemptOrdinal: null, retry: null };
    const merge = buildMergeKey({ ...parts, action: 'merge-pr' });
    const update = buildMergeKey({ ...parts, action: 'update-branch' });
    if (!merge.ok || !update.ok) throw new Error('key');

    const journal = journalWith([
      intentEntry(merge.key, '2026-11-01T10:00:00.000Z', idOf(13)),
      intentEntry(`${update.key}/r9`, '2026-11-01T10:05:00.000Z', idOf(14)),
    ]);

    await expect(readLastMergeIntentAt(journal, entry)).resolves.toBe('2026-11-01T10:00:00.000Z');
    await expect(readLastMergeIntentAt(journal, entry, 'merge-pr')).resolves.toBe('2026-11-01T10:00:00.000Z');
    await expect(readLastMergeIntentAt(journal, entry, 'update-branch')).resolves.toBe('2026-11-01T10:05:00.000Z');
  });
});

const INTENT_AT = '2026-11-01T10:00:00.000Z';
const TEN_MINUTES_LATER = '2026-11-01T10:10:00.000Z';
const MERGED_AT = '2026-11-01T10:11:00.000Z';
const PASS_AT = '2026-11-01T10:12:00.000Z';

/** One live pass over the queue while the forge reports the pull request merged at `mergedHead`. */
function livePasses(adapter: MergeQueueRepositoryAdapter, mergedHead: string) {
  const merged: string[] = [];
  let ids = 100;
  const forge: ReadForgeMergeResult = {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: mergedHead,
    mergeState: 'clean',
    baseRef: 'main',
    mergedAtIso: MERGED_AT,
    mergeCommitOid: MERGE_OID,
    contexts: [],
    unresolvedThreads: 0,
  };
  const useCase = new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue: adapter,
    queueWriter: adapter,
    forgeRead: { readForgeMerge: async () => forge, isConfigured: () => true },
    verification: {
      readVerification: async () => ({ outcome: 'unknown', reasonCode: 'no-receipt' }),
      runVerification: async () => {
        throw new Error('not used');
      },
    },
    journal: new LaneRunJournalAdapter(),
    halt: { read: async () => ({ state: 'clear', record: null }) },
    killallHalt: { read: async () => ({ state: 'clear' }) },
    killallTrainPause: { read: async () => ({ status: 'clear' }) },
    notifier: {
      notifyMergeEvent: async ({ key }) => {
        merged.push(key);
        return { outcome: 'notified' };
      },
    },
    newUlid: () => idOf((ids += 1)),
    nowIso: () => PASS_AT,
  });
  const pass = async (): Promise<readonly (readonly [MergePassEntryReport['decision'], string | null])[]> => {
    const result = await useCase.runMergePass({
      repository: REPOSITORY,
      repoDigest: DIGEST,
      projectId: 'proj-1',
      policy: {
        policyRevision: 'rev-1',
        shadow: false,
        unattended: true,
        updateBranch: false,
        macosProcedure: null,
        veto: { mode: 'off' },
      } as unknown as MergeRepoPolicy,
      deadlineIso: DEADLINE,
    });
    expect(result.outcome).toBe('completed');
    return result.entries.map((report) => [report.decision, report.reasonCode] as const);
  };
  return { pass, notified: merged };
}

/** A marked entry in the in-memory store, made by the same writes as in production. */
async function markedInMemory(): Promise<{ adapter: MergeQueueRepositoryAdapter; marked: MergeQueueEntryRecord }> {
  const adapter = new MergeQueueRepositoryAdapter();
  const created = await adapter.enqueueMergeEntry({
    repository: REPOSITORY,
    pullRequest: 7,
    headOid: HEAD,
    tier: 2,
    enqueuedBy: 'cli',
    runId: null,
    entryId: idOf(1),
    successorEntryId: idOf(2),
    enqueuedAtIso: '2026-11-01T09:00:00.000Z',
    deadlineIso: DEADLINE,
  });
  expect(created.outcome).toBe('created');
  const queued = await onlyEntry(adapter);
  const ready = buildReadyEntry(queued, {
    verifiedHeadOid: HEAD,
    verifiedBy: 'contexts',
    policyRevision: 'rev-1',
    premergeReceiptHeadOid: null,
  });
  if (!ready.ok) throw new Error(ready.reason);
  const written = await adapter.applyMergeTransition({
    entryId: queued.entryId,
    expectedRevision: queued.revision,
    next: ready.record,
    successor: null,
    deadlineIso: DEADLINE,
  });
  if (written.outcome !== 'applied') throw new Error(written.reason);
  const mark = await markEntryMerging({ queueWriter: adapter }, written.record, DEADLINE);
  if (mark.outcome !== 'marked') throw new Error('not marked');
  return { adapter, marked: mark.entry };
}

/** Carries out what the settle rule decides, whatever that is, so the store shows its effect. */
async function settle(
  adapter: MergeQueueRepositoryAdapter,
  entry: MergeQueueEntryRecord,
  pr: MergeSettlePr,
): Promise<void> {
  const decision = decideMergingSettle({ entry, pr, lastIntentAtIso: INTENT_AT, nowIso: TEN_MINUTES_LATER });
  if (decision === 'return-to-ready') {
    await releaseEntryMerging({ queueWriter: adapter }, entry, DEADLINE);
  }
  if (decision === 'record-merge') {
    const built = buildExternallyMergedEntry(
      entry,
      { mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT },
      types.isProxy,
    );
    if (!built.ok) throw new Error(built.reason);
    await adapter.applyMergeTransition({
      entryId: entry.entryId,
      expectedRevision: entry.revision,
      next: built.record,
      successor: null,
      deadlineIso: DEADLINE,
    });
  }
}

async function storedRows(adapter: MergeQueueRepositoryAdapter) {
  const listed = await adapter.listMergeEntries({ repository: REPOSITORY, deadlineIso: DEADLINE });
  return listed
    .map(({ headOid, state, mergeCommitOid }) => ({ headOid, state, mergeCommitOid }))
    .sort((left, right) => (left.headOid < right.headOid ? -1 : 1));
}

describe('a settled entry in the live pass', () => {
  it('records a merge of another head on that head only, and then comes to rest', async () => {
    const { adapter, marked } = await markedInMemory();
    await settle(adapter, marked, { status: 'merged', headOid: OTHER_HEAD });

    const { pass, notified } = livePasses(adapter, OTHER_HEAD);
    expect(await pass()).toEqual([['recorded', 'superseded']]);
    expect(await pass()).toEqual([['recorded', 'already-merged']]);
    expect(await pass()).toEqual([]);

    expect(await storedRows(adapter)).toEqual([
      { headOid: HEAD, state: 'superseded', mergeCommitOid: null },
      { headOid: OTHER_HEAD, state: 'merged', mergeCommitOid: MERGE_OID },
    ]);
    expect(notified).toHaveLength(1);
  });

  it('leaves a newer entry of the merged head to record the merge once', async () => {
    const marked = makeEntry({ state: 'merging', revision: 3 });
    const newer = makeEntry({
      entryId: idOf(2),
      headOid: OTHER_HEAD,
      state: 'queued',
      enqueuedAtIso: '2026-11-01T10:05:00.000Z',
      verifiedHeadOid: null,
      verifiedBy: null,
      policyRevision: null,
    });
    await withStore([marked, newer], async (adapter) => {
      await settle(adapter, marked, { status: 'merged', headOid: OTHER_HEAD });

      const { pass, notified } = livePasses(adapter, OTHER_HEAD);
      await pass();
      await pass();
      expect(await pass()).toEqual([]);

      expect(await storedRows(adapter)).toEqual([
        { headOid: HEAD, state: 'superseded', mergeCommitOid: null },
        { headOid: OTHER_HEAD, state: 'merged', mergeCommitOid: MERGE_OID },
      ]);
      expect(new Set(notified)).toEqual(new Set([`merged:${newer.entryId}`]));
    });
  });

  it('still records a merge that lands after the entry went back to ready', async () => {
    const { adapter, marked } = await markedInMemory();
    await settle(adapter, marked, { status: 'open', headOid: HEAD });
    expect((await onlyEntry(adapter)).state).toBe('ready');

    const { pass } = livePasses(adapter, HEAD);
    expect(await pass()).toEqual([['recorded', 'already-merged']]);
    expect(await onlyEntry(adapter)).toMatchObject({
      entryId: marked.entryId,
      headOid: HEAD,
      state: 'merged',
      mergeCommitOid: MERGE_OID,
      mergedAtIso: MERGED_AT,
    });
  });
});
