import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ForgeMergeReadPort, MergeContextSnapshot, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { buildMergeKey } from '../../../domain/lane-run-keys.js';

const OWNER = 'fleet';
const REPO = 'v2';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';
const OTHER_HEAD = 'fedcba987654fedcba987654fedcba9876543210';
const OTHER_HEAD12 = 'fedcba987654';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:10:00.000Z';
const PAST_DEADLINE = '2026-11-01T12:10:01.000Z';

let entrySeq = 0;
let journalSeq = 0;
const nextEntryId = (): string => { entrySeq += 1; return `01JB${String(entrySeq).padStart(22, '0').slice(-22)}`; };
const nextJournalId = (): string => { journalSeq += 1; return `01JC${String(journalSeq).padStart(22, '0').slice(-22)}`; };
const minutesAgo = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: nextEntryId(), repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST, pullRequest: 1, headOid: HEAD, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z', enqueuedBy: 'conductor', supersedes: null, runId: null, attemptId: null,
    workOrderId: null, tier: 0, verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null,
    veto: null, mergeCommitOid: null, mergedAtIso: null, revision: 1, ...overrides,
  } as MergeQueueEntryRecord;
}

function behindForge(): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: null },
  ];
  return { outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'behind', mergedAtIso: null, contexts, unresolvedThreads: 0 } as ReadForgeMergeResult;
}

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1', shadow: false, unattended: true, updateBranch: true,
    premergePosterLogin: null, macosProcedure: null, requiredContexts: ['gate', 'premerge'], veto: { mode: 'off' }, ...overrides,
  } as MergeRepoPolicy;
}

function makeRequest(policy: MergeRepoPolicy): RunMergePassRequest {
  return { repository: { owner: OWNER, repo: REPO }, repoDigest: DIGEST, projectId: 'proj-1', policy, deadlineIso: DEADLINE };
}

function queueWriterSpy(): { calls: number; adapter: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'> } {
  const spy = { calls: 0, adapter: { async applyMergeTransition(input: { next: MergeQueueEntryRecord }) {
    spy.calls += 1;
    return { outcome: 'applied' as const, entries: [input.next], record: input.next, successor: null };
  } } };
  return spy;
}

async function append(journal: LaneRunJournalAdapter, input: { kind: 'intent' | 'result'; key: string; recordedAtIso?: string; outcome?: LaneRunJournalOutcome | null; reasonCode?: string | null }): Promise<void> {
  const appended = await journal.append({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION, entryId: nextJournalId(), kind: input.kind, key: input.key, runId: null,
    recordedAtIso: input.recordedAtIso ?? NOW, mode: null, expectedRevision: null, mintedId: null,
    outcome: input.kind === 'result' ? (input.outcome ?? 'completed') : null,
    reasonCode: input.kind === 'result' ? (input.reasonCode ?? null) : null, detail: null, grantId: null, state: null,
  } as never);
  if (appended.outcome !== 'appended') throw new Error(`seed append failed: ${appended.reason}`);
}

function baseUpdateKey(head12 = HEAD12): string {
  const built = buildMergeKey({ repoDigest: DIGEST, pullRequest: 1, head12, action: 'update-branch', attemptOrdinal: null, retry: null });
  if (!built.ok) throw new Error(built.error);
  return built.key;
}

function retryUpdateKey(n: number, head12 = HEAD12): string {
  const built = buildMergeKey({ repoDigest: DIGEST, pullRequest: 1, head12, action: 'update-branch', attemptOrdinal: null, retry: n, retryProof: { postconditionAbsent: true, priorOutcome: 'not-started', priorReasonCode: null } });
  if (!built.ok) throw new Error(built.error);
  return built.key;
}

function mkUseCase(opts: { records: readonly MergeQueueEntryRecord[]; journal: LaneRunJournalPort; nowIso?: () => string; queueWriter?: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>; notifier?: { notifyMergeEvent(): Promise<{ outcome: 'notified' }> } }) {
  let ulid = 0;
  return new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue: { async listMergeEntries() { return opts.records; } } as unknown as MergeQueueRepositoryPort,
    queueWriter: opts.queueWriter,
    notifier: opts.notifier,
    forgeRead: { async readForgeMerge() { return behindForge(); }, isConfigured() { return true; } } as unknown as ForgeMergeReadPort,
    verification: { async readVerification() { return { outcome: 'unknown', reasonCode: 'no-receipt' }; }, async runVerification() { throw new Error('never'); } } as unknown as MergeVerificationPort,
    journal: opts.journal,
    halt: { async read() { return { state: 'clear', record: null }; }, async set() { throw new Error('not used'); } } as unknown as ConductorHaltPort,
    newUlid: () => `01JD${String(++ulid).padStart(22, '0').slice(-22)}`,
    nowIso: opts.nowIso ?? (() => NOW),
  });
}

