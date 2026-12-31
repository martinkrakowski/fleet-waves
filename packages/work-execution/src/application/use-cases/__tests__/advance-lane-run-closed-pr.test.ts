// A close the pass's own pull request read confirms — old enough, at the run's own branch and base, not a fork's —
// sets `closedConfirmed`; anything else, a failed or throwing read included, sets no fact and the run stays as it is.

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey, laneRunStopForceKey, laneRunStopKey } from '../../../domain/lane-run-keys.js';
import type {
  ForgeReadPort,
  ListMergedPullRequestsSinceRequest,
  ListMergedPullRequestsSinceResult,
  MergedPullRequestSinceSummary,
  PullRequestRef,
  ReadPullRequestRequest,
  ReadPullRequestResult,
} from '../../ports/out/ForgeReadPort.out-port.js';
import type { StopAttemptRequest } from '../../ports/in/StopAttemptPort.in-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const OLD_CLOSE = '2026-10-27T09:50:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = HEAD_12_OF_COMMIT();
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';

function HEAD_12_OF_COMMIT(): string {
  return COMMIT.slice(0, 12);
}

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
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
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

function collectedAttempt(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'c'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: COLLECTED_ARTIFACTS,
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
  };
}

function runRecord(prNumber: number | null = null): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, prNumber });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

/** A closed pull request at the run's own branch and base; every override makes it a close the read cannot confirm. */
function closedRead(overrides: Record<string, unknown> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: 9, state: 'closed', mergeState: 'clean', headSha: COMMIT, headRef: 'wt-example-1', isCrossRepository: false,
      headRepositoryOwner: 'example-owner', baseRef: 'main', mergedAtIso: null, closedAtIso: OLD_CLOSE, mergeCommitSha: null,
      ...overrides,
    },
  };
}

/** A merged pull request of the run's own branch and base, inside the 24-hour merged-list window. */
function mergedSummary(
  number: number,
  headRefOid: string,
  mergedAtIso: string,
  headRef: string = 'wt-example-1',
): MergedPullRequestSinceSummary {
  return { number, headRef, headRefOid, baseRefName: 'main', mergedAtIso };
}

/** The confirmation read of one merged candidate: a same-repository merged snapshot on the run's branch and base. */
function mergedRead(number: number, headSha: string, mergedAtIso: string, overrides: Record<string, unknown> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number, state: 'merged', mergeState: 'clean', headSha, headRef: 'wt-example-1', isCrossRepository: false,
      headRepositoryOwner: 'example-owner', baseRef: 'main', mergedAtIso, closedAtIso: null, mergeCommitSha: 'b'.repeat(40),
      ...overrides,
    },
  };
}

async function makeWorld(options: {
  read?: ReadPullRequestResult | 'throw';
  reads?: readonly (ReadPullRequestResult | 'throw')[];
  readByRef?: (ref: PullRequestRef) => ReadPullRequestResult | 'throw';
  prNumber?: number;
  mergedSummaries?: readonly MergedPullRequestSinceSummary[];
  mergedList?: 'unavailable' | 'throw';
  ancestryAnswers?: 'answered-false' | 'unavailable' | 'throw';
  /** The merged head whose ancestry cannot be read while every other one is answered. */
  unreadableAncestryOf?: string;
} = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const stats = {
    reads: [] as ReadPullRequestResult[],
    refs: [] as PullRequestRef[],
    stops: [] as StopAttemptRequest[],
    mergedSinceIsos: [] as string[],
    mergedListLimits: [] as (number | undefined)[],
    ancestryAsks: [] as { ancestorSha: string; descendantSha: string }[],
  };
  let readIndex = 0;
  const forgeRead: ForgeReadPort = {
    readPullRequest: async (request: ReadPullRequestRequest) => {
      const queued = options.reads?.[readIndex] ?? options.read ?? closedRead();
      const read = options.readByRef === undefined ? queued : options.readByRef(request.ref);
      readIndex += 1;
      stats.refs.push(request.ref);
      if (read === 'throw') {
        stats.reads.push({ outcome: 'unavailable', reason: 'thrown' });
        throw new Error('forge unavailable');
      }
      stats.reads.push(read);
      return read;
    },
    isConfigured: () => true,
    listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
  };
  if (options.mergedSummaries !== undefined || options.mergedList !== undefined) {
    forgeRead.listMergedPullRequestsSince = async (request: ListMergedPullRequestsSinceRequest): Promise<ListMergedPullRequestsSinceResult> => {
      stats.mergedSinceIsos.push(request.sinceIso);
      stats.mergedListLimits.push(request.limit);
      if (options.mergedList === 'throw') {
        throw new Error('forge unavailable');
      }
      if (options.mergedList === 'unavailable') {
        return { outcome: 'unavailable', reason: 'unreadable-pull-requests' };
      }
      // The window cutoff: a summary merged before the requested `sinceIso` is outside the list.
      const summaries = (options.mergedSummaries ?? []).filter((entry) => Date.parse(entry.mergedAtIso) >= Date.parse(request.sinceIso));
      return { outcome: 'listed', pullRequests: summaries };
    };
  }
  const forgeAncestry =
    options.ancestryAnswers === undefined
      ? undefined
      : {
          containsCommit: async (request: { ancestorSha: string; descendantSha: string }) => {
            stats.ancestryAsks.push(request);
            if (options.ancestryAnswers === 'throw') {
              throw new Error('forge unavailable');
            }
            if (options.ancestryAnswers === 'unavailable' || request.descendantSha === options.unreadableAncestryOf) {
              return { outcome: 'unavailable' as const, reason: 'not used' };
            }
            return { outcome: 'answered' as const, contains: false };
          },
        };
  const deps: AdvanceLaneRunDependencies = {
    runRepo, runJournal, attemptRepo, executionJournal: new ExecutionJournalAdapter(),
    artifactPort: { readBriefManifest: async () => null, verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not used' }) },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid: (() => {
      let minted = 0;
      return () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0');
    })(),
    forgeRead,
    forgeAncestry,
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
  return { runRepo, runJournal, attemptRepo, stats, deps, prNumber: options.prNumber ?? null };
}

