/**
 * The merge pass's journal snapshot: the adapter's whole-journal read, and the
 * pass view that answers each lookup from it. Every decision must equal the
 * decision made with per-call journal reads.
 */

import { types } from 'node:util';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RunMergePassUseCase, type RunMergePassDependencies } from '../../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../../ports/in/RunMergePassPort.in-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../../../ports/out/ForgeMergeReadPort.out-port.js';
import type {
  MergeVerificationPort,
  MergeVerificationResult,
} from '../../../ports/out/MergeVerificationPort.out-port.js';
import type { ConductorHaltState } from '../../../../domain/conductor-halt.js';
import type { ConductorHaltPort } from '../../../ports/out/ConductorHaltPort.out-port.js';
import { LaneRunJournalAdapter, resetRunJournalReadCache } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import type { MergeRepoPolicy } from '../../../../domain/merge-queue-decider.js';
import { MERGE_PASS_SNAPSHOT_MAX_ROWS, scopeJournalForPass } from '../journal-snapshot.js';

type PassJournal = RunMergePassDependencies['journal'];
type JournalBase = Pick<LaneRunJournalAdapter, 'append' | 'listForKey' | 'listForKeyPrefix' | 'listForRun'>;

const OWNER = 'fleet';
const REPO = 'v2';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';
const NOW = '2026-11-01T12:00:00.000Z';
const FAR_DEADLINE = '2099-01-01T00:00:00.000Z';
const POSTER = 'premerge-bot';
const RUN_ID = 'run-01JB0000000000000000000000';
const STOP_RUN_ID = 'run-01JC0000000000000000000000';

function journalId(ordinal: number): string {
  return '01JA' + String(ordinal).padStart(22, '0');
}

function mergeKey(pullRequest: number, action: string): string {
  return `merge/${DIGEST}/${pullRequest}/${HEAD12}/${action}`;
}

function journalRow(
  overrides: Partial<LaneRunJournalEntryRecord> & Pick<LaneRunJournalEntryRecord, 'entryId' | 'kind'>,
): LaneRunJournalEntryRecord {
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    key: null,
    runId: null,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...overrides,
  };
}

function intentRow(entryId: string, key: string, runId: string | null = null): LaneRunJournalEntryRecord {
  return journalRow({ entryId, kind: 'intent', key, runId });
}

function resultRow(entryId: string, key: string, reasonCode: string, runId: string | null = null): LaneRunJournalEntryRecord {
  return journalRow({ entryId, kind: 'result', key, runId, outcome: 'dry-run', reasonCode });
}

function conductRow(entryId: string, runId: string, state: string): LaneRunJournalEntryRecord {
  return journalRow({ entryId, kind: 'conduct', runId, state: state as LaneRunJournalEntryRecord['state'] });
}

let entryIdCounter = 0;
function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: '01JB' + ordinal,
    repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST,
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
    tier: 0,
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

function makePolicy(): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: true,
    unattended: true,
    updateBranch: false,
    premergePosterLogin: POSTER,
    macosProcedure: null,
    veto: { mode: 'off' },
  } as MergeRepoPolicy;
}

function passRequest(updateBranch = false): RunMergePassRequest {
  return {
    repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST,
    projectId: 'proj-1',
    policy: { ...makePolicy(), updateBranch } as MergeRepoPolicy,
    deadlineIso: FAR_DEADLINE,
  };
}

function greenForgeResult(): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER },
  ];
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    mergedAtIso: null,
    contexts,
    unresolvedThreads: 0,
  };
}

function forgeReadFake(resultFor: (pullRequest: number) => ReadForgeMergeResult): ForgeMergeReadPort {
  return {
    async readForgeMerge(request) {
      return resultFor(request.pullRequestNumber);
    },
    isConfigured: () => true,
  };
}

const verification: MergeVerificationPort = {
  async readVerification(): Promise<MergeVerificationResult> {
    return { outcome: 'unknown', reasonCode: 'no-receipt' };
  },
  async runVerification(): Promise<MergeVerificationResult> {
    throw new Error('runVerification must never be called in DT9a');
  },
};

const haltClear: ConductorHaltState = { state: 'clear', record: null };
const haltFake: Pick<ConductorHaltPort, 'read'> = {
  async read(): Promise<ConductorHaltState> {
    return haltClear;
  },
};

interface JournalCalls {
  append: number;
  listAll: number;
  listForKey: number;
  listForKeyPrefix: number;
  listForRun: number;
}

