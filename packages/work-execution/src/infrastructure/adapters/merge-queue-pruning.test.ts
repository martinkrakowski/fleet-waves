import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MERGE_QUEUE_ORDER_CAP } from '../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../domain/merge-queue-records.js';
import { buildSupersession } from '../../domain/merge-pass-transitions.js';
import type { MergeQueueEnqueueCommand } from '../../application/ports/out/MergeQueueRepositoryPort.out-port.js';
import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from './MergeQueueRepositoryAdapter.adapter.js';
import { ReadOnlyStateStoreError } from './file-store.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD_2 = '0123456789abcdef0123456789abcdef01234568';
const MERGE_OID = '9'.repeat(40);
const REPOSITORY = { owner: 'fleet', repo: 'v2' } as const;
const DIGEST = mergeQueueRepositoryDigest(REPOSITORY);

function idOf(ordinal: number): string {
  return '01JB' + String(ordinal).padStart(22, '0');
}

function deadline(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: idOf(1),
    repository: REPOSITORY,
    repoDigest: DIGEST,
    pullRequest: 7,
    headOid: HEAD,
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
      entryId: idOf(10_000 + index),
      pullRequest: startPullRequest + index,
    }),
  );
}

function enqueueCommand(overrides: Partial<MergeQueueEnqueueCommand> = {}): MergeQueueEnqueueCommand {
  return {
    repository: REPOSITORY,
    pullRequest: 90_000,
    headOid: HEAD_2,
    tier: 2,
    enqueuedBy: 'cli',
    runId: null,
    entryId: idOf(90_001),
    successorEntryId: idOf(90_002),
    enqueuedAtIso: '2026-11-20T00:00:00.000Z',
    deadlineIso: deadline(),
    ...overrides,
  };
}

function queuePath(stateDir: string): string {
  return join(stateDir, 'merge-queue.json');
}

async function writeQueue(stateDir: string, entries: readonly MergeQueueEntryRecord[]): Promise<string> {
  const bytes = JSON.stringify(entries);
  await writeFile(queuePath(stateDir), bytes, 'utf8');
  return bytes;
}

async function readQueue(stateDir: string): Promise<MergeQueueEntryRecord[]> {
  return JSON.parse(await readFile(queuePath(stateDir), 'utf8')) as MergeQueueEntryRecord[];
}

