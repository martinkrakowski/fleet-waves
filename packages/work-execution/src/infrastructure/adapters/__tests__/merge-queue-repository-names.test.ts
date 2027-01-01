// The merge queue readers treat the two names of the repository as one: a
// list, the list use case and the export find entries stored under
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
import { ExportLegacyTrainStateUseCase } from '../../../application/use-cases/ExportLegacyTrainStateUseCase.use-case.js';
import { ListMergeQueueUseCase } from '../../../application/use-cases/ListMergeQueueUseCase.use-case.js';
import { dropHeldMergeEntryForForceStop, reconcileMergeEnqueue } from '../../../application/use-cases/advance-lane-run/merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../../../application/use-cases/advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../../application/ports/in/AdvanceLaneRunPort.in-port.js';
import type { MergeQueueRepositoryPort } from '../../../application/ports/out/MergeQueueRepositoryPort.out-port.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';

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

const RUN_ID = 'run-01JB0000000000000000000000';
const HEAD12 = HEAD_A.slice(0, 12);
const MINTED = '01JB00000000000000000000AA';

type StoredFields = Partial<Record<keyof MergeQueueEntryRecord, unknown>>;

/** One stored entry of the run's pull request at the run's head. */
function runEntry(repository: typeof EARLIER, fields: StoredFields): MergeQueueEntryRecord {
  const stored = queuedRecord({ entryId: nextEntryId(), ...repository, pullRequest: 7, headOid: HEAD_A });
  return { ...stored, ...fields } as MergeQueueEntryRecord;
}

/** Everything the merge step of a run under the current name does over the stored queue, read by the real list. */
async function mergeStepOver(stored: readonly MergeQueueEntryRecord[], facts: Record<string, unknown>) {
  await writeQueue(stored);
  const adapter = new MergeQueueRepositoryAdapter({ stateDir });
  const appended: unknown[] = [];
  const enqueued: string[] = [];
  const dropped: string[] = [];
  let listed = 0;
  const key = `${RUN_ID}/r0/merge-enqueue@${HEAD12}`;
  const ctx = {
    deps: {
      enqueueMerge: {
        enqueue: async (command: { entryId: string }) => {
          enqueued.push(command.entryId);
          return { outcome: 'created' };
        },
      },
      mergeQueue: {
        listMergeEntries: async () => {
          const entries = await adapter.listMergeEntries({ repository: CURRENT, deadlineIso: futureDeadline() });
          listed = entries.length;
          return entries;
        },
        dropMergeEntry: async (command: { entryId: string }) => {
          dropped.push(command.entryId);
          return { outcome: 'dropped' };
        },
      },
      forgeRepository: CURRENT,
      newUlid: () => '01JB00000000000000000000ZZ',
      runRepo: {
        save: async (record: unknown) => ({ outcome: 'saved', record }),
      },
      runJournal: {
        append: async (entry: unknown) => {
          appended.push(entry);
          return { outcome: 'appended', entry };
        },
        listForRun: async () => [],
        listForKey: async () => [{ kind: 'intent', mintedId: MINTED }],
      },
    },
  } as unknown as AdvanceStepContext;
  const pr = { headSha: HEAD_A, baseRef: 'main' };
  const gathered = {
    facts: { head12: HEAD12, ci: 'passed', state: 'merging', stopMode: null, halted: false, pr, ...facts },
    deadlineUnknown: false,
    latestAttempt: { artifacts: { headCommit: HEAD_A } },
    attemptRecords: [],
  } as unknown as GatheredLaneRunFacts;
  const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0 } as unknown as LaneRunRecord;
  const request = { runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest;
  const reconciled = await reconcileMergeEnqueue(ctx, record, gathered, { kind: 'reconcile', step: 'merge-enqueue', key }, request);
  const heldStop = await dropHeldMergeEntryForForceStop(ctx, record, gathered, request);
  return { did: { reconciled, heldStop, appended, enqueued, dropped }, listed };
}

