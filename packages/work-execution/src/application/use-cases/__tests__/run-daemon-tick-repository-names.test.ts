import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { RunDaemonTickUseCase } from '../RunDaemonTickUseCase.use-case.js';
import type { RunDaemonTickDependencies } from '../RunDaemonTickUseCase.use-case.js';
import type { SettleMergeQueueRequest, SettleMergeQueueResult } from '../SettleMergeQueueUseCase.use-case.js';
import type { DaemonRepositoryRef, RunDaemonTickRequest, RunDaemonTickResult } from '../../ports/in/RunDaemonTickPort.in-port.js';
import type { RunMergePassPort, RunMergePassRequest, RunMergePassResult } from '../../ports/in/RunMergePassPort.in-port.js';
import type { DaemonLeasePort, DaemonLeaseResult } from '../../ports/out/DaemonLeasePort.out-port.js';
import type { DaemonStatusPort, DaemonStatusFileRead } from '../../ports/out/DaemonStatusPort.out-port.js';
import type { DaemonPausePort } from '../../ports/out/DaemonPausePort.out-port.js';
import type { DaemonEventProjectionPort } from '../../ports/out/DaemonEventProjectionPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ForgeMergeReadPort } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import {
  DAEMON_RECORD_VERSION, buildDaemonStatusRecord,
  type BuildDaemonStatusInput, type DaemonLeaseRecord, type DaemonPauseState,
  type DaemonJobStatusRecord, type DaemonStatusRecord,
} from '../../../domain/daemon-tick.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { MergeQueueEntryRecord, MergeQueueEntryState, MergeQueueRepositoryRef } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import type { LeaseAcquireRequest, LeaseHoldRequest, LeaseRenewRequest } from '../../../domain/lane-run-lease.js';

const TICK_A = `tick-0${'1'.repeat(25)}`;
const DIGEST_A = '00000000000a';
const DIGEST_B = '00000000000b';
const DIGEST_F = '00000000000f';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:00:45.000Z';
const JOURNAL_KEY = `merge/${DIGEST_A}/42/0123456789ab/merge-pr`;
const ENTRY_ID = `01JD${'1'.padStart(22, '0')}`;
const EARLIER: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const CURRENT: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const FORK: MergeQueueRepositoryRef = { owner: 'someone', repo: 'fleet-waves-2' };
const OTHER_OWNER: MergeQueueRepositoryRef = { owner: 'someone', repo: 'fleet-v2' };
const OTHER_NAME: MergeQueueRepositoryRef = { owner: 'martinkrakowski', repo: 'fleet-waves-2' };

function mergePolicy(shadow: boolean | 'absent' = true): MergeRepoPolicy {
  const base = { policyRevision: 'rev-1', unattended: true, updateBranch: false, veto: { mode: 'off' } };
  return shadow === 'absent' ? (base as MergeRepoPolicy) : ({ ...base, shadow } as MergeRepoPolicy);
}

function repo(name: MergeQueueRepositoryRef, repoDigest: string, shadow: boolean | 'absent' = true): DaemonRepositoryRef {
  return { owner: name.owner, repo: name.repo, repoDigest, projectId: 'proj-1', policy: mergePolicy(shadow) };
}

function queueRow(number: number, repository: MergeQueueRepositoryRef, state: MergeQueueEntryState, repoDigest = DIGEST_B): MergeQueueEntryRecord {
  const merged = state === 'merged';
  return {
    version: 1, entryId: `01JD${String(number).padStart(22, '0')}`, repository, repoDigest,
    pullRequest: number, headOid: 'a'.repeat(40), state,
    reason: state === 'parked' ? 'conflict' : state === 'dropped' ? 'closed' : null,
    attempt: 0, notBeforeIso: null, enqueuedAtIso: '2026-11-01T10:00:00.000Z', enqueuedBy: 'conductor',
    supersedes: null, runId: null, attemptId: null, workOrderId: null, tier: 2,
    verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
    mergeCommitOid: merged ? 'b'.repeat(40) : null, mergedAtIso: merged ? '2026-11-01T11:00:00.000Z' : null, revision: 1,
  };
}

class FakeStatus implements Pick<DaemonStatusPort, 'read' | 'write'> {
  readonly writes: BuildDaemonStatusInput[] = [];
  async read(): Promise<DaemonStatusFileRead> { return { status: 'missing' }; }
  async write(input: BuildDaemonStatusInput) { this.writes.push(input); return buildDaemonStatusRecord(input); }
}

