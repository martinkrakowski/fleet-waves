import { types } from 'node:util';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase, type RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { buildMergeKey, head12Of } from '../../../domain/lane-run-keys.js';
import { markEntryMerging } from '../merge-pass/merging-state.js';
import { buildReadyEntry } from '../../../domain/merge-pass-transitions.js';

const REPOSITORY = { owner: 'fleet', repo: 'v2' };
const DIGEST = mergeQueueRepositoryDigest(REPOSITORY);
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER_HEAD = 'fedcba9876543210fedcba9876543210fedcba98';
const MERGE_OID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MERGED_AT = '2026-11-01T11:55:00.000Z';
const NOW = '2026-11-01T12:00:00.000Z';
const freshDeadline = (): string => new Date(Date.now() + 60_000).toISOString();
type JournalDep = RunMergePassDependencies['journal'];
type MergeFields = { readonly mergeCommitOid: string | null; readonly mergedAtIso: string | null };

const notifier = { calls: 0, async notifyMergeEvent() { this.calls += 1; return { outcome: 'notified' as const }; } };
const policy = (overrides: Partial<MergeRepoPolicy> = {}): MergeRepoPolicy => ({
  policyRevision: 'rev-1', shadow: false, unattended: true, updateBranch: false,
  premergePosterLogin: 'premerge-bot', macosProcedure: null, veto: { mode: 'off' }, ...overrides,
});
const forgeOk = (prState: 'open' | 'merged' | 'closed', headOid = HEAD, merge?: MergeFields): ReadForgeMergeResult => ({
  outcome: 'ok', prState, liveHeadSha: headOid, mergeState: 'clean', ...(merge ?? {}), contexts: [], unresolvedThreads: 0,
});
const mergedForge = (overrides: Partial<MergeFields> = {}): ReadForgeMergeResult =>
  forgeOk('merged', HEAD, { mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT, ...overrides });
function journalWith(
  base: LaneRunJournalAdapter,
  overrides: Partial<Pick<JournalDep, 'listForKey' | 'listForKeyPrefix' | 'listForRun' | 'listAll'>> = {},
): JournalDep {
  return {
    append: base.append.bind(base),
    listForKey: overrides.listForKey ?? base.listForKey.bind(base),
    listForKeyPrefix: overrides.listForKeyPrefix ?? base.listForKeyPrefix.bind(base),
    listForRun: overrides.listForRun ?? base.listForRun.bind(base),
    listAll: overrides.listAll ?? base.listAll.bind(base),
  };
}

type Fixture = { readonly queue: MergeQueueRepositoryAdapter; readonly journal: LaneRunJournalAdapter };

async function makeMergingEntry(
  label: string,
  ownership: { runId?: string; enqueuedBy?: 'conductor' | 'adopt' } = {},
): Promise<Fixture> {
  const queue = new MergeQueueRepositoryAdapter({ stateDir: await fs.mkdtemp(path.join(os.tmpdir(), `${label}-`)) });
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const enqueued = await queue.enqueueMergeEntry({
    repository: REPOSITORY, pullRequest: 1, headOid: HEAD, tier: 0,
    enqueuedBy: ownership.enqueuedBy ?? 'conductor', runId: ownership.runId ?? null,
    entryId: '01JB0000000000000000000001', successorEntryId: '01JB0000000000000000000000',
    enqueuedAtIso: '2026-11-01T10:00:00.000Z', deadlineIso: freshDeadline(),
  });
  if (enqueued.outcome !== 'created') throw new Error('enqueue failed');
  const ready = buildReadyEntry(enqueued.record, {
    verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1', premergeReceiptHeadOid: null,
  });
  if (!ready.ok) throw new Error('ready failed');
  const written = await queue.applyMergeTransition({
    entryId: enqueued.record.entryId, expectedRevision: enqueued.record.revision,
    next: ready.record, successor: null, deadlineIso: freshDeadline(),
  });
  if (written.outcome !== 'applied') throw new Error('ready write failed');
  const marked = await markEntryMerging({ queueWriter: queue }, written.record, freshDeadline());
  if (marked.outcome !== 'marked') throw new Error('mark failed');
  return { queue, journal };
}

async function readStored(queue: MergeQueueRepositoryAdapter): Promise<MergeQueueEntryRecord> {
  const entries = await queue.listMergeEntries({ repository: REPOSITORY, deadlineIso: freshDeadline() });
  const found = entries.find((entry) => entry.entryId === '01JB0000000000000000000001');
  if (!found) throw new Error('entry not found');
  return found;
}

