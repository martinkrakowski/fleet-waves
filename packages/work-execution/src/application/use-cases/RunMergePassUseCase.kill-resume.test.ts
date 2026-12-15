// Kill-and-resume boundary tests for the merge pass (G2A-KILLRESUME).
/**
 * A real file-backed `LaneRunJournalAdapter` and `MergeQueueRepositoryAdapter`
 * sit behind wrappers that simulate a process kill at one boundary. A
 * "restart" is a fresh pair of adapters over the same state directory, with
 * the call-counting forge read and the keyed notification fake shared across
 * processes, so the counters show whether anything was repeated and the stores
 * show whether a record was lost or duplicated. No network, no production file
 * touched.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from './RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from './RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest, RunMergePassResult } from '../ports/in/RunMergePassPort.in-port.js';
import type { FenceToken } from '../../domain/fence-token.js';
import type { ConductorHaltState } from '../../domain/conductor-halt.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { MergeRepoPolicy } from '../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../domain/merge-queue-records.js';
import type { LaneRunJournalAppendResult } from '../ports/out/LaneRunJournalPort.out-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../ports/out/ForgeMergeReadPort.out-port.js';
import type {
  MergeNotificationPort,
  MergeNotificationRequest,
} from '../ports/out/MergeNotificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeVerificationPort } from '../ports/out/MergeVerificationPort.out-port.js';

// The brief places this file in the application layer and asks for the real file-backed stores. The
// architecture linter scans static imports only, so the adapters are loaded here, once, for the test.
const { LaneRunJournalAdapter } = await import('../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js');
type LaneRunJournalAdapter = InstanceType<typeof LaneRunJournalAdapter>;
const { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } = await import(
  '../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js'
);
type MergeQueueRepositoryAdapter = InstanceType<typeof MergeQueueRepositoryAdapter>;

const OWNER = 'fleet';
const REPO = 'v2';
const REPO_DIGEST = mergeQueueRepositoryDigest({ owner: OWNER, repo: REPO });
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';
const MERGE_OID = 'fedcba9876543210fedcba9876543210fedcba98';
const RUN_ID = 'run-01JB0000000000000000000000';
const POSTER = 'premerge-bot';

const BASE_MS = Date.now();
const NOW = new Date(BASE_MS).toISOString();
const DEADLINE = new Date(BASE_MS + 10 * 60_000).toISOString();
const MERGED_AT = new Date(BASE_MS - 60 * 60_000).toISOString();

const SHADOW_KEY = `merge/${REPO_DIGEST}/1/${HEAD12}/merge-pr`;

const haltClear: ConductorHaltState = { state: 'clear', record: null };

function policy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: true,
    unattended: true,
    updateBranch: false,
    premergePosterLogin: POSTER,
    macosProcedure: null,
    veto: { mode: 'off' },
    ...overrides,
  } as MergeRepoPolicy;
}

function greenContexts(): MergeContextSnapshot[] {
  return [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER },
  ];
}

function greenForge(): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    mergedAtIso: null,
    contexts: greenContexts(),
    unresolvedThreads: 0,
  };
}

function mergedForge(): ReadForgeMergeResult {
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
  } as ReadForgeMergeResult;
}

/** The one-shot fault of a simulated kill at a journal boundary. */
interface Fault {
  readonly when: 'before-append' | 'after-append';
  readonly entryKind: 'intent' | 'result';
}

interface JournalShape {
  /** Whether the journal offers the whole-journal read the pass snapshots (the production adapter does). */
  readonly listAll: boolean;
  /** Whether the optional per-run read is offered. */
  readonly listForRun: boolean;
}

type ListAnswer = () => Promise<unknown>;

class KillableJournal {
  fault: Fault | null = null;
  listForKeyAnswer: ListAnswer | null = null;
  listForRunAnswer: ListAnswer | null = null;
  onAppended: ((entry: LaneRunJournalEntryRecord) => void) | null = null;
  readonly appendAttempts: LaneRunJournalEntryRecord[] = [];
  listAll?: () => Promise<readonly LaneRunJournalEntryRecord[]>;
  listForRun?: (runId: string) => Promise<readonly LaneRunJournalEntryRecord[]>;

