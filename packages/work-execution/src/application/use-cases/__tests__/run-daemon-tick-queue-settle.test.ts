import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { DaemonJobRegistry, RunDaemonTickUseCase } from '../RunDaemonTickUseCase.use-case.js';
import type { RunDaemonTickDependencies } from '../RunDaemonTickUseCase.use-case.js';
import type { SettleMergeQueueRequest, SettleMergeQueueResult } from '../SettleMergeQueueUseCase.use-case.js';
import type { DaemonRepositoryRef, RunDaemonTickRequest, RunDaemonTickResult } from '../../ports/in/RunDaemonTickPort.in-port.js';
import type { RunMergePassPort, RunMergePassRequest, RunMergePassResult } from '../../ports/in/RunMergePassPort.in-port.js';
import type { DaemonJobPort } from '../../ports/out/DaemonJobPort.out-port.js';
import type { DaemonLeasePort, DaemonLeaseResult } from '../../ports/out/DaemonLeasePort.out-port.js';
import type { DaemonStatusPort, DaemonStatusFileRead } from '../../ports/out/DaemonStatusPort.out-port.js';
import type { DaemonPausePort } from '../../ports/out/DaemonPausePort.out-port.js';
import type { DaemonEventProjectionPort } from '../../ports/out/DaemonEventProjectionPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ForgeMergeReadPort } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import {
  DAEMON_RECORD_VERSION,
  buildDaemonStatusRecord,
  type BuildDaemonStatusInput,
  type DaemonLeaseRecord,
  type DaemonPauseState,
} from '../../../domain/daemon-tick.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { DaemonEventRecord } from '../../../domain/daemon-events.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import type { LeaseAcquireRequest, LeaseHoldRequest, LeaseRenewRequest } from '../../../domain/lane-run-lease.js';

const TICK_A = `tick-0${'1'.repeat(25)}`;
const DIGEST_A = '00000000000a';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:00:45.000Z';
const TEN_SECONDS_LATER = '2026-11-01T12:00:10.000Z';
const JOURNAL_KEY = `merge/${DIGEST_A}/42/0123456789ab/merge-pr`;
const ENTRY_ID = 'entry-1';
const PASS_REQUEST = { nowIso: NOW, deadlineIso: DEADLINE };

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
  readonly writes: BuildDaemonStatusInput[] = [];
  async read(): Promise<DaemonStatusFileRead> {
    return this.readValue;
  }
  async write(input: BuildDaemonStatusInput) {
    this.writes.push(input);
    return buildDaemonStatusRecord(input);
  }
}

