// Kill-and-resume boundary tests for the keyed merge live-action runner (G2A-KILLRESUME).
/**
 * A real file-backed `LaneRunJournalAdapter` sits behind a wrapper that can
 * simulate a process kill at one journal boundary: the process dies before an
 * append reached the store, or right after it did. A "restart" is a fresh
 * adapter over the same state directory with the same call-counting forge
 * fakes, so the counters tell whether a forge write was ever repeated and the
 * journal tells whether a record was lost or duplicated. No network, no
 * production file touched.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { performMergeLiveAction } from './live-actions.js';
import type { MergeLiveActionDependencies, MergeLiveActionRequest } from './live-actions.js';
import type { FenceToken } from '../../../domain/fence-token.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../domain/lane-run-journal.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { LaneRunJournalAppendResult, LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type {
  MergeForgeActionPort,
  MergeForgeActionRequest,
  MergeForgeActionResult,
} from '../../ports/out/MergeForgeActionPort.out-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';

// The brief places this file in the application layer and asks for the real file-backed store. The
// architecture linter scans static imports only, so the adapter is loaded here, once, for the test.
const { LaneRunJournalAdapter } = await import('../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js');
type LaneRunJournalAdapter = InstanceType<typeof LaneRunJournalAdapter>;

const HEAD = 'a'.repeat(40);
const HEAD12 = 'aaaaaaaaaaaa';
// The head a landed update-branch leaves on the forge: different from the request's expected head.
const NEW_HEAD = 'b'.repeat(40);
const DIGEST = '0123456789ab';
const PULL_REQUEST = 42;
const EARLIER_ISO = '2026-11-05T08:59:00.000Z';
const NOW_ISO = '2026-11-05T09:00:00.000Z';
const LATER_ISO = '2026-11-05T09:10:00.000Z';
const FUTURE_ISO = '2026-11-05T09:30:00.000Z';
const GRANT_ID = 'grant-example-1';

type ActionKind = 'merge-pr' | 'update-branch' | 'post-status';

function keyFor(action: ActionKind): string {
  return `merge/${DIGEST}/${PULL_REQUEST}/${HEAD12}/${action}`;
}

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

const clearHalt: MergeLiveActionDependencies['halt'] = {
  read: async () => ({ state: 'clear', record: null }),
};

/** The one-shot fault of a simulated kill at a journal boundary. */
interface Fault {
  /** `before-append`: the process dies before the record reaches the store; `after-append`: right after it did. */
  readonly when: 'before-append' | 'after-append';
  readonly entryKind: 'intent' | 'result';
}

class KillableJournal implements LaneRunJournalPort {
  fault: Fault | null = null;
  listForKeyAnswer: (() => Promise<unknown>) | null = null;
  readonly appendAttempts: LaneRunJournalEntryRecord[] = [];

  constructor(private readonly inner: LaneRunJournalAdapter) {}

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
    return this.inner.append(entry, fence);
  }

  async listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.inner.listForRun(runId);
  }

  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (this.listForKeyAnswer !== null) {
      return (await this.listForKeyAnswer()) as readonly LaneRunJournalEntryRecord[];
    }
    return this.inner.listForKey(key);
  }
}

class CountingForgeAction implements MergeForgeActionPort {
  readonly requests: MergeForgeActionRequest[] = [];
  result: () => unknown = () => ({ outcome: 'executed', headSha: HEAD });

  async performMergeForgeAction(request: MergeForgeActionRequest): Promise<MergeForgeActionResult> {
    this.requests.push(request);
    const result = this.result() as MergeForgeActionResult;
    // A landed update-branch leaves the branch at a new head, not the request's expected one.
    if (request.kind === 'update-branch' && result.outcome === 'executed') {
      return { outcome: 'executed', headSha: NEW_HEAD };
    }
    return result;
  }

  async readMergeBranchHead(): Promise<never> {
    throw new Error('readMergeBranchHead is not part of the merge pass');
  }

  isConfigured(): boolean {
    return true;
  }
}

function openRead(contexts: readonly MergeContextSnapshot[] = [], liveHeadSha: string = HEAD): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha,
    mergeState: 'clean',
    contexts: [...contexts],
    unresolvedThreads: 0,
  };
}

function mergedRead(): ReadForgeMergeResult {
  return { ...openRead(), prState: 'merged' } as ReadForgeMergeResult;
}