type World = Awaited<ReturnType<typeof makeWorld>>;

/** One run in `merging` whose collected attempt holds the head and whose `premerge` intent has no result yet. */
async function addMergingRunWithOpenPremerge(world: World): Promise<string> {
  expect((await world.runRepo.create(runRecord(world.prNumber))).outcome).toBe('saved');
  expect(
    (await world.runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
  ).toBe('saved');
  await world.attemptRepo.saveAttempt(collectedAttempt());
  expect((await world.runJournal.append(laneRunConductEntry(world.deps.newUlid(), RUN_ID, 'merging', NOW))).outcome).toBe('appended');
  expect(
    (await world.runJournal.append(laneRunIntentEntry(world.deps.newUlid(), RUN_ID, `${RUN_ID}/r0/premerge@${HEAD12}`, null, NOW))).outcome,
  ).toBe('appended');
  return RUN_ID;
}

/** One run in `watching-ci` whose collected attempt holds the head and whose acceptance passed at that head. */
async function addWatchingCiRun(world: World): Promise<string> {
  expect((await world.runRepo.create(runRecord(world.prNumber))).outcome).toBe('saved');
  expect(
    (await world.runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
  ).toBe('saved');
  await world.attemptRepo.saveAttempt(collectedAttempt());
  expect((await world.runJournal.append(laneRunConductEntry(world.deps.newUlid(), RUN_ID, 'watching-ci', NOW))).outcome).toBe('appended');
  const accept = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'accept',
    seatIndex: 0,
    attemptOrdinal: null,
    retry: null,
    head12: HEAD12,
  });
  expect(accept.ok).toBe(true);
  if (!accept.ok) {
    throw new Error('fixture must build an accept key');
  }
  expect((await world.runJournal.append(laneRunIntentEntry(world.deps.newUlid(), RUN_ID, accept.key, null, NOW))).outcome).toBe('appended');
  expect(
    (await world.runJournal.append(laneRunResultEntry(world.deps.newUlid(), RUN_ID, accept.key, 'completed', 'accepted', NOW))).outcome,
  ).toBe('appended');
  return RUN_ID;
}

/** A stop intent on the run: a person asked it to stop. */
async function addStopIntent(world: World, mode: 'force' | 'graceful'): Promise<void> {
  const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, 'web') : laneRunStopKey(RUN_ID, 'web');
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a stop key');
  }
  const entry = {
    ...laneRunIntentEntry(world.deps.newUlid(), RUN_ID, built.key, null, NOW),
    mode,
    // A lease never moves the run's revision, so the stop reads the revision the record was created with.
    expectedRevision: 1,
  };
  expect((await world.runJournal.append(entry)).outcome).toBe('appended');
}