let intentSeq = 0;
async function appendMergeIntent(journal: LaneRunJournalAdapter, recordedAtIso: string): Promise<void> {
  const head12 = head12Of(HEAD);
  if (head12 === null) throw new Error('bad head');
  const mergeKey = buildMergeKey({
    repoDigest: DIGEST, pullRequest: 1, head12, action: 'merge-pr', attemptOrdinal: null, retry: null,
  });
  if (!mergeKey.ok) throw new Error('bad key');
  intentSeq += 1;
  await journal.append({
    version: 1, entryId: `01JB00000000000000000000${String(intentSeq).padStart(2, '0')}`,
    kind: 'intent', key: mergeKey.key, runId: null, recordedAtIso, mode: null,
    expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, detail: null,
    grantId: null, state: null,
  } satisfies LaneRunJournalEntryRecord);
}

type Options = {
  policy?: Partial<MergeRepoPolicy>;
  halt?: Pick<ConductorHaltPort, 'read'>;
  journal?: JournalDep;
  writer?: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'> | null;
};
function makeUseCase(fix: Fixture, result: ReadForgeMergeResult, options: Options = {}) {
  let ulid = 0;
  return {
    useCase: new RunMergePassUseCase({
      isProxy: types.isProxy, queue: fix.queue, notifier,
      queueWriter: options.writer === null ? undefined : options.writer ?? fix.queue,
      forgeRead: { async readForgeMerge(): Promise<ReadForgeMergeResult> { return result; }, isConfigured: () => true },
      verification: {
        async readVerification() { return { outcome: 'unknown' as const, reasonCode: 'no-receipt' }; },
        async runVerification(): Promise<never> { throw new Error('not used'); },
      },
      journal: options.journal ?? journalWith(fix.journal),
      halt: options.halt ?? { async read(): Promise<ConductorHaltState> { return { state: 'clear', record: null }; } },
      newUlid: () => `01JB${String(++ulid).padStart(22, '0').slice(-22)}`,
      nowIso: () => NOW,
    }),
    request: {
      repository: REPOSITORY, repoDigest: DIGEST, projectId: 'proj-1',
      policy: policy(options.policy), deadlineIso: freshDeadline(),
    },
  };
}
async function run(fix: Fixture, result: ReadForgeMergeResult, options: Options = {}) {
  const { useCase, request } = makeUseCase(fix, result, options);
  return (await useCase.runMergePass(request)).entries[0];
}

