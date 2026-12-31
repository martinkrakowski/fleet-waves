import { types } from 'node:util';
// DT10a: the daemon tick — the registry, the merge-pass job adapter and the tick itself.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DaemonJobRegistry, RunDaemonTickUseCase } from '../RunDaemonTickUseCase.use-case.js';
import type { RunDaemonTickDependencies } from '../RunDaemonTickUseCase.use-case.js';
import type { DaemonRepositoryRef, RunDaemonTickRequest, RunDaemonTickResult } from '../../ports/in/RunDaemonTickPort.in-port.js';
import type { RunMergePassPort, RunMergePassRequest, RunMergePassResult } from '../../ports/in/RunMergePassPort.in-port.js';
import type { DaemonLeasePort, DaemonLeaseResult } from '../../ports/out/DaemonLeasePort.out-port.js';
import type { DaemonStatusPort, DaemonStatusFileRead } from '../../ports/out/DaemonStatusPort.out-port.js';
import type { DaemonPausePort } from '../../ports/out/DaemonPausePort.out-port.js';
import type { DaemonEventProjectionPort } from '../../ports/out/DaemonEventProjectionPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../../ports/out/KillallTrainPausePort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ForgeMergeReadPort } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { RefreshChainsPort } from '../../ports/in/RefreshChainsPort.in-port.js';
import type {
  ChainAttentionCommand,
  ChainAttentionPort,
  RaiseChainAttentionResult,
} from '../../ports/out/ChainAttentionPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import {
  DAEMON_RECORD_VERSION,
  buildDaemonStatusRecord,
  evaluateDaemonStatusHealth,
  type BuildDaemonStatusInput,
  type DaemonLeaseRecord,
  type DaemonPauseState,
  type DaemonStatusRead,
  type DaemonStatusRecord,
} from '../../../domain/daemon-tick.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { DaemonEventRecord } from '../../../domain/daemon-events.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import {
  LANE_RUN_LEASE_MAX_MS,
  type LeaseAcquireRequest,
  type LeaseHoldRequest,
  type LeaseRenewRequest,
} from '../../../domain/lane-run-lease.js';

const TICK_A = `tick-0${'1'.repeat(25)}`;
const DIGEST_A = '00000000000a';
const DIGEST_B = '00000000000b';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:00:45.000Z';

function mergePolicy(): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: true,
    unattended: true,
    updateBranch: false,
    veto: { mode: 'off' },
  };
}

function repoRef(digest: string, overrides: Partial<DaemonRepositoryRef> = {}): DaemonRepositoryRef {
  return {
    owner: 'fleet',
    repo: `v2-${digest.slice(-1)}`,
    repoDigest: digest,
    projectId: 'proj-1',
    policy: mergePolicy(),
    ...overrides,
  };
}

class FakeStatus implements Pick<DaemonStatusPort, 'read' | 'write'> {
  readValue: DaemonStatusFileRead = { status: 'missing' };
  throwOnRead = false;
  throwOnWrite = false;
  readonly writes: BuildDaemonStatusInput[] = [];
  async read(): Promise<DaemonStatusFileRead> {
    if (this.throwOnRead) {
      throw new Error('status store exploded');
    }
    return this.readValue;
  }
  async write(input: BuildDaemonStatusInput) {
    this.writes.push(input);
    if (this.throwOnWrite) {
      throw new Error('status write exploded');
    }
    return buildDaemonStatusRecord(input);
  }
}

class FakeLease implements Pick<DaemonLeasePort, 'acquire' | 'renew' | 'release' | 'read'> {
  readonly records = new Map<string, DaemonLeaseRecord>();
  readonly acquires: (LeaseAcquireRequest & { scope: string })[] = [];
  readonly renews: (LeaseRenewRequest & { scope: string })[] = [];
  readonly releases: (LeaseHoldRequest & { scope: string })[] = [];
  refusalReason: string | null = null;
  renewRefusal: string | null = null;
  throwOnRenew = false;
  hangOnRenew = false;
  releaseRefusal: string | null = null;
  throwOnReadScope: string | null = null;
  async read(scope: string): Promise<DaemonLeaseRecord | null> {
    if (scope === this.throwOnReadScope) {
      throw new Error('lease store exploded');
    }
    return this.records.get(scope) ?? null;
  }
  async acquire(request: LeaseAcquireRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.acquires.push(request);
    if (this.refusalReason !== null) {
      return { outcome: 'refused', reason: this.refusalReason };
    }
    const current = this.records.get(request.scope) ?? null;
    const fence = (current?.fence ?? 0) + 1;
    const lease: DaemonLeaseRecord = {
      version: DAEMON_RECORD_VERSION,
      scope: request.scope,
      holderId: request.holderId,
      fence,
      leaseUntilIso: request.leaseUntilIso,
    };
    this.records.set(request.scope, lease);
    return { outcome: 'ok', lease };
  }
  async renew(request: LeaseRenewRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.renews.push(request);
    if (this.throwOnRenew) {
      throw new Error('lease renew exploded');
    }
    if (this.hangOnRenew) {
      return never<DaemonLeaseResult>();
    }
    if (this.renewRefusal !== null) {
      return { outcome: 'refused', reason: this.renewRefusal };
    }
    const existing = this.records.get(request.scope);
    if (existing && Date.parse(request.nowIso) >= Date.parse(existing.leaseUntilIso)) {
      return { outcome: 'refused', reason: 'lease-expired' };
    }
    const lease: DaemonLeaseRecord = {
      version: DAEMON_RECORD_VERSION,
      scope: request.scope,
      holderId: request.holderId,
      fence: request.fence,
      leaseUntilIso: request.leaseUntilIso,
    };
    this.records.set(request.scope, existing ? { ...existing, ...lease } : lease);
    return { outcome: 'ok', lease };
  }
  async release(request: LeaseHoldRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.releases.push(request);
    if (this.releaseRefusal !== null) {
      return { outcome: 'refused', reason: this.releaseRefusal };
    }
    const existing = this.records.get(request.scope);
    return {
      outcome: 'ok',
      lease: existing ?? {
        version: DAEMON_RECORD_VERSION,
        scope: request.scope,
        holderId: request.holderId,
        fence: request.fence,
        leaseUntilIso: request.nowIso,
      },
    };
  }
}

class FakePause implements Pick<DaemonPausePort, 'read'> {
  state: DaemonPauseState = { state: 'clear', record: null };
  throwOnRead = false;
  async read(): Promise<DaemonPauseState> {
    if (this.throwOnRead) {
      throw new Error('pause marker exploded');
    }
    return this.state;
  }
}

class FakeHalt implements Pick<ConductorHaltPort, 'read'> {
  state: ConductorHaltState = { state: 'clear', record: null };
  async read(): Promise<ConductorHaltState> {
    return this.state;
  }
}

class FakeEvents implements Pick<DaemonEventProjectionPort, 'append'> {
  readonly events: DaemonEventRecord[] = [];
  async append(events: readonly DaemonEventRecord[]): Promise<{ appended: number }> {
    this.events.push(...events);
    return { appended: events.length };
  }
}

class FakeQueue implements Pick<MergeQueueRepositoryPort, 'listMergeEntries'> {
  entries: readonly MergeQueueEntryRecord[] = [];
  throwOnRead = false;
  calls = 0;
  async listMergeEntries(): Promise<readonly MergeQueueEntryRecord[]> {
    this.calls += 1;
    if (this.throwOnRead) {
      throw new Error('queue unreadable');
    }
    return this.entries;
  }
}

class FakeForge implements Pick<ForgeMergeReadPort, 'isConfigured'> {
  configured = true;
  isConfigured(): boolean {
    return this.configured;
  }
}

