// The external-merge reconciliation: a live pass persists a forge-merged (or
// closed) pull request even for a backoff-parked entry, drains stale entries
// within the MAX_ENTRIES_PER_PASS window, and journals the shadow dry-run
// without ever mutating the queue under a shadow policy.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type {
  ForgeMergeReadPort,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort, MergeVerificationResult } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../../ports/out/KillallTrainPausePort.out-port.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { MergeNotificationPort } from '../../ports/out/MergeNotificationPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import {
  MERGE_QUEUE_ENTRY_VERSION,
} from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { decideMergeTransition } from '../../../domain/merge-pass-transitions.js';
import type { MergeTransitionDecision } from '../../../domain/merge-pass-transitions.js';
import { buildMergeKey, head12Of } from '../../../domain/lane-run-keys.js';

const OWNER = 'fleet';
const REPO = 'v2';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const MERGE_OID = 'fedcba9876543210fedcba9876543210fedcba98';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:10:00.000Z';
const NOT_BEFORE = '2026-11-01T12:05:00.000Z'; // in the future: a backoff park
const MERGED_AT = '2026-11-01T11:00:00.000Z';

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: nextEntryId(),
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

/** A backoff-parked entry: the classic stale-entry shape this lane reconciles. */
function makeParkedEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return makeEntry({ state: 'parked', reason: 'checks', notBeforeIso: NOT_BEFORE, ...overrides });
}

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: false,
    unattended: true,
    updateBranch: false,
    macosProcedure: null,
    veto: { mode: 'off' },
    ...overrides,
  } as MergeRepoPolicy;
}

function mergedForge(overrides: Partial<ReadForgeMergeResult> = {}): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    baseRef: 'main',
    mergedAtIso: MERGED_AT,
    mergeCommitOid: MERGE_OID,
    contexts: [],
    unresolvedThreads: 0,
    ...overrides,
  } as ReadForgeMergeResult;
}

function closedForge(): ReadForgeMergeResult {
  return mergedForge({ prState: 'closed', mergedAtIso: null, mergeCommitOid: null });
}

function openForge(): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    baseRef: 'main',
    contexts: [],
    unresolvedThreads: 0,
  };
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

function verificationFake(result: MergeVerificationResult = { outcome: 'unknown', reasonCode: 'no-receipt' }):
  MergeVerificationPort & { calls: number } {
  const adapter = {
    calls: 0,
    async readVerification(): Promise<MergeVerificationResult> {
      adapter.calls += 1;
      return result;
    },
    async runVerification(): Promise<MergeVerificationResult> {
      throw new Error('runVerification must never be called in the reconciliation');
    },
  };
  return adapter as MergeVerificationPort & { calls: number };
}

/**
 * A stateful queue fake whose compare-and-set is the REAL
 * `decideMergeTransition` over the live record set, so every write in these
 * tests passes the same revision/identity guards the adapter applies.
 */
function liveQueue(records: readonly MergeQueueEntryRecord[]): MergeQueueRepositoryPort & { records(): MergeQueueEntryRecord[]; writes: number } {
  let store: MergeQueueEntryRecord[] = [...records];
  const fake = {
    writes: 0,
    records(): MergeQueueEntryRecord[] {
      return store;
    },
    async listMergeEntries(): Promise<MergeQueueEntryRecord[]> {
      return [...store];
    },
    async enqueueMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async dropMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async retryMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async applyMergeTransition(command: Parameters<Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>['applyMergeTransition']>[0]): Promise<MergeTransitionDecision> {
      fake.writes += 1;
      const decision = decideMergeTransition(store, command);
      if (decision.outcome === 'applied') {
        store = [...decision.entries];
      }
      return decision;
    },
  };
  return fake as MergeQueueRepositoryPort & { records(): MergeQueueEntryRecord[]; writes: number };
}

function recordingNotifier(): { keys: string[]; adapter: Pick<MergeNotificationPort, 'notifyMergeEvent'> } {
  const spy = {
    keys: [] as string[],
    adapter: {
      async notifyMergeEvent(input: { event: string; id: string; key: string }) {
        spy.keys.push(input.key);
        return { outcome: 'notified' as const };
      },
    },
  };
  return spy;
}

