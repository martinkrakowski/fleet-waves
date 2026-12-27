// The merge queue readers treat the two names of the repository as one: a
// list, the list use case and the enqueue reader find entries stored under
// the earlier or the current name of the renamed repository, while the
// stored duplicate check, the stored digest and look-alike names stay exact.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MergeQueueDeadlineError,
  MergeQueueRepositoryAdapter,
} from '../MergeQueueRepositoryAdapter.adapter.js';
import { ListMergeQueueUseCase } from '../../../application/use-cases/ListMergeQueueUseCase.use-case.js';
import { reconcileMergeEnqueue } from '../../../application/use-cases/advance-lane-run/merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../../../application/use-cases/advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../../application/ports/in/AdvanceLaneRunPort.in-port.js';
import type { MergeQueueRepositoryPort } from '../../../application/ports/out/MergeQueueRepositoryPort.out-port.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { laneRunMergeEnqueueKey } from '../../../domain/lane-run-keys.js';

const HEAD_A = '0123456789abcdef0123456789abcdef01234567';
const HEAD_B = '0123456789abcdef0123456789abcdef01234568';
const EARLIER = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const CURRENT = { owner: 'martinkrakowski', repo: 'fleet-waves' };

let stateDir: string;
let entryIdCounter = 0;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-merge-queue-names-'));
});

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

function nextEntryId(): string {
  entryIdCounter += 1;
  return '01JB' + String(entryIdCounter).padStart(22, '0');
}

function futureDeadline(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

function digestOf(owner: string, repo: string): string {
  return createHash('sha256').update(`${owner}/${repo}`, 'utf8').digest('hex').slice(0, 12);
}

function queuedRecord(fields: {
  entryId: string;
  owner: string;
  repo: string;
  pullRequest: number;
  headOid: string;
}): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: fields.entryId,
    repository: { owner: fields.owner, repo: fields.repo },
    repoDigest: digestOf(fields.owner, fields.repo),
    pullRequest: fields.pullRequest,
    headOid: fields.headOid,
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
  } as unknown as MergeQueueEntryRecord;
}

async function writeQueue(entries: readonly MergeQueueEntryRecord[]): Promise<string> {
  const filePath = path.join(stateDir, 'merge-queue.json');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(entries, null, 0));
  return filePath;
}