class FakeJournal implements Pick<LaneRunJournalPort, 'listForKey'> {
  readonly byKey = new Map<string, readonly LaneRunJournalEntryRecord[]>();
  readonly reads: string[] = [];
  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    this.reads.push(key);
    return this.byKey.get(key) ?? [];
  }
}

class FakeTickAttention implements Pick<ChainAttentionPort, 'raiseChainAttention'> {
  readonly raises: ChainAttentionCommand[] = [];
  result: RaiseChainAttentionResult = { outcome: 'raised', reasonCode: null };
  throwOnRaise = false;

  async raiseChainAttention(command: ChainAttentionCommand): Promise<RaiseChainAttentionResult> {
    this.raises.push(command);
    if (this.throwOnRaise) {
      throw new Error('attention store exploded');
    }
    return this.result;
  }
}

class FakeMergePass implements RunMergePassPort {
  readonly requests: RunMergePassRequest[] = [];
  result: RunMergePassResult = { outcome: 'completed', reasonCode: null, entries: [] };
  throwOnCall = false;
  async runMergePass(request: RunMergePassRequest): Promise<RunMergePassResult> {
    this.requests.push(request);
    if (this.throwOnCall) {
      throw new Error('merge pass failed');
    }
    return this.result;
  }
}

interface Harness {
  readonly useCase: RunDaemonTickUseCase;
  readonly status: FakeStatus;
  readonly lease: FakeLease;
  readonly pause: FakePause;
  readonly halt: FakeHalt;
  readonly events: FakeEvents;
  readonly queue: FakeQueue;
  readonly forge: FakeForge;
  readonly journal: FakeJournal;
  readonly mergePass: FakeMergePass;
  readonly now: () => string;
  readonly sleeps: number[];
  readonly run: (overrides?: Partial<RunDaemonTickRequest>) => Promise<RunDaemonTickResult>;
}

function makeHarness(overrides: {
  readonly previousStatus?: DaemonStatusRecord | null;
  readonly now?: string;
  readonly nowFn?: () => string;
  readonly mergePassResult?: RunMergePassResult;
  readonly queueEntries?: readonly MergeQueueEntryRecord[];
  readonly newUlid?: () => string;
  readonly chainRefreshMode?: 'shadow' | 'invalid';
  readonly chainAttention?: Pick<ChainAttentionPort, 'raiseChainAttention'>;
  readonly chainRefresh?: RefreshChainsPort;
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
  readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'> | null;
} = {}): Harness {
  const status = new FakeStatus();
  if (overrides.previousStatus !== undefined) {
    status.readValue =
      overrides.previousStatus === null
        ? { status: 'missing' }
        : { status: 'ok', record: overrides.previousStatus };
  }
  const lease = new FakeLease();
  const pause = new FakePause();
  const halt = new FakeHalt();
  const events = new FakeEvents();
  const queue = new FakeQueue();
  queue.entries = overrides.queueEntries ?? [];
  const forge = new FakeForge();
  const journal = new FakeJournal();
  const mergePass = new FakeMergePass();
  if (overrides.mergePassResult !== undefined) {
    mergePass.result = overrides.mergePassResult;
  }
  const now =
    overrides.nowFn ?? (() => overrides.now ?? NOW);
  const sleeps: number[] = [];
  let ulidSequence = 0;
  const deps: RunDaemonTickDependencies = {
    isProxy: types.isProxy,
    pause,
    halt,
    status,
    lease,
    events,
    queue,
    forge,
    journal,
    mergePass,
    now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    newUlid:
      overrides.newUlid ??
      (() => {
        ulidSequence += 1;
        return '0' + String(ulidSequence).padStart(25, '0');
      }),
    ...(overrides.chainRefreshMode !== undefined ? { chainRefreshMode: overrides.chainRefreshMode } : {}),
    ...(overrides.chainAttention !== undefined ? { chainAttention: overrides.chainAttention } : {}),
    ...(overrides.chainRefresh !== undefined ? { chainRefresh: overrides.chainRefresh } : {}),
    ...(overrides.killallHalt !== undefined ? { killallHalt: overrides.killallHalt } : {}),
    ...(overrides.killallTrainPause !== undefined ? { killallTrainPause: overrides.killallTrainPause } : {}),
  };
  const useCase = new RunDaemonTickUseCase(deps);
  const run = (requestOverrides: Partial<RunDaemonTickRequest> = {}) =>
    useCase.runTick({
      tickId: TICK_A,
      repositories: [repoRef(DIGEST_A), repoRef(DIGEST_B)],
      forgeReachable: true,
      ...requestOverrides,
    });
  return { useCase, status, lease, pause, halt, events, queue, forge, journal, mergePass, now, sleeps, run };
}