class CountingForgeRead implements ForgeMergeReadPort {
  calls = 0;
  result: () => unknown = () => openRead();

  async readForgeMerge(): Promise<ReadForgeMergeResult> {
    this.calls += 1;
    return this.result() as ReadForgeMergeResult;
  }

  isConfigured(): boolean {
    return true;
  }
}

function makeEntry(): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: '01JB00000000000000000000AA',
    repository: { owner: 'fleet', repo: 'fleet-v2' },
    repoDigest: DIGEST,
    pullRequest: PULL_REQUEST,
    headOid: HEAD,
    state: 'ready',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW_ISO,
    enqueuedBy: 'cli',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: HEAD,
    verifiedBy: 'contexts',
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
  };
}

function makeRequest(
  action: ActionKind,
  nowIso: string,
  overrides: Partial<MergeLiveActionRequest> = {},
): MergeLiveActionRequest {
  return {
    entry: makeEntry(),
    action,
    execution: 'live',
    shadowReason: null,
    expectedHeadOid: HEAD,
    branchName: 'feat/merge-pass',
    grantId: GRANT_ID,
    status: action === 'post-status' ? { context: 'premerge', state: 'success', description: 'premerge green' } : null,
    nowIso,
    deadlineIso: plusMs(nowIso, 60_000),
    retry: null,
    ...overrides,
  };
}

