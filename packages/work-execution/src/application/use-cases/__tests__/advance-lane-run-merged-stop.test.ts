// A run whose pull request merged while it worked (REM-MERGEDRUN): one merged-list read per pass, a confirmation read per
// matching run, a live attempt stopped first, and no merge inferred from a list, a branch name or a stale answer.

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { ListMergedPullRequestsSinceResult, ReadPullRequestRequest, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import type { ContainsCommitResult } from '../../ports/out/ForgeAncestryPort.out-port.js';
import type { StopAttemptRequest } from '../../ports/in/StopAttemptPort.in-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { HeldWorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/HeldWorkOrderRepositoryAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';
import { ForgeReadAdapter } from '../../../infrastructure/adapters/ForgeReadAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const SHA = 'c'.repeat(64);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function collectedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, ...overrides });
}

/** A run record via the domain entity, like the earlier K4 fixtures. */
function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

const SECOND = 'attempt-example-2';
type ListAnswer = ListMergedPullRequestsSinceResult | 'throw';
type Contains = boolean | 'unavailable' | 'unknown-commit';

function mergedRead(overrides: Record<string, unknown> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: 9, state: 'merged', mergeState: 'clean', headSha: COMMIT, headRef: 'wt-example-1', isCrossRepository: false,
      headRepositoryOwner: 'example-owner', baseRef: 'main', mergedAtIso: LATER, closedAtIso: null, mergeCommitSha: 'd'.repeat(40),
      ...overrides,
    },
  };
}

const listing = (headRef = 'wt-example-1', base = 'main'): ListAnswer => ({
  outcome: 'listed',
  pullRequests: [{ number: 9, headRef, headRefOid: COMMIT, baseRefName: base, mergedAtIso: LATER }],
});