describe('RunDaemonTickUseCase (DT10a)', () => {
  it('two repositories become two job instances, two leases and two status records', async () => {
    const h = makeHarness();

    const result = await h.run();

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs).toHaveLength(2);
    expect(result.status?.repositories).toHaveLength(2);
    expect(result.status?.jobs.map((job) => job.jobId)).toEqual([
      `merge-pass:${DIGEST_A}`,
      `merge-pass:${DIGEST_B}`,
    ]);
    expect(result.status?.repositories.map((repository) => repository.repoDigest)).toEqual([
      DIGEST_A,
      DIGEST_B,
    ]);
    expect(h.lease.acquires.map((acquire) => acquire.scope)).toEqual([
      `merge/${DIGEST_A}`,
      `merge/${DIGEST_B}`,
    ]);
    expect(h.lease.releases.map((release) => release.scope)).toEqual([
      `merge/${DIGEST_A}`,
      `merge/${DIGEST_B}`,
    ]);
  });

  it('the merge pass is called with the repository, the digest, nowIso and deadlineIso', async () => {
    const h = makeHarness();

    await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(h.mergePass.requests).toHaveLength(1);
    const request = h.mergePass.requests[0];
    expect(request.repository).toEqual({ owner: 'fleet', repo: 'v2-a' });
    expect(request.repoDigest).toBe(DIGEST_A);
    expect(request.projectId).toBe('proj-1');
    expect(request.policy.policyRevision).toBe('rev-1');
    expect(request.deadlineIso).toBe(DEADLINE);
  });

  it('a job whose lease a live holder holds is skipped with lease-held', async () => {
    const h = makeHarness();
    h.lease.refusalReason = 'lease-held';

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'skipped', reasonCode: 'lease-held' });
    expect(h.lease.acquires).toHaveLength(1);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('the job filter keeps only the named job', async () => {
    const h = makeHarness();

    const result = await h.run({ jobFilter: [`merge-pass:${DIGEST_B}`] });

    expect(result.status?.jobs.map((job) => job.jobId)).toEqual([`merge-pass:${DIGEST_B}`]);
    expect(result.status?.repositories.map((repository) => repository.repoDigest)).toEqual([DIGEST_A, DIGEST_B]);
    expect(h.lease.acquires.map((acquire) => acquire.scope)).toEqual([`merge/${DIGEST_B}`]);
    expect(h.mergePass.requests).toHaveLength(1);
    expect(h.mergePass.requests[0].repoDigest).toBe(DIGEST_B);
  });

  it('a paused tick runs no job, writes a paused status and exits 0', async () => {
    const h = makeHarness();
    h.pause.state = {
      state: 'paused',
      record: { version: DAEMON_RECORD_VERSION, paused: true, changedAtIso: NOW },
    };

    const result = await h.run();

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.status?.paused).toBe(true);
    expect(result.status?.jobs).toHaveLength(0);
    expect(h.status.writes).toHaveLength(1);
    expect(h.status.writes[0].paused).toBe(true);
    expect(h.lease.acquires).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('an unreadable status store refuses the tick with exit 1 and writes no status', async () => {
    const h = makeHarness();
    h.status.readValue = { status: 'unreadable' };

    const result = await h.run();

    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('status-unreadable');
    expect(result.exitCode).toBe(1);
    expect(result.status).toBeNull();
    expect(result.jobs).toHaveLength(0);
    expect(h.status.writes).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('an unreachable forge skips every merge-pass job and exits 0', async () => {
    const h = makeHarness();

    const result = await h.run({ forgeReachable: false });

    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs.every((job) => job.outcome === 'skipped' && job.reasonCode === 'forge-unreachable')).toBe(true);
    expect(result.status?.repositories.every((repository) => repository.lastServedAtIso === null)).toBe(true);
    expect(h.lease.acquires).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('a budget-exhausted job exits 0 and is starved on the tenth consecutive tick', async () => {
    const previousRead = buildDaemonStatusRecord({
      tickId: TICK_A,
      startedAtIso: '2026-11-01T10:00:00.000Z',
      finishedAtIso: '2026-11-01T10:01:00.000Z',
      paused: false,
      halted: false,
      forgeReachable: true,
      jobs: [
        {
          jobId: `merge-pass:${DIGEST_A}`,
          outcome: 'budget-exhausted',
          reasonCode: null,
          leaseFence: null,
          durationMs: 0,
          nextNotBeforeIso: null,
          consecutiveBudgetExhausted: 9,
        },
      ],
      repositories: [],
      notifierCursor: null,
    });
    expect(previousRead.ok).toBe(true);
    if (!previousRead.ok) {
      throw new Error('fixture');
    }
    let nowCalls = 0;
    const h = makeHarness({
      previousStatus: previousRead.record,
      nowFn: () => {
        nowCalls += 1;
        return nowCalls === 1 ? NOW : '2026-11-01T12:00:46.000Z';
      },
    });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0].consecutiveBudgetExhausted).toBe(10);
    expect(result.status?.jobs[0].outcome).toBe('budget-exhausted');
    const status = result.status;
    if (status === null) {
      throw new Error('expected a status record');
    }
    const health = evaluateDaemonStatusHealth(status, NOW);
    expect(health.starvedJobIds).toContain(`merge-pass:${DIGEST_A}`);
  });

  it('the lease is released and the job is refused when the merge pass throws', async () => {
    const h = makeHarness();
    h.mergePass.throwOnCall = true;

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'job-failed' });
    expect(h.lease.releases).toHaveLength(1);
    expect(h.lease.releases[0].scope).toBe(`merge/${DIGEST_A}`);
    expect(h.lease.releases[0].holderId).toBe(TICK_A);
    expect(h.lease.releases[0].fence).toBe(1);
  });

  it('the tick writes the status through the status port and appends one job event per job', async () => {
    const h = makeHarness();

    await h.run();

    expect(h.status.writes).toHaveLength(1);
    expect(h.status.writes[0].jobs).toHaveLength(2);
    expect(h.events.events).toHaveLength(2);
    expect(h.events.events.every((event) => event.kind === 'job' && event.tickId === TICK_A)).toBe(true);
    expect(h.events.events.map((event) => event.jobId)).toEqual([
      `merge-pass:${DIGEST_A}`,
      `merge-pass:${DIGEST_B}`,
    ]);
  });

  it('a throwing ULID mint never fails the tick after the status was written', async () => {
    const h = makeHarness({
      newUlid: () => {
        throw new Error('ulid mint exploded');
      },
    });

    const result = await h.run();

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.status).not.toBeNull();
    expect(h.status.writes).toHaveLength(1);
    expect(h.events.events).toHaveLength(0);
  });

  it('a rejected status read refuses the tick as status-unreadable instead of throwing', async () => {
    const h = makeHarness();
    h.status.throwOnRead = true;

    const result = await h.run();

    expect(result.outcome).toBe('refused');
    expect(result.reasonCode).toBe('status-unreadable');
    expect(result.exitCode).toBe(1);
    expect(result.status).toBeNull();
    expect(result.jobs).toHaveLength(0);
    expect(h.status.writes).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });


  it('a repository with an invalid digest gets no job instance and refuses the tick', async () => {
    const h = makeHarness();
    const registry = new DaemonJobRegistry({ mergePass: h.mergePass });

    expect(registry.instances([repoRef(DIGEST_A), repoRef('not-a-digest')]).map((job) => job.jobId)).toEqual([
      `merge-pass:${DIGEST_A}`,
    ]);

    const result = await h.run({ repositories: [repoRef(DIGEST_A), repoRef('not-a-digest')] });

    expect(result).toMatchObject({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-repository', status: null });
    expect(h.status.writes).toHaveLength(0);
    expect(h.lease.acquires).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('a repeated repository refuses the tick, so one job runs per repository', async () => {
    const h = makeHarness();

    const sameDigest = await h.run({ repositories: [repoRef(DIGEST_A), repoRef(DIGEST_A, { repo: 'other' })] });
    const sameName = await h.run({ repositories: [repoRef(DIGEST_A), repoRef(DIGEST_B, { repo: 'V2-A' })] });

    expect(sameDigest).toMatchObject({ outcome: 'refused', exitCode: 1, reasonCode: 'duplicate-repository' });
    expect(sameName).toMatchObject({ outcome: 'refused', exitCode: 1, reasonCode: 'duplicate-repository' });
    expect(h.status.writes).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('malformed runtime requests become typed refusals and never throw', async () => {
    const h = makeHarness();
    const cases: readonly [unknown, string][] = [
      [null, 'invalid-request'],
      [{ tickId: 'tick-bad', repositories: [], forgeReachable: true }, 'invalid-tick-id'],
      [{ tickId: TICK_A, repositories: [], forgeReachable: true, budgetSeconds: 0 }, 'invalid-budget'],
      [{ tickId: TICK_A, repositories: [], forgeReachable: true, budgetSeconds: 4.5 }, 'invalid-budget'],
      [{ tickId: TICK_A, repositories: 'fleet/v2', forgeReachable: true }, 'invalid-repositories'],
      [{ tickId: TICK_A, repositories: [null], forgeReachable: true }, 'invalid-repository'],
      [{ tickId: TICK_A, repositories: [repoRef(DIGEST_A, { owner: '..' })], forgeReachable: true }, 'invalid-repository'],
      [{ tickId: TICK_A, repositories: [repoRef(DIGEST_A, { projectId: '' })], forgeReachable: true }, 'invalid-repository'],
      [
        {
          tickId: TICK_A,
          repositories: [repoRef(DIGEST_A, { policy: { policyRevision: 'rev-1' } as unknown as MergeRepoPolicy })],
          forgeReachable: true,
        },
        'invalid-repository',
      ],
      [
        {
          tickId: TICK_A,
          repositories: [repoRef(DIGEST_A, { policy: { ...mergePolicy(), veto: { mode: 'typo' } } as unknown as MergeRepoPolicy })],
          forgeReachable: true,
        },
        'invalid-repository',
      ],
      [{ tickId: TICK_A, repositories: [], forgeReachable: true, jobFilter: [1] }, 'invalid-job-filter'],
      [{ tickId: TICK_A, repositories: [] }, 'forge-probe-missing'],
      [{ tickId: TICK_A, repositories: [], forgeReachable: 'yes' }, 'forge-probe-missing'],
    ];

    const hostile = {
      get tickId(): string {
        throw new Error('getter exploded');
      },
    };
    await expect(h.useCase.runTick(hostile as unknown as RunDaemonTickRequest)).resolves.toMatchObject({
      outcome: 'refused',
      tickId: '',
      reasonCode: 'invalid-request',
    });

    for (const [request, reasonCode] of cases) {
      const result = await h.useCase.runTick(request as RunDaemonTickRequest);
      expect(result).toMatchObject({ outcome: 'refused', exitCode: 1, status: null, reasonCode });
    }
    expect(h.status.writes).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('a configured transport is not a passing probe: forge-touching jobs need both', async () => {
    const h = makeHarness();
    h.forge.configured = false;

    const unconfigured = await h.run({ forgeReachable: true });

    expect(unconfigured.exitCode).toBe(0);
    expect(unconfigured.status?.forgeReachable).toBe(false);
    expect(unconfigured.status?.jobs.every((job) => job.reasonCode === 'forge-unreachable')).toBe(true);

    h.forge.configured = true;
    const probeFailed = await h.run({ forgeReachable: false });

    expect(probeFailed.status?.jobs.every((job) => job.reasonCode === 'forge-unreachable')).toBe(true);
    expect(h.mergePass.requests).toHaveLength(0);
    expect(h.lease.acquires).toHaveLength(0);
  });

  it('the projection carries the journal entries the merge pass appended during the tick, then the job line', async () => {
    const key = `merge/${DIGEST_A}/42/0123456789ab/merge-pr`;
    const h = makeHarness({
      mergePassResult: {
        outcome: 'completed',
        reasonCode: null,
        entries: [
          { entryId: 'entry-1', head12: '0123456789ab', decision: 'journalled', reasonCode: 'would-merge', journalKey: key },
          { entryId: 'entry-2', head12: '0123456789ab', decision: 'no-action', reasonCode: 'checks-pending', journalKey: null },
        ],
      },
    });
    const journalEntry = (kind: 'intent' | 'result', recordedAtIso: string, entryId: string) =>
      ({
        version: 1,
        entryId,
        kind,
        key,
        runId: null,
        recordedAtIso,
        mode: null,
        expectedRevision: null,
        mintedId: null,
        outcome: kind === 'result' ? 'dry-run' : null,
        reasonCode: kind === 'result' ? 'would-merge' : null,
        detail: null,
        grantId: null,
        state: null,
      }) as LaneRunJournalEntryRecord;
    const during = '2026-11-01T12:00:01.000Z';
    h.journal.byKey.set(key, [
      journalEntry('intent', '2026-11-01T11:00:00.000Z', `0${'6'.repeat(25)}`),
      // stamped in the same millisecond as the job's start: written before this pass, never projected
      journalEntry('result', NOW, `0${'7'.repeat(25)}`),
      journalEntry('intent', during, `0${'8'.repeat(25)}`),
      journalEntry('result', during, `0${'9'.repeat(25)}`),
    ]);

    await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(h.journal.reads).toEqual([key]);
    expect(h.events.events.map((event) => [event.kind, event.key, event.entryId, event.outcome])).toEqual([
      ['intent', key, 'entry-1', null],
      ['result', key, null, 'dry-run'],
      ['job', null, null, 'completed'],
    ]);
    expect(h.events.events.every((event) => event.jobId === `merge-pass:${DIGEST_A}`)).toBe(true);
  });

  it('a refused lease release refuses the job so the held lease is visible', async () => {
    const h = makeHarness();
    h.lease.releaseRefusal = 'lease-moved';

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-release-failed', leaseFence: 1 });
    expect(h.mergePass.requests).toHaveLength(1);
  });

  it('a filtered-out repository keeps its status record and its previous lastServedAtIso', async () => {
    const served = '2026-11-01T11:59:00.000Z';
    const previousRead = buildDaemonStatusRecord({
      tickId: TICK_A,
      startedAtIso: '2026-11-01T11:59:00.000Z',
      finishedAtIso: '2026-11-01T11:59:30.000Z',
      paused: false,
      halted: false,
      forgeReachable: true,
      jobs: [],
      repositories: [
        { repoDigest: DIGEST_A, lastServedAtIso: served, queued: 3, ready: 1, parked: 1, headEntryId: null, lastMergedHead12: null },
      ],
      notifierCursor: null,
    });
    if (!previousRead.ok) {
      throw new Error('fixture');
    }
    const h = makeHarness({ previousStatus: previousRead.record });
    h.queue.throwOnRead = true;

    const result = await h.run({ jobFilter: [`merge-pass:${DIGEST_B}`] });

    const repoA = result.status?.repositories.find((repository) => repository.repoDigest === DIGEST_A);
    expect(repoA).toMatchObject({ lastServedAtIso: served, queued: 3, ready: 1, parked: 1 });
    expect(result.status?.repositories.find((repository) => repository.repoDigest === DIGEST_B)?.lastServedAtIso).toBe(NOW);
  });

  it('a failing pause read pauses the tick (fail closed); a halted tick still runs and records the halt', async () => {
    const paused = makeHarness();
    paused.pause.throwOnRead = true;

    const pausedResult = await paused.run();

    expect(pausedResult).toMatchObject({ outcome: 'completed', exitCode: 0 });
    expect(pausedResult.status?.paused).toBe(true);
    expect(paused.mergePass.requests).toHaveLength(0);

    const halted = makeHarness();
    halted.halt.state = { state: 'unreadable' };

    const haltedResult = await halted.run({ repositories: [repoRef(DIGEST_A)] });

    expect(haltedResult.status?.halted).toBe(true);
    expect(halted.mergePass.requests).toHaveLength(1);
  });

  it('a failing lease read refuses that job only; the tick still writes its status', async () => {
    const h = makeHarness();
    h.lease.throwOnReadScope = `merge/${DIGEST_A}`;

    const result = await h.run();

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs).toEqual([
      expect.objectContaining({ jobId: `merge-pass:${DIGEST_A}`, outcome: 'refused', reasonCode: 'lease-unreadable' }),
      expect.objectContaining({ jobId: `merge-pass:${DIGEST_B}`, outcome: 'completed' }),
    ]);
    expect(h.mergePass.requests.map((request) => request.repoDigest)).toEqual([DIGEST_B]);
  });

  it('a malformed or failing lease acquire refuses the job and releases the expected fence', async () => {
    const malformed = makeHarness();
    malformed.lease.acquire = async (request) => {
      malformed.lease.acquires.push(request);
      return { outcome: 'ok' } as unknown as DaemonLeaseResult;
    };

    const result = await malformed.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.outcome).toBe('completed');
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-unreadable', leaseFence: null });
    expect(malformed.mergePass.requests).toHaveLength(0);
    expect(malformed.lease.releases).toEqual([
      expect.objectContaining({ scope: `merge/${DIGEST_A}`, holderId: TICK_A, fence: 1 }),
    ]);

    const foreign = makeHarness();
    foreign.lease.acquire = async (request) => ({
      outcome: 'ok',
      lease: {
        version: DAEMON_RECORD_VERSION,
        scope: request.scope,
        holderId: `tick-0${'2'.repeat(25)}`,
        fence: 7,
        leaseUntilIso: request.leaseUntilIso,
      },
    });
    const garbage = makeHarness();
    garbage.lease.acquire = async () => 'ok' as unknown as DaemonLeaseResult;
    const hostile = makeHarness();
    hostile.lease.acquire = async () =>
      ({
        get outcome(): string {
          throw new Error('getter exploded');
        },
      }) as unknown as DaemonLeaseResult;

    const foreignResult = await foreign.run({ repositories: [repoRef(DIGEST_A)] });
    const garbageResult = await garbage.run({ repositories: [repoRef(DIGEST_A)] });
    const hostileResult = await hostile.run({ repositories: [repoRef(DIGEST_A)] });

    for (const [harness, outcome] of [
      [foreign, foreignResult],
      [garbage, garbageResult],
      [hostile, hostileResult],
    ] as const) {
      expect(outcome.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-unreadable' });
      expect(harness.mergePass.requests).toHaveLength(0);
      expect(harness.lease.releases).toEqual([expect.objectContaining({ fence: 1, holderId: TICK_A })]);
    }

    const failing = makeHarness();
    failing.lease.acquire = async () => {
      throw new Error('lease write exploded');
    };

    const failed = await failing.run({ repositories: [repoRef(DIGEST_A)] });

    expect(failed.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-unreadable' });
    expect(failing.lease.releases).toHaveLength(1);
    expect(failing.mergePass.requests).toHaveLength(0);
  });

  it('an acquired lease that differs in any field from the decided one is refused and released', async () => {
    const h = makeHarness();
    h.lease.acquire = async (request) => ({
      outcome: 'ok',
      lease: {
        version: DAEMON_RECORD_VERSION,
        scope: request.scope,
        holderId: request.holderId,
        fence: 1,
        leaseUntilIso: '2099-01-01T00:00:00.000Z',
      },
    });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-unreadable' });
    expect(h.mergePass.requests).toHaveLength(0);
    expect(h.lease.releases).toHaveLength(1);
  });

  it('a release answered ok without the released lease is not a confirmed release', async () => {
    const answers: unknown[] = [
      { outcome: 'ok' },
      { outcome: 'ok', lease: {} },
      { outcome: 'ok', lease: { version: 1, scope: `merge/${DIGEST_A}`, holderId: TICK_A, fence: 2, leaseUntilIso: NOW } },
    ];
    for (const answer of answers) {
      const h = makeHarness();
      h.lease.release = async (request) => {
        h.lease.releases.push(request);
        return answer as DaemonLeaseResult;
      };

      const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

      expect(result.exitCode).toBe(1);
      expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'lease-release-failed' });
    }
  });

  it('the journal projection stops at the deadline, also inside one key', async () => {
    const key = `merge/${DIGEST_A}/42/0123456789ab/merge-pr`;
    let nowCalls = 0;
    const h = makeHarness({
      // start, job start, the job's timer, the lease release, job end, queue read, finish, the key's budget check: all inside the budget; then past it
      nowFn: () => {
        nowCalls += 1;
        return nowCalls <= 8 ? NOW : '2026-11-01T12:00:44.000Z';
      },
      mergePassResult: {
        outcome: 'completed',
        reasonCode: null,
        entries: [{ entryId: 'entry-1', head12: '0123456789ab', decision: 'journalled', reasonCode: null, journalKey: key }],
      },
    });
    const entry = {
      version: 1,
      entryId: `0${'8'.repeat(25)}`,
      kind: 'intent',
      key,
      runId: null,
      recordedAtIso: '2026-11-01T12:00:01.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    } as LaneRunJournalEntryRecord;
    h.journal.byKey.set(key, [entry, entry]);

    await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(h.journal.reads).toEqual([key]);
    expect(h.events.events.map((event) => event.kind)).toEqual(['job']);
  });

  it('a malformed status write answer or previous record is a typed refusal', async () => {
    const h = makeHarness();
    h.status.write = async (input) => {
      h.status.writes.push(input);
      return { ok: true, record: {} } as unknown as DaemonStatusRead;
    };

    const written = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(written).toMatchObject({ outcome: 'refused', reasonCode: 'status-write-failed', status: null });

    const previous = makeHarness();
    previous.status.readValue = { status: 'ok', record: {} as unknown as DaemonStatusRecord };

    const read = await previous.run();

    expect(read).toMatchObject({ outcome: 'refused', reasonCode: 'status-unreadable' });
    expect(previous.mergePass.requests).toHaveLength(0);
  });

  it('a failing status write refuses the tick as status-write-failed', async () => {
    const h = makeHarness();
    h.status.throwOnWrite = true;

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result).toMatchObject({ outcome: 'refused', exitCode: 1, reasonCode: 'status-write-failed', status: null });
    expect(h.lease.releases).toHaveLength(1);
  });

  it('past the deadline no job, queue read or journal read starts (D-DT9)', async () => {
    let nowCalls = 0;
    const h = makeHarness({
      nowFn: () => {
        nowCalls += 1;
        return nowCalls === 1 ? NOW : '2026-11-01T12:00:44.000Z';
      },
    });

    const result = await h.run();

    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs.every((job) => job.outcome === 'budget-exhausted')).toBe(true);
    expect(h.lease.acquires).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
    expect(h.queue.calls).toBe(0);
  });

  it('a clock that throws or goes malformed after the start keeps every stamp valid', async () => {
    let nowCalls = 0;
    const h = makeHarness({
      nowFn: () => {
        nowCalls += 1;
        if (nowCalls === 1) {
          return NOW;
        }
        if (nowCalls % 2 === 0) {
          throw new Error('clock exploded');
        }
        return 'not-a-time';
      },
    });

    const result = await h.run();

    expect(result.outcome).toBe('completed');
    expect(result.status?.finishedAtIso).toBe(NOW);
    expect(result.status?.jobs.every((job) => job.durationMs === 0)).toBe(true);
  });

  it('a malformed or secret-shaped merge pass answer is recorded as a typed refusal', async () => {
    const h = makeHarness({
      mergePassResult: { outcome: 'refused', reasonCode: 'ghp_' + 'a'.repeat(36), entries: [] },
    });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.outcome).toBe('completed');
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'merge-pass-refused' });

    const fresh = makeHarness({ mergePassResult: null as unknown as RunMergePassResult });
    const malformed = await fresh.run({ repositories: [repoRef(DIGEST_A)] });

    expect(malformed.status?.jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'merge-pass-malformed' });
  });
});

