import { types } from 'node:util';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type {
  ForgeMergeReadPort,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { buildMergeKey, head12Of } from '../../../domain/lane-run-keys.js';
import { markEntryMerging } from '../merge-pass/merging-state.js';
import { buildReadyEntry } from '../../../domain/merge-pass-transitions.js';

const OWNER = 'fleet';
const REPO = 'v2';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER_HEAD = 'fedcba9876543210fedcba9876543210fedcba98';
const NOW = '2026-11-01T12:00:00.000Z';

function freshDeadline(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

const haltClear: ConductorHaltState = { state: 'clear', record: null };

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: false,
    unattended: true,
    updateBranch: false,
    premergePosterLogin: 'premerge-bot',
    macosProcedure: null,
    veto: { mode: 'off' },
    ...overrides,
  } as MergeRepoPolicy;
}

function forgeReadFake(result: ReadForgeMergeResult): ForgeMergeReadPort & { calls: number } {
  const adapter = {
    calls: 0,
    async readForgeMerge(): Promise<ReadForgeMergeResult> {
      adapter.calls += 1;
      return result;
    },
    isConfigured(): boolean {
      return true;
    },
  };
  return adapter as ForgeMergeReadPort & { calls: number };
}

function verificationFake(): MergeVerificationPort {
  return {
    async readVerification() {
      return { outcome: 'unknown' as const, reasonCode: 'no-receipt' };
    },
    async runVerification(): Promise<never> {
      throw new Error('runVerification must never be called');
    },
  };
}

const haltFake: ConductorHaltPort = {
  async read(): Promise<ConductorHaltState> {
    return haltClear;
  },
  async set(): Promise<never> {
    throw new Error('not used');
  },
};

interface RealFixture {
  readonly stateDir: string;
  readonly queue: MergeQueueRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly entry: MergeQueueEntryRecord;
  readonly repoDigest: string;
  readonly freshDeadline: string;
}

async function makeMergingEntry(prefix: string): Promise<RealFixture> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  const queue = new MergeQueueRepositoryAdapter({ stateDir });
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const repoDigest = mergeQueueRepositoryDigest({ owner: OWNER, repo: REPO });
  const freshDeadline = new Date(Date.now() + 60_000).toISOString();
  const enqueued = await queue.enqueueMergeEntry({
    repository: { owner: OWNER, repo: REPO },
    pullRequest: 1,
    headOid: HEAD,
    tier: 0,
    enqueuedBy: 'conductor',
    runId: null,
    entryId: '01JB0000000000000000000001',
    successorEntryId: '01JB0000000000000000000000',
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    deadlineIso: freshDeadline,
  });
  expect(enqueued.outcome).toBe('created');
  if (enqueued.outcome !== 'created') {
    throw new Error('enqueue failed');
  }

  const ready = buildReadyEntry(enqueued.record, {
    verifiedHeadOid: HEAD,
    verifiedBy: 'contexts',
    policyRevision: 'rev-1',
    premergeReceiptHeadOid: null,
  });
  expect(ready.ok).toBe(true);
  if (!ready.ok) {
    throw new Error('ready build failed');
  }
  const readied = await queue.applyMergeTransition({
    entryId: enqueued.record.entryId,
    expectedRevision: enqueued.record.revision,
    next: ready.record,
    successor: null,
    deadlineIso: freshDeadline,
  });
  expect(readied.outcome).toBe('applied');
  if (readied.outcome !== 'applied') {
    throw new Error('ready transition failed');
  }

  const marked = await markEntryMerging({ queueWriter: queue }, readied.record, freshDeadline);
  expect(marked.outcome).toBe('marked');
  if (marked.outcome !== 'marked') {
    throw new Error('mark merging failed');
  }

  return { stateDir, queue, journal, entry: marked.entry, repoDigest, freshDeadline };
}