interface JournalFake {
  readonly calls: JournalCalls;
  readonly journal: PassJournal;
}

/** Counts every read; `listAll` is present only when given, as an optional method is. */
function journalFake(base: JournalBase, listAll: (() => Promise<unknown>) | null): JournalFake {
  const calls: JournalCalls = { append: 0, listAll: 0, listForKey: 0, listForKeyPrefix: 0, listForRun: 0 };
  const journal = {
    append: async (entry: LaneRunJournalEntryRecord, fence?: Parameters<JournalBase['append']>[1]) => {
      calls.append += 1;
      return base.append(entry, fence);
    },
    listForKey: async (key: string) => {
      calls.listForKey += 1;
      return base.listForKey(key);
    },
    listForKeyPrefix: async (prefix: string) => {
      calls.listForKeyPrefix += 1;
      return base.listForKeyPrefix(prefix);
    },
    listForRun: async (runId: string) => {
      calls.listForRun += 1;
      return base.listForRun(runId);
    },
    ...(listAll === null
      ? {}
      : {
        listAll: async () => {
          calls.listAll += 1;
          return (await listAll()) as readonly LaneRunJournalEntryRecord[];
        },
      }),
  } as PassJournal;
  return { calls, journal };
}

function unreadableBase(): JournalBase {
  const boom = async (): Promise<never> => {
    throw new Error('journal unreadable');
  };
  return { append: boom, listForKey: boom, listForKeyPrefix: boom, listForRun: boom } as unknown as JournalBase;
}

function passUseCase(
  journal: PassJournal,
  records: readonly MergeQueueEntryRecord[],
  forgeFor: (pullRequest: number) => ReadForgeMergeResult = () => greenForgeResult(),
): RunMergePassUseCase {
  let ulid = 0;
  return new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue: { async listMergeEntries() { return records; } },
    forgeRead: forgeReadFake(forgeFor),
    verification,
    journal,
    halt: haltFake,
    newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
    nowIso: () => NOW,
  });
}

/** Seeds an open merge-pr intent, a would-already-merged key, a stopped run and an update-branch intent. */
async function seedShared(adapter: LaneRunJournalAdapter): Promise<void> {
  const rows = [
    intentRow(journalId(1), mergeKey(2, 'merge-pr')),
    intentRow(journalId(2), mergeKey(3, 'would-already-merged')),
    resultRow(journalId(3), mergeKey(3, 'would-already-merged'), 'would-already-merged'),
    conductRow(journalId(4), STOP_RUN_ID, 'stopped'),
    intentRow(journalId(5), mergeKey(5, 'update-branch')),
  ];
  for (const row of rows) {
    expect((await adapter.append(row)).outcome).toBe('appended');
  }
}

function seededRecords(): MergeQueueEntryRecord[] {
  return [
    makeEntry({ pullRequest: 1 }),
    makeEntry({ pullRequest: 2 }),
    makeEntry({ pullRequest: 3 }),
    makeEntry({ pullRequest: 4, runId: STOP_RUN_ID }),
    makeEntry({ pullRequest: 5 }),
    makeEntry({ pullRequest: 6 }),
  ];
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-snapshot-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('LaneRunJournalAdapter.listAll', () => {
  function sampleRows(): LaneRunJournalEntryRecord[] {
    return [
      intentRow(journalId(1), mergeKey(1, 'merge-pr')),
      resultRow(journalId(2), mergeKey(1, 'merge-pr'), 'would-merge'),
      intentRow(journalId(3), mergeKey(2, 'merge-pr')),
    ];
  }

  it('listAll returns every appended entry in append order as fresh copies', async () => {
    const adapter = new LaneRunJournalAdapter();
    for (const row of sampleRows()) {
      expect((await adapter.append(row)).outcome).toBe('appended');
    }
    const all = await adapter.listAll();
    expect(all.map((row) => row.entryId)).toEqual([journalId(1), journalId(2), journalId(3)]);
    const union = [
      ...(await adapter.listForKey(mergeKey(1, 'merge-pr'))),
      ...(await adapter.listForKey(mergeKey(2, 'merge-pr'))),
    ];
    expect(all).toEqual(union);
    (all[0] as { entryId: string }).entryId = 'mutated';
    expect((await adapter.listAll())[0].entryId).toBe(journalId(1));
  });

  it('listAll on a missing journal file returns an empty list', async () => {
    const adapter = new LaneRunJournalAdapter({ stateDir: await tempDir() });
    expect(await adapter.listAll()).toEqual([]);
  });

  it('listAll on an unreadable journal file rejects like listForKey', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'run-journal.json'), '{not json');
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, readOnly: true });
    const fromAll = await rejectionOf(adapter.listAll());
    const fromKey = await rejectionOf(adapter.listForKey(mergeKey(1, 'merge-pr')));
    expect(fromAll.message).toBe(fromKey.message);
  });

  it('listAll on an unknown schema version rejects like listForKey', async () => {
    const dir = await tempDir();
    const future = { ...intentRow(journalId(1), mergeKey(1, 'merge-pr')), schemaVersion: 2 };
    await fs.writeFile(path.join(dir, 'run-journal.json'), JSON.stringify([future]));
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, readOnly: true });
    const fromAll = await rejectionOf(adapter.listAll());
    const fromKey = await rejectionOf(adapter.listForKey(mergeKey(1, 'merge-pr')));
    expect(fromAll.message).toBe(fromKey.message);
  });

  it('listAll on a file-backed journal returns the same rows as the in-memory path', async () => {
    const fileBacked = new LaneRunJournalAdapter({ stateDir: await tempDir() });
    const memory = new LaneRunJournalAdapter();
    for (const row of sampleRows()) {
      expect((await fileBacked.append(row)).outcome).toBe('appended');
      expect((await memory.append(row)).outcome).toBe('appended');
    }
    expect(await fileBacked.listAll()).toEqual(await memory.listAll());
    expect(await fileBacked.listAll()).toHaveLength(sampleRows().length);
  });
});

