// Lane CO5b: read-only rollback export of the merge queue as legacy documents.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseLegacyTrainQueue } from '../../../domain/legacy-train-queue.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { isMergeQueueEntryLive } from '../../../domain/merge-queue-records.js';
import { MergeQueueRepositoryAdapter } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import type {
  ExportLegacyTrainStateRequest,
  ExportLegacyTrainStateResult,
} from '../../ports/in/ExportLegacyTrainStatePort.in-port.js';
import type { ListMergeQueuePort, MergeQueueView } from '../../ports/in/ListMergeQueuePort.in-port.js';
import { ListMergeQueueUseCase } from '../ListMergeQueueUseCase.use-case.js';
import { ExportLegacyTrainStateUseCase } from '../ExportLegacyTrainStateUseCase.use-case.js';

const REPO = { owner: 'fleet', repo: 'v2' };
const HEAD_A = '0123456789abcdef0123456789abcdef01234567';
const HEAD_B = '0123456789abcdef0123456789abcdef01234568';
const FIXED_NOW = '2026-11-11T00:00:00.000Z';
const FIXED_DEADLINE = '2026-11-11T00:01:00.000Z';

/** Secret-shaped fakes are assembled from inert pieces (parser test precedent). */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

function ulid(n: number): string {
  return `01ARZ3NDEKTSV4RRFFAT69F9${String(n).padStart(2, '0')}`;
}

function entry(
  id: string,
  pullRequest: number,
  headOid: string,
  state: string,
  extra: Record<string, unknown> = {},
): MergeQueueEntryRecord {
  return {
    entryId: id,
    repository: { ...REPO },
    pullRequest,
    headOid,
    state,
    ...extra,
  } as unknown as MergeQueueEntryRecord;
}

class FakeListMergeQueue implements ListMergeQueuePort {
  calls: { repository?: { owner: string; repo: string }; deadlineIso: string; allBases?: boolean }[] = [];

  constructor(private readonly result: MergeQueueView | Error) {}

  async list(query: { repository?: { owner: string; repo: string }; deadlineIso: string; allBases?: boolean }): Promise<MergeQueueView> {
    this.calls.push({ repository: query.repository, deadlineIso: query.deadlineIso, ...(query.allBases !== undefined ? { allBases: query.allBases } : {}) });
    if (this.result instanceof Error) {
      return Promise.reject(this.result);
    }
    return this.result;
  }
}

function makeUseCase(
  listPort: ListMergeQueuePort,
  nowIso: () => string = () => FIXED_NOW,
): ExportLegacyTrainStateUseCase {
  return new ExportLegacyTrainStateUseCase({ listMergeQueue: listPort, nowIso });
}

const repositoryRequest: ExportLegacyTrainStateRequest = { repository: REPO };

async function exportOf(entries: MergeQueueEntryRecord[]): Promise<ExportLegacyTrainStateResult> {
  return makeUseCase(new FakeListMergeQueue({ entries, heads: [] })).exportLegacyTrainState(
    repositoryRequest,
  );
}

/** Assert a refusal shape and that nothing secret or raw leaked into it. */
function expectRefusal(
  result: ExportLegacyTrainStateResult,
  expected: Record<string, unknown>,
  forbidden: string[] = [],
): void {
  expect(result.outcome).toBe('refused');
  expect(result).toEqual(expected);
  const serialized = JSON.stringify(result);
  for (const text of forbidden) {
    expect(serialized).not.toContain(text);
  }
}