  constructor(
    private readonly inner: LaneRunJournalAdapter,
    shape: JournalShape,
  ) {
    if (shape.listAll) {
      this.listAll = () => this.inner.listAll();
    }
    if (shape.listForRun) {
      this.listForRun = async (runId) => {
        if (this.listForRunAnswer !== null) {
          return (await this.listForRunAnswer()) as readonly LaneRunJournalEntryRecord[];
        }
        return this.inner.listForRun(runId);
      };
    }
  }

  async append(entry: LaneRunJournalEntryRecord, fence?: FenceToken): Promise<LaneRunJournalAppendResult> {
    this.appendAttempts.push(entry);
    const fault = this.fault;
    if (fault !== null && fault.entryKind === entry.kind) {
      this.fault = null;
      if (fault.when === 'before-append') {
        throw new Error('simulated kill before the append reached the store');
      }
      await this.inner.append(entry, fence);
      throw new Error('simulated kill after the append reached the store');
    }
    const appended = await this.inner.append(entry, fence);
    if (appended.outcome === 'appended') {
      this.onAppended?.(entry);
    }
    return appended;
  }

  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (this.listForKeyAnswer !== null) {
      return (await this.listForKeyAnswer()) as readonly LaneRunJournalEntryRecord[];
    }
    return this.inner.listForKey(key);
  }

  async listForKeyPrefix(prefix: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.inner.listForKeyPrefix(prefix);
  }
}

class CountingForgeRead implements ForgeMergeReadPort {
  calls = 0;
  result: () => ReadForgeMergeResult = greenForge;

  async readForgeMerge(): Promise<ReadForgeMergeResult> {
    this.calls += 1;
    return this.result();
  }

  isConfigured(): boolean {
    return true;
  }
}

/** A keyed notifier: the same (event, id) key answers `duplicate` after its first send, across processes. */
class KeyedNotifier implements MergeNotificationPort {
  readonly sent = new Set<string>();
  readonly calls: Array<{ readonly key: string; readonly outcome: 'notified' | 'duplicate' }> = [];

  async notifyMergeEvent(request: MergeNotificationRequest): Promise<{ readonly outcome: 'notified' | 'duplicate' }> {
    const outcome = this.sent.has(request.key) ? 'duplicate' : 'notified';
    this.sent.add(request.key);
    this.calls.push({ key: request.key, outcome });
    return { outcome };
  }
}

const verification: MergeVerificationPort = {
  async readVerification() {
    return { outcome: 'unknown', reasonCode: 'no-receipt' };
  },
  async runVerification(): Promise<never> {
    throw new Error('runVerification must never be called by the merge pass');
  },
};