describe('RunMergePassUseCase journal snapshot', () => {
  it('a merge pass over N queued entries reads the run journal once', async () => {
    const adapter = new LaneRunJournalAdapter();
    const fake = journalFake(adapter, () => adapter.listAll());
    const records = Array.from({ length: 12 }, (_, index) =>
      makeEntry({ pullRequest: index + 1, runId: index % 2 === 0 ? RUN_ID : null }));
    const result = await passUseCase(fake.journal, records).runMergePass(passRequest());
    expect(fake.calls.listAll).toBe(1);
    expect(fake.calls.listForKey).toBe(0);
    expect(fake.calls.listForKeyPrefix).toBe(0);
    expect(fake.calls.listForRun).toBe(records.filter((record) => record.runId !== null).length);
    expect(result.entries.some((entry) => entry.decision === 'journalled')).toBe(true);
  });

  it('every per-entry decision equals the decision made with per-call reads', async () => {
    const withSnapshot = new LaneRunJournalAdapter();
    const perCall = new LaneRunJournalAdapter();
    await seedShared(withSnapshot);
    await seedShared(perCall);
    const forgeFor = (pullRequest: number): ReadForgeMergeResult =>
      pullRequest === 2
        ? ({ ...greenForgeResult(), prState: 'merged', mergedAtIso: NOW } as ReadForgeMergeResult)
        : greenForgeResult();
    const snapshotFake = journalFake(withSnapshot, () => withSnapshot.listAll());
    const perCallFake = journalFake(perCall, null);
    const records = seededRecords();
    const snapshotResult = await passUseCase(snapshotFake.journal, records, forgeFor).runMergePass(passRequest());
    const perCallResult = await passUseCase(perCallFake.journal, records, forgeFor).runMergePass(passRequest());
    expect(snapshotResult).toEqual(perCallResult);
    const journalRows = await withSnapshot.listAll();
    expect(journalRows).toEqual(await perCall.listAll());
    expect(journalRows.map((row) => row.reasonCode)).toContain('shadow-intent-closed');
    expect(snapshotResult.entries.map((entry) => entry.reasonCode)).toContain('run-stopped');
    expect((await withSnapshot.listForKey(mergeKey(5, 'update-branch'))).map((row) => row.entryId)).toContain(journalId(5));
    expect(journalRows.filter((row) => row.key === mergeKey(3, 'would-already-merged')).length).toBeGreaterThan(0);
    expect(snapshotFake.calls.listAll).toBe(1);
    expect(snapshotFake.calls.listForKey).toBe(0);
    expect(snapshotFake.calls.listForKeyPrefix).toBe(0);
    const lookups = scopeJournalForPass(journalFake(withSnapshot, () => withSnapshot.listAll()).journal, types.isProxy);
    for (const key of [mergeKey(2, 'merge-pr'), mergeKey(3, 'would-already-merged'), mergeKey(5, 'update-branch')]) {
      expect(await lookups.listForKey(key)).toEqual(await withSnapshot.listForKey(key));
    }
    expect(await lookups.listForKeyPrefix?.(`merge/${DIGEST}/`)).toEqual(await withSnapshot.listForKeyPrefix(`merge/${DIGEST}/`));
  });

  it('recent update-branch intents change the decision identically with and without the snapshot', async () => {
    const HEADS = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40));
    const seedChurn = async (adapter: LaneRunJournalAdapter, intents: number): Promise<void> => {
      for (let index = 0; index < intents; index += 1) {
        const key = `merge/${DIGEST}/5/${HEADS[index].slice(0, 12)}/update-branch`;
        expect((await adapter.append(intentRow(journalId(10 + index), key))).outcome).toBe('appended');
      }
    };
    const behindForge = (): ReadForgeMergeResult => ({ ...greenForgeResult(), mergeState: 'behind' } as ReadForgeMergeResult);
    const records = HEADS.map((headOid) => makeEntry({ pullRequest: 5, headOid }));
    const decide = async (intents: number, snapshot: boolean) => {
      const adapter = new LaneRunJournalAdapter();
      await seedChurn(adapter, intents);
      const fake = journalFake(adapter, snapshot ? () => adapter.listAll() : null);
      const result = await passUseCase(fake.journal, records, behindForge).runMergePass(passRequest(true));
      return { result, fake };
    };
    const churnSnapshot = await decide(4, true);
    const churnPerCall = await decide(4, false);
    const quietSnapshot = await decide(0, true);
    expect(churnSnapshot.result).toEqual(churnPerCall.result);
    expect(churnSnapshot.result.entries[0]?.reasonCode).toBe('would-park');
    expect(quietSnapshot.result.entries[0]?.reasonCode).toBe('would-update-branch');
    expect(churnSnapshot.fake.calls.listAll).toBe(1);
    expect(churnSnapshot.fake.calls.listForKey).toBe(0);
  });

  it('an entry appended during the pass is seen by the later read that needs it', async () => {
    const adapter = new LaneRunJournalAdapter();
    const fake = journalFake(adapter, () => adapter.listAll());
    const scoped = scopeJournalForPass(fake.journal, types.isProxy);
    const key = mergeKey(9, 'merge-pr');
    expect(await scoped.listForKey(key)).toEqual([]);
    expect((await scoped.append(intentRow(journalId(1), key))).outcome).toBe('appended');
    expect((await scoped.append(resultRow(journalId(2), key, 'would-merge'))).outcome).toBe('appended');
    const seen = await scoped.listForKey(key);
    expect(seen.map((row) => row.entryId)).toEqual([journalId(1), journalId(2)]);
    expect(seen.map((row) => row.kind)).toEqual(['intent', 'result']);
    expect(fake.calls.listAll).toBe(1);
    expect(fake.calls.listForKey).toBe(0);
  });

  it('an unreadable journal fails the pass as before', async () => {
    const records = [
      makeEntry({ pullRequest: 1, runId: RUN_ID }),
      makeEntry({ pullRequest: 2 }),
      makeEntry({ pullRequest: 3 }),
    ];
    const snapshotFake = journalFake(unreadableBase(), () => Promise.reject(new Error('journal unreadable')));
    const perCallFake = journalFake(unreadableBase(), null);
    const withSnapshot = await passUseCase(snapshotFake.journal, records).runMergePass(passRequest());
    const perCall = await passUseCase(perCallFake.journal, records).runMergePass(passRequest());
    expect(withSnapshot).toEqual(perCall);
    const reasons = withSnapshot.entries.map((entry) => entry.reasonCode);
    expect(reasons.some((reason) => reason === 'run-state-unknown' || reason === 'entry-failed')).toBe(true);
    expect(snapshotFake.calls.listAll).toBe(1);
    expect(snapshotFake.calls.append).toBe(0);
  });

  it('a refused append sends the next read of that key to the journal itself', async () => {
    const adapter = new LaneRunJournalAdapter();
    const fake = journalFake(adapter, () => adapter.listAll());
    const scoped = scopeJournalForPass(fake.journal, types.isProxy);
    const key = mergeKey(7, 'merge-pr');
    expect(await scoped.listForKey(key)).toEqual([]);
    expect((await adapter.append(intentRow(journalId(1), key))).outcome).toBe('appended');
    expect(await scoped.append(intentRow(journalId(2), key))).toMatchObject({
      outcome: 'refused',
      reason: 'duplicate-key',
    });
    const seen = await scoped.listForKey(key);
    expect(seen.map((row) => row.entryId)).toEqual([journalId(1)]);
    expect(fake.calls.listAll).toBe(1);
    expect(fake.calls.listForKey).toBe(1);
  });

  it('a listAll answer that is not a clean array makes every lookup read the journal as before', async () => {
    const key = mergeKey(1, 'merge-pr');
    const row = intentRow(journalId(1), key);
    const holed: unknown[] = [];
    holed[1] = row;
    const oversized: unknown[] = [];
    oversized.length = MERGE_PASS_SNAPSHOT_MAX_ROWS + 1;
    const denseOversized = new Array<unknown>(MERGE_PASS_SNAPSHOT_MAX_ROWS + 1).fill(row);
    const cases: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['object', { length: 1, 0: row }],
      ['string', 'abc'],
      ['array with a hole', holed],
      ['sparse array over the bound', oversized],
      ['dense array over the bound', denseOversized],
    ];
    for (const [label, answer] of cases) {
      const adapter = new LaneRunJournalAdapter();
      expect((await adapter.append(row)).outcome).toBe('appended');
      const fake = journalFake(adapter, async () => answer);
      const scoped = scopeJournalForPass(fake.journal, types.isProxy);
      expect(await scoped.listForKey(key), label).toEqual(await adapter.listForKey(key));
      expect(fake.calls.listForKey, label).toBe(1);
    }
  });

  it('a row that cannot be read once makes every lookup read the journal as before', async () => {
    const key = mergeKey(1, 'merge-pr');
    const good = intentRow(journalId(1), key);
    const throwingGetter = Object.defineProperty({ ...good }, 'key', {
      get() {
        throw new Error('getter');
      },
      enumerable: true,
    });
    const cases: unknown[] = [
      throwingGetter,
      new Proxy({ ...good }, {}),
      { ...good, key: 7 },
      'row',
    ];
    const adapter = new LaneRunJournalAdapter();
    expect((await adapter.append(good)).outcome).toBe('appended');
    for (const answer of cases) {
      const fake = journalFake(adapter, async () => [answer]);
      const scoped = scopeJournalForPass(fake.journal, types.isProxy);
      expect(await scoped.listForKey(key)).toEqual(await adapter.listForKey(key));
      expect(fake.calls.listForKey).toBe(1);
    }
  });

  it('a journal without listAll or with a throwing listAll getter keeps today\'s per-call reads', async () => {
    const adapter = new LaneRunJournalAdapter();
    const base = journalFake(adapter, null);
    expect(scopeJournalForPass(base.journal, types.isProxy)).toBe(base.journal);

    const throwingGetter = { ...base.journal };
    Object.defineProperty(throwingGetter, 'listAll', {
      get() {
        throw new Error('getter');
      },
      enumerable: true,
    });
    expect(scopeJournalForPass(throwingGetter as PassJournal, types.isProxy)).toBe(throwingGetter);

    const protoRow = intentRow(journalId(5), mergeKey(5, 'merge-pr'));
    Object.defineProperty(protoRow, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const constructorRow = intentRow(journalId(6), 'constructor');
    const fake = journalFake(adapter, async () => [protoRow, constructorRow]);
    const scoped = scopeJournalForPass(fake.journal, types.isProxy);
    expect((await scoped.listForKey(mergeKey(5, 'merge-pr'))).map((row) => row.entryId)).toEqual([journalId(5)]);
    expect((await scoped.listForKey('constructor')).map((row) => row.entryId)).toEqual([journalId(6)]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('listForKey with a non-string key returns an empty list without a read', async () => {
    const adapter = new LaneRunJournalAdapter();
    const fake = journalFake(adapter, () => adapter.listAll());
    const scoped = scopeJournalForPass(fake.journal, types.isProxy);
    expect(await scoped.listForKey(7 as unknown as string)).toEqual([]);
    expect(await scoped.listForKey(undefined as unknown as string)).toEqual([]);
    expect(fake.calls.listAll).toBe(0);
    expect(fake.calls.listForKey).toBe(0);
  });
});

// STATUSCOST1b: no retained run-journal parse outlives a test that writes the file directly.
afterEach(() => {
  resetRunJournalReadCache();
});