class FakeLease implements Pick<DaemonLeasePort, 'acquire' | 'release' | 'read' | 'renew'> {
  readonly records = new Map<string, DaemonLeaseRecord>();
  readonly acquires: (LeaseAcquireRequest & { scope: string })[] = [];
  readonly releases: (LeaseHoldRequest & { scope: string })[] = [];
  async read(scope: string): Promise<DaemonLeaseRecord | null> { return this.records.get(scope) ?? null; }
  async acquire(request: LeaseAcquireRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.acquires.push(request);
    const current = this.records.get(request.scope) ?? null;
    const lease: DaemonLeaseRecord = { version: DAEMON_RECORD_VERSION, scope: request.scope, holderId: request.holderId, fence: (current?.fence ?? 0) + 1, leaseUntilIso: request.leaseUntilIso };
    this.records.set(request.scope, lease);
    return { outcome: 'ok', lease };
  }
  async release(request: LeaseHoldRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.releases.push(request);
    return { outcome: 'ok', lease: this.records.get(request.scope) ?? { version: DAEMON_RECORD_VERSION, scope: request.scope, holderId: request.holderId, fence: request.fence, leaseUntilIso: request.nowIso } };
  }
  async renew(request: LeaseRenewRequest & { scope: string }): Promise<DaemonLeaseResult> {
    const lease: DaemonLeaseRecord = { version: DAEMON_RECORD_VERSION, scope: request.scope, holderId: request.holderId, fence: request.fence, leaseUntilIso: request.leaseUntilIso };
    this.records.set(request.scope, lease);
    return { outcome: 'ok', lease };
  }
}

class FakeQueue implements Pick<MergeQueueRepositoryPort, 'listMergeEntries'> {
  entries: readonly MergeQueueEntryRecord[] = [];
  throwOnRead = false;
  async listMergeEntries(): Promise<readonly MergeQueueEntryRecord[]> {
    if (this.throwOnRead) throw new Error('queue exploded');
    return this.entries;
  }
}

class FakeMergePass implements RunMergePassPort {
  readonly requests: RunMergePassRequest[] = [];
  async runMergePass(request: RunMergePassRequest): Promise<RunMergePassResult> {
    this.requests.push(request);
    return { outcome: 'completed', reasonCode: null, entries: [{ entryId: ENTRY_ID, head12: 'a'.repeat(12), decision: 'journalled', reasonCode: null, journalKey: JOURNAL_KEY }] };
  }
}

class FakeSettle {
  readonly requests: SettleMergeQueueRequest[] = [];
  answer: SettleMergeQueueResult = { outcome: 'completed', reasonCode: null, checked: 0, settledMerged: 0, settledClosed: 0, kept: 0, writeConflicts: 0 } as SettleMergeQueueResult;
  async settleMergeQueue(request: SettleMergeQueueRequest): Promise<SettleMergeQueueResult> {
    this.requests.push({ repository: request.repository, deadlineIso: request.deadlineIso });
    return this.answer;
  }
}

interface Harness {
  readonly status: FakeStatus;
  readonly lease: FakeLease;
  readonly queue: FakeQueue;
  readonly mergePass: FakeMergePass;
  readonly settle: FakeSettle;
  readonly run: (overrides?: Partial<RunDaemonTickRequest>) => Promise<RunDaemonTickResult>;
}

function makeHarness(settle: FakeSettle = new FakeSettle()): Harness {
  const status = new FakeStatus();
  const lease = new FakeLease();
  const queue = new FakeQueue();
  const mergePass = new FakeMergePass();
  let sequence = 0;
  const deps: RunDaemonTickDependencies = {
    isProxy: types.isProxy, status, lease, queue, mergePass, settleMergeQueue: settle,
    pause: { read: async (): Promise<DaemonPauseState> => ({ state: 'clear', record: null }) } satisfies Pick<DaemonPausePort, 'read'>,
    halt: { read: async (): Promise<ConductorHaltState> => ({ state: 'clear', record: null }) } satisfies Pick<ConductorHaltPort, 'read'>,
    events: { append: async (): Promise<{ appended: number }> => ({ appended: 0 }) } satisfies Pick<DaemonEventProjectionPort, 'append'>,
    forge: { isConfigured: () => true } satisfies Pick<ForgeMergeReadPort, 'isConfigured'>,
    journal: { listForKey: async () => [] } satisfies Pick<LaneRunJournalPort, 'listForKey'>,
    now: () => NOW, sleep: async () => undefined,
    newUlid: () => { sequence += 1; return '0' + String(sequence).padStart(25, '0'); },
  };
  const useCase = new RunDaemonTickUseCase(deps);
  return {
    status, lease, queue, mergePass, settle,
    run: (overrides: Partial<RunDaemonTickRequest> = {}) => useCase.runTick({
      tickId: TICK_A, repositories: [repo(CURRENT, DIGEST_A, false)], forgeReachable: true, deadlineIso: DEADLINE, ...overrides,
    }),
  };
}