/** Each test reads and validates a full queue file several times; the limit only stops a hang. */
describe('MergeQueueRepositoryAdapter terminal pruning', { timeout: 60_000 }, () => {
  it('persists at most 5000 entries across enqueue, retry, and superseding transition in MergeQueueRepositoryAdapter', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-merge-queue-pruning-'));
    try {
      const older = terminalEntry('dropped', { entryId: idOf(1), enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
      const droppedTarget = terminalEntry('dropped', { entryId: idOf(2), enqueuedAtIso: '2026-10-02T00:00:00.000Z' });
      const live = liveEntries(MERGE_QUEUE_ORDER_CAP - 2);
      const predecessor = live[20]!;
      await writeQueue(dir, [older, ...live, droppedTarget]);
      const adapter = new MergeQueueRepositoryAdapter({ stateDir: dir });

      const created = await adapter.enqueueMergeEntry(enqueueCommand());
      expect(created.outcome).toBe('created');
      const afterEnqueue = await readQueue(dir);
      expect(afterEnqueue).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(afterEnqueue.some((entry) => entry.entryId === older.entryId)).toBe(false);
      expect(afterEnqueue.some((entry) => entry.entryId === droppedTarget.entryId)).toBe(true);

      const retried = await adapter.retryMergeEntry({
        entryId: droppedTarget.entryId,
        retryEntryId: idOf(90_003),
        enqueuedAtIso: '2026-11-20T01:00:00.000Z',
        deadlineIso: deadline(),
      });
      expect(retried.outcome).toBe('retried');
      const afterRetry = await readQueue(dir);
      expect(afterRetry).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(afterRetry.some((entry) => entry.entryId === droppedTarget.entryId)).toBe(false);
      expect(afterRetry.some((entry) => entry.entryId === idOf(90_003))).toBe(true);

      const built = buildSupersession(predecessor, HEAD_2, idOf(90_004));
      expect(built.ok).toBe(true);
      if (!built.ok) {
        return;
      }
      const applied = await adapter.applyMergeTransition({
        entryId: predecessor.entryId,
        expectedRevision: predecessor.revision,
        next: built.predecessor,
        successor: built.successor,
        deadlineIso: deadline(),
      });
      expect(applied.outcome).toBe('applied');
      const afterTransition = await readQueue(dir);
      expect(afterTransition).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(afterTransition.some((entry) => entry.entryId === predecessor.entryId)).toBe(false);
      expect(afterTransition.some((entry) => entry.entryId === idOf(90_004))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers a pre-existing over-cap file of terminal rows on enqueue without mutating on listMergeEntries or readOnly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-merge-queue-overcap-'));
    try {
      const older = terminalEntry('dropped', { entryId: idOf(1), enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
      const middle = terminalEntry('merged', {
        entryId: idOf(2),
        enqueuedAtIso: '2026-10-02T00:00:00.000Z',
        mergedAtIso: '2026-10-03T00:00:00.000Z',
      });
      const newest = terminalEntry('merged', {
        entryId: idOf(3),
        enqueuedAtIso: '2026-10-04T00:00:00.000Z',
        mergedAtIso: '2026-10-05T00:00:00.000Z',
      });
      const initialBytes = await writeQueue(dir, [older, middle, newest, ...liveEntries(MERGE_QUEUE_ORDER_CAP - 2)]);

      const readOnly = new MergeQueueRepositoryAdapter({ stateDir: dir, readOnly: true });
      expect(await readOnly.listMergeEntries({ deadlineIso: deadline() })).toHaveLength(MERGE_QUEUE_ORDER_CAP + 1);
      await expect(readOnly.enqueueMergeEntry(enqueueCommand())).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
      expect(await readFile(queuePath(dir), 'utf8')).toBe(initialBytes);

      const adapter = new MergeQueueRepositoryAdapter({ stateDir: dir });
      const created = await adapter.enqueueMergeEntry(enqueueCommand());
      expect(created.outcome).toBe('created');
      const afterEnqueue = await readQueue(dir);
      expect(afterEnqueue).toHaveLength(MERGE_QUEUE_ORDER_CAP);
      expect(afterEnqueue.some((entry) => entry.entryId === older.entryId)).toBe(false);
      expect(afterEnqueue.some((entry) => entry.entryId === middle.entryId)).toBe(false);
      expect(afterEnqueue.some((entry) => entry.entryId === newest.entryId)).toBe(true);

      const liveBytes = await writeQueue(dir, liveEntries(MERGE_QUEUE_ORDER_CAP + 1));
      const refused = await adapter.enqueueMergeEntry(enqueueCommand());
      expect(refused).toEqual({ outcome: 'refused', reason: 'invalid-entry-id' });
      expect(await readFile(queuePath(dir), 'utf8')).toBe(liveBytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('drops a live entry of an over-cap file and keeps the dropped row over the older terminal one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-merge-queue-drop-'));
    try {
      const older = terminalEntry('dropped', { entryId: idOf(1), enqueuedAtIso: '2026-10-01T00:00:00.000Z' });
      const newer = terminalEntry('dropped', { entryId: idOf(2), enqueuedAtIso: '2026-10-02T00:00:00.000Z' });
      const target = makeEntry({ entryId: idOf(3) });
      const recent = liveEntries(MERGE_QUEUE_ORDER_CAP - 2).map((entry) =>
        terminalEntry('merged', { entryId: entry.entryId, pullRequest: entry.pullRequest }),
      );
      await writeQueue(dir, [older, newer, target, ...recent]);
      const adapter = new MergeQueueRepositoryAdapter({ stateDir: dir });

      const dropped = await adapter.dropMergeEntry({ entryId: target.entryId, deadlineIso: deadline() });
      expect(dropped.outcome).toBe('dropped');
      const afterDrop = await readQueue(dir);
      expect(afterDrop).toEqual([
        newer,
        ...recent,
        { ...target, state: 'dropped', reason: 'operator-dropped', revision: target.revision + 1 },
      ]);
      expect(afterDrop).toHaveLength(MERGE_QUEUE_ORDER_CAP);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