describe('RunDaemonTickUseCase (DT10b): interval, settle and input bounds', () => {
  function staleStatus(finishedAtIso: string): DaemonStatusRecord {
    const built = buildDaemonStatusRecord({
      tickId: TICK_A,
      startedAtIso: finishedAtIso,
      finishedAtIso,
      paused: false,
      halted: false,
      forgeReachable: true,
      jobs: [],
      repositories: [],
      notifierCursor: null,
    });
    if (!built.ok) {
      throw new Error('fixture status must build');
    }
    return built.record;
  }

  it('settleSeconds is forwarded: a stale status settles for settleSeconds, 0 skips the sleep', async () => {
    // 10 minutes before NOW is far beyond three 60 s intervals.
    const previous = staleStatus('2026-11-01T11:50:00.000Z');
    const withSettle = makeHarness({ previousStatus: previous });
    await withSettle.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 7 });
    expect(withSettle.sleeps).toEqual([7_000]);

    const zero = makeHarness({ previousStatus: previous });
    const result = await zero.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 0 });
    expect(result.outcome).toBe('completed');
    expect(zero.sleeps).toEqual([]);
  });

  it('caps the settle delay to the time left before the tick deadline and skips it when none is left', async () => {
    const previous = staleStatus('2026-11-01T11:50:00.000Z');
    const capped = makeHarness({ previousStatus: previous });
    await capped.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 600, budgetSeconds: 3 });
    expect(capped.sleeps).toHaveLength(1);
    expect(capped.sleeps[0]).toBeLessThanOrEqual(3_000);

    // The clock has already passed the caller's deadline: nothing remains, so no settle sleep.
    const spent = makeHarness({ previousStatus: previous });
    const result = await spent.run({
      repositories: [repoRef(DIGEST_A)],
      settleSeconds: 600,
      deadlineIso: '2026-11-01T11:59:59.000Z',
    });
    expect(result.outcome).toBe('completed');
    expect(spent.sleeps).toEqual([]);
  });

  it('measures the settle cap at the sleep, not at the tick start: planning time already spent is subtracted', async () => {
    const previous = staleStatus('2026-11-01T11:50:00.000Z');
    const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1_000).toISOString();
    const clockAfterFirst = (seconds: number) => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1 ? NOW : at(seconds);
      };
    };
    // Two seconds of a three second budget went on the reads before the settle: at most one second remains.
    const partly = makeHarness({ previousStatus: previous, nowFn: clockAfterFirst(2) });
    await partly.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 3, budgetSeconds: 3 });
    expect(partly.sleeps).toHaveLength(1);
    expect(partly.sleeps[0]).toBeLessThanOrEqual(1_000);

    // The reads used the whole budget: no settle sleep at all.
    const whole = makeHarness({ previousStatus: previous, nowFn: clockAfterFirst(3) });
    await whole.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 3, budgetSeconds: 3 });
    expect(whole.sleeps).toEqual([]);
  });

  it('fails closed on a stale clock at the settle: a throwing or malformed fresh read skips the sleep and spends the budget', async () => {
    const previous = staleStatus('2026-11-01T11:50:00.000Z');
    const bad: Array<[string, () => string]> = [
      ['throws', () => { throw new Error('clock down'); }],
      ['malformed', () => 'not-a-time'],
    ];
    for (const [label, failure] of bad) {
      let calls = 0;
      const h = makeHarness({
        previousStatus: previous,
        nowFn: () => {
          calls += 1;
          return calls === 1 ? NOW : failure();
        },
      });
      const result = await h.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 7 });
      expect(result.outcome, label).toBe('completed');
      expect(h.sleeps, label).toEqual([]);
      expect(result.jobs.length, label).toBeGreaterThan(0);
      expect(result.jobs.every((job) => job.outcome === 'budget-exhausted'), label).toBe(true);
    }
  });

  it('honours a caller deadline: an elapsed deadline starts no job, and a malformed one refuses the tick', async () => {
    const h = makeHarness();
    const result = await h.run({ repositories: [repoRef(DIGEST_A)], deadlineIso: '2026-11-01T11:59:59.000Z' });
    expect(result.outcome).toBe('completed');
    expect(result.jobs.every((job) => job.outcome === 'budget-exhausted')).toBe(true);
    expect(h.mergePass.requests).toHaveLength(0);

    const bad = await makeHarness().run({ deadlineIso: 'tomorrow' });
    expect(bad).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-deadline' });
  });

  it('intervalSeconds governs staleness: 120 s keeps a 5-minute-old status fresh, the default does not', async () => {
    const previous = staleStatus('2026-11-01T11:55:00.000Z');
    const wide = makeHarness({ previousStatus: previous });
    await wide.run({ repositories: [repoRef(DIGEST_A)], intervalSeconds: 120, settleSeconds: 9 });
    expect(wide.sleeps).toEqual([]);

    const narrow = makeHarness({ previousStatus: previous });
    await narrow.run({ repositories: [repoRef(DIGEST_A)], settleSeconds: 9 });
    expect(narrow.sleeps).toEqual([9_000]);
  });

  it('refuses an invalid interval or settle without calling any port', async () => {
    for (const bad of [0, 3601, 1.5, '60' as unknown as number]) {
      const h = makeHarness();
      const result = await h.run({ intervalSeconds: bad });
      expect(result).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-interval' });
      expect(h.status.writes).toHaveLength(0);
    }
    for (const bad of [-1, 601, 0.5, '5' as unknown as number]) {
      const h = makeHarness();
      const result = await h.run({ settleSeconds: bad });
      expect(result).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-settle' });
      expect(h.status.writes).toHaveLength(0);
    }
    // A non-finite number is not plain data, so the request is refused as a whole.
    for (const bad of [{ intervalSeconds: Number.NaN }, { settleSeconds: Number.POSITIVE_INFINITY }]) {
      const h = makeHarness();
      const result = await h.run(bad);
      expect(result).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-request' });
      expect(h.status.writes).toHaveLength(0);
    }
  });

  it('refuses sparse or oversized repositories and job filters cleanly', async () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparseRepositories = [repoRef(DIGEST_A), , repoRef(DIGEST_B)] as unknown as DaemonRepositoryRef[];
    const sparse = await makeHarness().run({ repositories: sparseRepositories });
    expect(sparse).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-request' });

    const many = Array.from({ length: 65 }, (_, index) =>
      repoRef(index.toString(16).padStart(12, '0'), { repo: `repo-${index}` }),
    );
    const tooMany = await makeHarness().run({ repositories: many });
    expect(tooMany).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-repositories' });

    // eslint-disable-next-line no-sparse-arrays
    const sparseFilter = [`merge-pass:${DIGEST_A}`, , `merge-pass:${DIGEST_B}`] as unknown as string[];
    expect(await makeHarness().run({ jobFilter: sparseFilter })).toMatchObject({
      outcome: 'refused',
      reasonCode: 'invalid-request',
    });
    const bigFilter = Array.from({ length: 65 }, () => `merge-pass:${DIGEST_A}`);
    expect(await makeHarness().run({ jobFilter: bigFilter })).toMatchObject({
      outcome: 'refused',
      reasonCode: 'invalid-job-filter',
    });
    expect(await makeHarness().run({ jobFilter: ['x'.repeat(65)] })).toMatchObject({
      outcome: 'refused',
      reasonCode: 'invalid-job-filter',
    });
    expect(await makeHarness().run({ jobFilter: [''] })).toMatchObject({
      outcome: 'refused',
      reasonCode: 'invalid-job-filter',
    });
  });
});