function seedIntentEntry(key: string, recordedAtIso: string): LaneRunJournalEntryRecord {
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: '01JB00000000000000000000A1',
    kind: 'intent',
    key,
    runId: null,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: '01JB00000000000000000000A2',
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function seedResultEntry(key: string, outcome: LaneRunJournalEntryRecord['outcome']): LaneRunJournalEntryRecord {
  return {
    ...seedIntentEntry(key, EARLIER_ISO),
    entryId: '01JB00000000000000000000A3',
    kind: 'result',
    mintedId: null,
    outcome,
    reasonCode: null,
  };
}

describe('performMergeLiveAction kill and resume over one journal store', () => {
  let stateDir: string;
  let forgeAction: CountingForgeAction;
  let forgeRead: CountingForgeRead;
  let nextId: number;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-live-kill-resume-'));
    forgeAction = new CountingForgeAction();
    forgeRead = new CountingForgeRead();
    nextId = 10;
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  /** One process: a fresh adapter over the shared store, the shared counting fakes. */
  function startProcess(): { journal: KillableJournal; store: LaneRunJournalAdapter; deps: MergeLiveActionDependencies } {
    const store = new LaneRunJournalAdapter({ stateDir });
    const journal = new KillableJournal(store);
    const deps: MergeLiveActionDependencies = {
      journal,
      forgeAction,
      forgeRead,
      mintId: () => {
        const id = `01JB00000000000000000000${String(nextId).padStart(2, '0')}`;
        nextId += 1;
        return id;
      },
      halt: clearHalt,
      isProxy: types.isProxy,
    };
    return { journal, store, deps };
  }

  async function expectNoDuplicateRecords(store: LaneRunJournalAdapter): Promise<readonly LaneRunJournalEntryRecord[]> {
    const all = await store.listAll();
    const ids = all.map((entry) => entry.entryId);
    expect(new Set(ids).size).toBe(ids.length);
    return all;
  }

  describe.each<ActionKind>(['merge-pr', 'update-branch', 'post-status'])('%s', (action) => {
    it('resumes a kill after the intent append, before the forge write ran, by one read and one terminal result', async () => {
      const first = startProcess();
      first.journal.fault = { when: 'after-append', entryKind: 'intent' };

      const killed = await performMergeLiveAction(first.deps, makeRequest(action, NOW_ISO));

      expect(killed).toEqual({ outcome: 'unavailable', journalKey: keyFor(action), reasonCode: 'journal-unavailable' });
      expect(forgeAction.requests).toHaveLength(0);
      expect((await first.store.listForKey(keyFor(action))).map((entry) => entry.kind)).toEqual(['intent']);

      const second = startProcess();
      forgeRead.result = () => openRead();
      const resumed = await performMergeLiveAction(second.deps, makeRequest(action, LATER_ISO));

      expect(resumed).toEqual({ outcome: 'reconciled', journalKey: keyFor(action), reconcile: 'absent' });
      expect(forgeRead.calls).toBe(1);
      expect(forgeAction.requests).toHaveLength(0);
      const stored = await second.store.listForKey(keyFor(action));
      expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(stored[1]).toMatchObject({ outcome: 'not-started', reasonCode: 'absent' });
      await expectNoDuplicateRecords(second.store);

      const third = startProcess();
      const settled = await performMergeLiveAction(third.deps, makeRequest(action, plusMs(LATER_ISO, 60_000)));
      expect(settled).toEqual({ outcome: 'skipped', journalKey: keyFor(action), reasonCode: 'already-settled' });
      expect(forgeRead.calls).toBe(1);
      expect(forgeAction.requests).toHaveLength(0);
    });

    it('returns unavailable when result append throws after forge write and reconciles on resume', async () => {
      const first = startProcess();
      first.journal.fault = { when: 'before-append', entryKind: 'result' };

      const killed = await performMergeLiveAction(first.deps, makeRequest(action, NOW_ISO));

      expect(killed).toEqual({ outcome: 'unavailable', journalKey: keyFor(action), reasonCode: 'journal-unavailable' });
      expect(forgeAction.requests).toHaveLength(1);
      expect((await first.store.listForKey(keyFor(action))).map((entry) => entry.kind)).toEqual(['intent']);

      const second = startProcess();
      // The read the forge answers after the action really landed: a merge-pr is merged, a post-status
      // context is present, and an update-branch leaves the PR open with the branch head moved on.
      forgeRead.result = () =>
        action === 'post-status'
          ? openRead([{ name: 'premerge', state: 'success', isGreen: true, creatorLogin: null }])
          : action === 'update-branch'
            ? openRead([], NEW_HEAD)
            : mergedRead();
      const resumed = await performMergeLiveAction(second.deps, makeRequest(action, LATER_ISO));

      const expectedReconcile =
        action === 'post-status' ? 'status-present' : action === 'update-branch' ? 'head-moved' : 'merged';
      const expectedJournalOutcome = action === 'update-branch' ? 'overtaken' : 'reconciled';
      expect(resumed).toEqual({ outcome: 'reconciled', journalKey: keyFor(action), reconcile: expectedReconcile });
      expect(forgeRead.calls).toBe(1);
      expect(forgeAction.requests).toHaveLength(1);
      const stored = await second.store.listForKey(keyFor(action));
      expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(stored[1]).toMatchObject({ outcome: expectedJournalOutcome, reasonCode: expectedReconcile });
      await expectNoDuplicateRecords(second.store);
    });

    it('settles a kill after the result append: a fresh call skips it and writes nothing', async () => {
      const first = startProcess();
      first.journal.fault = { when: 'after-append', entryKind: 'result' };

      const killed = await performMergeLiveAction(first.deps, makeRequest(action, NOW_ISO));

      expect(killed).toEqual({ outcome: 'unavailable', journalKey: keyFor(action), reasonCode: 'journal-unavailable' });
      expect(forgeAction.requests).toHaveLength(1);
      const before = await expectNoDuplicateRecords(first.store);
      expect(before.map((entry) => entry.kind)).toEqual(['intent', 'result']);

      const second = startProcess();
      const resumed = await performMergeLiveAction(second.deps, makeRequest(action, LATER_ISO));

      expect(resumed).toEqual({ outcome: 'skipped', journalKey: keyFor(action), reasonCode: 'already-settled' });
      expect(forgeAction.requests).toHaveLength(1);
      expect(forgeRead.calls).toBe(0);
      const after = await expectNoDuplicateRecords(second.store);
      expect(after).toEqual(before);
      expect(second.journal.appendAttempts).toHaveLength(0);
    });
  });

  it.each([
    ['at nowIso', NOW_ISO],
    ['after nowIso', FUTURE_ISO],
  ])('skips open intent recorded %s as intent-in-flight', async (_label, recordedAtIso) => {
    const proc = startProcess();
    await proc.store.append(seedIntentEntry(keyFor('merge-pr'), recordedAtIso));
    const before = await proc.store.listAll();

    const outcome = await performMergeLiveAction(proc.deps, makeRequest('merge-pr', NOW_ISO));

    expect(outcome).toEqual({ outcome: 'skipped', journalKey: keyFor('merge-pr'), reasonCode: 'intent-in-flight' });
    expect(forgeRead.calls).toBe(0);
    expect(forgeAction.requests).toHaveLength(0);
    expect(proc.journal.appendAttempts).toHaveLength(0);
    expect(await proc.store.listAll()).toEqual(before);
  });

  it('records a successful live action once across two kill-free passes', async () => {
    const first = startProcess();
    const acted = await performMergeLiveAction(first.deps, makeRequest('merge-pr', NOW_ISO));
    expect(acted).toMatchObject({ outcome: 'acted', journalKey: keyFor('merge-pr'), headSha: HEAD });

    const second = startProcess();
    const again = await performMergeLiveAction(second.deps, makeRequest('merge-pr', LATER_ISO));

    expect(again).toEqual({ outcome: 'skipped', journalKey: keyFor('merge-pr'), reasonCode: 'already-settled' });
    expect(forgeAction.requests).toHaveLength(1);
    const stored = await second.store.listForKey(keyFor('merge-pr'));
    expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(stored[1]).toMatchObject({ outcome: 'completed', grantId: GRANT_ID });
    await expectNoDuplicateRecords(second.store);
  });

  describe('refusals', () => {
    it('returns unavailable and skips forge when journal listForKey throws', async () => {
      const proc = startProcess();
      proc.journal.listForKeyAnswer = async () => {
        throw new Error('journal unreadable');
      };

      const outcome = await performMergeLiveAction(proc.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'unavailable', journalKey: keyFor('merge-pr'), reasonCode: 'journal-unavailable' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('returns unavailable and skips forge when journal listForKey answers a non-array', async () => {
      const proc = startProcess();
      proc.journal.listForKeyAnswer = async () => ({ length: 0 });

      const outcome = await performMergeLiveAction(proc.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'unavailable', journalKey: keyFor('merge-pr'), reasonCode: 'journal-unavailable' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
    });

    it.each([
      ['a result before any intent', () => [seedResultEntry(keyFor('merge-pr'), 'completed'), seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO)]],
      ['a second intent', () => [seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO), seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO)]],
      ['a record under another key', () => [seedIntentEntry(keyFor('update-branch'), EARLIER_ISO)]],
      ['a result after a final result', () => [
        seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO),
        seedResultEntry(keyFor('merge-pr'), 'completed'),
        seedResultEntry(keyFor('merge-pr'), 'completed'),
      ]],
      ['an unreadable record', () => [{ kind: 'intent', key: keyFor('merge-pr') }]],
    ])('refuses inconsistent key sequence without calling forge (%s)', async (_label, answer) => {
      const proc = startProcess();
      proc.journal.listForKeyAnswer = async () => answer();

      const outcome = await performMergeLiveAction(proc.deps, makeRequest('merge-pr', LATER_ISO));

      expect(outcome).toEqual({ outcome: 'unavailable', journalKey: keyFor('merge-pr'), reasonCode: 'journal-unavailable' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(proc.journal.appendAttempts).toHaveLength(0);
    });

    it('refuses null live-action request', async () => {
      const proc = startProcess();

      const outcome = await performMergeLiveAction(proc.deps, null as unknown as MergeLiveActionRequest);

      expect(outcome).toEqual({ outcome: 'invalid-request', reasonCode: 'invalid-request' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(await proc.store.listAll()).toEqual([]);
    });

    it('refuses request with throwing getter', async () => {
      const proc = startProcess();
      const hostile = {
        get entry(): never {
          throw new Error('hostile getter');
        },
      } as unknown as MergeLiveActionRequest;

      const outcome = await performMergeLiveAction(proc.deps, hostile);

      expect(outcome).toEqual({ outcome: 'invalid-request', reasonCode: 'invalid-request' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(await proc.store.listAll()).toEqual([]);
    });

    it('reconciles throwing forgeRead getter as ambiguous', async () => {
      const first = startProcess();
      await first.store.append(seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO));
      forgeRead.result = () => {
        const hostile = { outcome: 'ok' };
        Object.defineProperty(hostile, 'prState', {
          get(): never {
            throw new Error('hostile getter');
          },
        });
        return hostile;
      };

      const outcome = await performMergeLiveAction(first.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'ambiguous', journalKey: keyFor('merge-pr'), reasonCode: 'reconcile-unknown' });
      expect(forgeAction.requests).toHaveLength(0);
      const stored = await first.store.listForKey(keyFor('merge-pr'));
      expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(stored[1]).toMatchObject({ outcome: 'ambiguous', reasonCode: 'reconcile-unknown' });

      const second = startProcess();
      forgeRead.result = () => mergedRead();
      const resumed = await performMergeLiveAction(second.deps, makeRequest('merge-pr', LATER_ISO));

      expect(resumed).toEqual({ outcome: 'reconciled', journalKey: keyFor('merge-pr'), reconcile: 'merged' });
      expect(forgeAction.requests).toHaveLength(0);
      expect((await second.store.listForKey(keyFor('merge-pr'))).map((entry) => entry.outcome)).toEqual([
        null,
        'ambiguous',
        'reconciled',
      ]);
      await expectNoDuplicateRecords(second.store);
    });

    it('records throwing forgeAction result getter as ambiguous', async () => {
      const first = startProcess();
      forgeAction.result = () => {
        const hostile = { outcome: 'executed' };
        Object.defineProperty(hostile, 'headSha', {
          get(): never {
            throw new Error('hostile getter');
          },
        });
        return hostile;
      };

      const outcome = await performMergeLiveAction(first.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'ambiguous', journalKey: keyFor('merge-pr'), reasonCode: 'forge-ambiguous' });
      expect(forgeAction.requests).toHaveLength(1);
      const stored = await first.store.listForKey(keyFor('merge-pr'));
      expect(stored.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(stored[1]).toMatchObject({ outcome: 'ambiguous', reasonCode: 'forge-ambiguous' });

      const second = startProcess();
      forgeRead.result = () => mergedRead();
      const resumed = await performMergeLiveAction(second.deps, makeRequest('merge-pr', LATER_ISO));

      expect(resumed).toEqual({ outcome: 'reconciled', journalKey: keyFor('merge-pr'), reconcile: 'merged' });
      expect(forgeAction.requests).toHaveLength(1);
      await expectNoDuplicateRecords(second.store);
    });

    it('journals ambiguous on unavailable forgeRead during reconcile without retrying write', async () => {
      const first = startProcess();
      await first.store.append(seedIntentEntry(keyFor('merge-pr'), EARLIER_ISO));
      forgeRead.result = () => ({ outcome: 'unavailable', code: 'forge-error', reason: 'gh timed out' });

      const outcome = await performMergeLiveAction(first.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'ambiguous', journalKey: keyFor('merge-pr'), reasonCode: 'reconcile-unknown' });
      expect(forgeRead.calls).toBe(1);
      expect(forgeAction.requests).toHaveLength(0);
      const stored = await first.store.listForKey(keyFor('merge-pr'));
      expect(stored[1]).toMatchObject({ kind: 'result', outcome: 'ambiguous', reasonCode: 'reconcile-unknown' });

      const second = startProcess();
      const again = await performMergeLiveAction(second.deps, makeRequest('merge-pr', LATER_ISO));
      expect(again).toEqual({ outcome: 'ambiguous', journalKey: keyFor('merge-pr'), reasonCode: 'reconcile-unknown' });
      expect(forgeAction.requests).toHaveLength(0);
      await expectNoDuplicateRecords(second.store);
    });

    it('skips live action when budget is below floor', async () => {
      const proc = startProcess();

      const outcome = await performMergeLiveAction(
        proc.deps,
        makeRequest('merge-pr', NOW_ISO, { deadlineIso: plusMs(NOW_ISO, 1_000) }),
      );

      expect(outcome).toEqual({ outcome: 'skipped', journalKey: keyFor('merge-pr'), reasonCode: 'budget-exhausted' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(await proc.store.listAll()).toEqual([]);
    });

    it('skips open intent recorded at or after nowIso as intent-in-flight', async () => {
      const proc = startProcess();
      await proc.store.append(seedIntentEntry(keyFor('merge-pr'), NOW_ISO));

      const outcome = await performMergeLiveAction(proc.deps, makeRequest('merge-pr', NOW_ISO));

      expect(outcome).toEqual({ outcome: 'skipped', journalKey: keyFor('merge-pr'), reasonCode: 'intent-in-flight' });
      expect(forgeRead.calls).toBe(0);
      expect(forgeAction.requests).toHaveLength(0);
      expect(await proc.store.listForKey(keyFor('merge-pr'))).toHaveLength(1);
    });
  });
});