/** The legacy export of the stored queue file, asked for under the given name. */
function exportQueue(repository: typeof EARLIER) {
  const listMergeQueue = new ListMergeQueueUseCase({ queue: new MergeQueueRepositoryAdapter({ stateDir }) });
  return new ExportLegacyTrainStateUseCase({ listMergeQueue, nowIso: () => new Date().toISOString() })
    .exportLegacyTrainState({ repository });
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
    // A write next to entries of both names keeps each as stored, and the new
    // record keeps the name the caller gave and the digest of exactly that name.
    const stored = [
      queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 9, headOid: HEAD_A }),
      queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 9, headOid: HEAD_A }),
    ];
    const filePath = await writeQueue(stored);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const answer = await adapter.enqueueMergeEntry({
      repository: EARLIER,
      pullRequest: 10,
      headOid: HEAD_B,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      deadlineIso: futureDeadline(),
    });

    expect(answer.outcome).toBe('created');
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as MergeQueueEntryRecord[];
    expect(raw).toHaveLength(3);
    expect(raw.slice(0, 2)).toEqual(stored);
    expect(raw[2]).toMatchObject({ repository: EARLIER, repoDigest: digestOf(EARLIER.owner, EARLIER.repo) });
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

  const MERGED = { state: 'merged', mergeCommitOid: HEAD_B, mergedAtIso: '2026-11-01T10:00:00.000Z' };
  const OTHER_PARK = { outcome: 'parked', reason: 'ambiguous', qualifier: 'merge-enqueue' };
  const situations: readonly Record<string, unknown>[] = [{}, { ci: 'failed' }, { stopMode: 'force' }];
  it.each<[string, StoredFields]>([
    ['queued', { state: 'queued' }],
    ['merging', { state: 'merging' }],
    ['held', { state: 'parked', reason: 'veto-hold' }],
    ['dropped', { state: 'dropped', reason: 'operator-dropped' }],
    ['superseded', { state: 'superseded' }],
    ['merged', MERGED],
  ])('with an own entry a %s entry under the earlier name changes nothing; without one it decides', async (_name, fields) => {
    const own: MergeQueueEntryRecord[][] = [
      ...[{ state: 'queued' }, { state: 'merging' }, { state: 'parked', reason: 'veto-hold' }, MERGED].map((ownFields) => [
        runEntry(CURRENT, { ...ownFields, entryId: MINTED, runId: RUN_ID }),
      ]),
    ];
    for (const ownEntries of own) {
      // The earlier entry is beside the run's own, minted id included where that id is taken.
      const entryId = nextEntryId();
      const other = runEntry(EARLIER, { ...fields, entryId, runId: RUN_ID });
      for (const facts of situations) {
        const without = await mergeStepOver(ownEntries, facts);
        const withOther = await mergeStepOver([other, ...ownEntries], facts);
        expect(withOther.listed).toBe(without.listed + 1);
        expect(withOther.did).toEqual(without.did);
      }
    }
    // Without an own entry the earlier-name entry alone decides the hand-off, and never invisibly.
    const other = runEntry(EARLIER, { ...fields, entryId: MINTED, runId: RUN_ID });
    const live = fields.state !== 'merged' && fields.state !== 'dropped' && fields.state !== 'superseded';
    for (const facts of situations) {
      const without = await mergeStepOver([], facts);
      const withOther = await mergeStepOver([other], facts);
      expect(withOther.listed).toBe(without.listed + 1);
      expect(withOther.did.heldStop).toEqual(without.did.heldStop);
      if (facts.stopMode === 'force') {
        // A force stop settles own-name entries only; the earlier-name entry is left entirely alone.
        expect(withOther.did).toEqual(without.did);
        continue;
      }
      if (fields.state === 'merged') {
        // The queue's merged answer of the same pull request and head ends the run merged.
        expect(withOther.did.reconciled).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'merged' });
        expect(withOther.did.enqueued).toEqual([]);
        continue;
      }
      if (!live) {
        // Terminal without a merged answer: the hand-off is the run's own again.
        expect(withOther.did).toEqual(without.did);
        continue;
      }
      if (facts.ci === 'failed') {
        // Red checks journal the run's own checks drop; the earlier-name entry is never touched.
        expect(withOther.did).toEqual(without.did);
        expect(withOther.did.dropped).toEqual([]);
        continue;
      }
      expect(withOther.did.reconciled).toEqual(OTHER_PARK);
      expect(withOther.did.enqueued).toEqual([]);
    }
  });

  it('the export renders the entries stored under either name', async () => {
    await writeQueue([
      queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A }),
      queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 8, headOid: HEAD_B }),
    ]);

    for (const repository of [EARLIER, CURRENT]) {
      expect(await exportQueue(repository)).toEqual({
        outcome: 'exported',
        queueDocument: `7 ${HEAD_A} main\n8 ${HEAD_B} main`,
        parkedDocument: '',
      });
    }
  });

  it('the export renders one pull request and head held alike under both names once, in the place of the requested name', async () => {
    await writeQueue([
      queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A }),
      queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 8, headOid: HEAD_B }),
      queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_A }),
    ]);

    const [seven, eight] = [`7 ${HEAD_A} main`, `8 ${HEAD_B} main`];
    expect(await exportQueue(EARLIER)).toEqual({
      outcome: 'exported', queueDocument: `${seven}\n${eight}`, parkedDocument: '',
    });
    expect(await exportQueue(CURRENT)).toEqual({
      outcome: 'exported', queueDocument: `${eight}\n${seven}`, parkedDocument: '',
    });
  });

  it.each([
    ['state', { state: 'parked', reason: 'checks' }],
    ['base', { version: 2, baseBranch: 'chain/example' }],
  ])('the export names both entries of one pull request and head whose %s differs between the names', async (_name, fields) => {
    const entryIds = [nextEntryId(), nextEntryId()];
    const entries = [
      queuedRecord({ entryId: entryIds[0], ...EARLIER, pullRequest: 7, headOid: HEAD_A }),
      { ...queuedRecord({ entryId: entryIds[1], ...CURRENT, pullRequest: 7, headOid: HEAD_A }), ...fields } as MergeQueueEntryRecord,
    ];
    // The list is given directly: the list use case keeps the entries of one base only.
    const listMergeQueue = { list: async () => ({ entries, heads: [] }) };

    const result = await new ExportLegacyTrainStateUseCase({ listMergeQueue, nowIso: () => new Date().toISOString() })
      .exportLegacyTrainState({ repository: CURRENT });

    expect(result).toEqual({ outcome: 'refused', reason: 'duplicate-identity', entryIds });
  });

  it('the same pull request and head under the two names is a duplicate', async () => {
    // The enqueue's duplicate check reads the identity, which now treats the
    // renamed repository and its earlier name as one, so an enqueue under the
    // current name answers with the live entry stored under the earlier name.
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    await writeQueue([earlierEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const answer = await adapter.enqueueMergeEntry({
      repository: CURRENT,
      pullRequest: 7,
      headOid: HEAD_A,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      deadlineIso: futureDeadline(),
    });

    expect(answer.outcome).toBe('duplicate');
    if (answer.outcome !== 'duplicate') {
      return;
    }
    expect(answer.record.entryId).toBe(earlierEntry.entryId);
    expect(answer.record.repository).toEqual(EARLIER);
    // Nothing was written: the stored record keeps the name the caller gave it.
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8')) as MergeQueueEntryRecord[];
    expect(raw).toEqual([earlierEntry]);
  });

  it('an enqueue under a look-alike name is not a duplicate', async () => {
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    await writeQueue([earlierEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const lookAlike = { owner: 'other', repo: 'fleet-waves' };

    const answer = await adapter.enqueueMergeEntry({
      repository: lookAlike,
      pullRequest: 7,
      headOid: HEAD_A,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      deadlineIso: futureDeadline(),
    });

    expect(answer.outcome).toBe('created');
    if (answer.outcome !== 'created') {
      return;
    }
    expect(answer.record.repository).toEqual(lookAlike);
    expect(answer.record.repoDigest).toBe(digestOf(lookAlike.owner, lookAlike.repo));
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8')) as MergeQueueEntryRecord[];
    expect(raw).toHaveLength(2);
    expect(raw[1]).toMatchObject({ repository: lookAlike, pullRequest: 7, headOid: HEAD_A });
  });

  it('an updated head never adopts an entry stored under the other name', async () => {
    // The new head is already live under the earlier name. The successor search
    // compares the exact names, so the pass under the current
    // name applies the transition and appends a successor of its own names and
    // digest instead of adopting the other name's entry.
    const target = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_A });
    const otherNameEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_B });
    await writeQueue([target, otherNameEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const successor = {
      ...target,
      entryId: nextEntryId(),
      headOid: HEAD_B,
      supersedes: target.entryId,
      enqueuedBy: 'update',
      revision: 1,
    } as MergeQueueEntryRecord;

    const answer = await adapter.applyMergeTransition({
      entryId: target.entryId,
      expectedRevision: target.revision,
      next: { ...target, state: 'superseded', reason: null, revision: target.revision + 1 },
      successor,
      deadlineIso: futureDeadline(),
    });

    expect(answer.outcome).toBe('applied');
    if (answer.outcome !== 'applied') {
      return;
    }
    expect(answer.successor).toMatchObject({
      entryId: successor.entryId,
      repository: CURRENT,
      repoDigest: digestOf(CURRENT.owner, CURRENT.repo),
      headOid: HEAD_B,
      supersedes: target.entryId,
    });
    expect(answer.entries[answer.entries.length - 1]?.entryId).toBe(successor.entryId);
    // The other name's entry is untouched: it is never adopted nor rewritten.
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8')) as MergeQueueEntryRecord[];
    expect(raw.find((entry) => entry.entryId === otherNameEntry.entryId)).toEqual(otherNameEntry);
  });

  it('an updated head adopts the live entry of its exact name whatever digest it stores', async () => {
    // Appending a second row of the same exact identity would make the stored file unreadable.
    const target = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_A });
    const sameName: MergeQueueEntryRecord = {
      ...queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_B }),
      repoDigest: digestOf(EARLIER.owner, EARLIER.repo),
    };
    await writeQueue([target, sameName]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const answer = await adapter.applyMergeTransition({
      entryId: target.entryId,
      expectedRevision: target.revision,
      next: { ...target, state: 'superseded', reason: null, revision: target.revision + 1 },
      successor: {
        ...target,
        entryId: nextEntryId(),
        headOid: HEAD_B,
        supersedes: target.entryId,
        enqueuedBy: 'update',
        revision: 1,
      } as MergeQueueEntryRecord,
      deadlineIso: futureDeadline(),
    });

    expect(answer).toMatchObject({ outcome: 'applied', successor: { entryId: sameName.entryId } });
    const all = await adapter.listMergeEntries({ deadlineIso: futureDeadline() });
    expect(all.map((entry) => entry.entryId).sort()).toEqual([target.entryId, sameName.entryId].sort());
  });

  it('a queue that already holds both names stays readable after an enqueue', async () => {
    // The stored duplicate check stays exact: the file holding the same pull
    // request and head under both names stays readable, and an enqueue beside
    // it lists all three entries without rewriting the stored ones.
    const earlierEntry = queuedRecord({ entryId: nextEntryId(), ...EARLIER, pullRequest: 7, headOid: HEAD_A });
    const currentEntry = queuedRecord({ entryId: nextEntryId(), ...CURRENT, pullRequest: 7, headOid: HEAD_A });
    const filePath = await writeQueue([earlierEntry, currentEntry]);
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });

    const answer = await adapter.enqueueMergeEntry({
      repository: CURRENT,
      pullRequest: 8,
      headOid: HEAD_B,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: nextEntryId(),
      successorEntryId: nextEntryId(),
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      deadlineIso: futureDeadline(),
    });

    expect(answer.outcome).toBe('created');
    const all = await adapter.listMergeEntries({ deadlineIso: futureDeadline() });
    expect(all.map((entry) => entry.entryId).sort()).toEqual(
      [earlierEntry.entryId, currentEntry.entryId, answer.outcome === 'created' ? answer.record.entryId : ''].sort(),
    );
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as MergeQueueEntryRecord[];
    expect(raw.slice(0, 2)).toEqual([earlierEntry, currentEntry]);
  });
});