describe('RunDaemonTickUseCase invalid chain-refresh mode (CO8a)', () => {
  it('runs the merge pass, skips chain refresh with the typed outcome and exits 0 when attention is raised', async () => {
    const attention = new FakeTickAttention();
    const h = makeHarness({ chainRefreshMode: 'invalid', chainAttention: attention });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs.map((job) => job.jobId)).toEqual([
      `merge-pass:${DIGEST_A}`,
      `chain-refresh:${DIGEST_A}`,
    ]);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed' });
    expect(result.status?.jobs[1]).toMatchObject({ outcome: 'skipped', reasonCode: 'chain-refresh-mode-invalid' });
    expect(attention.raises).toHaveLength(1);
  });

  it('exits 1 and records the chain-refresh job refused when the attention store refuses the raise', async () => {
    const attention = new FakeTickAttention();
    attention.result = { outcome: 'refused', reasonCode: 'store-unreadable' };
    const h = makeHarness({ chainRefreshMode: 'invalid', chainAttention: attention });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed' });
    expect(result.status?.jobs[1]).toMatchObject({ outcome: 'refused', reasonCode: 'chain-refresh-attention-refused' });
  });

  it('exits 1 and records the chain-refresh job refused when the attention raise throws', async () => {
    const attention = new FakeTickAttention();
    attention.throwOnRaise = true;
    const h = makeHarness({ chainRefreshMode: 'invalid', chainAttention: attention });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[1]).toMatchObject({ outcome: 'refused', reasonCode: 'chain-refresh-attention-failed' });
  });
});