describe('ExportLegacyTrainStateUseCase', () => {
  it('round-trips the queue and parked documents through parseLegacyTrainQueue', async () => {
    const listPort = new FakeListMergeQueue({
      entries: [
        entry(ulid(1), 42, HEAD_A, 'queued'),
        entry(ulid(2), 7, HEAD_B, 'parked'),
      ],
      heads: [],
    });
    const useCase = makeUseCase(listPort);

    const result = await useCase.exportLegacyTrainState(repositoryRequest);

    expect(result).toEqual({ outcome: 'exported', queueDocument: `42 ${HEAD_A} main`, parkedDocument: `7 ${HEAD_B} main` });
    expect(Object.keys(result)).toEqual(['outcome', 'queueDocument', 'parkedDocument']);
    expect(listPort.calls).toEqual([{ repository: REPO, deadlineIso: FIXED_DEADLINE, allBases: true }]);

    const queueParsed = parseLegacyTrainQueue(result.outcome === 'exported' ? result.queueDocument : '');
    expect(queueParsed.ok).toBe(true);
    if (queueParsed.ok) {
      expect(queueParsed.lines.map((line) => (line.ok ? line.entry : null))).toEqual([
        { line: 1, pullRequest: 42, headOid: HEAD_A, base: 'main' },
      ]);
    }
    const parkedParsed = parseLegacyTrainQueue(result.outcome === 'exported' ? result.parkedDocument : '');
    expect(parkedParsed.ok).toBe(true);
    if (parkedParsed.ok) {
      expect(parkedParsed.lines.map((line) => (line.ok ? line.entry : null))).toEqual([
        { line: 1, pullRequest: 7, headOid: HEAD_B, base: 'main' },
      ]);
    }
    if (result.outcome === 'exported') {
      expect(queueParsed.ok && queueParsed.lines.every((line) => line.ok && line.entry.pullRequest === 42)).toBe(true);
      expect(parkedParsed.ok && parkedParsed.lines.every((line) => line.ok && line.entry.pullRequest === 7)).toBe(true);
    }
  });

  it('keeps list order and renders a merging entry on the queue document', async () => {
    const result = await exportOf([
      entry(ulid(1), 9, HEAD_B, 'merging'),
      entry(ulid(2), 42, HEAD_A, 'queued'),
      entry(ulid(3), 3, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'parked'),
    ]);

    expect(result).toEqual({
      outcome: 'exported',
      queueDocument: `9 ${HEAD_B} main\n42 ${HEAD_A} main`,
      parkedDocument: `3 ${'a'.repeat(40)} main`,
    });
  });

  it('exports a chain/<name>-based entry with base chain/<name>, not main', async () => {
    const result = await exportOf([
      entry(ulid(1), 42, HEAD_A, 'queued', { base: 'chain/example-1' }),
      entry(ulid(2), 7, HEAD_B, 'queued', { baseBranch: 'chain/example-2' }),
      entry(ulid(3), 9, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'parked', { targetRef: 'chain/example-3' }),
    ]);

    expect(result).toEqual({
      outcome: 'exported',
      queueDocument: `42 ${HEAD_A} chain/example-1\n7 ${HEAD_B} chain/example-2`,
      parkedDocument: `9 ${'a'.repeat(40)} chain/example-3`,
    });
    if (result.outcome === 'exported') {
      const parsed = parseLegacyTrainQueue(result.queueDocument);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.lines.map((line) => (line.ok ? line.entry.base : null))).toEqual([
          'chain/example-1',
          'chain/example-2',
        ]);
      }
      const parkedParsed = parseLegacyTrainQueue(result.parkedDocument);
      expect(parkedParsed.ok).toBe(true);
      if (parkedParsed.ok) {
        expect(parkedParsed.lines.map((line) => (line.ok ? line.entry.base : null))).toEqual([
          'chain/example-3',
        ]);
      }
    }

    const badBase = await exportOf([entry(ulid(1), 42, HEAD_A, 'queued', { base: 'chain/Bad' })]);
    expectRefusal(badBase, { outcome: 'refused', reason: 'unrenderable', entryId: ulid(1) }, ['chain/Bad']);
  });

  it('refuses a secret-shaped base property without echoing it', async () => {
    const secret = fakeSecretShape();
    const result = await exportOf([entry(ulid(1), 42, HEAD_A, 'queued', { base: secret })]);

    expectRefusal(result, { outcome: 'refused', reason: 'secret-shaped', entryId: ulid(1) }, [secret]);
  });

  it('renders an empty list as two empty documents', async () => {
    const result = await exportOf([]);

    expect(result).toEqual({ outcome: 'exported', queueDocument: '', parkedDocument: '' });
    expect(Object.keys(result)).toEqual(['outcome', 'queueDocument', 'parkedDocument']);
  });

  it('refuses an invalid repository before reading the queue', async () => {
    const listPort = new FakeListMergeQueue({ entries: [], heads: [] });
    const useCase = makeUseCase(listPort);

    const badSegments = await useCase.exportLegacyTrainState({
      repository: { owner: '..', repo: 'v2' },
    } as ExportLegacyTrainStateRequest);
    expectRefusal(badSegments, { outcome: 'refused', reason: 'invalid-repository' });

    const accessorRepository = {
      get owner(): string {
        throw new Error('getter ran');
      },
      repo: 'v2',
    };
    const accessor = await useCase.exportLegacyTrainState({
      repository: accessorRepository,
    } as unknown as ExportLegacyTrainStateRequest);
    expectRefusal(accessor, { outcome: 'refused', reason: 'invalid-repository' });

    const nonPlain = await useCase.exportLegacyTrainState({
      repository: Object.create({ owner: 'fleet', repo: 'v2' }),
    } as unknown as ExportLegacyTrainStateRequest);
    expectRefusal(nonPlain, { outcome: 'refused', reason: 'invalid-repository' });

    expect(listPort.calls).toEqual([]);
  });

  it('refuses a token-shaped repository owner before reading the queue', async () => {
    const listPort = new FakeListMergeQueue({ entries: [], heads: [] });
    const useCase = makeUseCase(listPort);
    const tokenOwner = fakeSecretShape();

    // A `ghp_<token>` owner satisfies the segment pattern, so only the secret
    // scan stops it: the export must refuse instead of answering with a
    // misleadingly successful empty document, and the token never echoes.
    const result = await useCase.exportLegacyTrainState({
      repository: { owner: tokenOwner, repo: 'v2' },
    } as ExportLegacyTrainStateRequest);

    expectRefusal(result, { outcome: 'refused', reason: 'invalid-repository' }, [tokenOwner]);
    expect(listPort.calls).toEqual([]);
  });

  it('refuses a clock that does not yield a deadline', async () => {
    const listPort = new FakeListMergeQueue({ entries: [], heads: [] });
    const throwing = makeUseCase(listPort, () => {
      throw new Error('clock is broken');
    });
    expectRefusal(await throwing.exportLegacyTrainState(repositoryRequest), {
      outcome: 'refused',
      reason: 'invalid-deadline',
    });

    const unparseable = makeUseCase(new FakeListMergeQueue({ entries: [], heads: [] }), () => 'not-a-timestamp');
    expectRefusal(await unparseable.exportLegacyTrainState(repositoryRequest), {
      outcome: 'refused',
      reason: 'invalid-deadline',
    });
    expect(listPort.calls).toEqual([]);
  });

  it('refuses a list deadline rejection', async () => {
    const error = new Error('an expired deadline is never echoed');
    error.name = 'MergeQueueDeadlineError';
    const listPort = new FakeListMergeQueue(error);
    const result = await makeUseCase(listPort).exportLegacyTrainState(repositoryRequest);
    expectRefusal(result, { outcome: 'refused', reason: 'invalid-deadline' }, [
      'an expired deadline is never echoed',
    ]);
  });

  it('refuses a thrown list error without echoing it', async () => {
    const error = new Error('merge-queue.json unreadable at /state/merge-queue.json');
    error.name = 'StateFileUnreadableError';
    const listPort = new FakeListMergeQueue(error);
    const result = await makeUseCase(listPort).exportLegacyTrainState(repositoryRequest);
    expectRefusal(result, { outcome: 'refused', reason: 'queue-unreadable' }, [
      'merge-queue.json',
      '/state/merge-queue.json',
    ]);
  });

  it('refuses a missing list and a non-array entries field', async () => {
    const missingList = makeUseCase({} as ListMergeQueuePort);
    expectRefusal(await missingList.exportLegacyTrainState(repositoryRequest), {
      outcome: 'refused',
      reason: 'queue-unreadable',
    });

    const nullView = new FakeListMergeQueue(null as unknown as MergeQueueView);
    expectRefusal(await makeUseCase(nullView).exportLegacyTrainState(repositoryRequest), {
      outcome: 'refused',
      reason: 'queue-unreadable',
    });

    const badEntries = new FakeListMergeQueue({ entries: 'nope', heads: [] } as unknown as MergeQueueView);
    expectRefusal(await makeUseCase(badEntries).exportLegacyTrainState(repositoryRequest), {
      outcome: 'refused',
      reason: 'queue-unreadable',
    });
  });

  it('refuses a list longer than the cap without reading an element', async () => {
    const entries: unknown[] = new Array(10001).fill(undefined);
    Object.defineProperty(entries, 0, {
      get(): unknown {
        throw new Error('element was read');
      },
      enumerable: true,
      configurable: true,
    });
    const listPort = new FakeListMergeQueue({ entries, heads: [] } as unknown as MergeQueueView);
    const result = await makeUseCase(listPort).exportLegacyTrainState(repositoryRequest);
    expectRefusal(result, { outcome: 'refused', reason: 'queue-too-large' });
  });

  it('refuses a hole and a getter without calling the getter', async () => {
    const withHole: unknown[] = [entry(ulid(1), 42, HEAD_A, 'queued')];
    delete (withHole as Record<number, unknown>)[0];
    withHole[1] = entry(ulid(2), 7, HEAD_B, 'queued');
    const holeResult = await exportOf(withHole as MergeQueueEntryRecord[]);
    expectRefusal(holeResult, { outcome: 'refused', reason: 'malformed-entry', entryId: null });

    let getterRan = false;
    const getterEntry = {
      get state(): string {
        getterRan = true;
        return 'queued';
      },
      entryId: ulid(1),
      pullRequest: 42,
      headOid: HEAD_A,
      repository: { ...REPO },
    };
    const getterResult = await exportOf([getterEntry as unknown as MergeQueueEntryRecord]);
    expect(getterRan).toBe(false);
    expectRefusal(getterResult, { outcome: 'refused', reason: 'malformed-entry', entryId: ulid(1) });

    const nullEntry = await exportOf([null as unknown as MergeQueueEntryRecord]);
    expectRefusal(nullEntry, { outcome: 'refused', reason: 'malformed-entry', entryId: null });
  });

  it('refuses an unrenderable entry and names its id', async () => {
    const stringPullRequest = await exportOf([entry(ulid(1), '42' as unknown as number, HEAD_A, 'queued')]);
    expectRefusal(stringPullRequest, { outcome: 'refused', reason: 'unrenderable', entryId: ulid(1) });

    const badHead = await exportOf([entry(ulid(1), 42, 'abc', 'queued')]);
    expectRefusal(badHead, { outcome: 'refused', reason: 'unrenderable', entryId: ulid(1) }, ['abc']);

    const terminal = await exportOf([entry(ulid(1), 42, HEAD_A, 'merged')]);
    expectRefusal(terminal, { outcome: 'refused', reason: 'unrenderable', entryId: ulid(1) });

    const mismatchedRepository = await exportOf([
      entry(ulid(1), 42, HEAD_A, 'queued', { repository: { owner: 'other', repo: 'v2' } }),
    ]);
    expectRefusal(mismatchedRepository, { outcome: 'refused', reason: 'unrenderable', entryId: ulid(1) });
  });

  it('refuses a duplicate live identity and names both ids', async () => {
    const duplicate = await exportOf([
      entry(ulid(1), 42, HEAD_A, 'queued'),
      entry(ulid(2), 42, HEAD_A, 'updating'),
    ]);
    expectRefusal(duplicate, {
      outcome: 'refused',
      reason: 'duplicate-identity',
      entryIds: [ulid(1), ulid(2)],
    });

    const duplicateMissingId = await exportOf([
      entry(ulid(1), 42, HEAD_A, 'queued'),
      entry('', 42, HEAD_A, 'queued'),
    ]);
    expectRefusal(duplicateMissingId, { outcome: 'refused', reason: 'malformed-entry', entryId: null });
  });

  it('refuses a secret-shaped entry id and does not echo it', async () => {
    const secret = fakeSecretShape();
    const result = await exportOf([entry(secret, 42, HEAD_A, 'queued')]);
    expectRefusal(result, { outcome: 'refused', reason: 'secret-shaped', entryId: null }, [secret]);
  });

  it('export leaves a real queue unchanged', async () => {
    const queue = new MergeQueueRepositoryAdapter();
    const listMergeQueue = new ListMergeQueueUseCase({ queue });
    await queue.enqueueMergeEntry({
      repository: REPO,
      pullRequest: 42,
      headOid: HEAD_A,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: ulid(1),
      successorEntryId: ulid(2),
      enqueuedAtIso: new Date().toISOString(),
      deadlineIso: new Date(Date.now() + 60_000).toISOString(),
    });
    const useCase = makeUseCase(listMergeQueue, () => new Date().toISOString());

    const result = await useCase.exportLegacyTrainState(repositoryRequest);

    expect(result.outcome).toBe('exported');
    if (result.outcome === 'exported') {
      expect(result.queueDocument).toBe(`42 ${HEAD_A} main`);
      expect(result.parkedDocument).toBe('');
    }
    const stored = await queue.listMergeEntries({ repository: REPO, deadlineIso: new Date(Date.now() + 60_000).toISOString() });
    expect(stored.length).toBe(1);
    expect(stored[0].entryId).toBe(ulid(1));
    expect(stored[0].state).toBe('queued');
    expect(isMergeQueueEntryLive(stored[0])).toBe(true);
  });

  /** The stored v2 record shape of `merge-queue.json`, seeded directly on disk. */
  function v2Record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 2,
      entryId: '01JB0000000000000000000001',
      repository: { ...REPO },
      repoDigest: '0123456789ab',
      pullRequest: 42,
      headOid: HEAD_A,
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
      baseBranch: 'chain/example',
      ...overrides,
    };
  }

  it('exports chain-based queued and parked entries through a real merge queue without mixing them into main queue order', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-export-legacy-'));
    try {
      const digest = createHash('sha256').update('fleet/v2', 'utf8').digest('hex').slice(0, 12);
      const mainEntry = v2Record({
        entryId: ulid(11),
        repoDigest: digest,
        pullRequest: 42,
        headOid: HEAD_A,
        baseBranch: 'main',
        enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      });
      const chainParked = v2Record({
        entryId: ulid(12),
        repoDigest: digest,
        pullRequest: 9,
        headOid: HEAD_B,
        state: 'parked',
        reason: 'conflict',
        enqueuedAtIso: '2026-11-01T10:01:00.000Z',
      });
      const chainQueued = v2Record({
        entryId: ulid(13),
        repoDigest: digest,
        pullRequest: 7,
        headOid: '0123456789abcdef0123456789abcdef01234569',
        enqueuedAtIso: '2026-11-01T10:02:00.000Z',
      });
      await fs.writeFile(
        path.join(stateDir, 'merge-queue.json'),
        JSON.stringify([chainQueued, chainParked, mainEntry]),
      );
      const queue = new MergeQueueRepositoryAdapter({ stateDir, readOnly: true });
      const listMergeQueue = new ListMergeQueueUseCase({ queue });
      const useCase = makeUseCase(listMergeQueue, () => new Date().toISOString());

      const result = await useCase.exportLegacyTrainState(repositoryRequest);

      expect(result).toEqual({
        outcome: 'exported',
        queueDocument: `42 ${HEAD_A} main\n7 ${'0123456789abcdef0123456789abcdef01234569'} chain/example`,
        parkedDocument: `9 ${HEAD_B} chain/example`,
      });
      if (result.outcome === 'exported') {
        const parsed = parseLegacyTrainQueue(result.queueDocument);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(parsed.lines.map((line) => (line.ok ? line.entry.base : null))).toEqual([
            'main',
            'chain/example',
          ]);
        }
      }

      // A broken clock still refuses exactly as before: the export never
      // leaks `allBases` into a deadline refusal through the real adapter.
      const pastClock = makeUseCase(listMergeQueue, () => '2020-01-01T00:00:00.000Z');
      const refused = await pastClock.exportLegacyTrainState(repositoryRequest);
      expectRefusal(refused, { outcome: 'refused', reason: 'invalid-deadline' });
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('keeps default merge queue listing restricted to main while allBases appends chain entries partitioned by base', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-export-legacy-'));
    try {
      const digest = createHash('sha256').update('fleet/v2', 'utf8').digest('hex').slice(0, 12);
      const mainEntry = v2Record({
        entryId: ulid(11),
        repoDigest: digest,
        pullRequest: 42,
        headOid: HEAD_A,
        baseBranch: 'main',
        enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      });
      const chainB = v2Record({
        entryId: ulid(12),
        repoDigest: digest,
        pullRequest: 9,
        headOid: HEAD_B,
        baseBranch: 'chain/zeta',
        enqueuedAtIso: '2026-11-01T10:01:00.000Z',
      });
      const chainA = v2Record({
        entryId: ulid(13),
        repoDigest: digest,
        pullRequest: 7,
        headOid: '0123456789abcdef0123456789abcdef01234569',
        baseBranch: 'chain/alpha',
        enqueuedAtIso: '2026-11-01T10:02:00.000Z',
      });
      await fs.writeFile(
        path.join(stateDir, 'merge-queue.json'),
        JSON.stringify([chainB, mainEntry, chainA]),
      );
      const queue = new MergeQueueRepositoryAdapter({ stateDir, readOnly: true });
      const listMergeQueue = new ListMergeQueueUseCase({ queue });
      const deadlineIso = new Date(Date.now() + 60_000).toISOString();

      const mainOnly = await listMergeQueue.list({ repository: REPO, deadlineIso });
      expect(mainOnly.entries.map((entry) => entry.entryId)).toEqual([ulid(11)]);
      expect(mainOnly.heads).toEqual([
        { repository: REPO, headEntryId: ulid(11) },
      ]);

      const allBases = await listMergeQueue.list({ repository: REPO, deadlineIso, allBases: true });
      expect(allBases.entries.map((entry) => entry.entryId)).toEqual([
        ulid(11),
        ulid(13),
        ulid(12),
      ]);
      // The main head is unchanged: chain entries never claim it.
      expect(allBases.heads).toEqual([
        { repository: REPO, headEntryId: ulid(11) },
      ]);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
