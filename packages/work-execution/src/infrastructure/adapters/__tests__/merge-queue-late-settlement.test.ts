// A settlement can outlive the time its caller waits for it. These tests run
// the settlement over the real file store and show what a late write does.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from '../MergeQueueRepositoryAdapter.adapter.js';
import { withFileLock } from '../file-store.js';
import { SettleMergeQueueUseCase } from '../../../application/use-cases/SettleMergeQueueUseCase.use-case.js';
import type { SettleMergeQueueResult } from '../../../application/use-cases/SettleMergeQueueUseCase.use-case.js';
import type { ReadForgeMergeResult } from '../../../application/ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const NOW_MS = Date.parse('2026-11-01T12:00:00.000Z');
const DEADLINE_MS = NOW_MS + 5_000;
const REPOSITORY = { owner: 'fleet', repo: 'v2' };
const CLOSED: ReadForgeMergeResult = {
  outcome: 'ok',
  prState: 'closed',
  liveHeadSha: HEAD,
  mergeState: 'clean',
  contexts: [],
  unresolvedThreads: 0,
} as unknown as ReadForgeMergeResult;

const ROW: MergeQueueEntryRecord = {
  version: 1,
  entryId: '01JD' + '1'.padStart(22, '0'),
  repository: REPOSITORY,
  repoDigest: mergeQueueRepositoryDigest(REPOSITORY),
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
};

let stateDir: string;
let queueFile: string;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-late-settlement-'));
  queueFile = path.join(stateDir, 'merge-queue.json');
  await storeRow(ROW);
  // Only the clock is replaced: it moves when a test moves it, so host speed plays no part.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(stateDir, { recursive: true, force: true });
});

async function storeRow(row: MergeQueueEntryRecord): Promise<void> {
  await fs.writeFile(queueFile, JSON.stringify([row]), { mode: 0o600 });
}

async function storedRows(): Promise<unknown> {
  return JSON.parse(await fs.readFile(queueFile, 'utf8'));
}

/** Start a settlement; `writing` resolves once its transition passed the deadline check and is under way. */
function startSettlement(readForge: () => ReadForgeMergeResult = () => CLOSED): {
  readonly result: Promise<SettleMergeQueueResult>;
  readonly writing: Promise<void>;
} {
  const store = new MergeQueueRepositoryAdapter({ stateDir });
  let markWriting: () => void = () => undefined;
  const writing = new Promise<void>((resolve) => {
    markWriting = resolve;
  });
  const settlement = new SettleMergeQueueUseCase({
    queue: {
      listMergeEntries: (query) => store.listMergeEntries(query),
      applyMergeTransition: (command) => {
        const pending = store.applyMergeTransition(command);
        markWriting();
        return pending;
      },
    },
    forge: { readForgeMerge: async () => readForge() },
    nowIso: () => new Date().toISOString(),
    isProxy: types.isProxy,
  });
  const result = settlement.settleMergeQueue({
    repository: REPOSITORY,
    deadlineIso: new Date(DEADLINE_MS).toISOString(),
  });
  return { result, writing };
}

/** Watch the attempts to create the lock file; `more(n)` resolves at the n-th attempt from now. */
function watchLockTries(): { more(count: number): Promise<void> } {
  let left = 0;
  let reached: () => void = () => undefined;
  const open = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation((file, flags, mode) => {
    if (file === `${queueFile}.lock` && flags === 'wx' && left > 0) {
      left -= 1;
      if (left === 0) reached();
    }
    return open(file, flags, mode);
  });
  return {
    more: (count) =>
      new Promise<void>((resolve) => {
        left = count;
        reached = resolve;
      }),
  };
}

describe('merge queue settlement that ends late', () => {
  it('leaves a row alone that another writer moved while the settlement waited for the file lock', async () => {
    const moved: MergeQueueEntryRecord = { ...ROW, attempt: 1, revision: 2 };
    const { result } = await withFileLock(`${queueFile}.lock`, async () => {
      const started = startSettlement();
      await started.writing;
      vi.setSystemTime(DEADLINE_MS + 1_000);
      await storeRow(moved);
      return started;
    });
    expect(await result).toMatchObject({ outcome: 'completed', checked: 1, settledClosed: 0, writeConflicts: 1 });
    expect(await storedRows()).toStrictEqual([moved]);
  });

  it('settles a row that nobody moved while the settlement waited past its deadline for the file lock', async () => {
    const { result } = await withFileLock(`${queueFile}.lock`, async () => {
      const started = startSettlement();
      await started.writing;
      vi.setSystemTime(DEADLINE_MS + 1_000);
      return started;
    });
    expect(await result).toMatchObject({ settledClosed: 1, writeConflicts: 0 });
    expect(await storedRows()).toMatchObject([{ entryId: ROW.entryId, state: 'dropped', revision: 2 }]);
  });

  it('starts no transition when the forge answers after the deadline', async () => {
    const { result } = startSettlement(() => {
      vi.setSystemTime(DEADLINE_MS);
      return CLOSED;
    });
    expect(await result).toMatchObject({ checked: 1, settledClosed: 0, writeConflicts: 1 });
    expect(await storedRows()).toStrictEqual([ROW]);
  });

  it('gives up a transition once its file lock was taken for ten seconds, and not before', async () => {
    await withFileLock(`${queueFile}.lock`, async () => {
      const tries = watchLockTries();
      const { result, writing } = startSettlement();
      let ended = false;
      void result.then(() => {
        ended = true;
      });
      // The wait is measured from the clock's reading at the moment the transition started.
      await writing;
      vi.setSystemTime(NOW_MS + 9_999);
      // Of two further tries, the first has judged the elapsed time at this reading.
      await tries.more(2);
      expect(ended).toBe(false);
      vi.setSystemTime(NOW_MS + 10_000);
      expect(await result).toMatchObject({ checked: 1, settledClosed: 0, writeConflicts: 1 });
    });
    expect(await storedRows()).toStrictEqual([ROW]);
  });
});