describe('RunDaemonTickUseCase chain refresh under an operator halt (OG7b5)', () => {
  const HALTED: ConductorHaltState = { state: 'halted', record: { version: 1, halted: true, changedAtIso: NOW } };
  const refreshJobId = `chain-refresh:${DIGEST_A}`;

  function refreshAnswering(reasonCode: string): RefreshChainsPort {
    return { runRefreshChains: async () => ({ outcome: 'refused', reasonCode, chains: [] }) };
  }

  it('a halted chain-refresh job is recorded skipped, the tick exits 0 and the status is healthy', async () => {
    const h = makeHarness({ chainRefresh: refreshAnswering('halted') });
    h.halt.state = HALTED;

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(0);
    expect(result.status?.exitCode).toBe(0);
    expect(result.status?.halted).toBe(true);
    expect(result.status?.jobs[1]).toMatchObject({ jobId: refreshJobId, outcome: 'skipped', reasonCode: 'halted' });
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed' });
    const status = result.status;
    if (status === null) {
      throw new Error('expected a status record');
    }
    expect(evaluateDaemonStatusHealth(status, NOW)).toMatchObject({ healthy: true, exitCode: 0, reasons: [], refusedJobIds: [] });
    expect(h.events.events.filter((event) => event.jobId === refreshJobId)).toEqual([
      expect.objectContaining({ kind: 'job', outcome: 'skipped', reasonCode: 'halted' }),
    ]);
  });

  it('a halted refusal with an unreadable halt marker stays refused and the tick exits 1', async () => {
    const h = makeHarness({ chainRefresh: refreshAnswering('halted') });
    h.halt.state = { state: 'unreadable' };

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[1]).toMatchObject({ outcome: 'refused', reasonCode: 'halted' });
    const status = result.status;
    if (status === null) {
      throw new Error('expected a status record');
    }
    expect(evaluateDaemonStatusHealth(status, NOW).reasons).toEqual(['job-refused']);
  });

  it('another refusal reason still exits 1 while the conductor is halted', async () => {
    const h = makeHarness({ chainRefresh: refreshAnswering('invalid-request') });
    h.halt.state = HALTED;

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.exitCode).toBe(1);
    expect(result.status?.jobs[1]).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-request' });
  });
});