const haltClear: ConductorHaltState = { state: 'clear', record: null };
const haltFake: ConductorHaltPort = {
  async read(): Promise<ConductorHaltState> {
    return haltClear;
  },
  async set(): Promise<never> {
    throw new Error('not used');
  },
};
const haltBlocked: ConductorHaltPort = {
  async read(): Promise<ConductorHaltState> {
    return { state: 'halted', record: {} } as unknown as ConductorHaltState;
  },
  async set(): Promise<never> {
    throw new Error('not used');
  },
};
const killallClear = {
  read: async () => ({ state: 'clear' }),
} as unknown as Pick<KillallHaltMarkerPort, 'read'>;
const pauseClear = {
  read: async () => ({ status: 'clear' }),
} as unknown as Pick<KillallTrainPausePort, 'read'>;

interface Fixture {
  readonly useCase: RunMergePassUseCase;
  readonly queue: ReturnType<typeof liveQueue>;
  readonly forgeRead: ForgeMergeReadPort & { calls: number };
  readonly journal: LaneRunJournalAdapter;
  readonly notifier: ReturnType<typeof recordingNotifier>;
  readonly request: RunMergePassRequest;
}

function makeFixture(
  records: readonly MergeQueueEntryRecord[],
  forgeResult: ReadForgeMergeResult,
  options: {
    policy?: Record<string, unknown>;
    notify?: boolean;
    halt?: Pick<ConductorHaltPort, 'read'>;
    killallHalt?: Pick<KillallHaltMarkerPort, 'read'>;
    killallTrainPause?: Pick<KillallTrainPausePort, 'read'>;
    nowIso?: () => string;
    deadlineIso?: string;
  } = {},
): Fixture {
  const journal = new LaneRunJournalAdapter();
  const queue = liveQueue(records);
  const forgeRead = forgeReadFake(forgeResult);
  const notifier = recordingNotifier();
  const useCase = new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue,
    queueWriter: queue,
    forgeRead,
    verification: verificationFake(),
    journal: journal as LaneRunJournalPort,
    halt: options.halt ?? haltFake,
    killallHalt: options.killallHalt ?? killallClear,
    killallTrainPause: options.killallTrainPause ?? pauseClear,
    notifier: options.notify === false ? undefined : notifier.adapter,
    newUlid: () => `01JB${String(nextEntryId()).slice(4)}`,
    nowIso: options.nowIso ?? (() => NOW),
  });
  return {
    useCase,
    queue,
    forgeRead,
    journal,
    notifier,
    request: {
      repository: { owner: OWNER, repo: REPO },
      repoDigest: DIGEST,
      projectId: 'proj-1',
      policy: makePolicy(options.policy),
      deadlineIso: options.deadlineIso ?? DEADLINE,
    },
  };
}