let intentSeq = 0;
async function appendMergeIntent(
  journal: LaneRunJournalAdapter,
  recordedAtIso: string,
  headOid = HEAD,
): Promise<void> {
  const head12 = head12Of(headOid);
  if (head12 === null) {
    throw new Error('bad head');
  }
  const built = buildMergeKey({
    repoDigest: mergeQueueRepositoryDigest({ owner: OWNER, repo: REPO }),
    pullRequest: 1,
    head12,
    action: 'merge-pr',
    attemptOrdinal: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('bad key');
  }
  intentSeq += 1;
  await journal.append({
    version: 1,
    entryId: `01JB00000000000000000000${String(intentSeq).padStart(2, '0')}`,
    kind: 'intent',
    key: built.key,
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
  } as LaneRunJournalEntryRecord);
}

let conductSeq = 0;
async function appendStoppedConduct(
  journal: LaneRunJournalAdapter,
  runId: string,
): Promise<void> {
  conductSeq += 1;
  await journal.append({
    version: 1,
    entryId: `01JC00000000000000000000${String(conductSeq).padStart(2, '0')}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'stopped',
  } as LaneRunJournalEntryRecord);
}

function makeUseCase(
  fixture: RealFixture,
  forgeResult: ReadForgeMergeResult,
  options: {
    policyOverrides?: Record<string, unknown>;
    halt?: Pick<ConductorHaltPort, 'read'>;
    queueWriter?: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>;
    journal?: Pick<LaneRunJournalPort, 'append' | 'listForKey' | 'listForKeyPrefix'> &
      Partial<Pick<LaneRunJournalPort, 'listForRun' | 'listAll'>>;
    nowIso?: string;
  } = {},
): { useCase: RunMergePassUseCase; request: RunMergePassRequest } {
  let ulid = 0;
  const useCase = new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue: fixture.queue,
    queueWriter: options.queueWriter ?? fixture.queue,
    forgeRead: forgeReadFake(forgeResult),
    verification: verificationFake(),
    journal: (options.journal ?? fixture.journal) as LaneRunJournalPort,
    halt: options.halt ?? haltFake,
    newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
    nowIso: () => options.nowIso ?? NOW,
  });
  return {
    useCase,
    request: {
      repository: { owner: OWNER, repo: REPO },
      repoDigest: fixture.repoDigest,
      projectId: 'proj-1',
      policy: makePolicy(options.policyOverrides),
      deadlineIso: freshDeadline(),
    },
  };
}

async function readStored(queue: MergeQueueRepositoryAdapter, _repoDigest: string): Promise<MergeQueueEntryRecord> {
  const entries = await queue.listMergeEntries({
    repository: { owner: OWNER, repo: REPO },
    deadlineIso: new Date(Date.now() + 60_000).toISOString(),
  });
  const found = entries.find((entry) => entry.entryId === '01JB0000000000000000000001');
  if (!found) {
    throw new Error('entry not found');
  }
  return found;
}

function mergedResult(headOid: string = HEAD): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: headOid,
    mergeState: 'clean',
    mergeCommitOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    mergedAtIso: '2026-11-01T11:55:00.000Z',
    contexts: [],
    unresolvedThreads: 0,
  };
}

function openResult(headOid: string = HEAD): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: headOid,
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
  };
}

function closedResult(headOid: string = HEAD): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'closed',
    liveHeadSha: headOid,
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
  };
}

describe('RunMergePassUseCase settling a merging entry', () => {
  it('records the merge of an entry that was being merged', async () => {
    const fixture = await makeMergingEntry('merge-settle-merged');
    let notifyCalls = 0;
    let ulid = 0;
    const useCase = new RunMergePassUseCase({
      isProxy: types.isProxy,
      queue: fixture.queue,
      queueWriter: fixture.queue,
      notifier: {
        async notifyMergeEvent() {
          notifyCalls += 1;
          return { outcome: 'notified' as const };
        },
      },
      forgeRead: forgeReadFake(mergedResult(HEAD)),
      verification: verificationFake(),
      journal: fixture.journal as unknown as LaneRunJournalPort,
      halt: haltFake,
      newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
      nowIso: () => NOW,
    });
    const result = await useCase.runMergePass({
      repository: { owner: OWNER, repo: REPO },
      repoDigest: fixture.repoDigest,
      projectId: 'proj-1',
      policy: makePolicy({ shadow: false }),
      deadlineIso: freshDeadline(),
    });

    expect(result.outcome).toBe('completed');
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('already-merged');

    const stored = await readStored(fixture.queue, fixture.repoDigest);
    expect(stored.state).toBe('merged');
    expect(stored.mergeCommitOid).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(notifyCalls).toBe(1);

    const second = await useCase.runMergePass({
      repository: { owner: OWNER, repo: REPO },
      repoDigest: fixture.repoDigest,
      projectId: 'proj-1',
      policy: makePolicy({ shadow: false }),
      deadlineIso: freshDeadline(),
    });
    // entry is merged now, so it is not live; no duplicate record
    expect(second.entries).toHaveLength(0);
    const after = await readStored(fixture.queue, fixture.repoDigest);
    expect(after.state).toBe('merged');
  });

  it('an entry leaves merging ten minutes after a merge that did not happen', async () => {
    // 9 minutes 59.999 seconds waits
    const waiting = await makeMergingEntry('merge-settle-wait');
    await appendMergeIntent(waiting.journal, '2026-11-01T11:50:00.001Z');
    const waitCase = makeUseCase(waiting, openResult(HEAD), { nowIso: NOW });
    const waitResult = await waitCase.useCase.runMergePass(waitCase.request);
    expect(waitResult.entries[0].decision).toBe('no-action');
    expect(waitResult.entries[0].reasonCode).toBe('merge-settling');
    const stillMerging = await readStored(waiting.queue, waiting.repoDigest);
    expect(stillMerging.state).toBe('merging');

    // exactly 10 minutes gives ready
    const settling = await makeMergingEntry('merge-settle-ten');
    await appendMergeIntent(settling.journal, '2026-11-01T11:50:00.000Z');
    const settleCase = makeUseCase(settling, openResult(HEAD), { nowIso: NOW });
    const settleResult = await settleCase.useCase.runMergePass(settleCase.request);
    expect(settleResult.entries[0].decision).toBe('recorded');
    expect(settleResult.entries[0].reasonCode).toBe('merge-settled');
    const ready = await readStored(settling.queue, settling.repoDigest);
    expect(ready.state).toBe('ready');
    expect(ready.reason).toBe(null);

    // no intent => ready
    const noIntent = await makeMergingEntry('merge-settle-nointent');
    const noIntentCase = makeUseCase(noIntent, openResult(HEAD), { nowIso: NOW });
    const noIntentResult = await noIntentCase.useCase.runMergePass(noIntentCase.request);
    expect(noIntentResult.entries[0].decision).toBe('recorded');
    expect(noIntentResult.entries[0].reasonCode).toBe('merge-settled');
    const noIntentStored = await readStored(noIntent.queue, noIntent.repoDigest);
    expect(noIntentStored.state).toBe('ready');

    // journal cannot be read while PR is open => wait
    const unreadable = await makeMergingEntry('merge-settle-unreadable');
    const badJournal = {
      append: unreadable.journal.append.bind(unreadable.journal),
      listForKey: async () => {
        throw new Error('journal read failed');
      },
      listForKeyPrefix: unreadable.journal.listForKeyPrefix.bind(unreadable.journal),
      listForRun: unreadable.journal.listForRun.bind(unreadable.journal),
      listAll: async () => {
        throw new Error('journal read failed');
      },
    };
    const unreadableCase = makeUseCase(unreadable, openResult(HEAD), { journal: badJournal, nowIso: NOW });
    const unreadableResult = await unreadableCase.useCase.runMergePass(unreadableCase.request);
    expect(unreadableResult.entries[0].decision).toBe('no-action');
    expect(unreadableResult.entries[0].reasonCode).toBe('merge-settling');
    const unreadableStored = await readStored(unreadable.queue, unreadable.repoDigest);
    expect(unreadableStored.state).toBe('merging');
  });

  it('never records a merge of another head', async () => {
    const cases: Array<{ name: string; result: ReadForgeMergeResult }> = [
      { name: 'merged-other-head', result: mergedResult(OTHER_HEAD) },
      { name: 'closed', result: closedResult(HEAD) },
    ];

    for (const row of cases) {
      const fixture = await makeMergingEntry(`merge-settle-${row.name}`);
      let notifyCalls = 0;
      let ulid = 0;
      const useCase = new RunMergePassUseCase({
        isProxy: types.isProxy,
        queue: fixture.queue,
        queueWriter: fixture.queue,
        notifier: {
          async notifyMergeEvent() {
            notifyCalls += 1;
            return { outcome: 'notified' as const };
          },
        },
        forgeRead: forgeReadFake(row.result),
        verification: verificationFake(),
        journal: fixture.journal as unknown as LaneRunJournalPort,
        halt: haltFake,
        newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
        nowIso: () => NOW,
      });
      const result = await useCase.runMergePass({
        repository: { owner: OWNER, repo: REPO },
        repoDigest: fixture.repoDigest,
        projectId: 'proj-1',
        policy: makePolicy({ shadow: false }),
        deadlineIso: freshDeadline(),
      });

      expect(result.outcome, row.name).toBe('completed');
      expect(result.entries[0].decision, row.name).toBe('recorded');
      expect(result.entries[0].reasonCode, row.name).toBe('merge-settled');
      const stored = await readStored(fixture.queue, fixture.repoDigest);
      expect(stored.state, row.name).toBe('ready');
      expect(stored.mergeCommitOid, row.name).toBe(null);
      expect(notifyCalls, row.name).toBe(0);
    }
  });

  it('an unread pull request keeps the entry in merging', async () => {
    // forge error
    const forgeError = await makeMergingEntry('merge-settle-forge-error');
    const forgeErrorCase = makeUseCase(forgeError, {
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'boom',
    });
    const forgeErrorResult = await forgeErrorCase.useCase.runMergePass(forgeErrorCase.request);
    expect(forgeErrorResult.entries[0].decision).toBe('no-action');
    expect(forgeErrorResult.entries[0].reasonCode).toBe('merge-settling');
    const forgeErrorStored = await readStored(forgeError.queue, forgeError.repoDigest);
    expect(forgeErrorStored.state).toBe('merging');

    // unknown PR (not found)
    const unknown = await makeMergingEntry('merge-settle-unknown');
    const unknownCase = makeUseCase(unknown, { outcome: 'not-found' });
    const unknownResult = await unknownCase.useCase.runMergePass(unknownCase.request);
    expect(unknownResult.entries[0].decision).toBe('no-action');
    expect(unknownResult.entries[0].reasonCode).toBe('merge-settling');
    const unknownStored = await readStored(unknown.queue, unknown.repoDigest);
    expect(unknownStored.state).toBe('merging');
  });

  it('asks again when the answer could not be written', async () => {
    const fixture = await makeMergingEntry('merge-settle-write-fail');
    await appendMergeIntent(fixture.journal, '2026-11-01T11:40:00.000Z');
    const failingWriter: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'> = {
      async applyMergeTransition() {
        return { outcome: 'refused', reason: 'revision-conflict' } as const;
      },
    };
    const { useCase, request } = makeUseCase(fixture, openResult(HEAD), {
      queueWriter: failingWriter,
      nowIso: NOW,
    });
    const result = await useCase.runMergePass(request);
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('persist-conflict');
    const stored = await readStored(fixture.queue, fixture.repoDigest);
    expect(stored.state).toBe('merging');

    // The same question is asked again once the write succeeds.
    const retry = makeUseCase(fixture, openResult(HEAD), { nowIso: NOW });
    const retryResult = await retry.useCase.runMergePass(retry.request);
    expect(retryResult.entries[0].decision).toBe('recorded');
    expect(retryResult.entries[0].reasonCode).toBe('merge-settled');
    const settled = await readStored(fixture.queue, fixture.repoDigest);
    expect(settled.state).toBe('ready');
  });

  it('settles a merging entry under every policy and run state', async () => {
    // rows: live, shadow, a stopped run, a run whose state cannot be read, an adopted entry.
    // All should settle (return-to-ready) when PR is open and no intent.
    const cases: Array<{
      name: string;
      policyOverrides: Record<string, unknown>;
      runId: string | null;
      enqueuedBy?: 'conductor' | 'adopt';
      stopped?: boolean;
      journal?: 'unreadable-run';
    }> = [
      { name: 'live', policyOverrides: { shadow: false }, runId: null },
      { name: 'shadow', policyOverrides: { shadow: true }, runId: null },
      {
        name: 'stopped-run',
        policyOverrides: { shadow: false },
        runId: 'run-01JB00000000000000000000AA',
        stopped: true,
      },
      {
        name: 'unreadable-run',
        policyOverrides: { shadow: false },
        runId: 'run-01JB00000000000000000000BB',
        journal: 'unreadable-run',
      },
      { name: 'adopted', policyOverrides: { shadow: false, landAdoption: 'live' }, runId: null, enqueuedBy: 'adopt' },
    ];

    for (const row of cases) {
      const fixture = await makeMergingEntry(`merge-settle-${row.name}`);
      let entryFixture = fixture;
      if (row.runId !== null || row.enqueuedBy === 'adopt') {
        // Create a fresh fixture with the row's run ownership / adoption shape.
        const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), `merge-settle-${row.name}-`));
        const queue = new MergeQueueRepositoryAdapter({ stateDir });
        const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
        const repoDigest = mergeQueueRepositoryDigest({ owner: OWNER, repo: REPO });
        const nextDeadline = new Date(Date.now() + 60_000).toISOString();
        const enqueued = await queue.enqueueMergeEntry({
          repository: { owner: OWNER, repo: REPO },
          pullRequest: 1,
          headOid: HEAD,
          tier: 0,
          enqueuedBy: row.enqueuedBy ?? 'conductor',
          runId: row.runId,
          entryId: '01JB0000000000000000000001',
          successorEntryId: '01JB0000000000000000000000',
          enqueuedAtIso: '2026-11-01T10:00:00.000Z',
          deadlineIso: nextDeadline,
        });
        expect(enqueued.outcome).toBe('created');
        if (enqueued.outcome !== 'created') throw new Error('enqueue failed');
        const ready = buildReadyEntry(enqueued.record, {
          verifiedHeadOid: HEAD,
          verifiedBy: 'contexts',
          policyRevision: 'rev-1',
          premergeReceiptHeadOid: null,
        });
        if (!ready.ok) throw new Error('ready failed');
        const readied = await queue.applyMergeTransition({
          entryId: enqueued.record.entryId,
          expectedRevision: enqueued.record.revision,
          next: ready.record,
          successor: null,
          deadlineIso: nextDeadline,
        });
        if (readied.outcome !== 'applied') throw new Error('ready transition failed');
        const marked = await markEntryMerging({ queueWriter: queue }, readied.record, nextDeadline);
        if (marked.outcome !== 'marked') throw new Error('mark failed');
        entryFixture = { stateDir, queue, journal, entry: marked.entry, repoDigest, freshDeadline: nextDeadline };
      }

      if (row.stopped === true && row.runId !== null) {
        await appendStoppedConduct(entryFixture.journal, row.runId);
      }

      let journalToUse:
        | LaneRunJournalAdapter
        | (Pick<LaneRunJournalPort, 'append' | 'listForKey' | 'listForKeyPrefix'> &
            Partial<Pick<LaneRunJournalPort, 'listForRun' | 'listAll'>>) = entryFixture.journal;
      if (row.journal === 'unreadable-run') {
        // run state unreadable => readRunState returns unknown in actOnEntry, but settleMergingEntry
        // should not read run state at all. Make listForRun throw to prove it.
        journalToUse = {
          append: entryFixture.journal.append.bind(entryFixture.journal),
          listForKey: entryFixture.journal.listForKey.bind(entryFixture.journal),
          listForKeyPrefix: entryFixture.journal.listForKeyPrefix.bind(entryFixture.journal),
          listForRun: async () => {
            throw new Error('run journal unreadable');
          },
          listAll: entryFixture.journal.listAll.bind(entryFixture.journal),
        };
      }

      const { useCase, request } = makeUseCase(entryFixture, openResult(HEAD), {
        policyOverrides: row.policyOverrides,
        journal: journalToUse,
        nowIso: NOW,
      });
      const result = await useCase.runMergePass(request);
      expect(result.entries[0].decision, row.name).toBe('recorded');
      expect(result.entries[0].reasonCode, row.name).toBe('merge-settled');
      const stored = await readStored(entryFixture.queue, entryFixture.repoDigest);
      expect(stored.state, row.name).toBe('ready');
    }
  });

  it('settles nothing while the pass is halted or has no writer', async () => {
    // halted
    const haltedFixture = await makeMergingEntry('merge-settle-halted');
    const haltedState: ConductorHaltState = {
      state: 'halted',
      record: {
        version: 1,
        halted: true,
        changedAtIso: '2026-11-01T11:00:00.000Z',
      },
    };
    const haltedCase = makeUseCase(haltedFixture, openResult(HEAD), {
      halt: { async read() { return haltedState; } },
      nowIso: NOW,
    });
    const haltedResult = await haltedCase.useCase.runMergePass(haltedCase.request);
    // halted: no settle, goes through actOnEntry which will see halted; but merging entry
    // is not normally processed by actOnEntry's decider the same way. The key assertion is
    // it was NOT settled.
    const haltedStored = await readStored(haltedFixture.queue, haltedFixture.repoDigest);
    expect(haltedStored.state).toBe('merging');
    // and the decision must not be merge-settled
    expect(haltedResult.entries[0].reasonCode).not.toBe('merge-settled');

    // no writer
    const noWriter = await makeMergingEntry('merge-settle-nowriter');
    let ulid = 0;
    const noWriterUseCase = new RunMergePassUseCase({
      isProxy: types.isProxy,
      queue: noWriter.queue,
      // no queueWriter
      forgeRead: forgeReadFake(openResult(HEAD)),
      verification: verificationFake(),
      journal: noWriter.journal as unknown as LaneRunJournalPort,
      halt: haltFake,
      newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
      nowIso: () => NOW,
    });
    const noWriterResult = await noWriterUseCase.runMergePass({
      repository: { owner: OWNER, repo: REPO },
      repoDigest: noWriter.repoDigest,
      projectId: 'proj-1',
      policy: makePolicy({ shadow: false }),
      deadlineIso: freshDeadline(),
    });
    expect(noWriterResult.entries[0].reasonCode).not.toBe('merge-settled');
    const noWriterStored = await readStored(noWriter.queue, noWriter.repoDigest);
    expect(noWriterStored.state).toBe('merging');
  });

  it('stops the pass when the read has no time left', async () => {
    const fixture = await makeMergingEntry('merge-settle-budget');
    const forge = forgeReadFake({ outcome: 'budget-exhausted' });
    let ulid = 0;
    const useCase = new RunMergePassUseCase({
      isProxy: types.isProxy,
      queue: fixture.queue,
      queueWriter: fixture.queue,
      forgeRead: forge,
      verification: verificationFake(),
      journal: fixture.journal as unknown as LaneRunJournalPort,
      halt: haltFake,
      newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
      nowIso: () => NOW,
    });
    const result = await useCase.runMergePass({
      repository: { owner: OWNER, repo: REPO },
      repoDigest: fixture.repoDigest,
      projectId: 'proj-1',
      policy: makePolicy({ shadow: false }),
      deadlineIso: freshDeadline(),
    });
    expect(result.outcome).toBe('budget-exhausted');
    expect(forge.calls).toBe(1);
    const stored = await readStored(fixture.queue, fixture.repoDigest);
    expect(stored.state).toBe('merging');
  });
});