async function makeWorld(options: { list?: ListAnswer; read?: ReadPullRequestResult; contains?: Contains } = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const stats = { sinces: [] as string[], ancestryCalls: 0, lists: 0, reads: [] as ReadPullRequestRequest[], stops: [] as StopAttemptRequest[] };
  const world = {
    runRepo, runJournal, attemptRepo, stats,
    list: options.list ?? listing(),
    read: options.read ?? mergedRead(),
    contains: options.contains ?? true,
  };
  let minted = 0;
  const deps: AdvanceLaneRunDependencies = {
    runRepo, runJournal, attemptRepo, executionJournal: new ExecutionJournalAdapter(),
    artifactPort: { readBriefManifest: async () => null, verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not used' }) },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid: () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0'),
    forgeRead: {
      readPullRequest: async (request) => {
        stats.reads.push(request);
        return world.read;
      },
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
      listMergedPullRequestsSince: async (request) => {
        stats.lists += 1;
        stats.sinces.push(request.sinceIso);
        if (world.list === 'throw') throw new Error('forge unavailable');
        return world.list;
      },
    },
    // The real adapter answers a commit the forge does not know (an unpushed head) as it does in production:
    // the compare read fails and the answer is `unavailable`.
    forgeAncestry: world.contains === 'unknown-commit'
      ? new ForgeReadAdapter({
          owner: 'example-owner',
          repo: 'example-repo',
          runGh: async () => {
            stats.ancestryCalls += 1;
            return { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
          },
        })
      : {
          containsCommit: async (): Promise<ContainsCommitResult> => {
            stats.ancestryCalls += 1;
            return world.contains === 'unavailable'
              ? { outcome: 'unavailable', reason: 'unreadable' }
              : { outcome: 'answered', contains: world.contains === true };
          },
        },
    stopAttempt: {
      stopAttempt: async (request) => {
        stats.stops.push(request);
        const stored = await attemptRepo.findAttemptById(request.attemptId);
        const ended = { ...(stored as AttemptRecord), state: 'ended' as const, revision: (stored?.revision ?? 0) + 1 };
        await attemptRepo.saveAttempt(ended);
        return { outcome: 'terminated', attempt: ended, receipt: {} as never, capacityReleased: true };
      },
    },
  };
  return { ...world, deps };
}
type World = Awaited<ReturnType<typeof makeWorld>>;

/** One run: an initial attempt collected at COMMIT and, for `live`, a running fix attempt that has no artifacts. */
async function addRun(world: World, n: number, state: LaneRunStateValue, live: boolean, extra: Record<string, unknown> = {}): Promise<string> {
  const runId = 'run-01JB' + '0'.repeat(21) + n;
  const tree = '/tmp/opencode/wo-example-1/wt-example-1';
  const first = collectedAttempt({ id: 'attempt-example-1' + n, worktreePath: tree });
  const attempts = live
    ? [first, attemptFixture({ id: SECOND + n, kind: 'fix', fixNumber: 1, priorAttemptId: first.id, state: 'running', worktreePath: tree })]
    : [first];
  const record = runRecord({ runId, attemptIds: attempts.map((attempt) => attempt.id), ...extra });
  expect((await world.runRepo.create(record)).outcome).toBe('saved');
  expect((await world.runRepo.acquireLease(runId, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome).toBe('saved');
  for (const attempt of attempts) await world.attemptRepo.saveAttempt(attempt);
  const entry = laneRunConductEntry(world.deps.newUlid(), runId, state, NOW);
  expect((await world.runJournal.append(entry)).outcome).toBe('appended');
  return runId;
}

const advance = (world: World, runId: string, nowIso: string = LATER) =>
  new AdvanceLaneRunUseCase(world.deps).advanceLaneRun({ runId, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso });

describe('a run whose pull request merged while it was working (REM-MERGEDRUN)', () => {
  it('replays the incident: a merge while the run is fixing with a live attempt stops that attempt, then ends the run merged', async () => {
    const world = await makeWorld();
    const runId = await addRun(world, 1, 'fixing', true);
    const first = await advance(world, runId);
    expect(first).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(world.stats.stops.map((stop) => stop.attemptId)).toEqual([SECOND + 1]);
    const second = await advance(world, runId);
    expect(second).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect(world.stats.reads[0]?.ref).toEqual({ kind: 'number', number: 9 });
  });

  it('ends a run in a state with no live attempt as merged without stopping anything', async () => {
    const world = await makeWorld();
    const runId = await addRun(world, 1, 'gating', false);
    expect(await advance(world, runId)).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect(world.stats.stops).toEqual([]);
  });

  it('reads the merged pull request list once per pass for every run', async () => {
    const world = await makeWorld({ list: { outcome: 'listed', pullRequests: [] } });
    const ids = [await addRun(world, 1, 'gating', false), await addRun(world, 2, 'collecting', false), await addRun(world, 3, 'fixing', true)];
    await Promise.all(ids.map((id) => advance(world, id)));
    expect(world.stats.lists).toBe(1);
    expect(world.stats.reads).toEqual([]);
  });

  it.each([
    ['an unavailable list', { list: { outcome: 'unavailable', reason: 'unreadable-pull-requests' } as ListAnswer }],
    ['a throwing list', { list: 'throw' as ListAnswer }],
    ['a confirmation read that says open', { read: mergedRead({ state: 'open', mergedAtIso: null, mergeCommitSha: null }) }],
    ['a confirmation read of another head ref', { read: mergedRead({ headRef: 'other-branch' }) }],
    ['a confirmation read of another base', { read: mergedRead({ baseRef: 'release' }) }],
    ['a confirmation read that is not found', { read: { outcome: 'not-found' } as unknown as ReadPullRequestResult }],
    ['a listed pull request of another branch', { list: listing('other-branch') }],
    ['a listed pull request of another base', { list: listing('wt-example-1', 'release') }],
  ])('stops nothing when the merged list or its confirmation is not a merge: %s', async (_name, options) => {
    const world = await makeWorld(options);
    const runId = await addRun(world, 1, 'fixing', true);
    const result = await advance(world, runId);
    expect(world.stats.stops).toEqual([]);
    expect(result.outcome).not.toBe('entered');
    expect(result.outcome).not.toBe('parked');
  });

  it('never reads a pull request of another branch', async () => {
    const world = await makeWorld({ list: listing('other-branch') });
    await advance(world, await addRun(world, 1, 'fixing', true));
    expect(world.stats.reads).toEqual([]);
  });

  it('parks ambiguous merge when the merged pull request does not carry the newest collected head or the ancestry stays unavailable', async () => {
    const other = mergedRead({ headSha: 'e'.repeat(40) });
    const notCarried = await makeWorld({ read: other, contains: false });
    expect(await advance(notCarried, await addRun(notCarried, 1, 'gating', false))).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    const unreadable = await makeWorld({ read: other, contains: 'unavailable' });
    expect(await advance(unreadable, await addRun(unreadable, 1, 'gating', false))).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    expect(unreadable.stats.ancestryCalls).toBe(3);
    const carried = await makeWorld({ read: other, contains: true });
    expect(await advance(carried, await addRun(carried, 1, 'gating', false))).toMatchObject({ outcome: 'entered', state: 'merged' });
  });
  it('parks ambiguous merge, never waits, when the merged head is a commit the forge cannot compare (real adapter answer)', async () => {
    const world = await makeWorld({ read: mergedRead({ headSha: 'e'.repeat(40) }), contains: 'unknown-commit' });
    const runId = await addRun(world, 1, 'gating', false);
    expect(await advance(world, runId)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    expect(world.stats.ancestryCalls).toBe(3);
    expect(world.stats.stops).toEqual([]);
  });

  it('ignores a same-named branch from a fork and a listed pull request whose number is not the recorded one', async () => {
    const fork = await makeWorld({ read: mergedRead({ isCrossRepository: true }) });
    const forkRun = await addRun(fork, 1, 'fixing', true);
    expect((await advance(fork, forkRun)).outcome).not.toBe('acted');
    expect(fork.stats.stops).toEqual([]);
    const other = await makeWorld();
    const recorded = await addRun(other, 1, 'fixing', true, { prNumber: 10 });
    await advance(other, recorded);
    expect(other.stats.stops).toEqual([]);
    expect(other.stats.reads).toEqual([]);
    const same = await makeWorld();
    const matching = await addRun(same, 1, 'fixing', true, { prNumber: 9 });
    expect(await advance(same, matching)).toMatchObject({ outcome: 'acted', step: 'stop' });
  });

  it('lists from the pass time minus a day and renews the memo after a minute of pass time', async () => {
    const world = await makeWorld({ list: { outcome: 'listed', pullRequests: [] } });
    const runId = await addRun(world, 1, 'gating', false);
    await advance(world, runId, '2026-10-27T10:01:00.000Z');
    expect(world.stats.sinces).toEqual(['2026-10-26T10:01:00.000Z']);
    await advance(world, runId, '2026-10-27T10:01:30.000Z');
    expect(world.stats.lists).toBe(1);
    await advance(world, runId, '2026-10-27T10:02:30.000Z');
    expect(world.stats.lists).toBe(2);
    await advance(world, runId, '2026-10-27T10:00:00.000Z');
    expect(world.stats.lists).toBe(3);
  });

  it('releases the work order, the reservation and a held dependant exactly once when the run ends merged', async () => {
    const world = await makeWorld();
    const workOrderRepo = new WorkOrderRepositoryAdapter();
    const journalled: string[] = [];
    const register = new RegisterWorkOrderUseCase({
      workOrderRepo,
      heldWorkOrderRepo: new HeldWorkOrderRepositoryAdapter(),
      recordHeldRelease: async (entry) => void journalled.push(entry.workOrderId),
    });
    const order = (workOrderId: string) => ({
      workOrderId, projectId: 'proj-1', taskId: `task-${workOrderId}`, laneId: `lane-${workOrderId}`, repository: 'acme/fleet',
      baseCommit: '1'.repeat(40), ownedPaths: ['packages/a/src'], policyRevision: 'rev-1', nowIso: NOW,
    });
    expect(await register.registerWorkOrder(order('wo-example-1'))).toMatchObject({ outcome: 'registered' });
    expect(await register.registerWorkOrder(order('wo-dependant'))).toMatchObject({ outcome: 'refused', held: true });
    const reservations: { attemptId: string }[] = [{ attemptId: SECOND + 1 }];
    const base = world.deps.stopAttempt;
    world.deps = {
      ...world.deps,
      executionJournal: Object.assign(new ExecutionJournalAdapter(), { listActiveReservations: async () => reservations as never }),
      stopAttempt: {
        stopAttempt: async (request) => {
          reservations.length = 0;
          return (base as NonNullable<typeof base>).stopAttempt(request);
        },
      },
      workOrderRelease: workOrderRepo,
    };
    const runId = await addRun(world, 1, 'fixing', true);
    expect(await advance(world, runId)).toMatchObject({ outcome: 'acted', step: 'stop' });
    expect(reservations).toEqual([]);
    expect((await workOrderRepo.findWorkOrderById('wo-example-1'))?.state).toBe('approved');
    expect(await advance(world, runId)).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect((await workOrderRepo.findWorkOrderById('wo-example-1'))?.state).toBe('merged');
    expect(await register.releaseHeldWorkOrders('2026-10-27T12:00:00.000Z')).toEqual({ outcome: 'completed', released: ['wo-dependant'], reheld: [] });
    expect((await workOrderRepo.findWorkOrderById('wo-dependant'))?.state).toBe('approved');
    // Advancing the ended run again changes nothing and releases nothing a second time.
    expect(await advance(world, runId)).toMatchObject({ outcome: 'done' });
    expect(await register.releaseHeldWorkOrders('2026-10-27T12:00:00.000Z')).toEqual({ outcome: 'completed', released: [], reheld: [] });
    expect(journalled).toEqual(['wo-dependant']);
  });
});