class FakeLease implements Pick<DaemonLeasePort, 'acquire' | 'release' | 'read' | 'renew'> {
  readonly records = new Map<string, DaemonLeaseRecord>();
  readonly releases: (LeaseHoldRequest & { scope: string })[] = [];
  readonly renewals: (LeaseRenewRequest & { scope: string })[] = [];
  async read(scope: string): Promise<DaemonLeaseRecord | null> {
    return this.records.get(scope) ?? null;
  }
  async acquire(request: LeaseAcquireRequest & { scope: string }): Promise<DaemonLeaseResult> {
    const current = this.records.get(request.scope) ?? null;
    const lease: DaemonLeaseRecord = {
      version: DAEMON_RECORD_VERSION,
      scope: request.scope,
      holderId: request.holderId,
      fence: (current?.fence ?? 0) + 1,
      leaseUntilIso: request.leaseUntilIso,
    };
    this.records.set(request.scope, lease);
    return { outcome: 'ok', lease };
  }
  async release(request: LeaseHoldRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.releases.push(request);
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
  async renew(request: LeaseRenewRequest & { scope: string }): Promise<DaemonLeaseResult> {
    this.renewals.push(request);
    const lease: DaemonLeaseRecord = {
      version: DAEMON_RECORD_VERSION,
      scope: request.scope,
      holderId: request.holderId,
      fence: request.fence,
      leaseUntilIso: request.leaseUntilIso,
    };
    this.records.set(request.scope, lease);
    return { outcome: 'ok', lease };
  }
}

class FakePause implements Pick<DaemonPausePort, 'read'> {
  state: DaemonPauseState = { state: 'clear', record: null };
  async read(): Promise<DaemonPauseState> {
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
  async listMergeEntries(): Promise<readonly MergeQueueEntryRecord[]> {
    return this.entries;
  }
}

class FakeForge implements Pick<ForgeMergeReadPort, 'isConfigured'> {
  isConfigured(): boolean {
    return true;
  }
}

class FakeJournal implements Pick<LaneRunJournalPort, 'listForKey'> {
  readonly byKey = new Map<string, readonly LaneRunJournalEntryRecord[]>();
  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.byKey.get(key) ?? [];
  }
}

class FakeMergePass implements RunMergePassPort {
  readonly requests: RunMergePassRequest[] = [];
  result: RunMergePassResult = completedPass();
  async runMergePass(request: RunMergePassRequest): Promise<RunMergePassResult> {
    this.requests.push(request);
    return this.result;
  }
}

class FakeSettle {
  readonly requests: SettleMergeQueueRequest[] = [];
  answer: unknown = settleAnswer();
  throwOnCall = false;
  neverAnswers = false;
  async settleMergeQueue(request: SettleMergeQueueRequest): Promise<SettleMergeQueueResult> {
    this.requests.push(request);
    if (this.throwOnCall) {
      throw new Error('settle exploded');
    }
    if (this.neverAnswers) {
      return new Promise<SettleMergeQueueResult>(() => undefined);
    }
    return this.answer as SettleMergeQueueResult;
  }
}

interface Harness {
  readonly status: FakeStatus;
  readonly events: FakeEvents;
  readonly lease: FakeLease;
  readonly mergePass: FakeMergePass;
  readonly journal: FakeJournal;
  readonly settle: FakeSettle | null;
  readonly clock: () => string;
  readonly run: (overrides?: Partial<RunDaemonTickRequest>) => Promise<RunDaemonTickResult>;
}

function makeHarness(
  overrides: {
    readonly nowFn?: () => string;
    readonly mergePassResult?: RunMergePassResult;
    readonly settle?: FakeSettle | null;
    readonly clock?: () => string;
  } = {},
): Harness {
  const status = new FakeStatus();
  const lease = new FakeLease();
  const pause = new FakePause();
  const halt = new FakeHalt();
  const events = new FakeEvents();
  const queue = new FakeQueue();
  const forge = new FakeForge();
  const journal = new FakeJournal();
  const mergePass = new FakeMergePass();
  if (Object.hasOwn(overrides, 'mergePassResult')) {
    mergePass.result = overrides.mergePassResult as RunMergePassResult;
  }
  journal.byKey.set(JOURNAL_KEY, [
    {
      version: 1,
      entryId: `0${'8'.repeat(25)}`,
      kind: 'intent',
      key: JOURNAL_KEY,
      runId: null,
      recordedAtIso: '2026-11-01T12:00:05.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    } as LaneRunJournalEntryRecord,
  ]);
  const nowFn = overrides.nowFn ?? (() => NOW);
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
    ...(overrides.settle !== undefined && overrides.settle !== null
      ? { settleMergeQueue: overrides.settle }
      : {}),
    now: nowFn,
    sleep: async () => undefined,
    newUlid: (() => {
      let sequence = 0;
      return () => {
        sequence += 1;
        return '0' + String(sequence).padStart(25, '0');
      };
    })(),
  };
  const useCase = new RunDaemonTickUseCase(deps);
  const run = (requestOverrides: Partial<RunDaemonTickRequest> = {}) =>
    useCase.runTick({
      tickId: TICK_A,
      repositories: [repoRef(DIGEST_A)],
      forgeReachable: true,
      deadlineIso: DEADLINE,
      ...requestOverrides,
    });
  return {
    status,
    events,
    lease,
    mergePass,
    journal,
    settle: overrides.settle ?? null,
    clock: overrides.clock ?? nowFn,
    run,
  };
}

function journalledEntry(): RunMergePassResult['entries'][number] {
  return { entryId: ENTRY_ID, head12: 'a'.repeat(12), decision: 'journalled', reasonCode: null, journalKey: JOURNAL_KEY };
}

function noActionEntry(reasonCode: string | null = null): RunMergePassResult['entries'][number] {
  return { entryId: ENTRY_ID, head12: 'a'.repeat(12), decision: 'no-action', reasonCode, journalKey: null };
}

function completedPass(): RunMergePassResult {
  return { outcome: 'completed', reasonCode: null, entries: [journalledEntry()] };
}

function settleAnswer(overrides: Record<string, unknown> = {}): SettleMergeQueueResult {
  return {
    outcome: 'completed',
    reasonCode: null,
    checked: 0,
    settledMerged: 0,
    settledClosed: 0,
    kept: 0,
    writeConflicts: 0,
    ...overrides,
  } as SettleMergeQueueResult;
}

function registryWith(
  mergePass: FakeMergePass,
  settle?: FakeSettle | null,
  clock?: () => string,
): DaemonJobRegistry {
  return new DaemonJobRegistry({
    mergePass,
    ...(settle !== undefined && settle !== null ? { settleMergeQueue: settle } : {}),
    ...(clock !== undefined ? { clock } : {}),
  });
}

function expectJobJournalled(job: DaemonJobPort): void {
  const reported = (job as unknown as { readonly journalled: unknown }).journalled;
  expect(reported).toStrictEqual([{ key: JOURNAL_KEY, entryId: ENTRY_ID }]);
}

function expectJournalled(events: readonly DaemonEventRecord[]): void {
  expect(events.some((event) => event.kind === 'intent' && event.key === JOURNAL_KEY && event.entryId === ENTRY_ID)).toBe(true);
}

function expectJobEvent(events: readonly DaemonEventRecord[], reasonCode: string | null): void {
  const jobEvent = events.find((event) => event.kind === 'job');
  expect(jobEvent).toBeDefined();
  expect(jobEvent?.reasonCode).toBe(reasonCode);
}

describe('merge-pass queue settlement', () => {
  it('settles the queue of the same repository after a completed merge pass and records the count', async () => {
    const settle = new FakeSettle();
    settle.answer = settleAnswer({ settledMerged: 2, settledClosed: 1 });
    const direct = makeHarness({ settle, mergePassResult: completedPass() });
    const job = registryWith(direct.mergePass, settle, direct.clock).instances([repoRef(DIGEST_A)])[0];
    const outcome = await job.pass(PASS_REQUEST);
    expect(outcome).toStrictEqual({ outcome: 'completed', progressed: true, reasonCode: 'queue-settled-3' });
    expectJobJournalled(job);
    expect(settle.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: TEN_SECONDS_LATER },
    ]);

    const h = makeHarness({ settle: new FakeSettle(), mergePassResult: completedPass() });
    const fake = h.settle as FakeSettle;
    fake.answer = settleAnswer({ settledMerged: 2, settledClosed: 1 });
    const result = await h.run();
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: 'queue-settled-3' });
    expect(fake.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: TEN_SECONDS_LATER },
    ]);
    expectJournalled(h.events.events);
    expectJobEvent(h.events.events, 'queue-settled-3');
  });

  it('does not settle after a refused or budget-exhausted merge pass or past the deadline', async () => {
    const refused = makeHarness({
      settle: new FakeSettle(),
      mergePassResult: { outcome: 'refused', reasonCode: 'merge-pass-refused', entries: [] },
    });
    const refusedResult = await refused.run();
    expect(refused.settle?.requests).toHaveLength(0);
    expect(refusedResult.exitCode).toBe(1);
    expect(refused.status.writes[0].jobs[0]).toMatchObject({ outcome: 'refused', reasonCode: 'merge-pass-refused' });

    const exhausted = makeHarness({
      settle: new FakeSettle(),
      mergePassResult: { outcome: 'budget-exhausted', reasonCode: null, entries: [noActionEntry()] },
    });
    const exhaustedResult = await exhausted.run();
    expect(exhausted.settle?.requests).toHaveLength(0);
    expect(exhaustedResult.exitCode).toBe(0);
    expect(exhausted.status.writes[0].jobs[0]).toMatchObject({ outcome: 'budget-exhausted', reasonCode: null });

    for (const deadlineIso of [NOW, '2026-11-01T11:59:59.000Z', 'not-a-date']) {
      const settle = new FakeSettle();
      const h = makeHarness({ mergePassResult: completedPass() });
      const job = registryWith(h.mergePass, settle, h.clock).instances([repoRef(DIGEST_A)])[0];
      expect(await job.pass({ nowIso: NOW, deadlineIso })).toStrictEqual({ outcome: 'completed', progressed: true });
      expect(settle.requests).toHaveLength(0);
    }
  });

  it('keeps the job completed with its journalled keys when settlement refuses or throws', async () => {
    const badAnswers: readonly unknown[] = [
      settleAnswer({ outcome: 'refused', reasonCode: 'forge-unavailable' }),
      null,
      undefined,
      'settled',
      ['settled'],
    ];
    for (const answer of badAnswers) {
      const settle = new FakeSettle();
      settle.answer = answer;
      const h = makeHarness({ settle, mergePassResult: completedPass() });
      const result = await h.run();
      expect(result.exitCode).toBe(0);
      expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: 'queue-settle-refused' });
      expectJournalled(h.events.events);
      expectJobEvent(h.events.events, 'queue-settle-refused');
    }

    const throwing = new FakeSettle();
    throwing.throwOnCall = true;
    const h = makeHarness({ settle: throwing, mergePassResult: completedPass() });
    const job = registryWith(h.mergePass, throwing, h.clock).instances([repoRef(DIGEST_A)])[0];
    expect(await job.pass(PASS_REQUEST)).toStrictEqual({
      outcome: 'completed',
      progressed: true,
      reasonCode: 'queue-settle-refused',
    });
    expectJobJournalled(job);
    const tickResult = await h.run();
    expect(tickResult.exitCode).toBe(0);
    expect(tickResult.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: 'queue-settle-refused' });
    expectJournalled(h.events.events);
  });

  it('keeps the job completed when settlement does not answer before its deadline', async () => {
    const deadlineIso = '2026-11-01T12:00:00.030Z';
    const hanging = new FakeSettle();
    hanging.neverAnswers = true;
    const h = makeHarness({ mergePassResult: completedPass() });
    const job = registryWith(h.mergePass, hanging, h.clock).instances([repoRef(DIGEST_A)])[0];
    expect(await job.pass({ nowIso: NOW, deadlineIso })).toStrictEqual({
      outcome: 'completed',
      progressed: true,
      reasonCode: 'queue-settle-refused',
    });
    expect(hanging.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso },
    ]);
    expectJobJournalled(job);

    const tickSettle = new FakeSettle();
    tickSettle.neverAnswers = true;
    const tickHarness = makeHarness({ settle: tickSettle, mergePassResult: completedPass() });
    const result = await tickHarness.run({ deadlineIso: '2026-11-01T12:00:02.000Z' });
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: 'queue-settle-refused' });
    expect(tickSettle.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: '2026-11-01T12:00:02.000Z' },
    ]);
    expectJournalled(tickHarness.events.events);
  });

  it('keeps the lease held while a settlement that timed out may still write', async () => {
    const settle = new FakeSettle();
    settle.neverAnswers = true;
    const h = makeHarness({ settle, mergePassResult: completedPass() });
    const result = await h.run({ deadlineIso: '2026-11-01T12:00:02.000Z' });
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: 'queue-settle-refused' });
    // The settlement is still running and may still write a queue transition,
    // so the lease is held and extended, never released.
    expect(h.lease.releases).toHaveLength(0);
    expect(h.lease.renewals).toHaveLength(1);
    expect(h.lease.renewals[0].scope).toBe(`merge/${DIGEST_A}`);
    expect(h.lease.renewals[0].holderId).toBe(TICK_A);
    expect(Date.parse(h.lease.renewals[0].leaseUntilIso) - Date.parse(NOW)).toBeGreaterThanOrEqual(90_000);

    // A settlement that answered leaves the lease release as it was.
    const answered = makeHarness({ settle: new FakeSettle(), mergePassResult: completedPass() });
    await answered.run();
    expect(answered.lease.releases).toHaveLength(1);
    expect(answered.lease.renewals).toHaveLength(0);
  });

  it('does not settle while the merge pass reports a halt', async () => {
    for (const reasonCode of ['halted', 'killall-train-paused']) {
      const settle = new FakeSettle();
      const h = makeHarness({ settle, mergePassResult: { outcome: 'completed', reasonCode: null, entries: [noActionEntry(reasonCode)] } });
      const job = registryWith(h.mergePass, settle, h.clock).instances([repoRef(DIGEST_A)])[0];
      expect(await job.pass(PASS_REQUEST)).toStrictEqual({ outcome: 'completed', progressed: true });
      expect(settle.requests).toHaveLength(0);

      const tickHarness = makeHarness({
        settle: new FakeSettle(),
        mergePassResult: { outcome: 'completed', reasonCode: null, entries: [noActionEntry(reasonCode)] },
      });
      const result = await tickHarness.run();
      expect(result.exitCode).toBe(0);
      expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: null });
      expect(tickHarness.settle?.requests).toHaveLength(0);
    }
  });

  it('bounds the settlement deadline by the job deadline and ten seconds', async () => {
    const far = new FakeSettle();
    const farHarness = makeHarness();
    await registryWith(farHarness.mergePass, far, farHarness.clock)
      .instances([repoRef(DIGEST_A)])[0]
      .pass(PASS_REQUEST);
    expect(far.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: TEN_SECONDS_LATER },
    ]);

    const near = new FakeSettle();
    const nearHarness = makeHarness();
    const nearDeadline = '2026-11-01T12:00:03.000Z';
    await registryWith(nearHarness.mergePass, near, nearHarness.clock)
      .instances([repoRef(DIGEST_A)])[0]
      .pass({ nowIso: NOW, deadlineIso: nearDeadline });
    expect(near.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: nearDeadline },
    ]);

    const ahead = () => '2026-11-01T12:00:08.000Z';
    const aheadSettle = new FakeSettle();
    const aheadHarness = makeHarness({ clock: ahead });
    await registryWith(aheadHarness.mergePass, aheadSettle, ahead)
      .instances([repoRef(DIGEST_A)])[0]
      .pass(PASS_REQUEST);
    expect(aheadSettle.requests).toStrictEqual([
      { repository: { owner: 'fleet', repo: 'v2-a' }, deadlineIso: '2026-11-01T12:00:18.000Z' },
    ]);

    for (const clock of [() => '2026-11-01T12:00:46.000Z', () => 'not-a-date', () => { throw new Error('clock exploded'); }]) {
      const settle = new FakeSettle();
      const broken = makeHarness({ clock });
      const outcome = await registryWith(broken.mergePass, settle, clock)
        .instances([repoRef(DIGEST_A)])[0]
        .pass(PASS_REQUEST);
      expect(outcome).toStrictEqual({ outcome: 'completed', progressed: true });
      expect(settle.requests).toHaveLength(0);
    }
  });

  it('does not settle when the tick clock becomes unreadable after the merge pass', async () => {
    let readable = true;
    const settle = new FakeSettle();
    const h = makeHarness({
      settle,
      mergePassResult: completedPass(),
      nowFn: () => {
        if (!readable) {
          throw new Error('clock exploded');
        }
        return NOW;
      },
    });
    const original = h.mergePass.runMergePass.bind(h.mergePass);
    h.mergePass.runMergePass = async (request) => {
      const result = await original(request);
      readable = false;
      return result;
    };
    const result = await h.run();
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: null });
    expect(settle.requests).toHaveLength(0);
  });

  it('records the same outcome as before when no settlement is configured', async () => {
    const h = makeHarness({ mergePassResult: completedPass() });
    const job = registryWith(h.mergePass).instances([repoRef(DIGEST_A)])[0];
    const outcome = await job.pass(PASS_REQUEST);
    expect(outcome).toStrictEqual({ outcome: 'completed', progressed: true });
    expect(Object.hasOwn(outcome, 'reasonCode')).toBe(false);

    const result = await h.run();
    expect(result.exitCode).toBe(0);
    expect(result.status?.jobs[0]).toMatchObject({ outcome: 'completed', reasonCode: null });
    expectJournalled(h.events.events);
    expectJobEvent(h.events.events, null);
  });
});