describe('merge queue repository names', () => {
  it('listing under either name returns the entries of both', async () => {
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    const currentEntry = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 8, headOid: HEAD_B });
    await writeQueue([earlierEntry, currentEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const deadlineIso = futureDeadline();

    const underEarlier = await adapter.listMergeEntries({ repository: EARLIER, deadlineIso });
    const underCurrent = await adapter.listMergeEntries({ repository: CURRENT, deadlineIso });

    expect(underEarlier.map((entry) => entry.entryId).sort()).toEqual(
      [earlierEntry.entryId, currentEntry.entryId].sort(),
    );
    expect(underCurrent.map((entry) => entry.entryId).sort()).toEqual(
      [earlierEntry.entryId, currentEntry.entryId].sort(),
    );
    // Each stored entry keeps its own recorded name and digest; only the find is widened.
    expect(underEarlier.map((entry) => entry.repoDigest).sort()).toEqual(
      [digestOf(EARLIER.owner, EARLIER.repo), digestOf(CURRENT.owner, CURRENT.repo)].sort(),
    );
  });

  it('listing finds a stored repository name with different letter case', async () => {
    const storedEntry = queuedRecord({
      entryId: nextEntryId(),
      owner: 'Martinkrakowski',
      repo: 'Fleet-V2',
      pullRequest: 7,
      headOid: HEAD_A,
    });
    await writeQueue([storedEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const listed = await adapter.listMergeEntries({
      repository: CURRENT,
      deadlineIso: futureDeadline(),
    });

    expect(listed.map((entry) => entry.entryId)).toEqual([storedEntry.entryId]);
    expect(listed[0]?.repoDigest).toBe(digestOf('Martinkrakowski', 'Fleet-V2'));
  });

  it('a stored queue holding one pull request under both names stays readable', async () => {
    // The same pull request and head live under both names, as two separate
    // state directories put in one list would hold. The stored duplicate
    // check stays exact, so the file is readable and both entries are listed.
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    const currentEntry = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_A });
    await writeQueue([earlierEntry, currentEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const all = await adapter.listMergeEntries({ deadlineIso: futureDeadline() });

    expect(all.map((entry) => entry.entryId).sort()).toEqual(
      [earlierEntry.entryId, currentEntry.entryId].sort(),
    );
  });

  it('the stored digest of an existing entry is unchanged', async () => {
    // New records keep the names the caller gave and the digest of exactly
    // those names; the widening never rewrites what is stored.
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    for (const repository of [EARLIER, CURRENT]) {
      const entryId = nextEntryId();
      const answer = await adapter.enqueueMergeEntry({
        repository,
        pullRequest: 9,
        headOid: HEAD_A,
        tier: 2,
        enqueuedBy: 'cli',
        runId: null,
        entryId,
        successorEntryId: nextEntryId(),
        enqueuedAtIso: '2026-11-01T10:00:00.000Z',
        deadlineIso: futureDeadline(),
      });
      expect(answer.outcome).toBe('created');
    }
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8')) as Array<{
      repository: { owner: string; repo: string };
      repoDigest: string;
    }>;
    expect(raw).toHaveLength(2);
    for (const record of raw) {
      expect(record.repoDigest).toBe(digestOf(record.repository.owner, record.repository.repo));
    }
    const names = raw.map((record) => `${record.repository.owner}/${record.repository.repo}`).sort();
    expect(names).toEqual(['martinkrakowski/fleet-v2', 'martinkrakowski/fleet-waves']);
  });

  it('a malformed list query is still refused', async () => {
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const malformed = {
      deadlineIso: futureDeadline(),
      repository: { owner: 'martinkrakowski', repo: 'fleet-waves', extra: 'not allowed' },
    };
    await expect(adapter.listMergeEntries(malformed as never)).rejects.toBeInstanceOf(MergeQueueDeadlineError);
    const getterQuery = {
      deadlineIso: futureDeadline(),
      get repository(): unknown {
        throw new Error('never read');
      },
    };
    await expect(adapter.listMergeEntries(getterQuery as never)).rejects.toBeInstanceOf(MergeQueueDeadlineError);
  });

  it('a look-alike name stays a different repository', async () => {
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    const currentEntry = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 8, headOid: HEAD_B });
    const otherRepositoryEntry = queuedRecord({
      entryId: nextEntryId(),
      owner: 'other',
      repo: 'fleet-waves',
      pullRequest: 9,
      headOid: HEAD_B,
    });
    await writeQueue([earlierEntry, currentEntry, otherRepositoryEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const deadlineIso = futureDeadline();

    const lookAlikes = [
      { owner: 'martinkrakowski', repo: 'fleet-wave' },
      { owner: 'martinkrakowski', repo: 'fleet-wavess' },
      { owner: 'martinkrakowskii', repo: 'fleet-waves' },
    ];
    for (const lookAlike of lookAlikes) {
      const listed = await adapter.listMergeEntries({ repository: lookAlike, deadlineIso });
      expect(listed, `${lookAlike.owner}/${lookAlike.repo}`).toEqual([]);
    }
    // Another owner's repository named like the declared names is stored and
    // listed only under its own pair, never under the matching short name.
    const otherV2 = await adapter.listMergeEntries({
      repository: { owner: 'other', repo: 'fleet-v2' },
      deadlineIso,
    });
    expect(otherV2.map((entry) => entry.entryId)).toEqual([]);
    const otherWaves = await adapter.listMergeEntries({
      repository: { owner: 'other', repo: 'fleet-waves' },
      deadlineIso,
    });
    expect(otherWaves.map((entry) => entry.entryId)).toEqual([otherRepositoryEntry.entryId]);
  });

  it('a group of two digests reports no head', async () => {
    // The list use case groups entries of both names into one group; a group
    // holding two digests has no head, and the group's repository is that of
    // its first entry.
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    const currentEntry = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 8, headOid: HEAD_B });
    const queue = {
      listMergeEntries: async () => [earlierEntry, currentEntry],
    } as unknown as MergeQueueRepositoryPort;
    const useCase = new ListMergeQueueUseCase({ queue });

    const view = await useCase.list({ repository: CURRENT, deadlineIso: futureDeadline() });

    expect(view.entries.map((entry) => entry.entryId).sort()).toEqual(
      [earlierEntry.entryId, currentEntry.entryId].sort(),
    );
    expect(view.heads).toHaveLength(1);
    expect(view.heads[0]?.headEntryId).toBeNull();
    expect(view.heads[0]?.repository).toEqual({ owner: earlierEntry.repository.owner, repo: earlierEntry.repository.repo });
  });

  it('the enqueue reader finds an entry stored under the earlier name', async () => {
    // The run's repository is the current name; the queue holds the run's
    // entry under the earlier name. The reconcile must read it as its own and
    // journal the merge instead of enqueueing again.
    const RUN_ID = 'run-01JB0000000000000000000000';
    const HEAD12 = 'aabbccddeeff';
    const HEAD_SHA = 'aabbccddeeff' + '0123456789abcdef0123456789ab';
    const MINTED = '01JB00000000000000000000AA';
    const appended: Record<string, unknown>[] = [];
    const enqueued: string[] = [];
    const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    expect(keyResult.ok).toBe(true);
    const key = keyResult.ok ? keyResult.key : '';
    const ctx = {
      deps: {
        enqueueMerge: {
          enqueue: async (command: { entryId: string }) => {
            enqueued.push(command.entryId);
            return { outcome: 'created' };
          },
        },
        mergeQueue: {
          listMergeEntries: async () => [
            {
              repository: { owner: EARLIER.owner, repo: EARLIER.repo },
              pullRequest: 7,
              entryId: MINTED,
              state: 'merged',
              reason: null,
              supersedes: null,
              headOid: HEAD_SHA,
              runId: RUN_ID,
            },
          ],
        },
        forgeRepository: { owner: CURRENT.owner, repo: CURRENT.repo },
        newUlid: () => '01JB00000000000000000000ZZ',
        runJournal: {
          append: async (entry: Record<string, unknown>) => {
            appended.push(entry);
            return { outcome: 'appended', entry };
          },
          listForRun: async () => [],
          listForKey: async () => [{ kind: 'intent', mintedId: MINTED }],
        },
      },
    } as unknown as AdvanceStepContext;
    const gathered = {
      facts: { head12: HEAD12, ci: 'passed', state: 'merging', stopMode: null, halted: false, pr: null },
      deadlineUnknown: false,
      latestAttempt: { artifacts: { headCommit: HEAD_SHA } },
      attemptRecords: [],
    } as unknown as GatheredLaneRunFacts;
    const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0 } as unknown as LaneRunRecord;
    const decision = { kind: 'reconcile', step: 'merge-enqueue', key } as const;
    const request = { runId: RUN_ID, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest;

    const result = await reconcileMergeEnqueue(ctx, record, gathered, decision, request);

    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merged' });
    expect(enqueued).toEqual([]);
    expect(appended.map((entry) => entry.kind)).toEqual(['result']);
  });
});