const advance = (world: World, nowIso: string = LATER) =>
  new AdvanceLaneRunUseCase(world.deps).advanceLaneRun({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso });

describe('a merging run whose pull request was closed unmerged', () => {
  it('ends a merging run with an open premerge intent when its pull request is confirmed closed', async () => {
    const world = await makeWorld();
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.reads).toHaveLength(2);
    expect(world.stats.stops).toEqual([]);
  });

  it('does not stop when the pull request reopens after the closed read', async () => {
    const reopened = closedRead({ state: 'open', mergedAtIso: null, closedAtIso: null });
    const world = await makeWorld({ reads: [closedRead(), reopened] });
    await addMergingRunWithOpenPremerge(world);
    const result = await advance(world);
    expect(world.stats.reads).toHaveLength(2);
    expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
  });

  it('confirms the close on the very pull request the first read found', async () => {
    // A legacy run has no recorded pull request number: the first read looks
    // the pull request up by branch. The confirming read asks for that pull
    // request itself, so the forge cannot answer about another one.
    const world = await makeWorld();
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.refs).toEqual([
      { kind: 'branch', branchName: 'wt-example-1' },
      { kind: 'number', number: 9 },
    ]);
  });

  it('keeps reconciling when the pull request reopened before the confirming read', async () => {
    const reopened = closedRead({ state: 'open', mergedAtIso: null, closedAtIso: null });
    const world = await makeWorld({ readByRef: (ref) => (ref.kind === 'number' ? reopened : closedRead()) });
    await addMergingRunWithOpenPremerge(world);
    const result = await advance(world);
    expect(world.stats.reads).toHaveLength(2);
    expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
  });

  it('keeps reconciling when the confirming read answers about another pull request', async () => {
    const world = await makeWorld({ readByRef: (ref) => (ref.kind === 'number' ? closedRead({ number: 10 }) : closedRead()) });
    await addMergingRunWithOpenPremerge(world);
    const result = await advance(world);
    expect(world.stats.reads).toHaveLength(2);
    expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
  });

  it('confirms a close exactly five minutes old and keeps waiting when one millisecond younger', async () => {
    const world = await makeWorld({ read: closedRead({ closedAtIso: '2026-10-27T09:56:00.000Z' }) });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.reads).toHaveLength(2);
    expect(world.stats.refs).toEqual([
      { kind: 'branch', branchName: 'wt-example-1' },
      { kind: 'number', number: 9 },
    ]);
    expect(world.stats.stops).toEqual([]);

    const younger = await makeWorld({ read: closedRead({ closedAtIso: '2026-10-27T09:56:00.001Z' }) });
    await addMergingRunWithOpenPremerge(younger);
    expect(await advance(younger)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(younger.stats.reads).toHaveLength(1);
    expect(younger.stats.stops).toEqual([]);
  });

  it('keeps reconciling while the close is young or its time is unreadable', async () => {
    for (const closedAtIso of [LATER, null, 'not-a-time']) {
      const world = await makeWorld({ read: closedRead({ closedAtIso }) });
      await addMergingRunWithOpenPremerge(world);
      const result = await advance(world);
      expect(world.stats.reads).toHaveLength(1);
      expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    }
  });

  it('does not confirm a close of another branch, base or repository', async () => {
    for (const read of [
      closedRead({ headRef: 'other-branch' }),
      closedRead({ baseRef: 'release' }),
      closedRead({ isCrossRepository: true }),
    ]) {
      const world = await makeWorld({ read });
      await addMergingRunWithOpenPremerge(world);
      const result = await advance(world);
      expect(world.stats.reads).toHaveLength(1);
      expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    }
  });

  it('keeps reconciling when the pull request cannot be read', async () => {
    const world = await makeWorld({ read: 'throw' });
    await addMergingRunWithOpenPremerge(world);
    const result = await advance(world);
    expect(world.stats.reads).toHaveLength(1);
    expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
  });

  // A branch read without a recorded pull request number returns the forge's newest
  // pull request on the branch; a newer closed one must not shadow an earlier merge
  // of the same branch that the merged list can still confirm.
  it('enters merged instead of stopped when a branch read sees a newer closed pull request after an earlier merged pull request', async () => {
    const world = await makeWorld({
      readByRef: (ref) => (ref.kind === 'branch' ? closedRead() : mergedRead(7, COMMIT, OLD_CLOSE)),
      mergedSummaries: [mergedSummary(7, COMMIT, OLD_CLOSE)],
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect(world.stats.stops).toEqual([]);
    expect(world.stats.mergedSinceIsos).toEqual(['2026-10-26T10:01:00.000Z']);
    expect(world.stats.mergedListLimits).toEqual([200]);
  });

  it('enters merged when an older merged pull request on the branch lacks the lane head and a later merged pull request carries it', async () => {
    const world = await makeWorld({
      readByRef: (ref) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        return ref.number === 6 ? mergedRead(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z') : mergedRead(7, COMMIT, OLD_CLOSE);
      },
      mergedSummaries: [mergedSummary(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z'), mergedSummary(7, COMMIT, OLD_CLOSE)],
      ancestryAnswers: 'answered-false',
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect(world.stats.stops).toEqual([]);
    expect(world.stats.refs).toEqual([
      { kind: 'branch', branchName: 'wt-example-1' },
      { kind: 'number', number: 6 },
      { kind: 'number', number: 7 },
    ]);
  });

  it('parks ambiguous merge instead of stopping when an earlier merged pull request on the branch does not carry the lane head', async () => {
    const world = await makeWorld({
      readByRef: (ref) => (ref.kind === 'branch' ? closedRead() : mergedRead(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z')),
      mergedSummaries: [mergedSummary(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z')],
      ancestryAnswers: 'answered-false',
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'merge' });
    expect(world.stats.stops).toEqual([]);
  });

  it('keeps reconciling when the merged pull request list or its confirmation read is unavailable or throws', async () => {
    const listUnavailable = await makeWorld({ mergedList: 'unavailable' });
    await addMergingRunWithOpenPremerge(listUnavailable);
    expect(await advance(listUnavailable)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(listUnavailable.stats.reads).toHaveLength(1);
    expect(listUnavailable.stats.mergedSinceIsos).toHaveLength(1);

    const listThrows = await makeWorld({ mergedList: 'throw' });
    await addMergingRunWithOpenPremerge(listThrows);
    expect(await advance(listThrows)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(listThrows.stats.reads).toHaveLength(1);
    expect(listThrows.stats.mergedSinceIsos).toHaveLength(1);

    for (const candidateRead of [
      'throw' as const,
      { outcome: 'unavailable', reason: 'unreadable-pull-request' } as const,
    ]) {
      const candidateUnreadable = await makeWorld({
        readByRef: (ref) => (ref.kind === 'branch' ? closedRead() : candidateRead),
        mergedSummaries: [mergedSummary(7, COMMIT, OLD_CLOSE)],
      });
      await addMergingRunWithOpenPremerge(candidateUnreadable);
      expect(await advance(candidateUnreadable)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(candidateUnreadable.stats.refs).toEqual([
        { kind: 'branch', branchName: 'wt-example-1' },
        { kind: 'number', number: 7 },
      ]);
    }
  });

  it('re-reads the merged pull request list before stopping when an empty list was memoized', async () => {
    const summaries: MergedPullRequestSinceSummary[] = [];
    const world = await makeWorld({
      readByRef: (ref) =>
        ref.kind === 'branch'
          ? closedRead({ closedAtIso: '2026-10-27T09:56:30.000Z' })
          : mergedRead(7, COMMIT, OLD_CLOSE),
      mergedSummaries: summaries,
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    summaries.push(mergedSummary(7, COMMIT, OLD_CLOSE));
    expect(await advance(world, '2026-10-27T10:01:30.000Z')).toMatchObject({ outcome: 'entered', state: 'merged' });
    expect(world.stats.stops).toEqual([]);
    expect(world.stats.mergedSinceIsos).toEqual(['2026-10-26T10:01:00.000Z', '2026-10-26T10:01:30.000Z']);
  });

  it('still confirms a close and stops when a merged candidate read is not found', async () => {
    const world = await makeWorld({
      readByRef: (ref) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        return ref.number === 7 ? { outcome: 'not-found' } : closedRead();
      },
      mergedSummaries: [mergedSummary(7, COMMIT, OLD_CLOSE)],
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.refs).toEqual([
      { kind: 'branch', branchName: 'wt-example-1' },
      { kind: 'number', number: 7 },
      { kind: 'number', number: 9 },
    ]);
  });

  it('still confirms a close and stops when the merged pull request list has no same-repository merge for the branch', async () => {
    const world = await makeWorld({
      readByRef: (ref) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        if (ref.number === 6) {
          return mergedRead(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z', { isCrossRepository: true });
        }
        return closedRead();
      },
      mergedSummaries: [
        mergedSummary(8, 'e'.repeat(40), '2026-10-27T09:30:00.000Z', 'other-branch'),
        mergedSummary(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z'),
      ],
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.refs).toEqual([
      { kind: 'branch', branchName: 'wt-example-1' },
      { kind: 'number', number: 6 },
      { kind: 'number', number: 9 },
    ]);
    expect(world.stats.stops).toEqual([]);
  });

  it('does not consult the merged pull request list when a pull request number is stored on the run', async () => {
    const world = await makeWorld({
      prNumber: 9,
      read: closedRead(),
      mergedSummaries: [mergedSummary(7, COMMIT, OLD_CLOSE)],
    });
    await addMergingRunWithOpenPremerge(world);
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(world.stats.mergedSinceIsos).toEqual([]);
    expect(world.stats.reads).toHaveLength(2);
    expect(world.stats.refs).toEqual([
      { kind: 'number', number: 9 },
      { kind: 'number', number: 9 },
    ]);
  });

  // A stop a person asked for wins over a merge of another head: the run ends on
  // the close it confirms, not on the older merge of the same branch.
  it('follows a requested stop when an older merged pull request does not carry the lane head', async () => {
    const olderMerge = {
      readByRef: (ref: PullRequestRef) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        return ref.number === 6 ? mergedRead(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z') : closedRead();
      },
      ancestryAnswers: 'answered-false' as const,
    };
    const world = await makeWorld({
      ...olderMerge,
      mergedSummaries: [mergedSummary(6, 'd'.repeat(40), '2026-10-27T09:00:00.000Z')],
    });
    await addMergingRunWithOpenPremerge(world);
    await addStopIntent(world, 'force');
    const withOlderMerge = await advance(world);
    expect(withOlderMerge).toMatchObject({ outcome: 'entered', state: 'stopped' });
    expect(withOlderMerge).not.toMatchObject({ outcome: 'parked', qualifier: 'merge' });

    // The same world without that older merge reaches the same outcome.
    const withoutOlderMerge = await makeWorld({ ...olderMerge, mergedSummaries: [] });
    await addMergingRunWithOpenPremerge(withoutOlderMerge);
    await addStopIntent(withoutOlderMerge, 'force');
    expect(await advance(withoutOlderMerge)).toEqual(withOlderMerge);
  });

  it('does not stop on request while an older merged pull request may carry the lane head', async () => {
    const olderHead = 'd'.repeat(40);
    const newerHead = 'e'.repeat(40);
    const world = await makeWorld({
      readByRef: (ref) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        if (ref.number === 6) {
          return mergedRead(6, olderHead, '2026-10-27T09:00:00.000Z');
        }
        return ref.number === 7 ? mergedRead(7, newerHead, OLD_CLOSE) : closedRead();
      },
      mergedSummaries: [mergedSummary(6, olderHead, '2026-10-27T09:00:00.000Z'), mergedSummary(7, newerHead, OLD_CLOSE)],
      ancestryAnswers: 'answered-false',
      unreadableAncestryOf: olderHead,
    });
    await addMergingRunWithOpenPremerge(world);
    await addStopIntent(world, 'force');
    expect(await advance(world)).toMatchObject({ outcome: 'parked', qualifier: 'merge' });
  });

  it('still enters merged with a requested stop when the merged pull request carries the lane head', async () => {
    const world = await makeWorld({
      readByRef: (ref) => {
        if (ref.kind === 'branch') {
          return closedRead();
        }
        return ref.number === 7 ? mergedRead(7, COMMIT, OLD_CLOSE) : closedRead();
      },
      mergedSummaries: [mergedSummary(7, COMMIT, OLD_CLOSE)],
    });
    await addMergingRunWithOpenPremerge(world);
    await addStopIntent(world, 'graceful');
    expect(await advance(world)).toMatchObject({ outcome: 'entered', state: 'merged' });
  });

  it('reuses the memoized merged pull request list while no stop can follow', async () => {
    const world = await makeWorld({ read: closedRead(), mergedSummaries: [] });
    await addWatchingCiRun(world);
    expect(await advance(world)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    expect(await advance(world, '2026-10-27T10:01:30.000Z')).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    expect(world.stats.mergedSinceIsos).toHaveLength(1);
  });
});