describe('RunMergePassUseCase settling a merging entry', () => {
  it('records the merge of an entry that was being merged', async () => {
    const fix = await makeMergingEntry('merge-settle-merged');
    notifier.calls = 0;
    const { useCase, request } = makeUseCase(fix, mergedForge());
    expect((await useCase.runMergePass(request)).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'already-merged' });
    expect(await readStored(fix.queue)).toMatchObject({ state: 'merged', mergeCommitOid: MERGE_OID });
    expect(notifier.calls).toBe(1);
    expect((await useCase.runMergePass(request)).entries).toHaveLength(0);
    expect((await readStored(fix.queue)).state).toBe('merged');
  });

  it('an entry leaves merging ten minutes after a merge that did not happen', async () => {
    const waiting = await makeMergingEntry('merge-settle-wait');
    await appendMergeIntent(waiting.journal, '2026-11-01T11:50:00.001Z');
    expect(await run(waiting, forgeOk('open'))).toMatchObject({ decision: 'no-action', reasonCode: 'merge-settling' });
    expect((await readStored(waiting.queue)).state).toBe('merging');

    for (const label of ['merge-settle-ten', 'merge-settle-nointent']) {
      const fix = await makeMergingEntry(label);
      if (label === 'merge-settle-ten') await appendMergeIntent(fix.journal, '2026-11-01T11:50:00.000Z');
      expect(await run(fix, forgeOk('open'))).toMatchObject({ decision: 'recorded', reasonCode: 'merge-settled' });
      expect(await readStored(fix.queue)).toMatchObject({ state: 'ready', reason: null });
    }

    const unreadable = await makeMergingEntry('merge-settle-unreadable');
    const fail = async () => { throw new Error('journal read failed'); };
    expect(await run(unreadable, forgeOk('open'), { journal: journalWith(unreadable.journal, { listForKey: fail, listAll: fail }) }))
      .toMatchObject({ decision: 'no-action', reasonCode: 'merge-settling' });
    expect((await readStored(unreadable.queue)).state).toBe('merging');
  });

  it('never records a merge of another head', async () => {
    notifier.calls = 0;
    for (const [label, result] of [
      ['merged-other-head', forgeOk('merged', OTHER_HEAD)],
      ['closed', forgeOk('closed', HEAD)],
    ] as const) {
      const fix = await makeMergingEntry(`merge-settle-${label}`);
      expect(await run(fix, result), label).toMatchObject({ decision: 'recorded', reasonCode: 'merge-settled' });
      expect(await readStored(fix.queue), label).toMatchObject({ state: 'ready', mergeCommitOid: null });
    }
    expect(notifier.calls).toBe(0);
  });

  it('an unread pull request keeps the entry in merging', async () => {
    for (const [label, result] of [
      ['forge-error', { outcome: 'unavailable', code: 'forge-error', reason: 'boom' }],
      ['unknown', { outcome: 'not-found' }],
    ] as const) {
      const fix = await makeMergingEntry(`merge-settle-${label}`);
      expect(await run(fix, result), label).toMatchObject({ decision: 'no-action', reasonCode: 'merge-settling' });
      expect((await readStored(fix.queue)).state, label).toBe('merging');
    }
  });

  it('reports unknown when a merged pull request has no merge oid or time', async () => {
    notifier.calls = 0;
    for (const [label, merge] of [
      ['missing-oid', { mergeCommitOid: null, mergedAtIso: MERGED_AT }],
      ['missing-time', { mergeCommitOid: MERGE_OID, mergedAtIso: null }],
    ] as const) {
      const fix = await makeMergingEntry(`merge-settle-${label}`);
      expect(await run(fix, mergedForge(merge)), label).toMatchObject({ decision: 'no-action', reasonCode: 'unknown' });
      expect(await readStored(fix.queue), label).toMatchObject({ state: 'merging', mergeCommitOid: null });
    }
    expect(notifier.calls).toBe(0);
  });

  it('asks again when the answer could not be written', async () => {
    const fix = await makeMergingEntry('merge-settle-write-fail');
    await appendMergeIntent(fix.journal, '2026-11-01T11:40:00.000Z');
    const failingWriter: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'> = {
      async applyMergeTransition() { return { outcome: 'refused', reason: 'revision-conflict' } as const; },
    };
    expect(await run(fix, forgeOk('open'), { writer: failingWriter }))
      .toMatchObject({ decision: 'no-action', reasonCode: 'persist-conflict' });
    expect((await readStored(fix.queue)).state).toBe('merging');
    expect(await run(fix, forgeOk('open'))).toMatchObject({ decision: 'recorded', reasonCode: 'merge-settled' });
    expect((await readStored(fix.queue)).state).toBe('ready');
  });

  it('settles a merging entry under every policy and run state', async () => {
    const rows = [
      { label: 'live', policy: {} },
      { label: 'shadow', policy: { shadow: true } },
      { label: 'stopped-run', runId: 'run-01JB00000000000000000000AA', stopped: true },
      { label: 'unreadable-run', runId: 'run-01JB00000000000000000000BB', unreadableRun: true },
      { label: 'adopted', policy: { landAdoption: 'live' as const }, enqueuedBy: 'adopt' as const },
    ];
    for (const row of rows) {
      const fix = await makeMergingEntry(`merge-settle-${row.label}`, { runId: row.runId, enqueuedBy: row.enqueuedBy });
      if ('stopped' in row && row.runId !== undefined) {
        await fix.journal.append({
          version: 1, entryId: '01JC0000000000000000000001', kind: 'conduct', key: null,
          runId: row.runId, recordedAtIso: NOW, mode: null, expectedRevision: null,
          mintedId: null, outcome: null, reasonCode: null, detail: null, grantId: null, state: 'stopped',
        } satisfies LaneRunJournalEntryRecord);
      }
      const journal = 'unreadableRun' in row
        ? journalWith(fix.journal, { listForRun: async () => { throw new Error('run journal unreadable'); } })
        : undefined;
      expect(await run(fix, forgeOk('open'), { policy: row.policy, journal }), row.label)
        .toMatchObject({ decision: 'recorded', reasonCode: 'merge-settled' });
      expect((await readStored(fix.queue)).state, row.label).toBe('ready');
    }
  });

  it('settles nothing while the pass is halted or has no writer', async () => {
    const haltedFix = await makeMergingEntry('merge-settle-halted');
    const haltedState: ConductorHaltState = {
      state: 'halted', record: { version: 1, halted: true, changedAtIso: '2026-11-01T11:00:00.000Z' },
    };
    expect((await run(haltedFix, forgeOk('open'), { halt: { async read() { return haltedState; } } })).reasonCode)
      .not.toBe('merge-settled');
    expect((await readStored(haltedFix.queue)).state).toBe('merging');

    const noWriterFix = await makeMergingEntry('merge-settle-nowriter');
    expect((await run(noWriterFix, forgeOk('open'), { writer: null })).reasonCode).not.toBe('merge-settled');
    expect((await readStored(noWriterFix.queue)).state).toBe('merging');
  });

  it('stops the pass when the read has no time left', async () => {
    const fix = await makeMergingEntry('merge-settle-budget');
    const { useCase, request } = makeUseCase(fix, { outcome: 'budget-exhausted' });
    expect((await useCase.runMergePass(request)).outcome).toBe('budget-exhausted');
    expect((await readStored(fix.queue)).state).toBe('merging');
  });
});