describe('RunDaemonTickUseCase killall halt and train-pause guards (KA3-1)', () => {
  it('treats tick as halted when killallHalt is halted even if conductor halt is clear', async () => {
    // Guard: `readHalt()` folds `isKillallHalted` into a clear conductor halt
    // as `{ state: 'unreadable' }` (fail closed), so the plan records the
    // halt exactly as it does for an unreadable conductor marker.
    const h = makeHarness({
      killallHalt: { read: async () => ({ state: 'halted' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
    });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.outcome).toBe('completed');
    expect(result.status?.halted).toBe(true);
  });

  it('treats tick as halted when killallHalt is unreadable even if conductor halt is clear', async () => {
    // Guard: `isKillallHalted` fails closed on an 'unreadable' marker.
    const h = makeHarness({
      killallHalt: { read: async () => ({ state: 'unreadable' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
    });

    const result = await h.run({ repositories: [repoRef(DIGEST_A)] });

    expect(result.status?.halted).toBe(true);
  });

  it('treats tick as paused when killallTrainPause is paused even if daemon pause is clear', async () => {
    // Guard: `readPause()` folds `isKillallTrainPaused` into a clear daemon
    // pause as `{ state: 'unreadable' }` (fail closed), so the tick pauses
    // and runs no job.
    const h = makeHarness({
      killallTrainPause: { read: async () => ({ status: 'paused' }) } as unknown as Pick<KillallTrainPausePort, 'read'>,
    });

    const result = await h.run();

    expect(result.exitCode).toBe(0);
    expect(result.status?.paused).toBe(true);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('treats tick as paused when killallTrainPause is unreadable even if daemon pause is clear', async () => {
    // Guard: `isKillallTrainPaused` fails closed on an 'unreadable' pause.
    const h = makeHarness({
      killallTrainPause: { read: async () => ({ status: 'unreadable' }) } as unknown as Pick<KillallTrainPausePort, 'read'>,
    });

    const result = await h.run();

    expect(result.status?.paused).toBe(true);
  });
});

/** A port call that never settles. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** Records the result once the run settles, so a test can see it is still pending. */
function watch(run: Promise<RunDaemonTickResult>): { result: RunDaemonTickResult | null } {
  const seen: { result: RunDaemonTickResult | null } = { result: null };
  void run.then((result) => {
    seen.result = result;
  });
  return seen;
}

describe('RunDaemonTickUseCase deadlines', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not release the job lease when runOneJob times out waiting for job.pass', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let rejectPass: ((reason: unknown) => void) | undefined;
    h.mergePass.runMergePass = () =>
      new Promise<RunMergePassResult>((_resolve, reject) => {
        rejectPass = reject;
      });

    try {
      const seen = watch(h.run());
      await vi.advanceTimersByTimeAsync(46_999);
      expect(seen.result).toBeNull();
      await vi.advanceTimersByTimeAsync(1);

      expect(seen.result).toMatchObject({ outcome: 'completed', exitCode: 1, tickId: TICK_A });
      expect(seen.result?.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
        ['refused', 'job-timed-out'],
        ['budget-exhausted', null],
      ]);
      // The lease stays held until it naturally expires; a next tick must not
      // take the same scope while the timed-out pass may still be running.
      expect(h.lease.releases).toHaveLength(0);

      // A late rejection from the still-pending pass must not be an unhandled rejection.
      rejectPass?.(new Error('late pass failure'));
      await vi.advanceTimersByTimeAsync(1);
      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('renews the job lease past the next tick from timeout time when runOneJob times out', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const startedAtIso = new Date().toISOString();
    const h = makeHarness({ nowFn: () => new Date().toISOString() });
    h.mergePass.runMergePass = () => never<RunMergePassResult>();

    const seen = watch(h.run({ repositories: [repoRef(DIGEST_A)] }));
    await vi.advanceTimersByTimeAsync(46_999);
    expect(seen.result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    const timedOutAtIso = new Date(Date.parse(startedAtIso) + 47_000).toISOString();
    expect(seen.result?.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
      ['refused', 'job-timed-out'],
    ]);
    expect(h.lease.releases).toHaveLength(0);
    expect(h.lease.renews).toHaveLength(1);
    expect(h.lease.renews[0]).toMatchObject({
      scope: `merge/${DIGEST_A}`,
      holderId: TICK_A,
      fence: 1,
      nowIso: timedOutAtIso,
    });
    // The pass timed out while its lease was still held, so the renewal found
    // that lease and moved its expiry past the next tick.
    expect(Date.parse(timedOutAtIso)).toBeLessThan(Date.parse(h.lease.acquires[0].leaseUntilIso));
    const heldMs = Date.parse(h.lease.renews[0].leaseUntilIso) - Date.parse(timedOutAtIso);
    expect(heldMs).toBeGreaterThanOrEqual(90_000);
    expect(heldMs).toBeLessThanOrEqual(LANE_RUN_LEASE_MAX_MS);
    expect(Date.parse(h.lease.renews[0].leaseUntilIso)).toBeGreaterThan(Date.parse(startedAtIso) + 60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times a full-budget job out before its lease expires and renews the lease past the next tick', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const startedAtIso = new Date().toISOString();
    const h = makeHarness({ nowFn: () => new Date().toISOString() });
    h.mergePass.runMergePass = () => never<RunMergePassResult>();

    const seen = watch(h.run({ repositories: [repoRef(DIGEST_A)], budgetSeconds: 600 }));

    // The longest lease a holder may take is 600 s, so the job lease lapses
    // before the deadline's grace (602 s) ends: the pass must time out while
    // its lease is still held, and the tick must have settled by the moment
    // the original lease would have expired.
    await vi.advanceTimersByTimeAsync(LANE_RUN_LEASE_MAX_MS);

    expect(seen.result?.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
      ['refused', 'job-timed-out'],
    ]);
    expect(h.lease.releases).toHaveLength(0);
    expect(h.lease.renews).toHaveLength(1);
    const originalLeaseUntilIso = h.lease.acquires[0].leaseUntilIso;
    expect(Date.parse(originalLeaseUntilIso) - Date.parse(startedAtIso)).toBe(LANE_RUN_LEASE_MAX_MS);
    const timedOutAtMs = Date.parse(h.lease.renews[0].nowIso);
    expect(timedOutAtMs).toBeLessThan(Date.parse(originalLeaseUntilIso));
    // The pass times out one lease call before the lease lapses, so the
    // renewal still finds the lease held.
    expect(Date.parse(originalLeaseUntilIso) - timedOutAtMs).toBeGreaterThanOrEqual(2_000);
    expect(h.lease.records.get(`merge/${DIGEST_A}`)?.leaseUntilIso).toBe(h.lease.renews[0].leaseUntilIso);
    const renewedMs = Date.parse(h.lease.renews[0].leaseUntilIso) - timedOutAtMs;
    expect(renewedMs).toBeGreaterThan(60_000);
    expect(renewedMs).toBeLessThanOrEqual(LANE_RUN_LEASE_MAX_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps job-timed-out outcome and never releases the lease when timeout lease renewal fails or throws', async () => {
    const cases = [
      { name: 'throws', extraMs: 0 },
      { name: 'refused', extraMs: 0 },
      { name: 'slow', extraMs: 5_000 },
    ] as const;

    for (const testCase of cases) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const h = makeHarness({ nowFn: () => new Date().toISOString() });
      h.mergePass.runMergePass = () => never<RunMergePassResult>();
      if (testCase.name === 'throws') {
        h.lease.throwOnRenew = true;
      } else if (testCase.name === 'refused') {
        h.lease.renewRefusal = 'io-error';
      } else {
        h.lease.hangOnRenew = true;
      }
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        const seen = watch(h.run({ repositories: [repoRef(DIGEST_A)] }));
        await vi.advanceTimersByTimeAsync(46_999);
        expect(seen.result).toBeNull();
        await vi.advanceTimersByTimeAsync(1 + testCase.extraMs);

        expect(seen.result?.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
          ['refused', 'job-timed-out'],
        ]);
        expect(h.lease.renews).toHaveLength(1);
        expect(h.lease.releases).toHaveLength(0);
        expect(unhandled).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        vi.useRealTimers();
      }
    }
  });

  it('completes a job whose lease release takes longer than two seconds inside the tick budget', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.lease.release = async (request) => {
      h.lease.releases.push(request);
      const lease = h.lease.records.get(request.scope);
      if (lease === undefined) {
        throw new Error('fixture must acquire the lease before release');
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10_000));
      return { outcome: 'ok', lease };
    };

    const seen = watch(h.run({ repositories: [repoRef(DIGEST_A)] }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(seen.result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(seen.result).toMatchObject({ outcome: 'completed', exitCode: 0 });
    expect(seen.result?.jobs).toEqual([expect.objectContaining({ outcome: 'completed' })]);
    expect(h.lease.records.get(`merge/${DIGEST_A}`)).toEqual({
      version: 1,
      scope: `merge/${DIGEST_A}`,
      holderId: TICK_A,
      fence: 1,
      leaseUntilIso: '2026-11-01T12:00:55.000Z',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records lease-release-failed when a finished job cannot release its lease in time', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.lease.release = () => never<DaemonLeaseResult>();

    const seen = watch(h.run());
    await vi.advanceTimersByTimeAsync(44_999);
    expect(seen.result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(seen.result).toMatchObject({ outcome: 'completed', exitCode: 1 });
    expect(seen.result?.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
      ['refused', 'lease-release-failed'],
      ['budget-exhausted', null],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the job lease when job.pass finishes or throws before the timeout', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.mergePass.runMergePass = (request) =>
      request.repoDigest === DIGEST_A
        ? Promise.reject(new Error('merge pass exploded'))
        : Promise.resolve({ outcome: 'completed', reasonCode: null, entries: [] });

    const result = await h.run();

    expect(result.jobs.map((job) => [job.outcome, job.reasonCode])).toEqual([
      ['refused', 'job-failed'],
      ['completed', null],
    ]);
    expect(h.lease.releases.map((release) => [release.scope, release.fence])).toEqual([
      [`merge/${DIGEST_A}`, 1],
      [`merge/${DIGEST_B}`, 1],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses with tick-timed-out when a port call hangs past the outer tick deadline', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.status.read = () => never<DaemonStatusFileRead>();

    const seen = watch(h.run());
    await vi.advanceTimersByTimeAsync(49_999);
    expect(seen.result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(seen.result).toEqual({
      outcome: 'refused',
      exitCode: 1,
      tickId: TICK_A,
      status: null,
      jobs: [],
      reasonCode: 'tick-timed-out',
    });
    expect(h.lease.acquires).toHaveLength(0);
  });

  it('does not time out at once when the deadline is further off than a timer can hold', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.mergePass.runMergePass = () =>
      new Promise<RunMergePassResult>((resolve) => {
        setTimeout(() => resolve({ outcome: 'completed', reasonCode: null, entries: [] }), 10);
      });

    const seen = watch(h.run({ repositories: [repoRef(DIGEST_A)], deadlineIso: '2027-11-01T12:00:00.000Z' }));
    await vi.advanceTimersByTimeAsync(10);

    expect(seen.result).toMatchObject({ outcome: 'completed', exitCode: 0 });
  });

  it('completes a tick that settles in time, acquiring and releasing each lease and leaving no timer', async () => {
    vi.useFakeTimers();
    const h = makeHarness();

    const result = await h.run();

    expect(result).toMatchObject({ outcome: 'completed', exitCode: 0 });
    expect(h.lease.acquires).toHaveLength(2);
    expect(h.lease.releases).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('RunDaemonTickUseCase request reading', () => {
  const valid = () => ({ tickId: TICK_A, repositories: [repoRef(DIGEST_A)], forgeReachable: true });

  it('refuses null, undefined, Proxy, throwing getter, sparse array, undefined-valued key, and __proto__ request inputs without calling ports', async () => {
    const h = makeHarness();
    let reads = 0;
    let traps = 0;
    let getterRuns = 0;
    const statusRead = h.status.read.bind(h.status);
    h.status.read = () => {
      reads += 1;
      return statusRead();
    };
    const proxy = new Proxy(valid(), {
      get(target, key, receiver) {
        traps += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const getter = Object.defineProperty({ ...valid() }, 'tickId', {
      enumerable: true,
      get(): string {
        getterRuns += 1;
        throw new Error('getter exploded');
      },
    });
    const sparse = new Array<DaemonRepositoryRef>(2);
    sparse[1] = repoRef(DIGEST_A);
    const cases: readonly [unknown, string][] = [
      [null, ''],
      [undefined, ''],
      [proxy, ''],
      [getter, ''],
      [{ ...valid(), repositories: sparse }, ''],
      [{ ...valid(), jobFilter: new Array<string>(1) }, ''],
      [{ ...valid(), jobFilter: undefined }, ''],
      [{ ...valid(), repositories: new Array(1_025).fill(null) }, ''],
      [JSON.parse(`{"__proto__": {}, ${JSON.stringify(valid()).slice(1)}`), TICK_A],
      [{ ...valid(), constructor: 'x' }, TICK_A],
      [{ ...valid(), prototype: 'x' }, TICK_A],
    ];

    for (const [request, tickId] of cases) {
      await expect(h.useCase.runTick(request as RunDaemonTickRequest)).resolves.toEqual({
        outcome: 'refused',
        exitCode: 1,
        tickId,
        status: null,
        jobs: [],
        reasonCode: 'invalid-request',
      });
    }
    expect({ reads, traps, getterRuns }).toEqual({ reads: 0, traps: 0, getterRuns: 0 });
    expect(h.status.writes).toHaveLength(0);
    expect(h.lease.acquires).toHaveLength(0);
    expect(h.mergePass.requests).toHaveLength(0);
  });

  it('does not see a change the caller makes to the request after the tick starts', async () => {
    const h = makeHarness();
    const request = valid();

    const run = h.useCase.runTick(request);
    request.repositories.push(repoRef(DIGEST_B));
    const result = await run;

    expect(result.jobs.map((job) => job.jobId)).toEqual([`merge-pass:${DIGEST_A}`]);
  });
});