describe('RunMergePassUseCase update activity', () => {
  it('waits while a finished update has not moved the head yet', async () => {
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const key = baseUpdateKey();
    await append(journal, { kind: 'intent', key, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key, outcome: 'completed', recordedAtIso: minutesAgo(1) });
    const entry = makeEntry();
    const result = await mkUseCase({ records: [entry], journal: journal as unknown as LaneRunJournalPort, queueWriter: queueWriterSpy().adapter }).runMergePass(makeRequest(makePolicy()));
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('updating');
    const entries = await journal.listForKey(key);
    expect(entries.filter((e) => e.kind === 'intent')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'result')).toHaveLength(1);
  });

  it('waits for an update with no known result, and decides again after the grace time', async () => {
    const journalA = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const key = baseUpdateKey();
    await append(journalA, { kind: 'intent', key, recordedAtIso: minutesAgo(2) });
    const waited = await mkUseCase({ records: [makeEntry()], journal: journalA as unknown as LaneRunJournalPort, queueWriter: queueWriterSpy().adapter }).runMergePass(makeRequest(makePolicy()));
    expect(waited.entries[0].decision).toBe('no-action');
    expect(waited.entries[0].reasonCode).toBe('updating');

    const journalB = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await append(journalB, { kind: 'intent', key, recordedAtIso: minutesAgo(10) });
    const decidedAgain = await mkUseCase({ records: [makeEntry()], journal: journalB as unknown as LaneRunJournalPort, queueWriter: queueWriterSpy().adapter }).runMergePass(makeRequest(makePolicy()));
    expect(decidedAgain.entries[0].decision).toBe('live-deferred');
    expect(decidedAgain.entries[0].reasonCode).toBe('update-branch');
  });

  it('a refused update is counted and not waited for', async () => {
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const ownKey = baseUpdateKey(HEAD12);
    await append(journal, { kind: 'intent', key: ownKey, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key: ownKey, outcome: 'refused', reasonCode: 'forge-error', recordedAtIso: minutesAgo(2) });
    const otherHead = OTHER_HEAD12;
    await append(journal, { kind: 'intent', key: baseUpdateKey(otherHead), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1, otherHead), recordedAtIso: minutesAgo(20) });
    const result = await mkUseCase({
      records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })],
      journal: journal as unknown as LaneRunJournalPort,
      queueWriter: queueWriterSpy().adapter,
      notifier: { notifyMergeEvent: async () => ({ outcome: 'notified' as const }) },
    }).runMergePass(makeRequest(makePolicy()));
    // Not waited for (would be 'updating'); counted (would be live-deferred at 2).
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('update-churn');
  });

  it('counts updates on retry keys for the hourly cap', async () => {
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await append(journal, { kind: 'intent', key: baseUpdateKey(), recordedAtIso: minutesAgo(40) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(2), recordedAtIso: minutesAgo(20) });
    const result = await mkUseCase({
      records: [makeEntry()],
      journal: journal as unknown as LaneRunJournalPort,
      queueWriter: queueWriterSpy().adapter,
      notifier: { notifyMergeEvent: async () => ({ outcome: 'notified' as const }) },
    }).runMergePass(makeRequest(makePolicy()));
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('update-churn');
  });

  it('a trial row only', async () => {
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const ownKey = baseUpdateKey(HEAD12);
    await append(journal, { kind: 'intent', key: ownKey, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key: ownKey, outcome: 'dry-run', reasonCode: 'would-update-branch', recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'intent', key: baseUpdateKey(OTHER_HEAD12), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1, OTHER_HEAD12), recordedAtIso: minutesAgo(20) });
    const result = await mkUseCase({
      records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })],
      journal: journal as unknown as LaneRunJournalPort,
      queueWriter: queueWriterSpy().adapter,
    }).runMergePass(makeRequest(makePolicy()));
    // Not waited for (would be 'updating'), not counted (would be 'update-churn' at 3).
    expect(result.entries[0].decision).toBe('live-deferred');
    expect(result.entries[0].reasonCode).toBe('update-branch');
  });

  it('reads no retry key under a shadow policy', async () => {
    const real = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const seenKeys: string[] = [];
    const journal: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async (key: string) => { seenKeys.push(key); return real.listForKey(key); } } as unknown as LaneRunJournalPort;
    const result = await mkUseCase({ records: [makeEntry()], journal }).runMergePass(makeRequest(makePolicy({ shadow: true })));
    expect(seenKeys.length).toBeGreaterThan(0);
    expect(seenKeys.every((key) => !/\/r\d+$/.test(key))).toBe(true);
    expect(result.entries[0].decision).toBe('journalled');
    expect(result.entries[0].reasonCode).toBe('would-update-branch');
  });

  it('does not update when the journal cannot be read', async () => {
    const real = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const journal: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async () => { throw new Error('journal unavailable'); } } as unknown as LaneRunJournalPort;
    const result = await mkUseCase({ records: [makeEntry()], journal, queueWriter: queueWriterSpy().adapter }).runMergePass(makeRequest(makePolicy()));
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('updates-unknown');
  });

  it('stops on a spent budget between two key reads', async () => {
    const real = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const entry = makeEntry();
    const other = makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() });
    await append(real, { kind: 'intent', key: baseUpdateKey(HEAD12), recordedAtIso: minutesAgo(30) });
    let now = NOW;
    let reads = 0;
    const journal: LaneRunJournalPort = {
      append: real.append.bind(real),
      listForKey: async (key: string) => {
        const entries = await real.listForKey(key);
        reads += 1;
        if (reads === 1) now = PAST_DEADLINE;
        return entries;
      },
    } as unknown as LaneRunJournalPort;
    const result = await mkUseCase({ records: [entry, other], journal, queueWriter: queueWriterSpy().adapter, nowIso: () => now }).runMergePass(makeRequest(makePolicy()));
    expect(result).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
    expect(reads).toBe(1);
  });
});