async function wouldAlreadyMergedListing(journal: LaneRunJournalAdapter, entry: MergeQueueEntryRecord) {
  const built = buildMergeKey({
    repoDigest: DIGEST,
    pullRequest: entry.pullRequest,
    head12: head12Of(entry.headOid) ?? '',
    action: 'would-already-merged',
    attemptOrdinal: null,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) return [];
  return journal.listForKey(built.key);
}

describe('external-merge reconciliation (live pass)', () => {
  it('moves a backoff-parked entry to merged when the forge reports the pull request merged', async () => {
    // On the old code this waited out `backoff`, then reported
    // `wait already-merged` -> `no-action already-merged` and never persisted
    // `merged`: the entry stayed parked forever.
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], mergedForge());
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(result.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'recorded', reasonCode: 'already-merged' });
    const stored = fixture.queue.records().find((record) => record.entryId === entry.entryId);
    expect(stored).toMatchObject({
      state: 'merged',
      mergeCommitOid: MERGE_OID,
      mergedAtIso: MERGED_AT,
      revision: 2,
      // No verification audit is invented for a forge merge.
      verifiedHeadOid: null,
      verifiedBy: null,
      policyRevision: null,
    });
    expect(fixture.notifier.keys).toEqual([`merged:${entry.entryId}`]);
  });

  it('moves a backoff-parked entry to dropped with reason closed when the pull request is closed unmerged', async () => {
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], closedForge());
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(result.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'recorded', reasonCode: 'closed' });
    expect(fixture.queue.records().find((record) => record.entryId === entry.entryId)).toMatchObject({
      state: 'dropped',
      reason: 'closed',
      revision: 2,
    });
    expect(fixture.notifier.keys).toEqual([`dropped:${entry.entryId}`]);
  });

  it('journals would-already-merged for a backoff-parked merged entry under a shadow policy and leaves the queue unwritten', async () => {
    // SH24a: shadow mode never mutates the queue; mergedAtIso is null so the
    // retro check is deterministically ineligible and only the
    // `would-already-merged` dry-run is written.
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], mergedForge({ mergedAtIso: null }), { policy: { shadow: true } });
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(result.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'journalled', reasonCode: 'would-already-merged' });
    expect(fixture.queue.writes).toBe(0);
    expect(fixture.queue.records().find((record) => record.entryId === entry.entryId)).toMatchObject({ state: 'parked', notBeforeIso: NOT_BEFORE });
    const listing = await wouldAlreadyMergedListing(fixture.journal, entry);
    expect(listing.some((record) => record.kind === 'result')).toBe(true);
  });

  it('leaves a merged entry untouched when the forge gives no merge commit oid', async () => {
    // Fail closed: without an observable 40-hex oid the entry stays live for
    // a later pass instead of recording a merge nobody can verify.
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], mergedForge({ mergeCommitOid: null }));
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(result.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'no-action', reasonCode: 'already-merged' });
    expect(fixture.queue.writes).toBe(0);
    expect(fixture.queue.records().find((record) => record.entryId === entry.entryId)).toMatchObject({ state: 'parked', notBeforeIso: NOT_BEFORE });
    expect(fixture.notifier.keys).toEqual([]);
  });

  it('writes nothing while the pass is halted or paused', async () => {
    for (const guards of [
      { halt: haltBlocked, killallTrainPause: pauseClear },
      { halt: haltFake, killallTrainPause: { read: async () => ({ status: 'paused' }) } as unknown as Pick<KillallTrainPausePort, 'read'> },
    ]) {
      const entry = makeParkedEntry();
      const fixture = makeFixture([entry], mergedForge(), guards);
      const result = await fixture.useCase.runMergePass(fixture.request);

      expect(result.outcome).toBe('completed');
      expect(result.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'no-action', reasonCode: 'halted' });
      expect(fixture.queue.writes).toBe(0);
      expect(fixture.notifier.keys).toEqual([]);
      expect(fixture.queue.records().find((record) => record.entryId === entry.entryId)).toMatchObject({ state: 'parked' });
    }
  });

  it('drains 193 stale entries in two passes', async () => {
    // On the old code every one of these parked entries waited out its
    // backoff and then never persisted `merged`: the queue never drained.
    const entries = Array.from({ length: 193 }, () => makeParkedEntry());
    const fixture = makeFixture(entries, mergedForge(), {
      // A long deadline: 193 entries x (forge read + notify + write) outbound
      // calls must fit inside one pass's budget guard.
      deadlineIso: '2026-11-01T23:00:00.000Z',
      // A different pass minute rotates the MAX_ENTRIES_PER_PASS window.
      nowIso: (() => {
        let tick = 0;
        return () => new Date(Date.parse(NOW) + (tick += 1_000)).toISOString();
      })(),
    });
    const first = await fixture.useCase.runMergePass(fixture.request);
    const second = await fixture.useCase.runMergePass(fixture.request);

    expect(first.outcome).toBe('completed');
    expect(second.outcome).toBe('completed');
    const stored = fixture.queue.records();
    expect(stored).toHaveLength(193);
    expect(stored.every((record) => record.state === 'merged' && record.mergeCommitOid === MERGE_OID && record.mergedAtIso === MERGED_AT)).toBe(true);
    expect(fixture.queue.writes).toBe(193);
    expect(first.entries).toHaveLength(100);
    expect(second.entries).toHaveLength(93);
    expect(fixture.notifier.keys).toHaveLength(193);
  });

  it('reports entry-failed and continues for a forge result with a throwing getter', async () => {
    const bad = makeParkedEntry();
    const good = makeParkedEntry();
    const hostile: ReadForgeMergeResult = mergedForge();
    Object.defineProperty(hostile, 'prState', { get() { throw new Error('boom'); } });
    const readForgeMerge = async (result: ReadForgeMergeResult) => Promise.resolve(result);
    let call = 0;
    const forgeRead = {
      calls: 0,
      async readForgeMerge(): Promise<ReadForgeMergeResult> {
        forgeRead.calls += 1;
        return readForgeMerge(call++ === 0 ? hostile : mergedForge());
      },
      isConfigured(): boolean {
        return true;
      },
    } as unknown as ForgeMergeReadPort & { calls: number };
    const fixture = makeFixture([bad, good], mergedForge());
    const useCase = new RunMergePassUseCase({
      isProxy: types.isProxy,
      queue: fixture.queue,
      queueWriter: fixture.queue,
      forgeRead,
      verification: verificationFake(),
      journal: fixture.journal as LaneRunJournalPort,
      halt: haltFake,
      killallHalt: killallClear,
      killallTrainPause: pauseClear,
      notifier: fixture.notifier.adapter,
      newUlid: () => `01JB${String(nextEntryId()).slice(4)}`,
      nowIso: () => NOW,
    });
    const result = await useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(result.entries[0]).toMatchObject({ entryId: bad.entryId, decision: 'no-action', reasonCode: 'entry-failed' });
    expect(result.entries[1]).toMatchObject({ entryId: good.entryId, decision: 'recorded' });
    expect(fixture.queue.records().find((record) => record.entryId === bad.entryId)).toMatchObject({ state: 'parked' });
    expect(fixture.queue.records().find((record) => record.entryId === good.entryId)).toMatchObject({ state: 'merged' });
  });

  it('leaves an entry live when the pull request is open', async () => {
    // Regression pin: an open PR is ordinary merge-pass work, never
    // reconciliation.
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], openForge());
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    const stored = fixture.queue.records().find((record) => record.entryId === entry.entryId);
    expect(stored?.state).not.toBe('merged');
    expect(stored?.state).not.toBe('dropped');
    expect(stored && stored.state !== 'parked' ? stored.notBeforeIso : NOT_BEFORE).toBe(NOT_BEFORE);
    expect(fixture.notifier.keys).toEqual([]);
  });

  it('leaves an entry live when the forge read is unavailable, not found or out of budget', async () => {
    // Regression pin: an unavailable, not-found or budget-exhausted forge
    // read never records a merge and never drops the entry.
    for (const result of [
      { outcome: 'unavailable', code: 'forge-error', reason: 'gh api graphql timed out' },
      { outcome: 'not-found' },
      { outcome: 'budget-exhausted' },
    ] as ReadForgeMergeResult[]) {
      const entry = makeParkedEntry();
      const fixture = makeFixture([entry], result);
      const pass = await fixture.useCase.runMergePass(fixture.request);

      const stored = fixture.queue.records().find((record) => record.entryId === entry.entryId);
      expect(stored).toMatchObject({ state: 'parked', notBeforeIso: NOT_BEFORE });
      if (result.outcome === 'budget-exhausted') {
        expect(pass.outcome).toBe('budget-exhausted');
      } else {
        expect(pass.entries[0]).toMatchObject({ entryId: entry.entryId, decision: 'no-action' });
      }
      expect(fixture.notifier.keys).toEqual([]);
    }
  });

  it('writes nothing on a second pass over an already reconciled entry', async () => {
    // Regression pin: the merged record is terminal, so the second pass
    // cannot notify or write again.
    const entry = makeParkedEntry();
    const fixture = makeFixture([entry], mergedForge());
    const first = await fixture.useCase.runMergePass(fixture.request);
    const writesAfterFirst = fixture.queue.writes;
    const keysAfterFirst = [...fixture.notifier.keys];
    expect(first.entries[0].decision).toBe('recorded');

    const second = await fixture.useCase.runMergePass(fixture.request);
    expect(second.outcome).toBe('completed');
    expect(fixture.queue.writes).toBe(writesAfterFirst);
    expect(fixture.notifier.keys).toEqual(keysAfterFirst);
    expect(fixture.queue.records().find((record) => record.entryId === entry.entryId)).toMatchObject({ state: 'merged', revision: 2 });
  });

  it('does not mutate the queue under a shadow policy', async () => {
    // Regression pin: shadow mode journals dry-runs and never writes, for
    // every reconciliation outcome including merged, closed and a
    // merged-but-unobservable oid.
    const parked = makeParkedEntry();
    const queued = makeEntry();
    const fixture = makeFixture([parked, queued], mergedForge(), { policy: { shadow: true } });
    const result = await fixture.useCase.runMergePass(fixture.request);

    expect(result.outcome).toBe('completed');
    expect(fixture.queue.writes).toBe(0);
    expect(fixture.queue.records()).toEqual([parked, queued]);
    expect(fixture.notifier.keys).toEqual([]);
  });
});