function jobRecord(digest: string, reasonCode: string | null): DaemonJobStatusRecord {
  return { jobId: `merge-pass:${digest}`, outcome: 'completed', reasonCode, leaseFence: 1, durationMs: 0, nextNotBeforeIso: null, consecutiveBudgetExhausted: 0 };
}

function repositoryRecord(digest: string): DaemonStatusRecord['repositories'][number] {
  return { repoDigest: digest, lastServedAtIso: NOW, queued: 0, ready: 0, parked: 0, headEntryId: null, lastMergedHead12: null };
}

function statusRecord(jobs: readonly DaemonJobStatusRecord[], repositories: readonly (DaemonStatusRecord['repositories'][number])[]): DaemonStatusRecord {
  return { version: DAEMON_RECORD_VERSION, tickId: TICK_A, startedAtIso: NOW, finishedAtIso: NOW, exitCode: 0, paused: false, halted: false, forgeReachable: true, jobs, repositories, notifierCursor: null };
}

function completed(status: DaemonStatusRecord): RunDaemonTickResult {
  return { outcome: 'completed', exitCode: 0, tickId: TICK_A, status, jobs: status.jobs };
}

const REFUSED_DUPLICATE: RunDaemonTickResult = { outcome: 'refused', exitCode: 1, tickId: TICK_A, status: null, jobs: [], reasonCode: 'duplicate-repository' };
const OTHER_NAME_ROWS: readonly MergeQueueEntryRecord[] = [
  queueRow(1, EARLIER, 'queued'), queueRow(2, CURRENT, 'ready', DIGEST_A), queueRow(3, EARLIER, 'parked'),
  queueRow(4, EARLIER, 'merged'), queueRow(5, FORK, 'queued', DIGEST_F), queueRow(6, EARLIER, 'ready'),
];

