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
import { LANE_RUN_JOURNAL_ENTRY_VERSION, type LaneRunJournalEntryRecord, type LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { MERGE_QUEUE_ENTRY_VERSION, type MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { buildMergeKey } from '../../../domain/lane-run-keys.js';

const OWNER = 'fleet', REPO = 'v2', DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567', HEAD12 = '0123456789ab';
const OTHER_HEAD = 'fedcba987654fedcba987654fedcba9876543210', OTHER_HEAD12 = 'fedcba987654';
const NOW = '2026-11-01T12:00:00.000Z', DEADLINE = '2026-11-01T12:10:00.000Z', PAST_DEADLINE = '2026-11-01T12:10:01.000Z';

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

function behindForge(overrides: Record<string, unknown> = {}): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [{ name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null }, { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: null }];
  return { outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'behind', mergedAtIso: null, contexts, unresolvedThreads: 0, ...overrides } as ReadForgeMergeResult;
}

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return { policyRevision: 'rev-1', shadow: false, unattended: true, updateBranch: true, premergePosterLogin: null,
    macosProcedure: null, requiredContexts: ['gate', 'premerge'], veto: { mode: 'off' }, ...overrides } as MergeRepoPolicy;
}

const makeRequest = (policy: MergeRepoPolicy): RunMergePassRequest => ({ repository: { owner: OWNER, repo: REPO }, repoDigest: DIGEST, projectId: 'proj-1', policy, deadlineIso: DEADLINE });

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
    outcome: input.kind === 'result' ? (input.outcome ?? 'completed') : null, detail: null, grantId: null, state: null, reasonCode: input.kind === 'result' ? (input.reasonCode ?? null) : null,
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

const newJournal = (): LaneRunJournalAdapter => new LaneRunJournalAdapter({ verifyFence: async () => null });
const notified = { notifyMergeEvent: async () => ({ outcome: 'notified' as const }) };

function mkUseCase(opts: { records: readonly MergeQueueEntryRecord[]; journal: LaneRunJournalPort; nowIso?: () => string; queueWriter?: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>; notifier?: { notifyMergeEvent(): Promise<{ outcome: 'notified' }> }; forge?: ReadForgeMergeResult }) {
  let ulid = 0;
  return new RunMergePassUseCase({
    isProxy: types.isProxy, queueWriter: opts.queueWriter, notifier: opts.notifier, journal: opts.journal,
    queue: { async listMergeEntries() { return opts.records; } } as unknown as MergeQueueRepositoryPort,
    forgeRead: { async readForgeMerge() { return opts.forge ?? behindForge(); }, isConfigured() { return true; } } as unknown as ForgeMergeReadPort,
    verification: { async readVerification() { return { outcome: 'unknown', reasonCode: 'no-receipt' }; }, async runVerification() { throw new Error('never'); } } as unknown as MergeVerificationPort,
    halt: { async read() { return { state: 'clear', record: null }; }, async set() { throw new Error('not used'); } } as unknown as ConductorHaltPort,
    newUlid: () => `01JD${String(++ulid).padStart(22, '0').slice(-22)}`,
    nowIso: opts.nowIso ?? (() => NOW),
  });
}

type RunOpts = { records: readonly MergeQueueEntryRecord[]; writer?: ReturnType<typeof queueWriterSpy>; nowIso?: () => string; notifier?: typeof notified; policy?: MergeRepoPolicy; forge?: ReadForgeMergeResult };
const runPass = (journal: LaneRunJournalPort, opts: RunOpts) => mkUseCase({ records: opts.records, journal, queueWriter: opts.writer?.adapter, notifier: opts.notifier, nowIso: opts.nowIso, forge: opts.forge })
  .runMergePass(makeRequest(opts.policy ?? makePolicy()));