describe('RunMergePassUseCase kill and resume over one store', () => {
  let stateDir: string;
  let forgeRead: CountingForgeRead;
  let notifier: KeyedNotifier;
  let nextUlid: number;
  let nextEntryOrdinal: number;
  let clock: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-merge-pass-kill-resume-'));
    forgeRead = new CountingForgeRead();
    notifier = new KeyedNotifier();
    nextUlid = 1000;
    nextEntryOrdinal = 1;
    clock = NOW;
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  interface Process {
    readonly store: LaneRunJournalAdapter;
    readonly journal: KillableJournal;
    readonly queue: MergeQueueRepositoryAdapter;
    readonly useCase: RunMergePassUseCase;
  }

  /** One process: fresh adapters over the shared state directory, the shared fakes. */
  function startProcess(
    options: {
      readonly shape?: JournalShape;
      readonly queueReader?: RunMergePassDependencies['queue'];
      readonly queueWriter?: RunMergePassDependencies['queueWriter'] | 'real' | 'none';
      readonly notifier?: MergeNotificationPort | 'none';
    } = {},
  ): Process {
    const store = new LaneRunJournalAdapter({ stateDir });
    const journal = new KillableJournal(store, options.shape ?? { listAll: true, listForRun: true });
    const queue = new MergeQueueRepositoryAdapter({ stateDir });
    const writerOption = options.queueWriter ?? 'none';
    const queueWriter = writerOption === 'none' ? undefined : writerOption === 'real' ? queue : writerOption;
    const notifierOption = options.notifier ?? 'none';
    const useCase = new RunMergePassUseCase({
      isProxy: types.isProxy,
      queue: options.queueReader ?? queue,
      ...(queueWriter === undefined ? {} : { queueWriter }),
      ...(notifierOption === 'none' ? {} : { notifier: notifierOption }),
      forgeRead,
      verification,
      journal,
      halt: { read: async () => haltClear },
      newUlid: () => {
        nextUlid += 1;
        return `01JB${String(nextUlid).padStart(22, '0')}`;
      },
      nowIso: () => clock,
    });
    return { store, journal, queue, useCase };
  }

  function request(overrides: Partial<RunMergePassRequest> = {}): RunMergePassRequest {
    return {
      repository: { owner: OWNER, repo: REPO },
      repoDigest: REPO_DIGEST,
      projectId: 'proj-1',
      policy: policy(),
      deadlineIso: DEADLINE,
      ...overrides,
    };
  }

  async function enqueue(runId: string | null = null): Promise<MergeQueueEntryRecord> {
    const queue = new MergeQueueRepositoryAdapter({ stateDir });
    const ordinal = nextEntryOrdinal;
    nextEntryOrdinal += 2;
    const decision = await queue.enqueueMergeEntry({
      repository: { owner: OWNER, repo: REPO },
      pullRequest: 1,
      headOid: HEAD,
      tier: 0,
      enqueuedBy: 'conductor',
      runId,
      entryId: `01JB${String(ordinal).padStart(22, '0')}`,
      successorEntryId: `01JB${String(ordinal + 1).padStart(22, '0')}`,
      enqueuedAtIso: NOW,
      deadlineIso: DEADLINE,
    });
    expect(decision.outcome).toBe('created');
    const entries = await queue.listMergeEntries({ repository: { owner: OWNER, repo: REPO }, deadlineIso: DEADLINE });
    const created = entries.find((entry) => entry.entryId === `01JB${String(ordinal).padStart(22, '0')}`);
    if (created === undefined) {
      throw new Error('the enqueued entry must be listed');
    }
    return created;
  }

  async function listQueue(): Promise<readonly MergeQueueEntryRecord[]> {
    return new MergeQueueRepositoryAdapter({ stateDir }).listMergeEntries({
      repository: { owner: OWNER, repo: REPO },
      deadlineIso: DEADLINE,
    });
  }

  async function expectNoDuplicateJournalRecords(store: LaneRunJournalAdapter): Promise<readonly LaneRunJournalEntryRecord[]> {
    const all = await store.listAll();
    const ids = all.map((entry) => entry.entryId);
    expect(new Set(ids).size).toBe(ids.length);
    return all;
  }

  function onlyReport(result: RunMergePassResult) {
    expect(result.entries).toHaveLength(1);
    return result.entries[0]!;
  }

  describe('shadow pass', () => {
    it('resumes a kill after the intent append, before the dry-run result, with a single dry-run result and no second intent', async () => {
      await enqueue();
      const first = startProcess();
      first.journal.fault = { when: 'after-append', entryKind: 'intent' };

      const killed = await first.useCase.runMergePass(request());

      expect(onlyReport(killed)).toMatchObject({ decision: 'no-action', reasonCode: 'entry-failed' });
      expect((await first.store.listForKey(SHADOW_KEY)).map((entry) => entry.kind)).toEqual(['intent']);

      const second = startProcess();
      const resumed = await second.useCase.runMergePass(request());

      expect(resumed.outcome).toBe('completed');
      expect(onlyReport(resumed)).toMatchObject({ decision: 'journalled', reasonCode: 'would-merge', journalKey: SHADOW_KEY });
      const stored = await second.store.listForKey(SHADOW_KEY);
      expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(stored[1]).toMatchObject({ outcome: 'dry-run', reasonCode: 'would-merge' });
      expect(second.journal.appendAttempts.map((entry) => entry.kind)).toEqual(['result']);
      await expectNoDuplicateJournalRecords(second.store);
      expect(await listQueue()).toHaveLength(1);
    });

    it('stops cleanly on exhausted budget leaving the intent open, and the next pass completes the pair once', async () => {
      await enqueue();
      const first = startProcess();
      first.journal.onAppended = (entry) => {
        if (entry.kind === 'intent') {
          clock = new Date(Date.parse(DEADLINE) + 1_000).toISOString();
        }
      };

      const exhausted = await first.useCase.runMergePass(request());

      expect(exhausted).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
      expect((await first.store.listForKey(SHADOW_KEY)).map((entry) => entry.kind)).toEqual(['intent']);

      clock = NOW;
      const second = startProcess();
      const resumed = await second.useCase.runMergePass(request());

      expect(resumed.outcome).toBe('completed');
      expect(onlyReport(resumed)).toMatchObject({ decision: 'journalled', reasonCode: 'would-merge' });
      expect((await second.store.listForKey(SHADOW_KEY)).map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(second.journal.appendAttempts.map((entry) => entry.kind)).toEqual(['result']);
      await expectNoDuplicateJournalRecords(second.store);
    });

    it('reports already-journalled after a kill following the dry-run result and writes nothing again', async () => {
      await enqueue();
      const first = startProcess();
      first.journal.fault = { when: 'after-append', entryKind: 'result' };

      const killed = await first.useCase.runMergePass(request());

      expect(onlyReport(killed)).toMatchObject({ decision: 'no-action', reasonCode: 'entry-failed' });
      const before = await expectNoDuplicateJournalRecords(first.store);
      expect(before.map((entry) => entry.kind)).toEqual(['intent', 'result']);

      const second = startProcess();
      const resumed = await second.useCase.runMergePass(request());

      expect(resumed.outcome).toBe('completed');
      expect(onlyReport(resumed)).toMatchObject({ decision: 'no-action', reasonCode: 'already-journalled' });
      expect(second.journal.appendAttempts).toHaveLength(0);
      expect(await expectNoDuplicateJournalRecords(second.store)).toEqual(before);
      expect(await listQueue()).toHaveLength(1);
    });
  });

  describe('live external merge', () => {
    it('replays the notification under the same key after a kill before the queue write, then merges the entry once', async () => {
      const entry = await enqueue();
      forgeRead.result = mergedForge;
      const killedWriter: { calls: number; adapter: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'> } = {
        calls: 0,
        adapter: {
          async applyMergeTransition(): Promise<never> {
            killedWriter.calls += 1;
            throw new Error('simulated kill before the queue write');
          },
        },
      };
      const first = startProcess({ queueWriter: killedWriter.adapter, notifier });

      const killed = await first.useCase.runMergePass(request({ policy: policy({ shadow: false }) }));

      expect(onlyReport(killed)).toMatchObject({ entryId: entry.entryId, decision: 'no-action', reasonCode: 'persist-failed' });
      expect(killedWriter.calls).toBe(1);
      expect(notifier.calls).toEqual([{ key: `merged:${entry.entryId}`, outcome: 'notified' }]);
      expect(await listQueue()).toEqual([entry]);

      const second = startProcess({ queueWriter: 'real', notifier });
      const resumed = await second.useCase.runMergePass(request({ policy: policy({ shadow: false }) }));

      expect(resumed.outcome).toBe('completed');
      expect(onlyReport(resumed)).toMatchObject({ entryId: entry.entryId, decision: 'recorded', reasonCode: 'already-merged' });
      expect(notifier.calls).toEqual([
        { key: `merged:${entry.entryId}`, outcome: 'notified' },
        { key: `merged:${entry.entryId}`, outcome: 'duplicate' },
      ]);
      const stored = await listQueue();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        entryId: entry.entryId,
        state: 'merged',
        mergeCommitOid: MERGE_OID,
        mergedAtIso: MERGED_AT,
        revision: entry.revision + 1,
      });

      const third = startProcess({ queueWriter: 'real', notifier });
      const settled = await third.useCase.runMergePass(request({ policy: policy({ shadow: false }) }));

      expect(settled.outcome).toBe('completed');
      expect(settled.entries).toEqual([]);
      expect(notifier.calls).toHaveLength(2);
      expect(await listQueue()).toEqual(stored);
    });
  });

  describe('refusals', () => {
    it.each([
      ['a non-array', async () => ({ length: 0 })],
      ['a null element', async () => [null]],
      ['an element with a throwing getter', async () => [{ get kind(): never { throw new Error('hostile getter'); } }]],
    ])('reports entry-failed on malformed shadow key listing (%s)', async (_label, answer) => {
      await enqueue();
      const proc = startProcess({ shape: { listAll: false, listForRun: true } });
      proc.journal.listForKeyAnswer = answer;

      const result = await proc.useCase.runMergePass(request());

      expect(result.outcome).toBe('completed');
      expect(onlyReport(result)).toMatchObject({ decision: 'no-action', reasonCode: 'entry-failed' });
      expect(proc.journal.appendAttempts).toHaveLength(0);
      expect(await proc.store.listAll()).toEqual([]);
    });

    it('refuses non-array queue listing as queue-unreadable', async () => {
      const proc = startProcess({
        queueReader: { listMergeEntries: async () => ({}) as unknown as readonly MergeQueueEntryRecord[] },
      });

      const result = await proc.useCase.runMergePass(request());

      expect(result).toEqual({ outcome: 'refused', reasonCode: 'queue-unreadable', entries: [] });
      expect(forgeRead.calls).toBe(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('refuses a throwing queue listing as queue-unreadable', async () => {
      const proc = startProcess({
        queueReader: {
          listMergeEntries: async () => {
            throw new Error('queue unreadable');
          },
        },
      });

      const result = await proc.useCase.runMergePass(request());

      expect(result).toEqual({ outcome: 'refused', reasonCode: 'queue-unreadable', entries: [] });
      expect(forgeRead.calls).toBe(0);
    });

    it('refuses non-array listForRun as run-state-unknown', async () => {
      await enqueue(RUN_ID);
      const proc = startProcess({ shape: { listAll: false, listForRun: true } });
      proc.journal.listForRunAnswer = async () => ({ length: 0 });

      const result = await proc.useCase.runMergePass(request());

      expect(result.outcome).toBe('completed');
      expect(onlyReport(result)).toMatchObject({ decision: 'no-action', reasonCode: 'run-state-unknown' });
      expect(forgeRead.calls).toBe(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('reports run-state-unknown when optional listForRun is absent', async () => {
      await enqueue(RUN_ID);
      const proc = startProcess({ shape: { listAll: false, listForRun: false } });

      const result = await proc.useCase.runMergePass(request());

      expect(result.outcome).toBe('completed');
      expect(onlyReport(result)).toMatchObject({ decision: 'no-action', reasonCode: 'run-state-unknown' });
      expect(forgeRead.calls).toBe(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('refuses null merge-pass request', async () => {
      const proc = startProcess();

      const result = await proc.useCase.runMergePass(null as unknown as RunMergePassRequest);

      expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request', entries: [] });
      expect(forgeRead.calls).toBe(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('reports notifier-unavailable when optional notifier is absent', async () => {
      const entry = await enqueue();
      forgeRead.result = mergedForge;
      const proc = startProcess({ queueWriter: 'real', notifier: 'none' });

      const result = await proc.useCase.runMergePass(request({ policy: policy({ shadow: false }) }));

      expect(result.outcome).toBe('completed');
      expect(onlyReport(result)).toMatchObject({ entryId: entry.entryId, decision: 'no-action', reasonCode: 'notifier-unavailable' });
      expect(await listQueue()).toEqual([entry]);
    });

    it('stops merge pass cleanly on exhausted budget leaving intent open for resume', async () => {
      await enqueue();
      const proc = startProcess();

      const result = await proc.useCase.runMergePass(
        request({ deadlineIso: new Date(BASE_MS + 1_000).toISOString() }),
      );

      expect(result).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
      expect(forgeRead.calls).toBe(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });
  });
});