describe('repository names in the daemon tick', () => {
  it('a live repository under two names refuses the tick', async () => {
    const cases: readonly (readonly DaemonRepositoryRef[])[] = [
      [repo(CURRENT, DIGEST_A, false), repo(EARLIER, DIGEST_B, true)],
      [repo(CURRENT, DIGEST_A, true), repo(EARLIER, DIGEST_B, false)],
      [repo(CURRENT, DIGEST_A, false), repo(EARLIER, DIGEST_B, false)],
      [repo(CURRENT, DIGEST_A, 'absent'), repo(EARLIER, DIGEST_B, true)],
      [repo(CURRENT, DIGEST_A, true), repo(EARLIER, DIGEST_B, 'absent')],
    ];
    for (const repositories of cases) {
      const h = makeHarness();
      expect(await h.run({ repositories })).toEqual(REFUSED_DUPLICATE);
      expect(h.lease.acquires).toEqual([]);
      expect(h.mergePass.requests).toEqual([]);
      expect(h.status.writes).toEqual([]);
    }

    // Either name alone runs.
    for (const [name, digest] of [[CURRENT, DIGEST_A], [EARLIER, DIGEST_B]] as const) {
      const alone = makeHarness();
      expect(await alone.run({ repositories: [repo(name, digest, false)] })).toEqual(
        completed(statusRecord([jobRecord(digest, null)], [repositoryRecord(digest)])),
      );
    }
  });

  it('two shadow entries of one repository run as before', async () => {
    const h = makeHarness();
    const result = await h.run({ repositories: [repo(CURRENT, DIGEST_A, true), repo(EARLIER, DIGEST_B, true)] });
    expect(result).toEqual(completed(statusRecord(
      [jobRecord(DIGEST_A, null), jobRecord(DIGEST_B, null)],
      [repositoryRecord(DIGEST_A), repositoryRecord(DIGEST_B)],
    )));
    expect(h.mergePass.requests).toEqual([
      { repository: CURRENT, repoDigest: DIGEST_A, projectId: 'proj-1', policy: mergePolicy(true), deadlineIso: DEADLINE },
      { repository: EARLIER, repoDigest: DIGEST_B, projectId: 'proj-1', policy: mergePolicy(true), deadlineIso: DEADLINE },
    ]);
  });

  it('tells the rows under the other name after a live pass', async () => {
    const h = makeHarness();
    h.queue.entries = OTHER_NAME_ROWS;
    const result = await h.run();
    expect(result).toEqual(completed(statusRecord(
      [jobRecord(DIGEST_A, 'rows-under-other-name-3')],
      [{ ...repositoryRecord(DIGEST_A), queued: 1, ready: 1, headEntryId: `01JD${'2'.padStart(22, '0')}` }],
    )));
    expect(h.mergePass.requests).toEqual([
      { repository: CURRENT, repoDigest: DIGEST_A, projectId: 'proj-1', policy: mergePolicy(false), deadlineIso: DEADLINE },
    ]);
  });

  it('a shadow pass tells nothing new', async () => {
    const h = makeHarness();
    h.queue.entries = OTHER_NAME_ROWS;
    expect((await h.run({ repositories: [repo(CURRENT, DIGEST_A, true)] })).status?.jobs).toEqual([jobRecord(DIGEST_A, null)]);

    const live = makeHarness();
    live.queue.entries = OTHER_NAME_ROWS;
    expect((await live.run({ repositories: [repo(CURRENT, DIGEST_A, false)] })).status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-3')]);
  });

  it('tells nothing once the rows are closed', async () => {
    const h = makeHarness();
    h.queue.entries = [queueRow(1, EARLIER, 'merged'), queueRow(2, EARLIER, 'dropped'), queueRow(3, EARLIER, 'superseded'), queueRow(4, CURRENT, 'ready', DIGEST_A)];
    expect((await h.run()).status?.jobs).toEqual([jobRecord(DIGEST_A, null)]);

    const open = makeHarness();
    open.queue.entries = [...h.queue.entries, queueRow(5, EARLIER, 'queued')];
    expect((await open.run()).status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-1')]);
  });

  it('keeps the reason code of the settlement', async () => {
    const settle = new FakeSettle();
    settle.answer = { ...settle.answer, settledClosed: 1 } as SettleMergeQueueResult;
    const h = makeHarness(settle);
    h.queue.entries = OTHER_NAME_ROWS;
    const result = await h.run();
    expect(h.settle.requests).toEqual([{ repository: CURRENT, deadlineIso: '2026-11-01T12:00:10.000Z' }]);
    expect(result.status?.jobs).toEqual([jobRecord(DIGEST_A, 'queue-settled-1')]);

    const nothingSettled = makeHarness();
    nothingSettled.queue.entries = OTHER_NAME_ROWS;
    expect((await nothingSettled.run()).status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-3')]);
  });

  it('an unread queue adds nothing', async () => {
    const live = makeHarness();
    live.queue.entries = OTHER_NAME_ROWS;
    live.queue.throwOnRead = true;
    expect(await live.run()).toEqual(completed(statusRecord([jobRecord(DIGEST_A, null)], [repositoryRecord(DIGEST_A)])));

    const readable = makeHarness();
    readable.queue.entries = OTHER_NAME_ROWS;
    expect((await readable.run()).status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-3')]);
  });

  it('a fork or a look-alike repository is another one', async () => {
    const h = makeHarness();
    h.queue.entries = [
      queueRow(1, FORK, 'queued', DIGEST_F), queueRow(2, OTHER_OWNER, 'ready', DIGEST_F),
      queueRow(3, OTHER_NAME, 'parked', DIGEST_F), queueRow(4, EARLIER, 'queued'),
    ];
    expect((await h.run()).status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-1')]);

    const earlier = makeHarness();
    earlier.queue.entries = [
      queueRow(1, FORK, 'queued', DIGEST_F), queueRow(2, OTHER_OWNER, 'ready', DIGEST_F),
      queueRow(3, OTHER_NAME, 'parked', DIGEST_F), queueRow(4, CURRENT, 'queued', DIGEST_A),
    ];
    expect((await earlier.run({ repositories: [repo(EARLIER, DIGEST_B, false)] })).status?.jobs).toEqual([jobRecord(DIGEST_B, 'rows-under-other-name-1')]);

    const pair = makeHarness();
    pair.queue.entries = h.queue.entries;
    const paired = await pair.run({ repositories: [repo(CURRENT, DIGEST_A, false), repo(FORK, DIGEST_F, false)] });
    expect(paired.status?.jobs).toEqual([jobRecord(DIGEST_A, 'rows-under-other-name-1'), jobRecord(DIGEST_F, null)]);
    expect(pair.mergePass.requests.map((request) => request.repoDigest)).toEqual([DIGEST_A, DIGEST_F]);
  });
});