describe('RunMergePassUseCase update activity', () => {
  it('waits while a finished update has not moved the head yet', async () => {
    const journal = newJournal();
    const key = baseUpdateKey();
    await append(journal, { kind: 'intent', key, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key, outcome: 'completed', recordedAtIso: minutesAgo(1) });
    const result = await runPass(journal as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy() });
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('updating');
    const entries = await journal.listForKey(key);
    expect(entries.filter((e) => e.kind === 'intent')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'result')).toHaveLength(1);
  });

  it('waits for an update with no known result, and decides again after the grace time', async () => {
    const journalA = newJournal();
    const key = baseUpdateKey();
    await append(journalA, { kind: 'intent', key, recordedAtIso: minutesAgo(2) });
    const waited = await runPass(journalA as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy() });
    expect(waited.entries[0].decision).toBe('no-action');
    expect(waited.entries[0].reasonCode).toBe('updating');

    const journalB = newJournal();
    await append(journalB, { kind: 'intent', key, recordedAtIso: minutesAgo(10) });
    const decidedAgain = await runPass(journalB as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy() });
    expect(decidedAgain.entries[0].decision).toBe('live-deferred');
    expect(decidedAgain.entries[0].reasonCode).toBe('update-branch');
  });

  it('waits for an update whose last result leaves the outcome open', async () => {
    const key = baseUpdateKey();
    for (const outcome of ['ambiguous', 'uncertain'] as const) {
      const real = newJournal();
      await append(real, { kind: 'intent', key, recordedAtIso: minutesAgo(2) });
      const [intent] = await real.listForKey(key);
      // The journal refuses `uncertain` on an update key today, so the stand-in gives the record back itself.
      const last = { ...intent, entryId: nextJournalId(), kind: 'result', outcome, recordedAtIso: minutesAgo(1) } as LaneRunJournalEntryRecord;
      expect((await real.append(last)).outcome).toBe(outcome === 'ambiguous' ? 'appended' : 'refused');
      const journal = { append: real.append.bind(real), listForKey: async (read: string) => (read === key ? [intent, last] : []) } as unknown as LaneRunJournalPort;
      const result = await runPass(journal, { records: [makeEntry()], writer: queueWriterSpy() });
      expect(result.entries[0], outcome).toMatchObject({ decision: 'no-action', reasonCode: 'updating' });
    }
  });

  it('a refused update is counted and not waited for', async () => {
    const journal = newJournal();
    const ownKey = baseUpdateKey(HEAD12);
    await append(journal, { kind: 'intent', key: ownKey, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key: ownKey, outcome: 'refused', reasonCode: 'forge-error', recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'intent', key: baseUpdateKey(OTHER_HEAD12), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1, OTHER_HEAD12), recordedAtIso: minutesAgo(20) });
    // Not waited for (would be 'updating'); counted (would be live-deferred at 2).
    const result = await runPass(journal as unknown as LaneRunJournalPort, {
      records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })], writer: queueWriterSpy(), notifier: notified,
    });
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('update-churn');
  });

  it('counts updates on retry keys for the hourly cap', async () => {
    const journal = newJournal();
    await append(journal, { kind: 'intent', key: baseUpdateKey(), recordedAtIso: minutesAgo(40) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(2), recordedAtIso: minutesAgo(20) });
    const result = await runPass(journal as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy(), notifier: notified });
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('update-churn');
  });

  it('counts a retry key that follows a gap in the chain', async () => {
    const journal = newJournal();
    // The own head: one refused update, counted and not waited for.
    await append(journal, { kind: 'intent', key: baseUpdateKey(HEAD12), recordedAtIso: minutesAgo(40) });
    await append(journal, { kind: 'result', key: baseUpdateKey(HEAD12), outcome: 'refused', reasonCode: 'forge-error', recordedAtIso: minutesAgo(40) });
    // The other head's chain: an intent on the base key and one on /r2, with
    // no entry at all on /r1.
    await append(journal, { kind: 'intent', key: baseUpdateKey(OTHER_HEAD12), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(2, OTHER_HEAD12), recordedAtIso: minutesAgo(20) });
    // Counted at 3 (would be live-deferred at 2).
    const result = await runPass(journal as unknown as LaneRunJournalPort, {
      records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })], writer: queueWriterSpy(), notifier: notified,
    });
    expect(result.entries[0].decision).toBe('recorded');
    expect(result.entries[0].reasonCode).toBe('update-churn');
  });

  it('waits for an in-flight update on a retry key that follows a gap in the chain', async () => {
    const journal = newJournal();
    // The own head's update in flight sits on /r2; /r1 holds no entry.
    await append(journal, { kind: 'intent', key: retryUpdateKey(2), recordedAtIso: minutesAgo(2) });
    const writer = queueWriterSpy();
    const result = await runPass(journal as unknown as LaneRunJournalPort, { records: [makeEntry()], writer, notifier: notified });
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('updating');
    expect(writer.calls).toBe(0);
  });

  it('takes the pending time from the newest key that holds an entry', async () => {
    const journal = newJournal();
    // The own head's base key holds an open intent, its newer key /r2 holds a
    // refused update: the newer key settles the head, so nothing is pending.
    await append(journal, { kind: 'intent', key: baseUpdateKey(), recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(2), recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key: retryUpdateKey(2), outcome: 'refused', reasonCode: 'forge-error', recordedAtIso: minutesAgo(2) });
    const result = await runPass(journal as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy(), notifier: notified });
    expect(result.entries[0].decision).toBe('live-deferred');
    expect(result.entries[0].reasonCode).toBe('update-branch');

    // The other way round: the base key is old and past the grace time, the newest key has a recent open intent.
    const openOnRetry = newJournal();
    await append(openOnRetry, { kind: 'intent', key: baseUpdateKey(), recordedAtIso: minutesAgo(40) });
    await append(openOnRetry, { kind: 'intent', key: retryUpdateKey(2), recordedAtIso: minutesAgo(2) });
    const waited = await runPass(openOnRetry as unknown as LaneRunJournalPort, { records: [makeEntry()], writer: queueWriterSpy(), notifier: notified });
    expect(waited.entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'updating' });
  });

  it('a trial update is neither counted nor waited for', async () => {
    const journal = newJournal();
    const ownKey = baseUpdateKey(HEAD12);
    await append(journal, { kind: 'intent', key: ownKey, recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'result', key: ownKey, outcome: 'dry-run', reasonCode: 'would-update-branch', recordedAtIso: minutesAgo(2) });
    await append(journal, { kind: 'intent', key: baseUpdateKey(OTHER_HEAD12), recordedAtIso: minutesAgo(30) });
    await append(journal, { kind: 'intent', key: retryUpdateKey(1, OTHER_HEAD12), recordedAtIso: minutesAgo(20) });
    // Not waited for (would be 'updating'), not counted (would be 'update-churn' at 3).
    const result = await runPass(journal as unknown as LaneRunJournalPort, {
      records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })], writer: queueWriterSpy(),
    });
    expect(result.entries[0].decision).toBe('live-deferred');
    expect(result.entries[0].reasonCode).toBe('update-branch');

    // Control: one real update more on the other head reaches the cap, so the two above were counted and the trial not.
    await append(journal, { kind: 'intent', key: retryUpdateKey(2, OTHER_HEAD12), recordedAtIso: minutesAgo(10) });
    const records = [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })];
    const capped = await runPass(journal as unknown as LaneRunJournalPort, { records, writer: queueWriterSpy(), notifier: notified });
    expect(capped.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'update-churn' });

    // Control: a real open update on the next key of the own head is waited for.
    await append(journal, { kind: 'intent', key: retryUpdateKey(1), recordedAtIso: minutesAgo(1) });
    const waited = await runPass(journal as unknown as LaneRunJournalPort, { records, writer: queueWriterSpy(), notifier: notified });
    expect(waited.entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'updating' });
  });

  it('reads no retry key under a shadow policy', async () => {
    const real = newJournal();
    const seenKeys: string[] = [];
    const journal: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async (key: string) => { seenKeys.push(key); return real.listForKey(key); } } as unknown as LaneRunJournalPort;
    const result = await runPass(journal, { records: [makeEntry()], policy: makePolicy({ shadow: true }) });
    expect(seenKeys.length).toBeGreaterThan(0);
    expect(seenKeys.every((key) => !/\/r\d+$/.test(key))).toBe(true);
    expect(result.entries[0].decision).toBe('journalled');
    expect(result.entries[0].reasonCode).toBe('would-update-branch');
  });

  it('does not update when the journal cannot be read', async () => {
    const real = newJournal();
    const journal: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async () => { throw new Error('journal unavailable'); } } as unknown as LaneRunJournalPort;
    const writer = queueWriterSpy();
    const result = await runPass(journal, { records: [makeEntry()], writer });
    expect(result.entries[0].decision).toBe('no-action');
    expect(result.entries[0].reasonCode).toBe('updates-unknown');
    expect(writer.calls).toBe(0);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['a required check failed on a conflicting head', { mergeState: 'dirty', contexts: [{ name: 'gate', state: 'FAILURE', isGreen: false, creatorLogin: null }, { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: null }] }, {}],
    ['a review thread is open on a conflicting head', { mergeState: 'dirty', unresolvedThreads: 1 }, {}],
    ['branch updates are switched off', {}, { updateBranch: false }],
  ])('takes no final decision while the journal cannot be read: %s', async (_name, forgeOverrides, policyOverrides) => {
    const real = newJournal();
    const opts = { records: [makeEntry()], notifier: notified, forge: behindForge(forgeOverrides), policy: makePolicy(policyOverrides) };
    const broken: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async () => { throw new Error('journal unavailable'); } } as unknown as LaneRunJournalPort;
    const writer = queueWriterSpy();
    const unread = await runPass(broken, { ...opts, writer });
    expect(unread.entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'updates-unknown' });
    expect(writer.calls).toBe(0);

    // Control: once the journal is read and nothing is pending, the same pull request is decided.
    const nextWriter = queueWriterSpy();
    const read = await runPass(real as unknown as LaneRunJournalPort, { ...opts, writer: nextWriter });
    expect(read.entries[0].decision).toBe('recorded');
    expect(nextWriter.calls).toBe(1);
  });

  it('follows a moved head also while the journal cannot be read', async () => {
    const real = newJournal();
    const broken: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async () => { throw new Error('journal unavailable'); } } as unknown as LaneRunJournalPort;
    const writer = queueWriterSpy();
    const result = await runPass(broken, { records: [makeEntry()], writer, notifier: notified, forge: behindForge({ liveHeadSha: OTHER_HEAD }) });
    expect(result.entries[0].decision).toBe('recorded');
    expect(writer.calls).toBe(1);
  });

  it('stops on a spent budget between two key reads', async () => {
    const real = newJournal();
    await append(real, { kind: 'intent', key: baseUpdateKey(HEAD12), recordedAtIso: minutesAgo(30) });
    let now = NOW;
    let reads = 0;
    const journal: LaneRunJournalPort = { append: real.append.bind(real), listForKey: async (key: string) => {
      const entries = await real.listForKey(key);
      reads += 1;
      if (reads === 1) now = PAST_DEADLINE;
      return entries;
    } } as unknown as LaneRunJournalPort;
    const result = await runPass(journal, { records: [makeEntry(), makeEntry({ headOid: OTHER_HEAD, entryId: nextEntryId() })], writer: queueWriterSpy(), nowIso: () => now });
    expect(result).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
    expect(reads).toBe(1);
  });
});
